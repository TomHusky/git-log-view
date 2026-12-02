// 扩展宿主 <-> webview 之间的消息与数据结构。只放类型和常量，两边都能引用。

export const BRANCH_ALL = "*all*";
export const BRANCH_HEAD = "*head*";

export interface Commit {
  hash: string;
  parents: string[];
  author: string;
  email: string;
  /** 作者时间，unix 秒 */
  date: number;
  subject: string;
}

export type RefType = "head" | "remote" | "tag";

export interface Ref {
  /** 短名：main / origin/main / v1.0 */
  name: string;
  /** 完整引用名：refs/heads/main */
  full: string;
  type: RefType;
  /** 指向的提交（附注标签已解引用到提交） */
  hash: string;
  /** 本地分支的上游及领先 / 落后的提交数（没有上游时没有这个字段） */
  track?: { upstream: string; ahead: number; behind: number; gone: boolean };
  /** 远程默认分支（origin/HEAD 指向的）对应的本地分支，分支树里加星 */
  isDefault?: boolean;
}

export type BranchAction = "checkout" | "newBranch" | "merge" | "update" | "push" | "rename" | "delete" | "copy" | "fetch";

export interface RepoInfo {
  root: string;
  /** 仓库下拉里显示的名字 */
  label: string;
}

export interface RepoState {
  root: string;
  repos: RepoInfo[];
  refs: Ref[];
  /** HEAD 指向的提交；空仓库为 null */
  headHash: string | null;
  /** 当前分支短名；游离 HEAD 为 null */
  headBranch: string | null;
  userName: string;
}

export interface LogQuery {
  /** BRANCH_ALL / BRANCH_HEAD / 完整引用名 */
  branch: string;
  author: string;
  /** 匹配提交信息；看起来像哈希时也按哈希查 */
  search: string;
  /** 相对仓库根的路径，空 = 不限 */
  path: string;
  /** 单文件历史跟踪重命名（git log --follow） */
  follow: boolean;
  /** git 的 --since 值，空 = 不限 */
  since: string;
}

export interface LogPage {
  commits: Commit[];
  /** 下一页传给 --skip 的值（不含按哈希额外插入的那条） */
  nextSkip: number;
  hasMore: boolean;
  /** 当前过滤条件下分支图是否有意义 */
  graph: boolean;
}

export type FileStatus = "A" | "M" | "D" | "R" | "C" | "T" | "U" | "X";

export interface FileChange {
  status: FileStatus;
  path: string;
  /** 重命名 / 复制前的路径 */
  oldPath?: string;
}

/** 多选提交时合并后的改动：from = 最早改动这个文件的提交的父提交（新增时为 null），to = 最后改动它的提交 */
export interface RangeChange extends FileChange {
  from: string | null;
  to: string;
}

export interface CommitDetails {
  hash: string;
  parents: string[];
  author: string;
  authorEmail: string;
  authorDate: number;
  committer: string;
  committerEmail: string;
  committerDate: number;
  message: string;
  /** 变更文件是和哪个父提交比较的；根提交为 null */
  comparedTo: string | null;
  files: FileChange[];
}

/** webview -> 扩展 */
export type ToHost =
  | { type: "ready" }
  | { type: "selectRepo"; root: string }
  | { type: "loadLog"; reqId: number; query: LogQuery; skip: number }
  | { type: "loadDetails"; reqId: number; hash: string; parentIndex: number }
  | { type: "loadMulti"; reqId: number; commits: { hash: string; parent: string | null }[] }
  | { type: "openDiff"; hash: string; parent: string | null; change: FileChange }
  /** 分支树的右键菜单：ref 是完整引用名（refs/heads/x、refs/remotes/origin/x、refs/tags/v1）；fetch 时为空 */
  | { type: "branchAction"; action: BranchAction; ref: string }
  | { type: "copy"; text: string }
  | { type: "refresh" }
  | { type: "testReport"; report: unknown };

/** 扩展 -> webview */
export type ToWebview =
  | { type: "repoState"; state: RepoState | null; reason: "init" | "changed" | "switched" }
  | { type: "logPage"; reqId: number; skip: number; page?: LogPage; error?: string }
  | { type: "details"; reqId: number; details?: CommitDetails; error?: string }
  | { type: "multi"; reqId: number; files?: RangeChange[]; error?: string }
  | { type: "setFilter"; query: Partial<LogQuery> }
  /** 从这里打开的历史差异是否还开着：开着时单击别的文件直接切换差异 */
  | { type: "diffOpen"; open: boolean }
  | { type: "test"; action: string; arg?: unknown };

// ---------------------------------------------------------------- 未提交的改动（左侧「提交」视图）

/** 合并了暂存区和工作区之后的状态（和 IDEA 一样不区分暂存与否）：? = 未跟踪，U = 冲突 */
export type WorkingStatus = "A" | "M" | "D" | "R" | "T" | "U" | "?";

export interface WorkingChange {
  path: string;
  /** 重命名前的路径 */
  oldPath?: string;
  status: WorkingStatus;
}

export interface ChangeRow extends WorkingChange {
  checked: boolean;
}

export interface RepoSnapshot {
  root: string;
  label: string;
  branch: string | null;
  /** 当前分支的上游（origin/main）；没有上游或游离 HEAD 时为 null */
  upstream: string | null;
  /** 相对上游领先 / 落后的提交数（上次 fetch 时的） */
  ahead: number;
  behind: number;
  /** 这个项目正在拉取 / 推送 / fetch */
  busy: boolean;
  error?: string;
  changes: ChangeRow[];
}

/** 项目行上的操作 */
export type RepoAction = "update" | "push" | "fetch" | "newBranch" | "log" | "terminal";

export interface CommitSnapshot {
  repos: RepoSnapshot[];
  /** 正在提交 / 推送 */
  busy: boolean;
}

/** 某个仓库里的某个文件 */
export interface FileRef {
  root: string;
  path: string;
}

/** 「提交」视图 webview -> 扩展 */
export type CommitToHost =
  | { type: "ready" }
  | { type: "refresh" }
  | { type: "setChecked"; items: FileRef[]; on: boolean }
  | { type: "openDiff"; item: FileRef }
  | { type: "openFile"; item: FileRef }
  | { type: "fileHistory"; item: FileRef }
  | { type: "rollback"; items: FileRef[] }
  /** roots：聚焦的项目（只提交这些项目里勾选的文件） */
  | { type: "commit"; message: string; amend: boolean; push: boolean; roots: string[] }
  | { type: "amendToggled"; on: boolean; message: string; roots: string[] }
  | { type: "repoAction"; root: string; action: RepoAction }
  /** 工具栏：全部项目一起更新 / fetch */
  | { type: "allAction"; action: "update" | "fetch" }
  /** 点分支名：要分支列表 */
  | { type: "listBranches"; root: string }
  | { type: "checkout"; root: string; branch: string; remote: boolean }
  /** 打开底部的 Git Log 面板 */
  | { type: "openLog" }
  /** 点工具栏上的更新按钮：确认后下载并安装新版本 */
  | { type: "installUpdate" }
  | { type: "testReport"; report: unknown };

/** 扩展 -> 「提交」视图 webview */
export type CommitToWebview =
  | { type: "snapshot"; snapshot: CommitSnapshot }
  | { type: "setMessage"; message: string }
  | { type: "committed" }
  | { type: "focus" }
  /** 左边某个文件的差异是否开着：开着时单击别的文件直接切换差异 */
  | { type: "diffOpen"; open: boolean }
  | { type: "branches"; root: string; current: string | null; local: string[]; remote: string[] }
  /** 有新版本时 info 不为 null，工具栏显示更新按钮 */
  | { type: "update"; info: { version: string; current: string } | null }
  | { type: "test"; action: string; arg?: unknown };
