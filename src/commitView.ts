// 左侧「提交」视图下半部分：提交信息框、「修订上次提交」、提交 / 提交并推送按钮。
// 提交的是改动树里勾选的文件；多个仓库都有勾选时，每个仓库用同一条信息各提交一次（和 IDEA 一样）。

import * as vscode from "vscode";
import type { ChangesModel } from "./changes";
import { commitChanges, GitError, lastCommitMessage, pushBranch, pushTarget } from "./git";
import type { RepoManager } from "./repos";
import type { CommitToHost, CommitToWebview, CommitViewState } from "./shared/protocol";

export class CommitViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  static readonly viewId = "gitLogView.commitMessage";

  private view: vscode.WebviewView | undefined;
  private ready = false;
  private busy = false;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly model: ChangesModel,
    private readonly repos: RepoManager,
    private readonly log: vscode.OutputChannel,
    /** Git Log 里当前显示的仓库 */
    private readonly currentRoot: () => string | null,
  ) {
    this.disposables.push(model.onDidChange(() => this.pushState()));
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    this.ready = false;
    view.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, "dist"), vscode.Uri.joinPath(this.extensionUri, "media")] };
    view.webview.html = this.html(view.webview);
    view.webview.onDidReceiveMessage((m: CommitToHost) => void this.onMessage(m), undefined, this.disposables);
    view.onDidDispose(() => {
      if (this.view !== view) return;
      this.view = undefined;
      this.ready = false;
    });
  }

  focus(): void {
    this.post({ type: "focus" });
  }

  private post(m: CommitToWebview): void {
    if (this.view && this.ready) void this.view.webview.postMessage(m);
  }

  private pushState(): void {
    const { checked, total } = this.model.counts();
    const state: CommitViewState = { checked, total, busy: this.busy, hasRepo: this.model.list().length > 0 };
    this.post({ type: "state", state });
  }

  private async onMessage(m: CommitToHost): Promise<void> {
    switch (m.type) {
      case "ready":
        this.ready = true;
        this.pushState();
        break;
      case "amendToggled": {
        // 勾上「修订」且信息框是空的：填入上次提交的信息（IDEA 的做法）
        if (!m.on || m.message.trim()) return;
        const root = this.amendRoot();
        if (root) this.post({ type: "setMessage", message: await lastCommitMessage(root) });
        break;
      }
      case "commit":
        await this.commit(m.message, m.amend, m.push);
        break;
    }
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

  /** e2e 测试也直接调这个 */
  async commit(message: string, amend: boolean, push: boolean): Promise<boolean> {
    if (this.busy) return false;
    const selected = this.model.checked();
    if (!message.trim()) {
      void vscode.window.showWarningMessage("请填写提交信息");
      return false;
    }
    if (!selected.size) {
      if (!amend) {
        void vscode.window.showWarningMessage("请先在上面勾选要提交的文件");
        return false;
      }
      const root = this.amendRoot();
      if (!root) {
        void vscode.window.showWarningMessage("有多个仓库，请先在 Git Log 里切到要修订的仓库，或勾选那个仓库里的文件");
        return false;
      }
      selected.set(root, []);
    }

    this.busy = true;
    this.pushState();
    const committed: string[] = [];
    try {
      for (const [root, changes] of selected) {
        this.log.appendLine(`[提交] ${root}${amend ? "（修订上次提交）" : ""}：${changes.map((c) => c.path).join(", ") || "只改信息"}`);
        const hash = await commitChanges(root, { message, changes, amend });
        committed.push(root);
        this.log.appendLine(`[提交] 完成 ${hash}`);
      }
    } catch (e) {
      this.reportError(committed.length ? `部分仓库已提交，其余失败` : "提交失败", e);
      return false;
    } finally {
      this.busy = false;
      await this.model.refresh();
      this.pushState();
    }
    this.post({ type: "committed" });
    const subject = message.trim().split("\n")[0];
    vscode.window.setStatusBarMessage(`$(check) 已提交：${subject}`, 5000);
    if (push) for (const root of committed) await this.push(root, amend);
    return true;
  }

  private async push(root: string, amended: boolean): Promise<void> {
    const label = this.repos.list().find((r) => r.root === root)?.label ?? root;
    const target = await pushTarget(root);
    if (!target) {
      void vscode.window.showWarningMessage(`${label}：当前不在任何分支上（游离 HEAD），不能推送`);
      return;
    }
    if (!target.remote) {
      void vscode.window.showWarningMessage(`${label}：没有配置远程仓库，不能推送`);
      return;
    }
    // 推送是发到别人也能看到的地方，先确认目标（IDEA 也会弹推送对话框）
    const question = target.upstream
      ? `推送 ${target.ahead ?? 0} 个提交到 ${target.upstream}？`
      : `分支 ${target.branch} 还没有上游分支。推送到 ${target.remote}/${target.branch} 并设为上游？`;
    const ok = await vscode.window.showInformationMessage(question, { modal: true, detail: `仓库：${label}` }, "推送");
    if (ok !== "推送") return;
    this.busy = true;
    this.pushState();
    try {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `正在推送 ${target.branch}…` },
        () => pushBranch(root, target),
      );
      this.log.appendLine(`[推送] ${root} ${target.branch} 完成`);
      vscode.window.setStatusBarMessage(`$(cloud-upload) 已推送 ${target.branch}`, 5000);
    } catch (e) {
      const rejected = e instanceof GitError && /rejected|non-fast-forward|fetch first/i.test(e.stderr);
      const hint = rejected
        ? amended
          ? "修订了已经推送过的提交，需要强制推送（请在终端执行 git push --force-with-lease）"
          : "远程有你本地没有的提交，请先拉取（git pull）再推送"
        : "";
      this.reportError(`推送失败${hint ? `：${hint}` : ""}`, e);
    } finally {
      this.busy = false;
      await this.model.refresh();
      this.pushState();
    }
  }

  /** 钩子、推送的输出可能很长：通知里只放第一行，完整内容写到输出面板 */
  private reportError(title: string, e: unknown): void {
    const msg = e instanceof Error ? e.message : String(e);
    this.log.appendLine(`[错误] ${title}\n${msg}`);
    const first = msg.split("\n").find((l) => l.trim()) ?? msg;
    void vscode.window.showErrorMessage(`${title}：${first}`, "查看输出").then((pick) => {
      if (pick) this.log.show(true);
    });
  }

  private html(webview: vscode.Webview): string {
    const nonce = Array.from({ length: 32 }, () => Math.floor(Math.random() * 36).toString(36)).join("");
    const script = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "dist", "commit.js"));
    const style = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "media", "commit.css"));
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link href="${style}" rel="stylesheet">
<title>提交</title>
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
