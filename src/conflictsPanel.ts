// 冲突处理的宿主端（对应 IDEA 合并出冲突时弹出的 Conflicts 对话框）：
//   - Conflicts 标签页：列出冲突文件，整文件取一边 / 打开三栏合并编辑器 / 放弃；全部解决后引导去提交；
//   - 三栏合并编辑器（mergeEditor.ts）每个文件一个标签页；
//   - 左侧 Commit 视图横幅、冲突文件上的按钮也走这里。
// 插件自己发起的合并出现冲突时自动打开这个标签页；终端里产生的冲突只在 Commit 视图里提示，不主动打扰。

import * as path from "node:path";
import * as vscode from "vscode";
import type { ChangesModel } from "./changes";
import { abortOperation, acceptSide, continueRebase, readMergeInput, reopenConflict, skipRebase, type ContinueResult } from "./conflicts";
import { reportGitError } from "./gitTask";
import { MergeEditorPanel } from "./mergeEditor";
import { webviewHtml } from "./webviewHtml";
import { PLAIN_TEXT, opText, segText } from "./shared/opText";
import type { ConflictRepo, ConflictsToHost, ConflictsToWebview } from "./shared/protocol";

export class ConflictsController implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;
  private ready = false;
  private pending: ConflictsToWebview[] = [];
  /** 打开时要切到的项目 */
  private focusRoot: string | undefined;
  private selectPath: string | undefined;
  private readonly merges = new Map<string, MergeEditorPanel>();
  private testWaiter: ((r: unknown) => void) | undefined;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly model: ChangesModel,
    private readonly log: vscode.OutputChannel,
    /** 聚焦左侧 Commit 视图（全部解决后点 Go to Commit） */
    private readonly focusCommit: (root: string) => Promise<void>,
  ) {
    this.disposables.push(model.onDidChange(() => this.onModelChange()));
  }

  /** 有合并 / 变基在进行或者有冲突文件的项目 */
  private conflictRepos(): ConflictRepo[] {
    return this.model
      .list()
      .filter((r) => r.op || r.conflicts.length)
      .map((r) => ({ root: r.root, label: r.label, op: r.op, files: r.conflicts }));
  }

  private label(root: string): string {
    return this.model.repo(root)?.label ?? path.basename(root);
  }

  private textFor(root: string) {
    const op = this.model.repo(root)?.op;
    return op ? opText(op) : PLAIN_TEXT;
  }

  // ------------------------------------------------------------ Conflicts 标签页

  /** 打开（或切到）Conflicts 标签页；root：先显示哪个项目，select：选中哪个文件 */
  async openConflicts(root?: string, select?: string, preserveFocus = false): Promise<void> {
    await this.model.refresh();
    this.focusRoot = root;
    this.selectPath = select;
    if (this.panel) {
      this.panel.reveal(vscode.ViewColumn.Active, preserveFocus);
      this.pushState();
      return;
    }
    const panel = vscode.window.createWebviewPanel("gitLogView.conflicts", "Conflicts", { viewColumn: vscode.ViewColumn.Active, preserveFocus }, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, "dist"), vscode.Uri.joinPath(this.extensionUri, "media")],
    });
    panel.iconPath = vscode.Uri.joinPath(this.extensionUri, "media", "conflict-tab.svg");
    this.panel = panel;
    this.ready = false;
    panel.webview.html = webviewHtml(panel.webview, this.extensionUri, "conflicts", ["conflicts.css"]);
    panel.webview.onDidReceiveMessage((m: ConflictsToHost) => void this.onMessage(m), undefined, this.disposables);
    panel.onDidDispose(() => {
      if (this.panel === panel) {
        this.panel = undefined;
        this.ready = false;
      }
    });
  }

  get conflictsOpen(): boolean {
    return !!this.panel;
  }

  private post(m: ConflictsToWebview): void {
    if (this.panel && this.ready) void this.panel.webview.postMessage(m);
    else this.pending.push(m);
  }

  private pushState(): void {
    if (!this.panel) return;
    this.post({ type: "state", repos: this.conflictRepos(), focus: this.focusRoot, select: this.selectPath });
    this.focusRoot = undefined;
    this.selectPath = undefined;
  }

  private onModelChange(): void {
    // 合并 / 变基都结束了（提交了或放弃了）：标签页没用了，关掉
    if (this.panel && !this.conflictRepos().length) {
      this.panel.dispose();
      return;
    }
    this.pushState();
  }

  private async onMessage(m: ConflictsToHost): Promise<void> {
    switch (m.type) {
      case "ready": {
        this.ready = true;
        const queued = this.pending.filter((q) => q.type !== "state");
        this.pending = [];
        this.pushState();
        for (const q of queued) this.post(q);
        break;
      }
      case "accept":
        await this.accept(m.root, m.paths, m.side);
        break;
      case "merge":
        await this.openMerge(m.root, m.path);
        break;
      case "abort":
        await this.abort(m.root);
        break;
      case "goCommit":
        await this.focusCommit(m.root);
        break;
      case "close":
        this.panel?.dispose();
        break;
      case "testReport":
        this.testWaiter?.(m.report);
        this.testWaiter = undefined;
        break;
    }
  }

  // ------------------------------------------------------------ 操作

  /** 整文件取一边 */
  async accept(root: string, paths: string[], side: "ours" | "theirs"): Promise<void> {
    const t = this.textFor(root);
    const which = side === "ours" ? t.acceptYours : t.acceptTheirs;
    this.log.appendLine(`[conflicts] ${which}: ${root} ${paths.join(", ")}`);
    try {
      await acceptSide(root, paths, side);
      for (const p of paths) this.merges.get(key(root, p))?.close();
      vscode.window.setStatusBarMessage(`$(check) ${paths.length === 1 ? path.posix.basename(paths[0]) : `${paths.length} files`} resolved (${which.replace(/^Accept /, "")})`, 5000);
    } catch (e) {
      reportGitError(this.log, `${which} failed`, e);
    } finally {
      await this.model.refresh();
    }
  }

  async reopen(root: string, paths: string[]): Promise<void> {
    try {
      await reopenConflict(root, paths);
      vscode.window.setStatusBarMessage(`$(warning) ${paths.length === 1 ? path.posix.basename(paths[0]) : `${paths.length} files`} conflicted again`, 5000);
    } catch (e) {
      reportGitError(this.log, "Reopen conflict failed", e);
    } finally {
      await this.model.refresh();
    }
  }

  /** 打开三栏合并编辑器（已经开着就切过去）；preserveFocus：焦点留在原地（左侧单击切换文件时） */
  async openMerge(root: string, rel: string, preserveFocus = false): Promise<void> {
    const k = key(root, rel);
    const open = this.merges.get(k);
    if (open) {
      open.reveal(preserveFocus);
      return;
    }
    let input;
    try {
      input = await readMergeInput(root, rel);
    } catch (e) {
      reportGitError(this.log, `Cannot open ${rel}`, e);
      return;
    }
    if (!input) {
      void vscode.window.showInformationMessage(`${rel} is not conflicted any more`);
      await this.model.refresh();
      return;
    }
    const t = this.textFor(root);
    // 二进制 / 一边删了：没法逐块合并，切到 Conflicts 列表选中它，在那里二选一
    if (input.binary || input.ours === null || input.theirs === null) {
      const why = input.binary ? "is a binary file" : `was deleted in ${input.ours === null ? t.yours : t.theirs}`;
      vscode.window.setStatusBarMessage(`$(warning) ${path.posix.basename(rel)} ${why}: use ${t.acceptYours} or ${t.acceptTheirs}`, 6000);
      await this.openConflicts(root, rel, preserveFocus);
      return;
    }
    const panel = new MergeEditorPanel(this.extensionUri, root, rel, input, t, this.log, preserveFocus, {
      acceptSide: (side) => this.accept(root, [rel], side),
      saved: async () => {
        await this.model.refresh();
        // 还有冲突就回到 Conflicts 列表
        if (this.model.repo(root)?.conflicts.length && this.panel) this.panel.reveal(vscode.ViewColumn.Active);
      },
      disposed: () => {
        if (this.merges.get(k) === panel) this.merges.delete(k);
      },
    });
    this.merges.set(k, panel);
  }

  /** 放弃合并 / 变基 / 拣选 / 还原（先确认） */
  async abort(root: string): Promise<void> {
    const op = this.model.repo(root)?.op;
    if (!op) return;
    const t = opText(op);
    const ok = await vscode.window.showWarningMessage(
      `${t.abort}?`,
      {
        modal: true,
        detail: `Project: ${this.label(root)}\n\nAll changes from this ${t.what}, including conflicts you have already resolved, will be discarded and ${op.branch ?? "HEAD"} goes back to where it was (git ${op.kind} --abort).`,
      },
      t.abort,
    );
    if (ok !== t.abort) return;
    try {
      await abortOperation(root, op.kind);
      this.closeMergesIn(root);
      vscode.window.setStatusBarMessage(`$(discard) ${t.abort.replace(/^Abort /, "")} aborted`, 5000);
    } catch (e) {
      reportGitError(this.log, `${t.abort} failed`, e);
    } finally {
      await this.model.refresh();
    }
  }

  /** 变基：跳过当前提交（先确认） */
  async skip(root: string): Promise<void> {
    const op = this.model.repo(root)?.op;
    if (op?.kind !== "rebase") return;
    const c = op.commit ? `${op.commit.hash} “${op.commit.subject}”` : "this commit";
    const ok = await vscode.window.showWarningMessage(
      `Skip ${op.commit?.hash ?? "this commit"}?`,
      { modal: true, detail: `Project: ${this.label(root)}\n\nThe changes of ${c} will not be in the rebased branch. Use this only if they are already contained in ${op.other}.` },
      "Skip Commit",
    );
    if (ok !== "Skip Commit") return;
    await this.afterContinue(root, () => skipRebase(root), "Skip commit");
  }

  /** 变基：解决完冲突后继续（Commit 视图的 Continue Rebase） */
  async continueRebase(root: string, message: string): Promise<boolean> {
    return this.afterContinue(root, () => continueRebase(root, message), "Continue rebase");
  }

  private async afterContinue(root: string, fn: () => Promise<ContinueResult>, title: string): Promise<boolean> {
    this.closeMergesIn(root);
    let res: ContinueResult;
    try {
      res = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `${title}…` }, fn);
    } catch (e) {
      reportGitError(this.log, `${title} failed`, e, /nothing to commit|No changes/i.test(String((e as Error).message)) ? "nothing left to commit in this step; use Skip Commit" : undefined);
      await this.model.refresh();
      return false;
    }
    await this.model.refresh();
    if (res === "conflict") {
      // 后面的提交又冲突了：和 IDEA 一样直接把冲突列表打开
      const op = this.model.repo(root)?.op;
      void vscode.window.showWarningMessage(`${op ? segText(opText(op).head) : "Rebase"}: conflicts again`);
      await this.openConflicts(root);
    } else if (res === "stopped") {
      void vscode.window.showInformationMessage("The rebase stopped; continue when you are ready");
    } else {
      vscode.window.setStatusBarMessage("$(check) Rebase finished", 5000);
    }
    return true;
  }

  private closeMergesIn(root: string): void {
    for (const [k, p] of this.merges) if (k.startsWith(`${root}\0`)) p.close();
  }

  // ------------------------------------------------------------ e2e

  conflictsTest(action: string, arg?: unknown, timeoutMs = 10000): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Conflicts panel did not respond to test action ${action}`)), timeoutMs);
      this.testWaiter = (r) => {
        clearTimeout(timer);
        resolve(r);
      };
      this.post({ type: "test", action, arg });
    });
  }

  mergeTest(root: string, rel: string, action: string, arg?: unknown): Promise<unknown> {
    const p = this.merges.get(key(root, rel));
    if (!p) return Promise.reject(new Error(`No merge editor for ${rel}`));
    return p.test(action, arg);
  }

  hasMerge(root: string, rel: string): boolean {
    return this.merges.has(key(root, rel));
  }

  dispose(): void {
    this.panel?.dispose();
    for (const p of this.merges.values()) p.close();
    for (const d of this.disposables) d.dispose();
  }
}

const key = (root: string, rel: string): string => `${root}\0${rel}`;
