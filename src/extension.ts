import * as vscode from "vscode";
import { AutoFetcher } from "./autoFetch";
import { ChangesModel } from "./changes";
import { CommitViewProvider } from "./commitView";
import { ConflictsController } from "./conflictsPanel";
import { SyncController } from "./syncController";
import { LogViewProvider } from "./logView";
import { RepoManager } from "./repos";
import { Updater } from "./updater";
import { REV_SCHEME, RevisionFs } from "./revisionFs";
import { maybeWelcome } from "./welcome";

export interface GitLogViewApi {
  /** 仅供 e2e 测试使用 */
  provider: LogViewProvider;
  repos: RepoManager;
  changes: ChangesModel;
  commitView: CommitViewProvider;
  conflicts: ConflictsController;
  autoFetch: AutoFetcher;
  syncs: SyncController;
  updater: Updater;
  /** 第一次启动自动打开视图（测试里直接调） */
  welcome: () => Promise<boolean>;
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
  let commitViewRef: CommitViewProvider | undefined;
  const conflicts = new ConflictsController(context.extensionUri, changes, log, async (root) => {
    await vscode.commands.executeCommand(`${CommitViewProvider.viewId}.focus`);
    commitViewRef?.focusRepo(root);
  });
  const syncs = new SyncController(context, log, () => changes.refresh(), () => repos.list().map((r) => r.root));
  const commitView = new CommitViewProvider(context.extensionUri, changes, repos, log, (root) => provider.showRepo(root), updater, conflicts, syncs);
  commitViewRef = commitView;
  syncs.push = (root) => commitView.push(root, false);
  context.subscriptions.push(
    log,
    changes,
    commitView,
    conflicts,
    syncs,
    updater,
    vscode.window.registerWebviewViewProvider(CommitViewProvider.viewId, commitView, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand("gitLogView.checkForUpdates", () => updater.check(false)),
    vscode.commands.registerCommand("gitLogView.resolveConflicts", (root?: unknown) => conflicts.openConflicts(typeof root === "string" ? root : undefined)),
    vscode.commands.registerCommand("gitLogView.commit.open", async () => {
      // 视图自带的 .focus 命令负责打开视图；再把光标放进提交信息框
      await vscode.commands.executeCommand(`${CommitViewProvider.viewId}.focus`);
      commitView.focus();
    }),
  );

  // 后台自动 fetch：别人推了代码，↓N 和远程分支自己更新
  const autoFetch = new AutoFetcher(repos, log, () => changes.schedule(0), (root) => syncs.isSyncing(root));
  context.subscriptions.push(autoFetch);
  autoFetch.start();

  void repos.ready();
  updater.start();

  const welcome = (): Promise<boolean> =>
    maybeWelcome(
      context.globalState,
      vscode.workspace.getConfiguration("gitLogView").get<boolean>("welcome.autoOpen", true),
      async () => {
        // 先开底部面板，最后聚焦 Commit：侧边栏停在 Commit 视图上
        await vscode.commands.executeCommand(`${LogViewProvider.viewId}.focus`);
        await vscode.commands.executeCommand(`${CommitViewProvider.viewId}.focus`);
      },
    ).catch((e) => (log.appendLine(`welcome: ${String(e)}`), false));
  // 等 VS Code 把界面布局好再开，免得被还原窗口时的布局盖掉
  const t = setTimeout(() => void welcome(), 2000);
  context.subscriptions.push({ dispose: () => clearTimeout(t) });
  return { provider, repos, changes, commitView, conflicts, autoFetch, syncs, updater, welcome };
}

/** 菜单传进来的参数：资源管理器 / 编辑器是 Uri，源代码管理视图是带 resourceUri 的对象。 */
function resolveUri(arg: unknown): vscode.Uri | undefined {
  if (arg instanceof vscode.Uri) return arg;
  const maybe = (arg as { resourceUri?: unknown } | undefined)?.resourceUri;
  return maybe instanceof vscode.Uri ? maybe : undefined;
}
