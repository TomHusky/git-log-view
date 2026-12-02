// 合并 / 变基 / 拣选 / 还原停在冲突上时的 git 操作：认出正在做什么、列出冲突文件、整文件取一边、
// 重新打开冲突、放弃、继续变基。不依赖 vscode，单元测试可以直接用。

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { git, gitBuffer, gitDirs, gitOrNull } from "./git";
import type { ConflictFile, OpInfo, OpKind, SideState } from "./shared/protocol";

/** 路径按字面处理（文件名里的 * ? [ : 不当通配符） */
const LITERAL = { GIT_LITERAL_PATHSPECS: "1" };

const readText = (f: string): string | null => {
  try {
    return fs.readFileSync(f, "utf8");
  } catch {
    return null;
  }
};

/** git 准备好的提交信息：去掉 # 开头的注释行（「# Conflicts:」那些）和末尾空白 */
export function cleanMessage(text: string): string {
  return text
    .split(/\r?\n/)
    .filter((l) => !l.startsWith("#"))
    .join("\n")
    .replace(/\s+$/, "");
}

/** 合并信息里认出合并进来的是谁：Merge branch 'develop' into x / Merge remote-tracking branch 'origin/x' / Merge tag / commit */
export function mergeSource(message: string): string | null {
  const m = /^Merge (?:remote-tracking )?(?:branch|branches|tag|commit) '([^']+)'/.exec(message);
  return m ? m[1].replace(/^refs\/(heads|remotes|tags)\//, "") : null;
}

/** 某个提交上的分支名：优先本地分支，其次远程分支，都没有就用短哈希 */
async function refName(root: string, hash: string): Promise<string> {
  if (!hash) return "";
  const out = await gitOrNull(root, ["for-each-ref", "--points-at", hash, "--format=%(refname)", "refs/heads", "refs/remotes"]);
  const refs = (out ?? "").split("\n").filter(Boolean);
  const local = refs.find((r) => r.startsWith("refs/heads/"));
  if (local) return local.slice("refs/heads/".length);
  const remote = refs.find((r) => r.startsWith("refs/remotes/") && !r.endsWith("/HEAD"));
  if (remote) return remote.slice("refs/remotes/".length);
  return hash.slice(0, 7);
}

async function commitInfo(root: string, rev: string): Promise<{ hash: string; subject: string; body: string } | undefined> {
  const out = await gitOrNull(root, ["log", "-1", "--format=%h%x00%s%x00%B", rev, "--"]);
  if (!out) return undefined;
  const [hash, subject, body] = out.split("\0");
  return { hash, subject, body: (body ?? "").replace(/\s+$/, "") };
}

/** 正在进行的合并 / 变基 / 拣选 / 还原；没有返回 null */
export async function getOperation(root: string): Promise<OpInfo | null> {
  const dirs = await gitDirs(root);
  if (!dirs) return null;
  const g = dirs.gitDir;
  const file = (...p: string[]): string => path.join(g, ...p);
  const branch = (await gitOrNull(root, ["symbolic-ref", "-q", "--short", "HEAD"]))?.trim() || null;
  let op: OpInfo | null = null;

  const mergeHead = readText(file("MERGE_HEAD"))?.split("\n")[0].trim();
  // rebase-apply 也是 git am 的目录（有 applying 文件），那个不管
  const rebaseDir = fs.existsSync(file("rebase-merge")) ? file("rebase-merge") : fs.existsSync(file("rebase-apply")) && !fs.existsSync(file("rebase-apply", "applying")) ? file("rebase-apply") : null;
  const pick = readText(file("CHERRY_PICK_HEAD"))?.trim();
  const revert = readText(file("REVERT_HEAD"))?.trim();

  if (mergeHead) {
    const message = cleanMessage(readText(file("MERGE_MSG")) ?? "");
    op = { kind: "merge", branch, other: mergeSource(message) ?? mergeHead.slice(0, 7), message: message || `Merge commit '${mergeHead.slice(0, 7)}'`, reopenable: [] };
  } else if (rebaseDir) {
    const isMerge = rebaseDir.endsWith("rebase-merge");
    const rd = (f: string): string => (readText(path.join(rebaseDir, f)) ?? "").trim();
    const headName = rd("head-name").replace(/^refs\/heads\//, "");
    const step = Number(rd(isMerge ? "msgnum" : "next"));
    const total = Number(rd(isMerge ? "end" : "last"));
    const cur = readText(file("REBASE_HEAD"))?.trim() || rd("stopped-sha");
    const info = cur ? await commitInfo(root, cur) : undefined;
    op = {
      kind: "rebase",
      branch: headName && headName !== "detached HEAD" ? headName : branch,
      other: await refName(root, rd("onto")),
      commit: info ? { hash: info.hash, subject: info.subject } : undefined,
      step: Number.isFinite(step) && step > 0 ? step : undefined,
      total: Number.isFinite(total) && total > 0 ? total : undefined,
      message: info?.body ?? "",
      reopenable: [],
    };
  } else if (pick || revert) {
    const kind: OpKind = pick ? "cherry-pick" : "revert";
    const info = await commitInfo(root, (pick || revert)!);
    const message = cleanMessage(readText(file("MERGE_MSG")) ?? "") || info?.body || "";
    op = { kind, branch, other: info?.hash ?? (pick || revert)!.slice(0, 7), commit: info ? { hash: info.hash, subject: info.subject } : undefined, message, reopenable: [] };
  }
  if (!op) return null;
  // git 记着解决之前的样子（resolve-undo），这些文件可以重新打开冲突
  const undo = await gitOrNull(root, ["ls-files", "--resolve-undo", "-z"]);
  op.reopenable = [...new Set((undo ?? "").split("\0").filter(Boolean).map((rec) => rec.slice(rec.indexOf("\t") + 1)))].sort();
  return op;
}

// ---------------------------------------------------------------- 冲突文件

interface Stages {
  1?: string;
  2?: string;
  3?: string;
}

/** git ls-files -u：每个冲突文件在暂存区里的三个版本（1 = 共同祖先，2 = 你的，3 = 他们的） */
async function unmergedStages(root: string): Promise<Map<string, Stages>> {
  const out = await git(root, ["ls-files", "-u", "-z"]);
  const map = new Map<string, Stages>();
  for (const rec of out.split("\0")) {
    if (!rec) continue;
    const tab = rec.indexOf("\t");
    const [, sha, stage] = rec.slice(0, tab).split(" ");
    const p = rec.slice(tab + 1);
    const s = map.get(p) ?? {};
    s[Number(stage) as 1 | 2 | 3] = sha;
    map.set(p, s);
  }
  return map;
}

const binaryCache = new Map<string, boolean>();

/** 前 8000 个字节里有 0 就当二进制（和 git 的判断一样） */
async function isBinaryBlob(root: string, sha: string): Promise<boolean> {
  const hit = binaryCache.get(sha);
  if (hit !== undefined) return hit;
  const buf = await gitBuffer(root, ["cat-file", "blob", sha]);
  const bin = buf.subarray(0, 8000).includes(0);
  binaryCache.set(sha, bin);
  return bin;
}

export async function listConflicts(root: string): Promise<ConflictFile[]> {
  const stages = await unmergedStages(root);
  const side = (s: Stages, n: 2 | 3): SideState => (s[n] ? (s[1] ? "Modified" : "Added") : "Deleted");
  const out: ConflictFile[] = [];
  for (const [p, s] of stages) {
    let binary = false;
    for (const sha of [s[1], s[2], s[3]]) if (sha && (await isBinaryBlob(root, sha))) binary = true;
    out.push({ path: p, yours: side(s, 2), theirs: side(s, 3), binary });
  }
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

export interface MergeInput {
  /** 某一边没有这个文件（删了 / 新加的）时为 null */
  base: string | null;
  ours: string | null;
  theirs: string | null;
  binary: boolean;
}

/** 合并编辑器要的三个版本，从暂存区的 1 / 2 / 3 号版本读 */
export async function readMergeInput(root: string, rel: string): Promise<MergeInput | null> {
  const s = (await unmergedStages(root)).get(rel);
  if (!s) return null;
  const read = async (sha?: string): Promise<Buffer | null> => (sha ? gitBuffer(root, ["cat-file", "blob", sha]) : null);
  const [b, o, t] = await Promise.all([read(s[1]), read(s[2]), read(s[3])]);
  const binary = [b, o, t].some((x) => x?.subarray(0, 8000).includes(0));
  const text = (x: Buffer | null): string | null => (x ? x.toString("utf8") : null);
  return { base: text(b), ours: text(o), theirs: text(t), binary };
}

/**
 * 整个文件取一边（IDEA 的 Accept Yours / Accept Theirs）：那一边有这个文件就用它的版本并 git add，
 * 那一边删掉了就 git rm。ours = 暂存区 2 号版本（变基时是上游那边），theirs = 3 号版本。
 */
export async function acceptSide(root: string, paths: string[], side: "ours" | "theirs"): Promise<void> {
  const stages = await unmergedStages(root);
  const keep: string[] = [];
  const remove: string[] = [];
  for (const p of paths) {
    const s = stages.get(p);
    if (!s) continue;
    if (s[side === "ours" ? 2 : 3]) keep.push(p);
    else remove.push(p);
  }
  const input = (ps: string[]): { input: string; env: Record<string, string> } => ({ input: ps.join("\0"), env: LITERAL });
  if (keep.length) {
    await git(root, ["checkout", `--${side}`, "--pathspec-from-file=-", "--pathspec-file-nul"], input(keep));
    await git(root, ["add", "--pathspec-from-file=-", "--pathspec-file-nul"], input(keep));
  }
  if (remove.length) await git(root, ["rm", "-q", "-f", "--pathspec-from-file=-", "--pathspec-file-nul"], input(remove));
}

/** 合并编辑器点了 Apply：写入结果并 git add */
export async function saveResolved(root: string, rel: string, content: string): Promise<void> {
  fs.writeFileSync(path.join(root, rel), content);
  await git(root, ["add", "--pathspec-from-file=-", "--pathspec-file-nul"], { input: rel, env: LITERAL });
}

/** 已经解决的文件恢复成冲突状态（git checkout -m，用 git 记着的 resolve-undo 信息） */
export async function reopenConflict(root: string, paths: string[]): Promise<void> {
  await git(root, ["checkout", "-m", "--pathspec-from-file=-", "--pathspec-file-nul"], { input: paths.join("\0"), env: LITERAL });
}

export async function abortOperation(root: string, kind: OpKind): Promise<void> {
  await git(root, [kind, "--abort"]);
}

export type ContinueResult = "done" | "conflict" | "stopped";

/** 变基停下之后的结果：做完了 / 又遇到冲突 / 停在别的地方（比如 edit） */
async function rebaseState(root: string): Promise<ContinueResult> {
  const op = await getOperation(root);
  if (!op || op.kind !== "rebase") return "done";
  const unmerged = await git(root, ["ls-files", "-u"]);
  return unmerged.trim() ? "conflict" : "stopped";
}

/**
 * 继续变基：先把改动都加进暂存区，用传进来的提交信息继续（编辑器换成把信息拷进去的命令）；
 * 又遇到冲突不算失败，返回 "conflict"。
 */
export async function continueRebase(root: string, message: string): Promise<ContinueResult> {
  await git(root, ["add", "-u"]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "git-log-view-"));
  const msgFile = path.join(dir, "MSG");
  try {
    fs.writeFileSync(msgFile, message.trim() ? `${message.trim()}\n` : "");
    const editor = message.trim() ? `cp '${msgFile.replace(/'/g, "'\\''")}'` : "true";
    await git(root, ["-c", `core.editor=${editor}`, "rebase", "--continue"], { env: { GIT_EDITOR: editor } });
  } catch (e) {
    const st = await rebaseState(root);
    if (st !== "done") return st;
    throw e;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return rebaseState(root);
}

/** 跳过当前这个提交（rebase --skip），后面的提交可能又冲突 */
export async function skipRebase(root: string): Promise<ContinueResult> {
  try {
    await git(root, ["-c", "core.editor=true", "rebase", "--skip"], { env: { GIT_EDITOR: "true" } });
  } catch (e) {
    const st = await rebaseState(root);
    if (st !== "done") return st;
    throw e;
  }
  return rebaseState(root);
}

/** 合并 / 拣选 / 还原进行中：提交时要整体提交（git 不允许只提交一部分） */
export async function inCommitOperation(root: string): Promise<boolean> {
  const dirs = await gitDirs(root);
  if (!dirs) return false;
  return ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD"].some((f) => fs.existsSync(path.join(dirs.gitDir, f)));
}
