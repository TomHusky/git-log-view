// Git Log 视图（默认在左侧活动栏，可拖到底部面板）：负责和 webview 通信、调 git、打开 diff。

import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { getCommitDetails, getHead, getLogPage, getMultiDetails, getRefs, getUserName } from "./git";
import { RepoManager } from "./repos";
import { historyDiffOpen, revUri } from "./revisionFs";
import { BRANCH_HEAD, type LogQuery, type RepoState, type ToHost, type ToWebview } from "./shared/protocol";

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
