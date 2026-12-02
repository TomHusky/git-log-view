// 合并 / 变基 / 拣选 / 还原时界面上的文字：标题、两边叫什么、按钮叫什么。
// 变基时 git 的 ours / theirs 是反的（ours 是上游），所以不写 Yours / Theirs，直接写分支名和提交。

import type { OpInfo } from "./protocol";

/** 一段文字：字符串是普通字，{ b } 是加粗的名字 */
export type Seg = string | { b: string };

export interface OpText {
  /** Conflicts 页顶上的一行 */
  head: Seg[];
  /** Commit 视图横幅里的一行 */
  banner: Seg[];
  /** 横幅第二行（变基：正在应用哪个提交） */
  sub: Seg[] | null;
  /** 左边（暂存区 2 号版本）和右边（3 号版本）叫什么 */
  yours: string;
  yoursDetail: string;
  theirs: string;
  theirsDetail: string;
  acceptYours: string;
  acceptTheirs: string;
  /** 提交区的按钮 */
  finish: string;
  finishPush: string | null;
  skip: string | null;
  abort: string;
  /** merge / rebase / cherry-pick / revert（放进句子里） */
  what: string;
  /** 提交区「COMMIT TO」后面的说明 */
  target: string;
}

export function opText(op: OpInfo): OpText {
  const branch = op.branch ?? "HEAD";
  const commit = op.commit ? `${op.commit.hash} ${op.commit.subject}` : op.other;
  switch (op.kind) {
    case "merge":
      return {
        head: ["Merging branch ", { b: op.other }, " into branch ", { b: branch }],
        banner: ["Merging ", { b: op.other }, " into ", { b: branch }],
        sub: null,
        yours: "Yours",
        yoursDetail: branch,
        theirs: "Theirs",
        theirsDetail: op.other,
        acceptYours: "Accept Yours",
        acceptTheirs: "Accept Theirs",
        finish: "Commit Merge",
        finishPush: "Commit Merge and Push",
        skip: null,
        abort: "Abort Merge",
        what: "merge",
        target: "merge commit",
      };
    case "rebase": {
      const step = op.step && op.total ? `commit ${op.step} of ${op.total}` : "";
      return {
        head: ["Rebasing ", { b: branch }, " onto ", { b: op.other }, step ? ` · ${step}` : ""],
        banner: ["Rebasing ", { b: branch }, " onto ", { b: op.other }],
        sub: op.commit ? [`Applying${op.step && op.total ? ` ${op.step} of ${op.total}` : ""}: `, { b: op.commit.hash }, ` ${op.commit.subject}`] : null,
        yours: "Upstream",
        yoursDetail: `${op.other} + rebased commits`,
        theirs: "Your Commit",
        theirsDetail: commit,
        acceptYours: "Accept Upstream",
        acceptTheirs: "Accept Your Commit",
        finish: "Continue Rebase",
        finishPush: null,
        skip: "Skip Commit",
        abort: "Abort Rebase",
        what: "rebase",
        target: step || "rebase",
      };
    }
    case "cherry-pick":
      return {
        head: ["Cherry-picking ", { b: op.other }, op.commit ? ` “${op.commit.subject}” onto ` : " onto ", { b: branch }],
        banner: ["Cherry-picking ", { b: op.other }, " onto ", { b: branch }],
        sub: op.commit ? [op.commit.subject] : null,
        yours: "Yours",
        yoursDetail: branch,
        theirs: "Picked",
        theirsDetail: commit,
        acceptYours: "Accept Yours",
        acceptTheirs: "Accept Picked",
        finish: "Commit Cherry-pick",
        finishPush: "Commit and Push",
        skip: null,
        abort: "Abort Cherry-pick",
        what: "cherry-pick",
        target: "cherry-pick",
      };
    case "revert":
      return {
        head: ["Reverting ", { b: op.other }, op.commit ? ` “${op.commit.subject}” on ` : " on ", { b: branch }],
        banner: ["Reverting ", { b: op.other }, " on ", { b: branch }],
        sub: op.commit ? [op.commit.subject] : null,
        yours: "Yours",
        yoursDetail: branch,
        theirs: "Revert",
        theirsDetail: `revert of ${commit}`,
        acceptYours: "Accept Yours",
        acceptTheirs: "Accept Revert",
        finish: "Commit Revert",
        finishPush: "Commit and Push",
        skip: null,
        abort: "Abort Revert",
        what: "revert",
        target: "revert",
      };
  }
}

/** 没有在进行的操作、只是有冲突文件（比如 git stash pop 冲突）时的文字 */
export const PLAIN_TEXT: OpText = {
  head: ["Unresolved conflicts"],
  banner: ["Unresolved conflicts"],
  sub: null,
  yours: "Yours",
  yoursDetail: "local",
  theirs: "Theirs",
  theirsDetail: "incoming",
  acceptYours: "Accept Yours",
  acceptTheirs: "Accept Theirs",
  finish: "Commit",
  finishPush: "Commit and Push",
  skip: null,
  abort: "",
  what: "merge",
  target: "",
};

export const segText = (segs: Seg[]): string => segs.map((s) => (typeof s === "string" ? s : s.b)).join("");
