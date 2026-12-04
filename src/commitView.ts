// 左侧「提交」视图（参考 IDEA 的 Commit 工具窗口）：一个自绘的 webview。
// 多个项目时先是总览（每个项目一行：分支、领先 / 落后、改动数，能直接拉取 / 推送 / 切分支），
// 点一个项目聚焦它：其它项目收起，下面出现它的改动和提交信息框。
// 这里是宿主端：把快照发给界面，处理勾选、看差异、回滚、提交、推送、拉取、切分支。
// 同时聚焦几个项目时，每个项目用同一条信息各提交一次。

import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { openWorkingDiff, workingDiffOpen, type ChangesModel } from "./changes";
import {
  checkBranchName,
  checkoutBranch,
  checkoutRemoteBranch,
  commitChanges,
  createBranch,
  fetchAll,
  getHead,
  lastCommitMessage,
  listBranches,
  pullCurrent,
  pushBranch,
  rollbackChanges,
  type PullResult,
} from "./git";
import type { ConflictsController } from "./conflictsPanel";
import type { SyncController } from "./syncController";
import { confirmPush, explainPush, explainUpdate, reportGitError, runGitTask } from "./gitTask";
import type { RepoManager } from "./repos";
import type { Updater } from "./updater";
import type { CommitSnapshot, CommitToHost, CommitToWebview, FileRef, RepoAction, WorkingChange } from "./shared/protocol";

export class CommitViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  static readonly viewId = "gitLogView.commit";

  private view: vscode.WebviewView | undefined;
  private ready = false;
  private busy = false;
  /** 正在拉取 / 推送 / fetch 的项目 */
  private readonly busyRoots = new Set<string>();
  private pending: CommitToWebview[] = [];
  private testWaiter: ((report: unknown) => void) | undefined;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly model: ChangesModel,
    private readonly repos: RepoManager,
    private readonly log: vscode.OutputChannel,
    /** 打开 Git Log 面板并切到这个仓库 */
    private readonly showInLog: (root: string) => Promise<void>,
    private readonly updater: Updater,
    private readonly conflicts: ConflictsController,
    private readonly syncs: SyncController,
  ) {
    this.disposables.push(
      model.onDidChange(() => this.pushSnapshot()),
      updater.onDidChange((info) => this.post({ type: "update", info })),
      syncs.onDidChange(() => this.pushSnapshot()),
      syncs.onProgress((p) => this.post({ type: "syncProgress", root: p.root, pct: p.pct })),
      // 差异标签开了 / 关了：告诉界面，开着时单击别的文件就直接切换差异
      vscode.window.tabGroups.onDidChangeTabs(() => this.updateDiffOpen()),
    );
  }

  get isVisible(): boolean {
    return !!this.view?.visible;
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    this.ready = false;
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, "dist"), vscode.Uri.joinPath(this.extensionUri, "media")],
    };
    view.webview.html = this.html(view.webview);
    view.webview.onDidReceiveMessage((m: CommitToHost) => void this.onMessage(m), undefined, this.disposables);
    // 不可见时不跑 git status；可见了马上刷新一次
    this.model.setActive(view.visible);
    view.onDidChangeVisibility(() => this.model.setActive(view.visible), undefined, this.disposables);
    view.onDidDispose(() => {
      if (this.view !== view) return;
      this.view = undefined;
      this.ready = false;
      this.model.setActive(false);
    });
  }

  focus(): void {
    this.post({ type: "focus" });
  }

  /** 聚焦某个项目并把光标放进提交信息框（Conflicts 页的 Go to Commit） */
  focusRepo(root: string): void {
    this.post({ type: "focusRepo", root });
  }

  /** e2e 测试用：让界面执行一个动作并回报状态。 */
  testCommand(action: string, arg?: unknown, timeoutMs = 10000): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Commit view did not respond to test action ${action}`)), timeoutMs);
      this.testWaiter = (r) => {
        clearTimeout(timer);
        resolve(r);
      };
      this.post({ type: "test", action, arg });
    });
  }

  private post(m: CommitToWebview): void {
    if (this.view && this.ready) void this.view.webview.postMessage(m);
    else this.pending.push(m);
  }

  private snapshot(): CommitSnapshot {
    return {
      busy: this.busy,
      syncBase: this.syncs.base,
      syncExclude: this.syncs.excludeList,
      syncHosts: this.syncs.hosts.map((login) => ({ login, saved: this.syncs.hasPassword(login) })),
      repos: this.model.list().map((r) => ({
        root: r.root,
        label: r.label,
        branch: r.branch,
        upstream: r.upstream,
        ahead: r.ahead,
        behind: r.behind,
        unpublished: r.unpublished || undefined,
        busy: this.busyRoots.has(r.root),
        error: r.error,
        changes: r.changes.map((c) => ({ ...c, checked: this.model.isChecked(r.root, c), locked: this.model.isLocked(r.root, c) || undefined })),
        op: r.op,
        conflicts: r.conflicts,
        sync: this.syncs.view(r.root),
      })),
    };
  }

  private lastDiffOpen: boolean | undefined;

  private updateDiffOpen(force = false): void {
    const open = workingDiffOpen();
    if (!force && open === this.lastDiffOpen) return;
    this.lastDiffOpen = open;
    this.post({ type: "diffOpen", open });
  }

  private pushSnapshot(): void {
    if (this.view) {
      const { total } = this.model.counts();
      this.view.badge = total ? { value: total, tooltip: `${total} uncommitted change${total === 1 ? "" : "s"}` } : undefined;
    }
    this.post({ type: "snapshot", snapshot: this.snapshot() });
  }

  // ------------------------------------------------------------ 消息

  private async onMessage(m: CommitToHost): Promise<void> {
    switch (m.type) {
      case "ready": {
        this.ready = true;
        const queued = this.pending;
        this.pending = [];
        this.pushSnapshot();
        this.updateDiffOpen(true);
        this.post({ type: "update", info: this.updater.available });
        for (const q of queued) if (q.type !== "snapshot") this.post(q);
        break;
      }
      case "refresh":
        await this.model.refresh();
        break;
      case "setChecked": {
        const by = new Map<string, WorkingChange[]>();
        for (const it of m.items) {
          const c = this.find(it);
          if (c) by.set(it.root, [...(by.get(it.root) ?? []), c]);
        }
        for (const [root, cs] of by) this.model.setChecked(root, cs, m.on);
        break;
      }
      case "openDiff": {
        const c = this.find(m.item);
        if (c) await openWorkingDiff(m.item.root, c);
        this.updateDiffOpen();
        break;
      }
      case "openFile": {
        const file = path.join(m.item.root, m.item.path);
        if (!fs.existsSync(file)) {
          void vscode.window.showWarningMessage(`${m.item.path} has been deleted`);
          break;
        }
        await vscode.commands.executeCommand("vscode.open", vscode.Uri.file(file));
        break;
      }
      case "fileHistory":
        await vscode.commands.executeCommand("gitLogView.showFileHistory", vscode.Uri.file(path.join(m.item.root, m.item.path)));
        break;
      case "rollback":
        await this.rollback(m.items);
        break;
      case "amendToggled": {
        // 勾上「修订」且信息框是空的：填入上次提交的信息（IDEA 的做法）
        if (!m.on || m.message.trim()) return;
        const root = this.amendRoot(m.roots);
        if (root) this.post({ type: "setMessage", message: await lastCommitMessage(root) });
        break;
      }
      case "installUpdate":
        // 和 claude-chat 点横幅一样：重新查一次，有新版本弹确认框 -> 下载安装
        await this.updater.check(false);
        break;
      case "openLog":
        await vscode.commands.executeCommand("gitLogView.open");
        break;
      case "commit":
        await this.commit(m.message, m.amend, m.push, m.roots);
        break;
      case "repoAction":
        await this.repoAction(m.root, m.action);
        break;
      case "allAction":
        await (m.action === "update" ? this.updateAll() : this.fetchAllRepos());
        break;
      case "listBranches": {
        try {
          const [{ local, remote }, head] = await Promise.all([listBranches(m.root), getHead(m.root)]);
          this.post({ type: "branches", root: m.root, current: head.branch, local, remote });
        } catch (e) {
          reportGitError(this.log, "Cannot list branches", e);
        }
        break;
      }
      case "checkout": {
        const name = m.remote ? m.branch.slice(m.branch.indexOf("/") + 1) : m.branch;
        await this.withBusy(m.root, () =>
          runGitTask(this.log, {
            title: `Checkout ${m.branch}`,
            root: m.root,
            fn: async () => void (m.remote ? await checkoutRemoteBranch(m.root, m.branch) : await checkoutBranch(m.root, m.branch)),
            done: m.remote ? `Checked out ${name} (tracking ${m.branch})` : `Checked out ${m.branch}`,
          }),
        );
        break;
      }
      case "opAction":
        if (m.action === "resolve") await this.conflicts.openConflicts(m.root);
        else if (m.action === "abort") await this.conflicts.abort(m.root);
        else await this.conflicts.skip(m.root);
        break;
      case "conflictAction":
        if (m.action === "ours" || m.action === "theirs") await this.conflicts.accept(m.root, m.paths, m.action);
        else if (m.action === "merge" || m.action === "open") {
          if (m.paths[0]) await this.conflicts.openMerge(m.root, m.paths[0], m.action === "open");
        } else await this.conflicts.reopen(m.root, m.paths);
        break;
      case "syncAction": {
        const label = this.label(m.root);
        switch (m.action) {
          case "sync":
            await this.syncs.sync(m.root);
            break;
          case "overwrite":
            await this.syncs.sync(m.root, { overwrite: true });
            break;
          case "cancel":
            this.syncs.cancel(m.root);
            break;
          case "enable":
            await this.syncs.enable(m.root, label);
            break;
          case "path":
            await this.syncs.editPath(m.root, label);
            break;
          case "workspace":
            await this.syncs.editWorkspace((root) => this.label(root), m.root);
            break;
          case "remove":
            await this.syncs.remove(m.root);
            break;
          case "push":
            await this.syncs.pushCommits(m.root);
            break;
          case "copyPull":
            await this.syncs.copyPull(m.root);
            break;
          case "password":
            await this.syncs.editPassword(m.root);
            break;
        }
        break;
      }
      case "syncAll":
        // 还没配工作区地址、也没有项目配过：sync 按钮就是配置入口
        if (!this.syncs.configuredRoots.length) await this.syncs.editWorkspace((root) => this.label(root));
        else await this.syncs.syncAll((root) => this.label(root));
        break;
      case "syncSettings":
        if (m.action === "address") await this.syncs.editWorkspace((root) => this.label(root));
        else if (m.action === "clear") await this.syncs.clearWorkspace();
        else if (m.action === "password") await this.syncs.editPassword();
        else await vscode.commands.executeCommand("workbench.action.openSettings", "gitLogView.sync.exclude");
        break;
      case "testReport":
        this.testWaiter?.(m.report);
        this.testWaiter = undefined;
        break;
    }
  }

  private find(ref: FileRef): WorkingChange | undefined {
    return this.model.repo(ref.root)?.changes.find((c) => c.path === ref.path);
  }

  private label(root: string): string {
    return this.repos.list().find((r) => r.root === root)?.label ?? path.basename(root);
  }

  /** 修订哪个项目：聚焦的项目里勾选了文件的那个；没勾文件时聚焦的只有一个就是它 */
  private amendRoot(roots?: readonly string[]): string | undefined {
    const scope = roots?.length ? roots : this.model.list().map((r) => r.root);
    const checked = [...this.model.checked(scope).keys()];
    if (checked.length === 1) return checked[0];
    if (checked.length > 1) return undefined;
    return scope.length === 1 ? scope[0] : undefined;
  }

  // ------------------------------------------------------------ 项目行上的操作

  /** 操作期间这个项目行显示转圈，结束后刷新（分支、领先 / 落后数可能变了） */
  private async withBusy<T>(root: string, fn: () => Promise<T>): Promise<T> {
    this.busyRoots.add(root);
    this.pushSnapshot();
    try {
      return await fn();
    } finally {
      this.busyRoots.delete(root);
      await this.model.refresh();
      this.pushSnapshot();
    }
  }

  private async repoAction(root: string, action: RepoAction): Promise<void> {
    const label = this.label(root);
    switch (action) {
      case "update": {
        let result: PullResult | undefined;
        const branch = (await getHead(root)).branch ?? "HEAD";
        const ok = await this.withBusy(root, () =>
          runGitTask(this.log, { title: `Update ${label}`, root, fn: async () => void (result = await pullCurrent(root)), progress: true, explain: explainUpdate(branch) }),
        );
        if (!ok || !result) return;
        if (result.status === "skipped") void vscode.window.showWarningMessage(`${label}: ${result.reason}, nothing to update`);
        else vscode.window.setStatusBarMessage(`$(check) ${label}: ${result.status === "updated" ? `${result.commits} new commit${result.commits === 1 ? "" : "s"}` : "already up to date"}`, 5000);
        return;
      }
      case "push":
        await this.push(root, false);
        return;
      case "fetch":
        await this.withBusy(root, () => runGitTask(this.log, { title: `Fetch ${label}`, root, fn: () => fetchAll(root), done: `Fetched ${label}`, progress: true }));
        return;
      case "newBranch": {
        const name = await vscode.window.showInputBox({
          title: `New Branch in ${label}`,
          prompt: "Created from the current HEAD and checked out; uncommitted changes stay in the working tree",
          validateInput: (v) => checkBranchName(root, v.trim()),
        });
        if (!name?.trim()) return;
        await this.withBusy(root, () =>
          runGitTask(this.log, { title: `Create branch ${name.trim()}`, root, fn: () => createBranch(root, name.trim(), "HEAD"), done: `Created and checked out ${name.trim()}` }),
        );
        return;
      }
      case "log":
        await this.showInLog(root);
        return;
      case "terminal":
        vscode.window.createTerminal({ name: label, cwd: root }).show();
        return;
    }
  }

  /** 工具栏「全部更新」：每个有上游的项目 pull --ff-only，最后汇总一条 */
  private async updateAll(): Promise<void> {
    const repos = this.model.list().filter((r) => !r.error);
    if (!repos.length) return;
    const updated: string[] = [];
    const failed: string[] = [];
    let upToDate = 0;
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Updating ${repos.length} project${repos.length === 1 ? "" : "s"}…` }, () =>
      Promise.all(
        repos.map((r) =>
          this.withBusy(r.root, async () => {
            try {
              this.log.appendLine(`[update all] ${r.root}`);
              const res = await pullCurrent(r.root);
              if (res.status === "updated") updated.push(`${r.label} (${res.commits})`);
              else upToDate++;
            } catch (e) {
              const msg = e instanceof Error ? e.message : String(e);
              this.log.appendLine(`[error] update ${r.root}\n${msg}`);
              failed.push(`${r.label}: ${explainUpdate(r.branch ?? "HEAD")(e) ?? msg.split("\n").find((l) => l.trim()) ?? msg}`);
            }
          }),
        ),
      ),
    );
    const summary = [updated.length ? `Updated ${updated.join(", ")}` : "", upToDate ? `${upToDate} already up to date` : ""].filter(Boolean).join(". ");
    if (failed.length) {
      void vscode.window.showErrorMessage(`${summary ? `${summary}. ` : ""}${failed.length} failed — ${failed.join("; ")}`, "Show Output").then((pick) => {
        if (pick) this.log.show(true);
      });
    } else void vscode.window.showInformationMessage(summary || "Nothing to update");
  }

  private async fetchAllRepos(): Promise<void> {
    const repos = this.model.list().filter((r) => !r.error);
    const failed: string[] = [];
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Fetching ${repos.length} project${repos.length === 1 ? "" : "s"}…` }, () =>
      Promise.all(
        repos.map((r) =>
          this.withBusy(r.root, async () => {
            try {
              await fetchAll(r.root);
            } catch (e) {
              this.log.appendLine(`[error] fetch ${r.root}\n${e instanceof Error ? e.message : String(e)}`);
              failed.push(r.label);
            }
          }),
        ),
      ),
    );
    if (failed.length) {
      void vscode.window.showErrorMessage(`Fetch failed in ${failed.join(", ")}`, "Show Output").then((pick) => {
        if (pick) this.log.show(true);
      });
    } else vscode.window.setStatusBarMessage(`$(check) Fetched ${repos.length} project${repos.length === 1 ? "" : "s"}`, 5000);
  }

  // ------------------------------------------------------------ 回滚

  /** 已跟踪的改动恢复成 HEAD；未跟踪的文件移到废纸篓；冲突的文件不处理。先弹窗确认。 */
  private async rollback(items: FileRef[]): Promise<void> {
    const work = new Map<string, WorkingChange[]>();
    const untracked: FileRef[] = [];
    let added = 0;
    for (const it of items) {
      const c = this.find(it);
      if (!c || c.status === "U") continue;
      if (c.status === "?") {
        untracked.push(it);
        continue;
      }
      work.set(it.root, [...(work.get(it.root) ?? []), c]);
      if (c.status === "A" || c.status === "R") added++;
    }
    const tracked = [...work.values()].flat().length;
    const count = tracked + untracked.length;
    if (!count) {
      void vscode.window.showInformationMessage("Nothing to roll back (conflicted files cannot be rolled back)");
      return;
    }
    const roots = new Set([...work.keys(), ...untracked.map((f) => f.root)]);
    const names = [...[...work.entries()].flatMap(([root, cs]) => cs.map((c) => ({ root, path: c.path }))), ...untracked].map((f) =>
      roots.size > 1 ? `${this.label(f.root)}: ${f.path}` : f.path,
    );
    const notes = [
      added ? "Added files become unversioned; they stay on disk." : "",
      untracked.length ? `${untracked.length} unversioned file${untracked.length === 1 ? " is" : "s are"} moved to the trash.` : "",
    ].filter(Boolean);
    const detail =
      (roots.size === 1 ? `Project: ${this.label([...roots][0])}\n\n` : "") +
      (names.length <= 8 ? names.join("\n") : `${names.slice(0, 8).join("\n")}\n…and ${names.length - 8} more`) +
      (notes.length ? `\n\n${notes.join("\n")}` : "");
    const what = untracked.length === count ? `Delete ${count} unversioned file${count === 1 ? "" : "s"}?` : `Roll back changes in ${count} file${count === 1 ? "" : "s"}${roots.size > 1 ? ` in ${roots.size} projects` : ""}? Uncommitted changes will be lost.`;
    const button = untracked.length === count ? "Delete" : "Rollback";
    const ok = await vscode.window.showWarningMessage(what, { modal: true, detail }, button);
    if (ok !== button) return;
    try {
      for (const [root, cs] of work) {
        this.log.appendLine(`[rollback] ${root}: ${cs.map((c) => c.path).join(", ")}`);
        await rollbackChanges(root, cs);
      }
      for (const f of untracked) {
        this.log.appendLine(`[rollback] delete ${f.root}/${f.path}`);
        await vscode.workspace.fs.delete(vscode.Uri.file(path.join(f.root, f.path)), { useTrash: true, recursive: true });
      }
      vscode.window.setStatusBarMessage(`$(discard) Rolled back ${count} file${count === 1 ? "" : "s"}`, 4000);
    } catch (e) {
      this.reportError("Rollback failed", e);
    } finally {
      await this.model.refresh();
    }
  }

  // ------------------------------------------------------------ 提交 / 推送

  /** e2e 测试也直接调这个 */
  async commit(message: string, amend: boolean, push: boolean, roots?: string[]): Promise<boolean> {
    if (this.busy) return false;
    const scope = roots?.length ? roots : undefined;
    const selected = this.model.checked(scope);
    if (!message.trim()) {
      void vscode.window.showWarningMessage("Enter a commit message");
      return false;
    }
    // 还有没解决的冲突：先去解决
    const inScope = this.model.list().filter((r) => !scope || scope.includes(r.root));
    const unresolved = inScope.find((r) => r.conflicts.length);
    if (unresolved) {
      void vscode.window.showWarningMessage(`${unresolved.label}: resolve ${unresolved.conflicts.length} conflict${unresolved.conflicts.length === 1 ? "" : "s"} first`);
      await this.conflicts.openConflicts(unresolved.root);
      return false;
    }
    // 变基停在这里：不是提交，而是继续变基（用这条信息）
    const rebasing = inScope.filter((r) => r.op?.kind === "rebase");
    if (rebasing.length) {
      if (inScope.length > 1) {
        void vscode.window.showWarningMessage(`${rebasing[0].label} is being rebased: select only that project to continue the rebase`);
        return false;
      }
      this.busy = true;
      this.pushSnapshot();
      let ok = false;
      try {
        ok = await this.conflicts.continueRebase(rebasing[0].root, message);
      } finally {
        this.busy = false;
        await this.model.refresh();
        this.pushSnapshot();
      }
      if (ok) this.post({ type: "committed" });
      return ok;
    }
    if (!selected.size) {
      if (!amend) {
        void vscode.window.showWarningMessage("Select the files to commit first");
        return false;
      }
      const root = this.amendRoot(scope);
      if (!root) {
        void vscode.window.showWarningMessage("Several projects are selected: select only the project to amend, or check files in it");
        return false;
      }
      selected.set(root, []);
    }

    this.busy = true;
    this.pushSnapshot();
    const committed: string[] = [];
    try {
      for (const [root, changes] of selected) {
        this.log.appendLine(`[commit] ${root}${amend ? " (amend)" : ""}: ${changes.map((c) => c.path).join(", ") || "message only"}`);
        const hash = await commitChanges(root, { message, changes, amend });
        committed.push(root);
        this.log.appendLine(`[commit] done ${hash}`);
      }
    } catch (e) {
      this.reportError(committed.length ? "Some repositories were committed, the rest failed" : "Commit failed", e);
      return false;
    } finally {
      this.busy = false;
      await this.model.refresh();
      this.pushSnapshot();
    }
    this.post({ type: "committed" });
    const subject = message.trim().split("\n")[0];
    vscode.window.setStatusBarMessage(`$(check) Committed: ${subject}`, 5000);
    if (push) for (const root of committed) await this.push(root, amend);
    return true;
  }

  /** 推送；返回是否推上去了 */
  async push(root: string, amended: boolean): Promise<boolean> {
    const label = this.label(root);
    const target = await confirmPush(root, undefined, label);
    if (!target) return false;
    return this.withBusy(root, () =>
      runGitTask(this.log, {
        title: `Push ${label}`,
        root,
        fn: () => pushBranch(root, target),
        done: `Pushed ${target.branch}${target.upstream ? ` to ${target.upstream}` : ""}`,
        progress: true,
        explain: explainPush(amended),
      }),
    );
  }

  /** 钩子、推送的输出可能很长：通知里只放第一行，完整内容写到输出面板 */
  private reportError(title: string, e: unknown): void {
    reportGitError(this.log, title, e);
  }

  private html(webview: vscode.Webview): string {
    const nonce = Array.from({ length: 32 }, () => Math.floor(Math.random() * 36).toString(36)).join("");
    const script = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "dist", "commit.js"));
    const style = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "media", "commit.css"));
    const menu = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "media", "menu.css"));
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link href="${menu}" rel="stylesheet">
<link href="${style}" rel="stylesheet">
<title>Commit</title>
</head>
<body>
<div id="app"></div>
<script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
  }
}
