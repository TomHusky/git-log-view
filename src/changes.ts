// 左侧「提交」视图上半部分：未提交的改动（参考 IDEA 的 Commit 工具窗口）。
// 暂存区和工作区合并显示，每个文件一个勾选框，提交时只提交勾选的文件。
// 默认勾选所有已跟踪的改动，未跟踪的文件和冲突默认不勾；勾选状态在刷新之间保留。

import * as path from "node:path";
import * as vscode from "vscode";
import { getHead, getStatus } from "./git";
import { RepoManager } from "./repos";
import { revUri } from "./revisionFs";
import type { WorkingChange } from "./shared/protocol";

type Group = "conflicts" | "changes" | "untracked";

export type ChangeNode =
  | { kind: "repo"; root: string }
  | { kind: "group"; root: string; group: Group }
  | { kind: "file"; root: string; change: WorkingChange; resourceUri: vscode.Uri };

interface RepoChanges {
  root: string;
  label: string;
  branch: string | null;
  changes: WorkingChange[];
  error?: string;
}

const GROUP_LABEL: Record<Group, string> = { conflicts: "冲突", changes: "更改", untracked: "未跟踪的文件" };
const STATUS_TEXT: Record<string, string> = {
  A: "新增",
  M: "修改",
  D: "删除",
  R: "重命名",
  T: "类型变更",
  U: "冲突",
  "?": "未跟踪",
};

const groupOf = (c: WorkingChange): Group => (c.status === "U" ? "conflicts" : c.status === "?" ? "untracked" : "changes");
const key = (root: string, p: string): string => `${root}\0${p}`;

export class ChangesModel implements vscode.Disposable {
  private readonly _onDidChange = new vscode.EventEmitter<void>();
  /** 改动列表或勾选状态变了 */
  readonly onDidChange = this._onDidChange.event;

  private repos: RepoChanges[] = [];
  private signature = "";
  /** 已跟踪的改动里被取消勾选的 */
  private readonly unchecked = new Set<string>();
  /** 未跟踪 / 冲突里被勾选的 */
  private readonly checkedExtra = new Set<string>();
  private readonly disposables: vscode.Disposable[] = [];
  private readonly watchers = new Map<string, vscode.Disposable>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running: Promise<void> | undefined;
  private again = false;
  /** 视图不可见时不跑 git status，等可见了再刷新 */
  private active = false;
  private stale = true;

  constructor(private readonly repoManager: RepoManager) {
    this.disposables.push(
      repoManager.onDidChangeRepos(() => {
        this.syncWatchers();
        this.schedule(0);
      }),
      repoManager.onDidChangeState(() => this.schedule(200)),
      vscode.window.onDidChangeWindowState((s) => {
        if (s.focused) this.schedule(100);
      }),
      vscode.workspace.onDidSaveTextDocument(() => this.schedule(300)),
    );
  }

  setActive(active: boolean): void {
    this.active = active;
    if (active && this.stale) this.schedule(0);
  }

  // ------------------------------------------------------------ 查询

  list(): readonly RepoChanges[] {
    return this.repos;
  }

  repo(root: string): RepoChanges | undefined {
    return this.repos.find((r) => r.root === root);
  }

  isChecked(root: string, c: WorkingChange): boolean {
    return groupOf(c) === "changes" ? !this.unchecked.has(key(root, c.path)) : this.checkedExtra.has(key(root, c.path));
  }

  /** 每个仓库里勾选的改动（没有勾选的仓库不出现） */
  checked(): Map<string, WorkingChange[]> {
    const out = new Map<string, WorkingChange[]>();
    for (const r of this.repos) {
      const sel = r.changes.filter((c) => this.isChecked(r.root, c));
      if (sel.length) out.set(r.root, sel);
    }
    return out;
  }

  counts(): { checked: number; total: number } {
    let checked = 0;
    let total = 0;
    for (const r of this.repos) {
      total += r.changes.length;
      checked += r.changes.filter((c) => this.isChecked(r.root, c)).length;
    }
    return { checked, total };
  }

  setChecked(root: string, changes: WorkingChange[], on: boolean): void {
    for (const c of changes) {
      const k = key(root, c.path);
      if (groupOf(c) === "changes") {
        if (on) this.unchecked.delete(k);
        else this.unchecked.add(k);
      } else if (on) this.checkedExtra.add(k);
      else this.checkedExtra.delete(k);
    }
    this._onDidChange.fire();
  }

  // ------------------------------------------------------------ 刷新

  /** 合并频繁的变化通知（保存、git 操作、文件监听） */
  schedule(delay: number): void {
    this.stale = true;
    if (!this.active) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.refresh(), delay);
  }

  async refresh(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.stale = false;
    this.running = this.doRefresh().finally(() => {
      this.running = undefined;
      if (this.again) {
        this.again = false;
        void this.refresh();
      }
    });
    return this.running;
  }

  private async doRefresh(): Promise<void> {
    await this.repoManager.ready();
    this.syncWatchers();
    const infos = this.repoManager.list();
    const repos = await Promise.all(
      infos.map(async (info): Promise<RepoChanges> => {
        try {
          const [changes, head] = await Promise.all([getStatus(info.root), getHead(info.root)]);
          return { root: info.root, label: info.label, branch: head.branch, changes };
        } catch (e) {
          return { root: info.root, label: info.label, branch: null, changes: [], error: (e as Error).message };
        }
      }),
    );
    // 已经不在改动列表里的文件，勾选记录也清掉（下次再改又是默认状态）
    const live = new Set(repos.flatMap((r) => r.changes.map((c) => key(r.root, c.path))));
    for (const set of [this.unchecked, this.checkedExtra]) for (const k of set) if (!live.has(k)) set.delete(k);
    const sig = JSON.stringify(repos);
    if (sig === this.signature) return;
    this.signature = sig;
    this.repos = repos;
    this._onDidChange.fire();
  }

  /** 工作区文件变化（包括外部编辑、终端里的操作）也要刷新；.git 里的变化由 RepoManager 负责 */
  private syncWatchers(): void {
    const roots = new Set(this.repoManager.list().map((r) => r.root));
    for (const [root, w] of this.watchers) {
      if (!roots.has(root)) {
        w.dispose();
        this.watchers.delete(root);
      }
    }
    for (const root of roots) {
      if (this.watchers.has(root)) continue;
      const w = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(root), "**/*"));
      const fire = (uri: vscode.Uri): void => {
        const rel = path.relative(root, uri.fsPath);
        if (rel === ".git" || rel.startsWith(`.git${path.sep}`)) return;
        this.schedule(500);
      };
      this.watchers.set(root, vscode.Disposable.from(w, w.onDidCreate(fire), w.onDidChange(fire), w.onDidDelete(fire)));
    }
  }

  dispose(): void {
    clearTimeout(this.timer);
    for (const w of this.watchers.values()) w.dispose();
    for (const d of this.disposables) d.dispose();
    this._onDidChange.dispose();
  }
}

// ---------------------------------------------------------------- 树

export class ChangesTree implements vscode.TreeDataProvider<ChangeNode> {
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<ChangeNode | undefined>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  constructor(private readonly model: ChangesModel) {
    model.onDidChange(() => this._onDidChangeTreeData.fire(undefined));
  }

  private groups(root: string): Group[] {
    const r = this.model.repo(root);
    if (!r) return [];
    const order: Group[] = ["conflicts", "changes", "untracked"];
    return order.filter((g) => r.changes.some((c) => groupOf(c) === g));
  }

  getChildren(node?: ChangeNode): ChangeNode[] {
    if (!node) {
      const repos = this.model.list();
      if (repos.length === 1) return this.groups(repos[0].root).map((group) => ({ kind: "group", root: repos[0].root, group }));
      return repos.filter((r) => r.changes.length || r.error).map((r) => ({ kind: "repo", root: r.root }));
    }
    if (node.kind === "repo") return this.groups(node.root).map((group) => ({ kind: "group", root: node.root, group }));
    if (node.kind === "group") {
      return (this.model.repo(node.root)?.changes ?? [])
        .filter((c) => groupOf(c) === node.group)
        .map((change) => ({ kind: "file", root: node.root, change, resourceUri: vscode.Uri.file(path.join(node.root, change.path)) }));
    }
    return [];
  }

  getParent(node: ChangeNode): ChangeNode | undefined {
    if (node.kind === "file") return { kind: "group", root: node.root, group: groupOf(node.change) };
    if (node.kind === "group" && this.model.list().length > 1) return { kind: "repo", root: node.root };
    return undefined;
  }

  getTreeItem(node: ChangeNode): vscode.TreeItem {
    const state = (on: boolean): vscode.TreeItemCheckboxState =>
      on ? vscode.TreeItemCheckboxState.Checked : vscode.TreeItemCheckboxState.Unchecked;
    if (node.kind === "repo") {
      const r = this.model.repo(node.root)!;
      const item = new vscode.TreeItem(r.label, vscode.TreeItemCollapsibleState.Expanded);
      item.id = `repo:${node.root}`;
      item.description = r.error ? `出错：${r.error}` : (r.branch ?? "游离 HEAD");
      item.tooltip = node.root;
      item.iconPath = new vscode.ThemeIcon("repo");
      item.checkboxState = state(r.changes.length > 0 && r.changes.every((c) => this.model.isChecked(r.root, c)));
      item.contextValue = "repo";
      return item;
    }
    if (node.kind === "group") {
      const files = (this.model.repo(node.root)?.changes ?? []).filter((c) => groupOf(c) === node.group);
      const item = new vscode.TreeItem(GROUP_LABEL[node.group], vscode.TreeItemCollapsibleState.Expanded);
      item.id = `group:${node.root}:${node.group}`;
      item.description = `${files.length} 个文件`;
      item.checkboxState = state(files.every((c) => this.model.isChecked(node.root, c)));
      item.contextValue = `group-${node.group}`;
      if (node.group === "conflicts") item.tooltip = "解决冲突后勾选，提交时会把它们标记为已解决";
      return item;
    }
    const c = node.change;
    const item = new vscode.TreeItem(node.resourceUri, vscode.TreeItemCollapsibleState.None);
    item.id = `file:${node.root}:${c.path}`;
    item.label = path.posix.basename(c.path);
    const dir = path.posix.dirname(c.path);
    item.description = [dir === "." ? "" : dir, c.oldPath ? `← ${c.oldPath}` : ""].filter(Boolean).join("  ");
    item.tooltip = `${STATUS_TEXT[c.status] ?? c.status}：${c.oldPath ? `${c.oldPath} → ` : ""}${c.path}`;
    item.checkboxState = state(this.model.isChecked(node.root, c));
    item.contextValue = `change-${c.status === "?" ? "untracked" : c.status === "U" ? "conflict" : c.status === "D" ? "deleted" : "changed"}`;
    item.command = { command: "gitLogView.changes.openDiff", title: "查看差异", arguments: [node] };
    return item;
  }
}

// ---------------------------------------------------------------- 操作

/** 和 HEAD 比较的 diff：左边 HEAD 版本，右边工作区文件（可以直接编辑）。 */
export async function openWorkingDiff(node: Extract<ChangeNode, { kind: "file" }>): Promise<void> {
  const { root, change } = node;
  const file = vscode.Uri.file(path.join(root, change.path));
  if (change.status === "U") {
    await vscode.commands.executeCommand("vscode.open", file);
    return;
  }
  // 用 HEAD 的哈希而不是字面的 HEAD：只读文件系统按 URI 缓存，提交之后 HEAD 变了不能读到旧缓存
  const head = (await getHead(root)).hash ?? "";
  const name = path.posix.basename(change.path);
  const left =
    change.status === "A" || change.status === "?" || !head ? revUri(root, change.path, "") : revUri(root, change.oldPath ?? change.path, head);
  const right = change.status === "D" ? revUri(root, change.path, "") : file;
  const what = change.status === "?" || change.status === "A" ? "新文件" : change.status === "D" ? "已删除" : "HEAD ↔ 工作区";
  await vscode.commands.executeCommand("vscode.diff", left, right, `${name} (${what})`, { preview: true });
}

/** 命令参数：右键菜单传当前项（多选时第二个参数是选中的全部），标题栏按钮什么都不传。 */
export function filesOf(model: ChangesModel, nodes: ChangeNode[]): Map<string, WorkingChange[]> {
  const out = new Map<string, WorkingChange[]>();
  const add = (root: string, cs: WorkingChange[]): void => {
    const list = out.get(root) ?? [];
    for (const c of cs) if (!list.includes(c)) list.push(c);
    out.set(root, list);
  };
  for (const n of nodes) {
    const changes = model.repo(n.root)?.changes ?? [];
    if (n.kind === "file") add(n.root, [changes.find((c) => c.path === n.change.path) ?? n.change]);
    else if (n.kind === "group") add(n.root, changes.filter((c) => groupOf(c) === n.group));
    else add(n.root, changes);
  }
  return out;
}
