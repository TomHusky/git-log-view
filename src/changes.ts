// 左侧「提交」视图上半部分：未提交的改动（参考 IDEA 的 Commit 工具窗口）。
// 暂存区和工作区合并显示，每个文件一个勾选框，提交时只提交勾选的文件。
// 默认勾选所有已跟踪的改动，未跟踪的文件和冲突默认不勾；勾选状态在刷新之间保留。

import * as path from "node:path";
import * as vscode from "vscode";
import { getOperation, listConflicts } from "./conflicts";
import { getHead, getStatus, getUpstreamTrack, gitOrNull } from "./git";
import { RepoManager } from "./repos";
import { REV_SCHEME, revUri } from "./revisionFs";
import type { ConflictFile, OpInfo, WorkingChange } from "./shared/protocol";

interface RepoChanges {
  root: string;
  label: string;
  branch: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  /** 分支还没有上游（从没推过）：ahead 是还没推到任何远程的提交数 */
  unpublished: boolean;
  changes: WorkingChange[];
  /** 正在合并 / 变基 / 拣选 / 还原 */
  op: OpInfo | null;
  conflicts: ConflictFile[];
  error?: string;
}

/** 未跟踪 / 冲突默认不勾，其余默认勾 */
const isDefaultChecked = (c: WorkingChange): boolean => c.status !== "?" && c.status !== "U";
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

  /** 合并 / 变基进行中：已跟踪的改动必须全部提交（git 不允许只提交一部分），勾选框锁住 */
  isLocked(root: string, c: WorkingChange): boolean {
    return c.status !== "?" && !!this.repo(root)?.op;
  }

  isChecked(root: string, c: WorkingChange): boolean {
    if (this.isLocked(root, c)) return true;
    return isDefaultChecked(c) ? !this.unchecked.has(key(root, c.path)) : this.checkedExtra.has(key(root, c.path));
  }

  /** 每个仓库里勾选的改动（没有勾选的仓库不出现）；传 roots 时只看这些仓库 */
  checked(roots?: readonly string[]): Map<string, WorkingChange[]> {
    const out = new Map<string, WorkingChange[]>();
    for (const r of this.repos) {
      if (roots && !roots.includes(r.root)) continue;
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
      if (this.isLocked(root, c)) continue;
      const k = key(root, c.path);
      if (isDefaultChecked(c)) {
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
          const [changes, head, op] = await Promise.all([getStatus(info.root), getHead(info.root), getOperation(info.root)]);
          const track = head.branch ? await getUpstreamTrack(info.root, head.branch) : null;
          const conflicts = changes.some((c) => c.status === "U") ? await listConflicts(info.root) : [];
          // 分支没有上游（新建的本地分支、从没推过）：数一下有几个提交还不在任何远程上，项目行照样显示 ↑N
          let unpublished = 0;
          if (head.branch && (!track || track.gone) && (await gitOrNull(info.root, ["remote"]))?.trim()) {
            unpublished = Number((await gitOrNull(info.root, ["rev-list", "--count", "HEAD", "--not", "--remotes"]))?.trim() || 0);
          }
          // 还在冲突里的文件不算「可以重新打开」
          if (op) op.reopenable = op.reopenable.filter((p) => !conflicts.some((c) => c.path === p));
          return {
            root: info.root,
            label: info.label,
            branch: head.branch,
            upstream: track && !track.gone ? track.upstream : null,
            ahead: track && !track.gone ? track.ahead : unpublished,
            behind: track && !track.gone ? track.behind : 0,
            unpublished: !!unpublished,
            changes,
            op,
            conflicts,
          };
        } catch (e) {
          return { root: info.root, label: info.label, branch: null, upstream: null, ahead: 0, behind: 0, unpublished: false, changes: [], op: null, conflicts: [], error: (e as Error).message };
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

// ---------------------------------------------------------------- 操作

/** openWorkingDiff 打开的差异标签的标题后缀，用来认出它们（Git Log 里的历史差异标题不是这个格式） */
const WORKING_DIFF_TITLE = /\((HEAD ↔ Working Tree|New File|Deleted)\)$/;

/** 左边「提交」视图打开的差异现在还有没有开着的标签 */
export function workingDiffOpen(): boolean {
  return vscode.window.tabGroups.all.some((g) =>
    g.tabs.some((t) => t.input instanceof vscode.TabInputTextDiff && t.input.original.scheme === REV_SCHEME && WORKING_DIFF_TITLE.test(t.label)),
  );
}

/** 和 HEAD 比较的 diff：左边 HEAD 版本，右边工作区文件（可以直接编辑）。 */
export async function openWorkingDiff(root: string, change: WorkingChange): Promise<void> {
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
  const what = change.status === "?" || change.status === "A" ? "New File" : change.status === "D" ? "Deleted" : "HEAD ↔ Working Tree";
  await vscode.commands.executeCommand("vscode.diff", left, right, `${name} (${what})`, { preview: true });
}
