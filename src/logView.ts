// Git Log 视图（默认在左侧活动栏，可拖到底部面板）：负责和 webview 通信、调 git、打开 diff。

import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import {
  checkBranchName,
  checkoutBranch,
  checkoutDetached,
  checkoutRemoteBranch,
  createBranch,
  deleteBranch,
  deleteRemoteBranch,
  deleteTag,
  fetchAll,
  getCommitDetails,
  getHead,
  getLogPage,
  getMultiDetails,
  getRefs,
  getUserName,
  GitError,
  mergeIntoCurrent,
  pushBranch,
  pushTarget,
  renameBranch,
  updateBranch,
} from "./git";
import { RepoManager } from "./repos";
import { historyDiffOpen, revUri } from "./revisionFs";
import { BRANCH_HEAD, type BranchAction, type LogQuery, type Ref, type RepoState, type ToHost, type ToWebview } from "./shared/protocol";

const PAGE_SIZE = 400;

export class LogViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  static readonly viewId = "gitLogView.log";

  private view: vscode.WebviewView | undefined;
  private webviewReady = false;
  /** webview 还没就绪时先攒着的消息（比如「显示文件历史」触发时面板还没打开） */
  private pending: ToWebview[] = [];
  private root: string | null = null;
  private state: RepoState | null = null;
  private signature = "";
  private readonly disposables: vscode.Disposable[] = [];
  private testWaiter: ((report: unknown) => void) | undefined;
  /** e2e 诊断用：webview 的创建 / 就绪 / 销毁记录 */
  private readonly viewEvents: string[] = [];

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly repos: RepoManager,
    /** 分支操作的完整输出（钩子、推送信息）写到这里 */
    private readonly log: vscode.OutputChannel,
  ) {
    this.disposables.push(
      repos.onDidChangeRepos(() => void this.onReposChanged()),
      repos.onDidChangeState((root) => {
        if (root === this.root) void this.pushState("changed");
      }),
      // 差异标签开了 / 关了：告诉界面，开着时单击别的文件就直接切换差异
      vscode.window.tabGroups.onDidChangeTabs(() => this.updateDiffOpen()),
    );
  }

  private lastDiffOpen: boolean | undefined;

  private updateDiffOpen(force = false): void {
    const open = historyDiffOpen();
    if (!force && open === this.lastDiffOpen) return;
    this.lastDiffOpen = open;
    this.post({ type: "diffOpen", open });
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.viewEvents.push("resolve");
    this.view = view;
    this.webviewReady = false;
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, "dist"), vscode.Uri.joinPath(this.extensionUri, "media")],
    };
    view.webview.html = this.html(view.webview);
    view.webview.onDidReceiveMessage((m: ToHost) => void this.onMessage(m), undefined, this.disposables);
    view.onDidDispose(() => {
      this.viewEvents.push(this.view === view ? "dispose" : "dispose-old");
      // 视图被拖到别的位置时会新建一个 webview，旧的可能在新的之后才销毁，别把新的清掉
      if (this.view !== view) return;
      this.view = undefined;
      this.webviewReady = false;
    });
  }

  // ------------------------------------------------------------ 对外命令

  /** 当前显示的仓库（左侧提交视图修订时用） */
  currentRoot(): string | null {
    return this.root;
  }

  async refresh(): Promise<void> {
    await this.pushState("changed", true);
  }

  async showFileHistory(uri: vscode.Uri): Promise<void> {
    await this.repos.ready();
    const found = await this.repos.rootFor(uri.fsPath);
    if (!found) {
      void vscode.window.showWarningMessage(`${path.basename(uri.fsPath)} 不在 git 仓库里`);
      return;
    }
    let isFile = true;
    try {
      isFile = !fs.statSync(uri.fsPath).isDirectory();
    } catch {
      // 已删除的文件：按文件处理
    }
    await vscode.commands.executeCommand(`${LogViewProvider.viewId}.focus`);
    if (found.root !== this.root) {
      this.root = found.root;
      if (this.webviewReady) await this.pushState("switched");
    }
    const query: Partial<LogQuery> = { path: found.rel, follow: isFile && found.rel !== "" };
    // 单文件历史按 IDEA 的习惯只看当前分支
    if (isFile) query.branch = BRANCH_HEAD;
    this.post({ type: "setFilter", query });
  }

  /** e2e 测试用：webview 当前是否已创建、可见、就绪，以及历次事件。 */
  viewStatus(): { resolved: boolean; visible: boolean; ready: boolean; pending: number; events: string[] } {
    return {
      resolved: !!this.view,
      visible: !!this.view?.visible,
      ready: this.webviewReady,
      pending: this.pending.length,
      events: [...this.viewEvents],
    };
  }

  /** e2e 测试用：让 webview 执行一个动作并回报界面状态。 */
  testCommand(action: string, arg?: unknown, timeoutMs = 10000): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`webview 没有响应测试动作 ${action}`)), timeoutMs);
      this.testWaiter = (r) => {
        clearTimeout(timer);
        resolve(r);
      };
      this.post({ type: "test", action, arg });
    });
  }

  // ------------------------------------------------------------ 内部

  private post(msg: ToWebview): void {
    if (this.view && this.webviewReady) void this.view.webview.postMessage(msg);
    else this.pending.push(msg);
  }

  private async onReposChanged(): Promise<void> {
    if (!this.webviewReady) return;
    const roots = this.repos.list().map((r) => r.root);
    if (!this.root || !roots.includes(this.root)) {
      this.root = roots[0] ?? null;
      await this.pushState("switched");
    } else {
      await this.pushState("changed");
    }
  }

  private pickDefaultRoot(): string | null {
    const roots = this.repos.list().map((r) => r.root);
    if (this.root && roots.includes(this.root)) return this.root;
    const active = vscode.window.activeTextEditor?.document.uri;
    if (active?.scheme === "file") {
      const hit = roots
        .filter((r) => active.fsPath === r || active.fsPath.startsWith(r + path.sep))
        .sort((a, b) => b.length - a.length)[0];
      if (hit) return hit;
    }
    return roots[0] ?? null;
  }

  private async computeState(root: string): Promise<RepoState> {
    const [refs, head, userName] = await Promise.all([getRefs(root), getHead(root), getUserName(root)]);
    return { root, repos: this.repos.list(), refs, headHash: head.hash, headBranch: head.branch, userName };
  }

  /**
   * 把仓库状态发给 webview。reason=changed 时只有 HEAD / 引用 / 仓库列表真的变了才发
   * （Git 扩展在编辑文件时也会通知，不能每次都重载列表）；force 用于手动刷新。
   */
  private async pushState(reason: "init" | "changed" | "switched", force = false): Promise<void> {
    const root = this.root;
    if (!root) {
      this.state = null;
      this.signature = "";
      this.post({ type: "repoState", state: null, reason });
      return;
    }
    let state: RepoState;
    try {
      state = await this.computeState(root);
    } catch (e) {
      void vscode.window.showErrorMessage(`读取仓库失败：${(e as Error).message}`);
      return;
    }
    if (root !== this.root) return; // 期间又切了仓库
    const sig = JSON.stringify([state.headHash, state.headBranch, state.refs, state.repos]);
    if (reason === "changed" && !force && sig === this.signature) return;
    this.state = state;
    this.signature = sig;
    this.post({ type: "repoState", state, reason });
  }

  private async onMessage(m: ToHost): Promise<void> {
    switch (m.type) {
      case "ready": {
        this.viewEvents.push("ready");
        await this.repos.ready();
        this.root = this.pickDefaultRoot();
        this.webviewReady = true;
        this.updateDiffOpen(true);
        const queued = this.pending;
        this.pending = [];
        await this.pushState("init");
        for (const q of queued) if (q.type !== "repoState") this.post(q);
        break;
      }
      case "selectRepo":
        this.root = m.root;
        await this.pushState("switched");
        break;
      case "refresh":
        await this.refresh();
        break;
      case "loadLog": {
        const root = this.root;
        if (!root) return;
        try {
          const page = await getLogPage(root, m.query, this.state?.headHash ?? null, m.skip, PAGE_SIZE);
          this.post({ type: "logPage", reqId: m.reqId, skip: m.skip, page });
        } catch (e) {
          this.post({ type: "logPage", reqId: m.reqId, skip: m.skip, error: (e as Error).message });
        }
        break;
      }
      case "loadDetails": {
        const root = this.root;
        if (!root) return;
        try {
          const details = await getCommitDetails(root, m.hash, m.parentIndex);
          this.post({ type: "details", reqId: m.reqId, details });
        } catch (e) {
          this.post({ type: "details", reqId: m.reqId, error: (e as Error).message });
        }
        break;
      }
      case "loadMulti": {
        const root = this.root;
        if (!root) return;
        try {
          const files = await getMultiDetails(root, m.commits);
          this.post({ type: "multi", reqId: m.reqId, files });
        } catch (e) {
          this.post({ type: "multi", reqId: m.reqId, error: (e as Error).message });
        }
        break;
      }
      case "openDiff": {
        const root = this.root;
        if (!root) return;
        const { change, hash, parent } = m;
        const left = parent && change.status !== "A" ? revUri(root, change.oldPath ?? change.path, parent) : revUri(root, change.path, "");
        const right = change.status === "D" ? revUri(root, change.path, "") : revUri(root, change.path, hash);
        const name = path.posix.basename(change.path);
        const title = `${name} (${parent ? parent.slice(0, 8) : "空"} ↔ ${hash.slice(0, 8)})`;
        await vscode.commands.executeCommand("vscode.diff", left, right, title, { preview: true });
        this.updateDiffOpen();
        break;
      }
      case "openWorkingFile": {
        if (!this.root) return;
        const file = path.join(this.root, m.path);
        if (!fs.existsSync(file)) {
          void vscode.window.showWarningMessage(`工作区里已经没有 ${m.path}`);
          return;
        }
        await vscode.window.showTextDocument(vscode.Uri.file(file), { preview: true });
        break;
      }
      case "branchAction":
        await this.branchAction(m.action, m.ref);
        break;
      case "copy":
        await vscode.env.clipboard.writeText(m.text);
        vscode.window.setStatusBarMessage(`已复制 ${m.text.length > 40 ? m.text.slice(0, 40) + "…" : m.text}`, 2000);
        break;
      case "testReport":
        this.testWaiter?.(m.report);
        this.testWaiter = undefined;
        break;
    }
  }

  // ------------------------------------------------------------ 分支操作（分支树右键菜单）

  private async branchAction(action: BranchAction, full: string): Promise<void> {
    const root = this.root;
    if (!root) return;
    if (action === "fetch") {
      await this.runGit("获取所有远程", root, () => fetchAll(root), "已获取所有远程的更新");
      return;
    }
    const ref = this.state?.refs.find((r) => r.full === full);
    if (!ref) return;
    const current = this.state?.headBranch ?? null;
    const name = ref.name;
    switch (action) {
      case "copy":
        await vscode.env.clipboard.writeText(name);
        vscode.window.setStatusBarMessage(`已复制 ${name}`, 2000);
        return;
      case "checkout":
        if (ref.type === "head") await this.runGit(`签出 ${name}`, root, () => checkoutBranch(root, name), `已签出 ${name}`);
        else if (ref.type === "remote") await this.runGit(`签出 ${name}`, root, async () => void (await checkoutRemoteBranch(root, name)), `已签出 ${name.slice(name.indexOf("/") + 1)}（跟踪 ${name}）`);
        else await this.runGit(`签出 ${name}`, root, () => checkoutDetached(root, name), `已签出标签 ${name}（游离 HEAD）`);
        return;
      case "newBranch": {
        const suggestion = ref.type === "remote" ? name.slice(name.indexOf("/") + 1) : "";
        const newName = await vscode.window.showInputBox({
          title: `从 ${name} 新建分支`,
          prompt: "新分支会立即签出",
          value: suggestion,
          validateInput: (v) => checkBranchName(root, v.trim()),
        });
        if (!newName?.trim()) return;
        await this.runGit(`新建分支 ${newName.trim()}`, root, () => createBranch(root, newName.trim(), ref.full), `已新建并签出 ${newName.trim()}`);
        return;
      }
      case "rename": {
        const newName = await vscode.window.showInputBox({
          title: `重命名分支 ${name}`,
          value: name,
          validateInput: (v) => (v.trim() === name ? null : checkBranchName(root, v.trim())),
        });
        if (!newName?.trim() || newName.trim() === name) return;
        await this.runGit(`重命名 ${name}`, root, () => renameBranch(root, name, newName.trim()), `已重命名为 ${newName.trim()}`);
        return;
      }
      case "merge": {
        if (!current) {
          void vscode.window.showWarningMessage("当前不在任何分支上（游离 HEAD），不能合并");
          return;
        }
        let result = "ok" as "ok" | "conflict"; // 在回调里赋值，不让 TS 收窄成 "ok"
        const ok = await this.runGit(`合并 ${name} 到 ${current}`, root, async () => void (result = await mergeIntoCurrent(root, ref.full)));
        if (!ok) return;
        if (result === "conflict") {
          void vscode.window.showWarningMessage(`合并 ${name} 有冲突：在左侧「提交」视图里解决冲突、勾选文件后提交（放弃合并：git merge --abort）`);
        } else vscode.window.setStatusBarMessage(`$(check) 已把 ${name} 合并到 ${current}`, 5000);
        return;
      }
      case "update":
        await this.runGit(`更新 ${name}`, root, () => updateBranch(root, name), `已更新 ${name}`, true, (e) =>
          e instanceof GitError && /fast-forward|non-fast-forward|diverg|Not possible/i.test(e.stderr)
            ? `${name} 和上游已经分叉，不能直接快进；请签出后合并或变基`
            : undefined,
        );
        return;
      case "push": {
        const target = await pushTarget(root, name);
        if (!target?.remote) {
          void vscode.window.showWarningMessage("没有配置远程仓库，不能推送");
          return;
        }
        // 推送是发到别人也能看到的地方，先确认目标
        const question = target.upstream
          ? `推送 ${target.ahead ?? 0} 个提交到 ${target.upstream}？`
          : `分支 ${name} 还没有上游分支。推送到 ${target.remote}/${name} 并设为上游？`;
        if ((await vscode.window.showInformationMessage(question, { modal: true }, "推送")) !== "推送") return;
        await this.runGit(`推送 ${name}`, root, () => pushBranch(root, target), `已推送 ${name}`, true, (e) =>
          e instanceof GitError && /rejected|non-fast-forward|fetch first/i.test(e.stderr) ? "远程有你本地没有的提交，请先更新再推送" : undefined,
        );
        return;
      }
      case "delete":
        await this.deleteRef(root, ref, current);
        return;
    }
  }

  private async deleteRef(root: string, ref: Ref, current: string | null): Promise<void> {
    const name = ref.name;
    if (ref.type === "head") {
      if (name === current) {
        void vscode.window.showWarningMessage("不能删除当前分支，请先签出别的分支");
        return;
      }
      if ((await vscode.window.showWarningMessage(`删除本地分支 ${name}？`, { modal: true }, "删除")) !== "删除") return;
      let result = "ok" as "ok" | "unmerged";
      if (!(await this.runGit(`删除 ${name}`, root, async () => void (result = await deleteBranch(root, name, false))))) return;
      if (result === "unmerged") {
        const force = await vscode.window.showWarningMessage(
          `分支 ${name} 还有没合并到其他分支的提交，强制删除后这些提交可能找不回来。仍然删除？`,
          { modal: true },
          "强制删除",
        );
        if (force !== "强制删除") return;
        if (!(await this.runGit(`删除 ${name}`, root, async () => void (await deleteBranch(root, name, true))))) return;
      }
      vscode.window.setStatusBarMessage(`$(trash) 已删除 ${name}`, 4000);
    } else if (ref.type === "remote") {
      const ok = await vscode.window.showWarningMessage(
        `删除远程分支 ${name}？`,
        { modal: true, detail: "会从远程仓库上删掉，其他人也看不到这个分支了。" },
        "删除远程分支",
      );
      if (ok !== "删除远程分支") return;
      await this.runGit(`删除远程分支 ${name}`, root, () => deleteRemoteBranch(root, name), `已删除远程分支 ${name}`, true);
    } else {
      if ((await vscode.window.showWarningMessage(`删除本地标签 ${name}？`, { modal: true, detail: "只删本地，远程上的标签不受影响。" }, "删除")) !== "删除") return;
      await this.runGit(`删除标签 ${name}`, root, () => deleteTag(root, name), `已删除标签 ${name}`);
    }
  }

  /**
   * 执行一个 git 操作：网络操作显示进度；出错时通知里只放第一行（或更好懂的提示），完整输出写到「输出」面板。
   * 不管成败都刷新一次（分支、HEAD 可能已经变了）。返回是否成功。
   */
  private async runGit(
    title: string,
    root: string,
    fn: () => Promise<void>,
    done?: string,
    progress = false,
    explain?: (e: unknown) => string | undefined,
  ): Promise<boolean> {
    this.log.appendLine(`[${title}] ${root}`);
    try {
      if (progress) await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `正在${title}…` }, fn);
      else await fn();
      if (done) vscode.window.setStatusBarMessage(`$(check) ${done}`, 5000);
      return true;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.log.appendLine(`[错误] ${title}\n${msg}`);
      const first = explain?.(e) ?? msg.split("\n").find((l) => l.trim()) ?? msg;
      void vscode.window.showErrorMessage(`${title}失败：${first}`, "查看输出").then((pick) => {
        if (pick) this.log.show(true);
      });
      return false;
    } finally {
      await this.pushState("changed", true);
    }
  }

  private html(webview: vscode.Webview): string {
    const nonce = Array.from({ length: 32 }, () => Math.floor(Math.random() * 36).toString(36)).join("");
    const script = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "dist", "webview.js"));
    const style = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "media", "main.css"));
    const menu = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "media", "menu.css"));
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; img-src ${webview.cspSource} data:; font-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link href="${menu}" rel="stylesheet">
<link href="${style}" rel="stylesheet">
<title>Git Log</title>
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
