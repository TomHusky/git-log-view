import * as vscode from "vscode";
import { ChangesModel } from "./changes";
import { CommitViewProvider } from "./commitView";
import { LogViewProvider } from "./logView";
import { RepoManager } from "./repos";
import { REV_SCHEME, RevisionFs } from "./revisionFs";

export interface GitLogViewApi {
  /** 仅供 e2e 测试使用 */
  provider: LogViewProvider;
  repos: RepoManager;
  changes: ChangesModel;
  commitView: CommitViewProvider;
}

export function activate(context: vscode.ExtensionContext): GitLogViewApi {
  const repos = new RepoManager();
  const provider = new LogViewProvider(context.extensionUri, repos);

  context.subscriptions.push(
    repos,
    provider,
    vscode.workspace.registerFileSystemProvider(REV_SCHEME, new RevisionFs(), {
      isReadonly: true,
      isCaseSensitive: true,
    }),
    vscode.window.registerWebviewViewProvider(LogViewProvider.viewId, provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand("gitLogView.open", () =>
      vscode.commands.executeCommand(`${LogViewProvider.viewId}.focus`),
    ),
    vscode.commands.registerCommand("gitLogView.refresh", () => provider.refresh()),
    vscode.commands.registerCommand("gitLogView.showFileHistory", (arg?: unknown) => {
      const uri = resolveUri(arg) ?? vscode.window.activeTextEditor?.document.uri;
      if (!uri || uri.scheme !== "file") {
        void vscode.window.showWarningMessage("请在资源管理器或编辑器里选中一个文件");
        return;
      }
      return provider.showFileHistory(uri);
    }),
  );

  // ---------------------------------------------------------- 左侧「提交」视图
  const log = vscode.window.createOutputChannel("Git Log");
  const changes = new ChangesModel(repos);
  const commitView = new CommitViewProvider(context.extensionUri, changes, repos, log, () => provider.currentRoot());
  context.subscriptions.push(
    log,
    changes,
    commitView,
    vscode.window.registerWebviewViewProvider(CommitViewProvider.viewId, commitView, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand("gitLogView.commit.open", async () => {
      // 视图自带的 .focus 命令负责打开视图；再把光标放进提交信息框
      await vscode.commands.executeCommand(`${CommitViewProvider.viewId}.focus`);
      commitView.focus();
    }),
  );

  void repos.ready();
  return { provider, repos, changes, commitView };
}

/** 菜单传进来的参数：资源管理器 / 编辑器是 Uri，源代码管理视图是带 resourceUri 的对象。 */
function resolveUri(arg: unknown): vscode.Uri | undefined {
  if (arg instanceof vscode.Uri) return arg;
  const maybe = (arg as { resourceUri?: unknown } | undefined)?.resourceUri;
  return maybe instanceof vscode.Uri ? maybe : undefined;
}

export function deactivate(): void {
  // 资源都挂在 context.subscriptions 上
}
