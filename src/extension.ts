import * as fs from "node:fs";
import * as vscode from "vscode";
import { ChangesModel, ChangesTree, filesOf, openWorkingDiff, type ChangeNode } from "./changes";
import { CommitViewProvider } from "./commitView";
import { rollbackChanges } from "./git";
import { LogViewProvider } from "./logView";
import type { WorkingChange } from "./shared/protocol";
import { RepoManager } from "./repos";
import { REV_SCHEME, RevisionFs } from "./revisionFs";

export interface GitLogViewApi {
  /** 仅供 e2e 测试使用 */
  provider: LogViewProvider;
  repos: RepoManager;
  changes: ChangesModel;
  changesTree: ChangesTree;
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
  const changesTree = new ChangesTree(changes);
  const changesView = vscode.window.createTreeView<ChangeNode>("gitLogView.changes", {
    treeDataProvider: changesTree,
    canSelectMany: true,
    showCollapseAll: true,
    manageCheckboxStateManually: false,
  });
  const commitView = new CommitViewProvider(context.extensionUri, changes, repos, log, () => provider.currentRoot());
  let commitVisible = false;
  const updateActive = (): void => changes.setActive(changesView.visible || commitVisible);
  const updateBadge = (): void => {
    const { total } = changes.counts();
    changesView.badge = total ? { value: total, tooltip: `${total} 个未提交的改动` } : undefined;
    const list = changes.list();
    changesView.message = list.length === 0 ? "当前工作区没有 git 仓库" : total === 0 ? "没有未提交的改动" : undefined;
    changesView.description = list.length === 1 ? (list[0].branch ?? "游离 HEAD") : undefined;
  };

  context.subscriptions.push(
    log,
    changes,
    changesView,
    commitView,
    changes.onDidChange(updateBadge),
    changesView.onDidChangeVisibility(updateActive),
    changesView.onDidChangeCheckboxState((e) => {
      for (const [node, st] of e.items) {
        for (const [root, cs] of filesOf(changes, [node])) changes.setChecked(root, cs, st === vscode.TreeItemCheckboxState.Checked);
      }
    }),
    vscode.window.registerWebviewViewProvider(CommitViewProvider.viewId, {
      resolveWebviewView(view) {
        commitVisible = view.visible;
        view.onDidChangeVisibility(() => {
          commitVisible = view.visible;
          updateActive();
        });
        updateActive();
        return commitView.resolveWebviewView(view);
      },
    }),
    vscode.commands.registerCommand("gitLogView.changes.refresh", () => changes.refresh()),
    vscode.commands.registerCommand("gitLogView.changes.openDiff", (node?: ChangeNode) => {
      const target = node ?? changesView.selection[0];
      if (target?.kind === "file") return openWorkingDiff(target);
    }),
    vscode.commands.registerCommand("gitLogView.changes.openFile", (node?: ChangeNode) => {
      const target = node ?? changesView.selection[0];
      if (target?.kind !== "file") return;
      if (!fs.existsSync(target.resourceUri.fsPath)) {
        void vscode.window.showWarningMessage(`${target.change.path} 已经被删除`);
        return;
      }
      return vscode.commands.executeCommand("vscode.open", target.resourceUri);
    }),
    vscode.commands.registerCommand("gitLogView.changes.rollback", (node?: ChangeNode, nodes?: ChangeNode[]) =>
      rollback(changes, log, nodes?.length ? nodes : node ? [node] : changesView.selection.length ? [...changesView.selection] : null),
    ),
    vscode.commands.registerCommand("gitLogView.commit.focus", async () => {
      await vscode.commands.executeCommand(`${CommitViewProvider.viewId}.focus`);
      commitView.focus();
    }),
  );
  updateActive();
  updateBadge();

  void repos.ready();
  return { provider, repos, changes, changesTree, commitView };
}

/** 回滚：右键时是选中的项，标题栏按钮时是勾选的文件。未跟踪和冲突的文件不处理。 */
async function rollback(changes: ChangesModel, log: vscode.OutputChannel, nodes: ChangeNode[] | null): Promise<void> {
  const picked = nodes ? filesOf(changes, nodes) : changes.checked();
  const work = new Map<string, WorkingChange[]>();
  let count = 0;
  let added = 0;
  for (const [root, cs] of picked) {
    const ok = cs.filter((c) => c.status !== "?" && c.status !== "U");
    if (ok.length) work.set(root, ok);
    count += ok.length;
    added += ok.filter((c) => c.status === "A" || c.status === "R").length;
  }
  if (!count) {
    void vscode.window.showInformationMessage("没有可回滚的改动（未跟踪和冲突的文件不能回滚）");
    return;
  }
  const names = [...work.values()].flat().map((c) => c.path);
  const detail =
    (names.length <= 8 ? names.join("\n") : `${names.slice(0, 8).join("\n")}\n…等 ${names.length} 个`) +
    (added ? "\n\n新增的文件会变成未跟踪，文件本身留在磁盘上。" : "");
  const ok = await vscode.window.showWarningMessage(`回滚 ${count} 个文件的改动？未提交的修改会丢失。`, { modal: true, detail }, "回滚");
  if (ok !== "回滚") return;
  try {
    for (const [root, cs] of work) {
      log.appendLine(`[回滚] ${root}：${cs.map((c) => c.path).join(", ")}`);
      await rollbackChanges(root, cs);
    }
    vscode.window.setStatusBarMessage(`$(discard) 已回滚 ${count} 个文件`, 4000);
  } catch (e) {
    log.appendLine(`[错误] 回滚失败\n${(e as Error).message}`);
    void vscode.window.showErrorMessage(`回滚失败：${(e as Error).message.split("\n")[0]}`);
  } finally {
    await changes.refresh();
  }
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
