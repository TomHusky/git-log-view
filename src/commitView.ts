// 左侧「提交」视图（参考 IDEA 的 Commit 工具窗口）：一个自绘的 webview，上面是未提交的改动列表（勾选要提交的文件），
// 下面是提交信息框和提交 / 提交并推送按钮。这里是宿主端：把改动快照发给界面，处理勾选、看差异、回滚、提交、推送。
// 多个仓库都有勾选时，每个仓库用同一条信息各提交一次（和 IDEA 一样）。

import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { openWorkingDiff, workingDiffOpen, type ChangesModel } from "./changes";
import { commitChanges, GitError, lastCommitMessage, pushBranch, pushTarget, rollbackChanges } from "./git";
import type { RepoManager } from "./repos";
import type { Updater } from "./updater";
import type { CommitSnapshot, CommitToHost, CommitToWebview, FileRef, WorkingChange } from "./shared/protocol";

export class CommitViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  static readonly viewId = "gitLogView.commit";

  private view: vscode.WebviewView | undefined;
  private ready = false;
  private busy = false;
  private pending: CommitToWebview[] = [];
  private testWaiter: ((report: unknown) => void) | undefined;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly model: ChangesModel,
    private readonly repos: RepoManager,
    private readonly log: vscode.OutputChannel,
    /** Git Log 里当前显示的仓库 */
    private readonly currentRoot: () => string | null,
    private readonly updater: Updater,
  ) {
    this.disposables.push(
      model.onDidChange(() => this.pushSnapshot()),
      updater.onDidChange((info) => this.post({ type: "update", info })),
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
      repos: this.model.list().map((r) => ({
        root: r.root,
        label: r.label,
        branch: r.branch,
        error: r.error,
        changes: r.changes.map((c) => ({ ...c, checked: this.model.isChecked(r.root, c) })),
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
        const root = this.amendRoot();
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
        await this.commit(m.message, m.amend, m.push);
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

  /** 修订哪个仓库：勾选了文件的那个；没勾文件时只有一个仓库就是它，否则用 Git Log 里正在看的仓库 */
  private amendRoot(): string | undefined {
    const checked = [...this.model.checked().keys()];
    if (checked.length === 1) return checked[0];
    if (checked.length > 1) return undefined;
    const all = this.model.list();
    if (all.length === 1) return all[0].root;
    const cur = this.currentRoot();
    return cur && all.some((r) => r.root === cur) ? cur : undefined;
  }

  // ------------------------------------------------------------ 回滚

  /** 未跟踪和冲突的文件不处理；先弹窗确认。 */
  private async rollback(items: FileRef[]): Promise<void> {
    const work = new Map<string, WorkingChange[]>();
    let count = 0;
    let added = 0;
    for (const it of items) {
      const c = this.find(it);
      if (!c || c.status === "?" || c.status === "U") continue;
      work.set(it.root, [...(work.get(it.root) ?? []), c]);
      count++;
      if (c.status === "A" || c.status === "R") added++;
    }
    if (!count) {
      void vscode.window.showInformationMessage("Nothing to roll back (unversioned and conflicted files cannot be rolled back)");
      return;
    }
    const names = [...work.values()].flat().map((c) => c.path);
    const detail =
      (names.length <= 8 ? names.join("\n") : `${names.slice(0, 8).join("\n")}\n…and ${names.length - 8} more`) +
      (added ? "\n\nAdded files become unversioned; the files stay on disk." : "");
    const ok = await vscode.window.showWarningMessage(`Roll back changes in ${count} file${count === 1 ? "" : "s"}? Uncommitted changes will be lost.`, { modal: true, detail }, "Rollback");
    if (ok !== "Rollback") return;
    try {
      for (const [root, cs] of work) {
        this.log.appendLine(`[rollback] ${root}: ${cs.map((c) => c.path).join(", ")}`);
        await rollbackChanges(root, cs);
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
  async commit(message: string, amend: boolean, push: boolean): Promise<boolean> {
    if (this.busy) return false;
    const selected = this.model.checked();
    if (!message.trim()) {
      void vscode.window.showWarningMessage("Enter a commit message");
      return false;
    }
    if (!selected.size) {
      if (!amend) {
        void vscode.window.showWarningMessage("Select the files to commit first");
        return false;
      }
      const root = this.amendRoot();
      if (!root) {
        void vscode.window.showWarningMessage("Multiple repositories: switch Git Log to the repository to amend, or select files in it");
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

  private async push(root: string, amended: boolean): Promise<void> {
    const label = this.repos.list().find((r) => r.root === root)?.label ?? root;
    const target = await pushTarget(root);
    if (!target) {
      void vscode.window.showWarningMessage(`${label}: HEAD is detached, nothing to push`);
      return;
    }
    if (!target.remote) {
      void vscode.window.showWarningMessage(`${label}: no remote configured, cannot push`);
      return;
    }
    // 推送是发到别人也能看到的地方，先确认目标（IDEA 也会弹推送对话框）
    const question = target.upstream
      ? `Push ${target.ahead ?? 0} commit${target.ahead === 1 ? "" : "s"} to ${target.upstream}?`
      : `Branch ${target.branch} has no upstream. Push to ${target.remote}/${target.branch} and set it as upstream?`;
    const ok = await vscode.window.showInformationMessage(question, { modal: true, detail: `Repository: ${label}` }, "Push");
    if (ok !== "Push") return;
    this.busy = true;
    this.pushSnapshot();
    try {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Pushing ${target.branch}…` },
        () => pushBranch(root, target),
      );
      this.log.appendLine(`[push] ${root} ${target.branch} done`);
      vscode.window.setStatusBarMessage(`$(cloud-upload) Pushed ${target.branch}`, 5000);
    } catch (e) {
      const rejected = e instanceof GitError && /rejected|non-fast-forward|fetch first/i.test(e.stderr);
      const hint = rejected
        ? amended
          ? "the amended commit was already pushed; force-push it (git push --force-with-lease in a terminal)"
          : "the remote has commits you don't have; update (git pull) first"
        : "";
      this.reportError(`Push failed${hint ? `: ${hint}` : ""}`, e);
    } finally {
      this.busy = false;
      await this.model.refresh();
      this.pushSnapshot();
    }
  }

  /** 钩子、推送的输出可能很长：通知里只放第一行，完整内容写到输出面板 */
  private reportError(title: string, e: unknown): void {
    const msg = e instanceof Error ? e.message : String(e);
    this.log.appendLine(`[error] ${title}\n${msg}`);
    const first = msg.split("\n").find((l) => l.trim()) ?? msg;
    void vscode.window.showErrorMessage(`${title}: ${first}`, "Show Output").then((pick) => {
      if (pick) this.log.show(true);
    });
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
