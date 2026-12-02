// 三栏合并编辑器（仿 IDEA）的宿主端：每个冲突文件一个标签页，界面在 src/webview/merge.ts。
// 打开时把共同祖先 / 你的 / 他们的三个版本发过去；Apply 时把结果写回文件并 git add；
// Accept Left / Right 整个文件取一边；Cancel 有改动时先问。

import * as path from "node:path";
import * as vscode from "vscode";
import { saveResolved, type MergeInput } from "./conflicts";
import { webviewHtml } from "./webviewHtml";
import { reportGitError } from "./gitTask";
import { splitLines } from "./shared/merge3";
import type { OpText } from "./shared/opText";
import type { MergeInit, MergeToHost, MergeToWebview } from "./shared/protocol";

export interface MergeCallbacks {
  acceptSide: (side: "ours" | "theirs") => Promise<void>;
  /** 结果已保存并 git add */
  saved: () => Promise<void>;
  disposed: () => void;
}

export class MergeEditorPanel {
  private readonly panel: vscode.WebviewPanel;
  private ready = false;
  private pending: MergeToWebview[] = [];
  private closed = false;
  private testWaiter: ((r: unknown) => void) | undefined;
  private readonly eol: "\n" | "\r\n";
  private readonly finalNewline: boolean;

  constructor(
    extensionUri: vscode.Uri,
    private readonly root: string,
    private readonly rel: string,
    private readonly input: MergeInput,
    private readonly text: OpText,
    private readonly log: vscode.OutputChannel,
    preserveFocus: boolean,
    private readonly cb: MergeCallbacks,
  ) {
    // 换行符和末尾换行照你这边的版本（没有就照他们的）
    const like = splitLines(input.ours ?? input.theirs ?? input.base ?? "");
    this.eol = like.eol;
    this.finalNewline = like.finalNewline || !(input.ours ?? input.theirs ?? input.base);
    this.panel = vscode.window.createWebviewPanel("gitLogView.merge", `${path.posix.basename(rel)} (Merge)`, { viewColumn: vscode.ViewColumn.Active, preserveFocus }, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(extensionUri, "dist"), vscode.Uri.joinPath(extensionUri, "media")],
    });
    this.panel.iconPath = vscode.Uri.joinPath(extensionUri, "media", "merge-tab.svg");
    this.panel.webview.html = webviewHtml(this.panel.webview, extensionUri, "merge", ["merge.css"], true);
    this.panel.webview.onDidReceiveMessage((m: MergeToHost) => void this.onMessage(m));
    this.panel.onDidDispose(() => {
      this.closed = true;
      this.cb.disposed();
    });
  }

  reveal(preserveFocus = false): void {
    this.panel.reveal(vscode.ViewColumn.Active, preserveFocus);
  }

  close(): void {
    if (!this.closed) this.panel.dispose();
  }

  private post(m: MergeToWebview): void {
    if (this.ready) void this.panel.webview.postMessage(m);
    else this.pending.push(m);
  }

  private init(): MergeInit {
    return {
      root: this.root,
      path: this.rel,
      base: this.input.base ?? "",
      ours: this.input.ours ?? "",
      theirs: this.input.theirs ?? "",
      yours: this.text.yours,
      yoursDetail: this.text.yoursDetail,
      theirs_: this.text.theirs,
      theirsDetail: this.text.theirsDetail,
      acceptYours: this.text.acceptYours,
      acceptTheirs: this.text.acceptTheirs,
    };
  }

  private async onMessage(m: MergeToHost): Promise<void> {
    const name = path.posix.basename(this.rel);
    switch (m.type) {
      case "ready": {
        this.ready = true;
        void this.panel.webview.postMessage({ type: "init", data: this.init() } satisfies MergeToWebview);
        const queued = this.pending;
        this.pending = [];
        for (const q of queued) this.post(q);
        break;
      }
      case "apply": {
        const { changes, conflicts } = m.unresolved;
        if (changes || conflicts) {
          const what = [conflicts ? `${conflicts} unresolved conflict${conflicts === 1 ? "" : "s"}` : "", changes ? `${changes} change${changes === 1 ? "" : "s"} not applied` : ""].filter(Boolean).join(" and ");
          const ok = await vscode.window.showWarningMessage(`${name} still has ${what}`, { modal: true, detail: "Save the result as it is and mark the file as resolved anyway?" }, "Save and Finish");
          if (ok !== "Save and Finish") return;
        }
        // 界面里的文本统一是 \n 结尾；还原成原来的换行符和末尾换行
        let out = m.text;
        if (!this.finalNewline && out.endsWith("\n")) out = out.slice(0, -1);
        if (this.eol === "\r\n") out = out.replace(/\n/g, "\r\n");
        try {
          this.log.appendLine(`[merge] save ${this.root} ${this.rel}`);
          await saveResolved(this.root, this.rel, out);
          vscode.window.setStatusBarMessage(`$(check) ${name} merged and staged`, 5000);
        } catch (e) {
          reportGitError(this.log, `Cannot save ${name}`, e);
          return;
        }
        this.close();
        await this.cb.saved();
        break;
      }
      case "acceptSide":
        this.close();
        await this.cb.acceptSide(m.side);
        break;
      case "cancel": {
        if (m.dirty) {
          const ok = await vscode.window.showWarningMessage(`Discard your changes to ${name}?`, { modal: true, detail: "The merge result is not saved and the file stays conflicted." }, "Discard");
          if (ok !== "Discard") return;
        }
        this.close();
        break;
      }
      case "testReport":
        this.testWaiter?.(m.report);
        this.testWaiter = undefined;
        break;
    }
  }

  test(action: string, arg?: unknown, timeoutMs = 10000): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Merge editor did not respond to test action ${action}`)), timeoutMs);
      this.testWaiter = (r) => {
        clearTimeout(timer);
        resolve(r);
      };
      this.post({ type: "test", action, arg });
    });
  }
}
