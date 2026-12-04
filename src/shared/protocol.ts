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
  /** 合并 / 变基进行中：必须提交，勾选框锁住 */
  locked?: boolean;
}

// ---------------------------------------------------------------- 合并 / 变基进行中、冲突

export type OpKind = "merge" | "rebase" | "cherry-pick" | "revert";

/** 正在进行、停在冲突上的 git 操作 */
export interface OpInfo {
  kind: OpKind;
  /** 当前分支（rebase 时是正在变基的分支） */
  branch: string | null;
  /** merge：合并进来的分支 / 提交；rebase：变基到的分支（或提交）；cherry-pick / revert：那个提交的短哈希 */
  other: string;
  /** 正在应用的提交（rebase / cherry-pick / revert） */
  commit?: { hash: string; subject: string };
  /** rebase：第几个 / 一共几个 */
  step?: number;
  total?: number;
  /** git 准备好的提交信息 */
  message: string;
  /** 已经解决、可以「重新打开冲突」的文件 */
  reopenable: string[];
}

export type SideState = "Modified" | "Added" | "Deleted";

export interface ConflictFile {
  path: string;
  /** 你这边 / 他们那边对这个文件做了什么 */
  yours: SideState;
  theirs: SideState;
  /** 二进制文件：只能二选一 */
  binary: boolean;
}

// ---------------------------------------------------------------- 从远程机器同步

/** 同步停下来、需要你处理时的卡片 */
export type SyncCard =
  /** 你在本机改过、这次会被覆盖的文件 */
  | { kind: "dirty"; files: string[] }
  /** 本机有远程没有的提交：不能同步 */
  | { kind: "blocked"; commits: { hash: string; subject: string }[]; total: number; pushed?: boolean; copied?: boolean }
  /** missing：远程没有这个项目的目录；auth：登录被拒（key：没用密码，password：密码不对） */
  | { kind: "error"; message: string; hint?: string; cmd?: string; missing?: boolean; auth?: "key" | "password" };

export interface RepoSync {
  src: string;
  /** 这个项目单独设了路径（不是统一地址 + 文件夹名） */
  own: boolean;
  /** 远程机器名（user@host 里的 host） */
  host: string;
  /** 上次同步的时间（毫秒）；没同步过为 null */
  last: number | null;
  busy: "checking" | "running" | null;
  pct: number;
  card: SyncCard | null;
  /** 全部同步时被跳过的原因 */
  attn: string | null;
}

/** enable：这个项目重新同步（关掉过的）；path：这个项目自己的地址；workspace：改工作区地址；password：这台机器的登录密码 */
export type SyncAction = "sync" | "overwrite" | "cancel" | "enable" | "path" | "remove" | "push" | "copyPull" | "workspace" | "password";

export interface RepoSnapshot {
  root: string;
  label: string;
  branch: string | null;
  /** 当前分支的上游（origin/main）；没有上游或游离 HEAD 时为 null */
  upstream: string | null;
  /** 相对上游领先 / 落后的提交数（上次 fetch 时的） */
  ahead: number;
  behind: number;
  /** 分支还没有上游：ahead 是还没推到任何远程的提交数 */
  unpublished?: boolean;
  /** 这个项目正在拉取 / 推送 / fetch */
  busy: boolean;
  error?: string;
  changes: ChangeRow[];
  /** 正在合并 / 变基 / 拣选 / 还原（停在冲突上或冲突已解决等提交） */
  op?: OpInfo | null;
  /** 冲突文件的详情（Merge Conflicts 分组里的文件） */
  conflicts?: ConflictFile[];
  /** 配过「从远程机器同步」时有 */
  sync?: RepoSync;
}

/** 项目行上的操作 */
export type RepoAction = "update" | "push" | "fetch" | "newBranch" | "log" | "terminal";

export interface CommitSnapshot {
  repos: RepoSnapshot[];
  /** 工作区地址（从远程机器同步）；没配为 "" */
  syncBase: string;
  /** 不同步的目录 */
  syncExclude: string[];
  /** 要同步的远程机器（user@host）和有没有存登录密码 */
  syncHosts: { login: string; saved: boolean }[];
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
  /** 合并 / 变基横幅上的按钮 */
  | { type: "opAction"; root: string; action: OpAction }
  /** 冲突文件上的操作：取你的 / 取他们的 / 打开合并编辑器 / 重新打开冲突 */
  | { type: "conflictAction"; root: string; paths: string[]; action: ConflictAction }
  /** 从远程机器同步：单个项目的操作 / 工具栏的全部同步 */
  | { type: "syncAction"; root: string; action: SyncAction }
  | { type: "syncAll" }
  /** 工具栏 sync 旁边的 ▾：工作区地址 / 不同步的目录 / 登录密码 / 去掉工作区地址 */
  | { type: "syncSettings"; action: "address" | "exclude" | "password" | "clear" }
  | { type: "testReport"; report: unknown };

/** 扩展 -> 「提交」视图 webview */
export type CommitToWebview =
  | { type: "snapshot"; snapshot: CommitSnapshot }
  | { type: "setMessage"; message: string }
  | { type: "committed" }
  | { type: "focus" }
  /** 聚焦这个项目并把光标放进提交信息框 */
  | { type: "focusRepo"; root: string }
  /** 同步进度：只更新进度条，不重画 */
  | { type: "syncProgress"; root: string; pct: number }
  /** 左边某个文件的差异是否开着：开着时单击别的文件直接切换差异 */
  | { type: "diffOpen"; open: boolean }
  | { type: "branches"; root: string; current: string | null; local: string[]; remote: string[] }
  /** 有新版本时 info 不为 null，工具栏显示更新按钮 */
  | { type: "update"; info: { version: string; current: string } | null }
  | { type: "test"; action: string; arg?: unknown };

// ---------------------------------------------------------------- 左侧提交视图：冲突相关（追加到 CommitToHost）

export type OpAction = "resolve" | "abort" | "skip";
/** open：单击冲突文件，打开（或切到）它的合并编辑器但焦点留在原地；merge：双击 / 按钮，焦点进编辑器 */
export type ConflictAction = "ours" | "theirs" | "merge" | "open" | "reopen";

// ---------------------------------------------------------------- Conflicts 标签页

export interface ConflictRepo {
  root: string;
  label: string;
  op: OpInfo | null;
  files: ConflictFile[];
}

export type ConflictsToWebview =
  | { type: "state"; repos: ConflictRepo[]; focus?: string; select?: string }
  | { type: "test"; action: string; arg?: unknown };

export type ConflictsToHost =
  | { type: "ready" }
  | { type: "accept"; root: string; paths: string[]; side: "ours" | "theirs" }
  | { type: "merge"; root: string; path: string }
  | { type: "abort"; root: string }
  | { type: "goCommit"; root: string }
  | { type: "close" }
  | { type: "testReport"; report: unknown };

// ---------------------------------------------------------------- 三栏合并编辑器

export interface MergeInit {
  root: string;
  /** 仓库里的相对路径 */
  path: string;
  /** 共同祖先 / 你的 / 他们的（某一边没有这个文件时是空字符串） */
  base: string;
  ours: string;
  theirs: string;
  /** 左右两栏的标题（来自 opText） */
  yours: string;
  yoursDetail: string;
  theirs_: string;
  theirsDetail: string;
  acceptYours: string;
  acceptTheirs: string;
}

export type MergeToWebview = { type: "init"; data: MergeInit } | { type: "test"; action: string; arg?: unknown };

export type MergeToHost =
  | { type: "ready" }
  /** 保存结果；unresolved：还没处理的改动 / 冲突数（不为 0 时宿主先问一下） */
  | { type: "apply"; text: string; unresolved: { changes: number; conflicts: number } }
  /** 整个文件取一边 */
  | { type: "acceptSide"; side: "ours" | "theirs" }
  | { type: "cancel"; dirty: boolean }
  | { type: "testReport"; report: unknown };
