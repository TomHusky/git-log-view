import * as vscode from "vscode";
import { ChangesModel } from "./changes";
import { CommitViewProvider } from "./commitView";
import { LogViewProvider } from "./logView";
import { RepoManager } from "./repos";
import { Updater } from "./updater";
import { REV_SCHEME, RevisionFs } from "./revisionFs";

export interface GitLogViewApi {
  /** 仅供 e2e 测试使用 */
  provider: LogViewProvider;
  repos: RepoManager;
  changes: ChangesModel;
  commitView: CommitViewProvider;
  updater: Updater;
}

export function activate(context: vscode.ExtensionContext): GitLogViewApi {
  const repos = new RepoManager();
  const log = vscode.window.createOutputChannel("Git Log");
  const provider = new LogViewProvider(context.extensionUri, repos, log);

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
        void vscode.window.showWarningMessage("Select a file in the Explorer or an editor first");
        return;
      }
      return provider.showFileHistory(uri);
    }),
  );

  // ---------------------------------------------------------- 左侧「提交」视图
  const changes = new ChangesModel(repos);
  const updater = new Updater(context, log);
  const commitView = new CommitViewProvider(context.extensionUri, changes, repos, log, () => provider.currentRoot(), updater);
  context.subscriptions.push(
    log,
    changes,
    commitView,
    updater,
    vscode.window.registerWebviewViewProvider(CommitViewProvider.viewId, commitView, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand("gitLogView.checkForUpdates", () => updater.check(false)),
    vscode.commands.registerCommand("gitLogView.commit.open", async () => {
      // 视图自带的 .focus 命令负责打开视图；再把光标放进提交信息框
      await vscode.commands.executeCommand(`${CommitViewProvider.viewId}.focus`);
      commitView.focus();
    }),
  );

  void repos.ready();
  updater.start();
  return { provider, repos, changes, commitView, updater };
}

/** 菜单传进来的参数：资源管理器 / 编辑器是 Uri，源代码管理视图是带 resourceUri 的对象。 */
function resolveUri(arg: unknown): vscode.Uri | undefined {
  if (arg instanceof vscode.Uri) return arg;
  const maybe = (arg as { resourceUri?: unknown } | undefined)?.resourceUri;
  return maybe instanceof vscode.Uri ? maybe : undefined;
}
