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
}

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
  | { type: "openDiff"; hash: string; parent: string | null; change: FileChange }
  | { type: "openWorkingFile"; path: string }
  | { type: "copy"; text: string }
  | { type: "refresh" }
  | { type: "testReport"; report: unknown };

/** 扩展 -> webview */
export type ToWebview =
  | { type: "repoState"; state: RepoState | null; reason: "init" | "changed" | "switched" }
  | { type: "logPage"; reqId: number; skip: number; page?: LogPage; error?: string }
  | { type: "details"; reqId: number; details?: CommitDetails; error?: string }
  | { type: "setFilter"; query: Partial<LogQuery> }
  | { type: "test"; action: string; arg?: unknown };
