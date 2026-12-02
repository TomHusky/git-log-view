// 调 git 命令行并解析输出。不依赖 vscode，单元测试可以直接用。

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  BRANCH_ALL,
  BRANCH_HEAD,
  type Commit,
  type CommitDetails,
  type FileChange,
  type FileStatus,
  type LogPage,
  type LogQuery,
  type RangeChange,
  type Ref,
  type WorkingChange,
  type WorkingStatus,
} from "./shared/protocol";

let gitPath = "git";

export function setGitPath(p: string | undefined): void {
  if (p) gitPath = p;
}

export class GitError extends Error {
  constructor(
    message: string,
    readonly stderr: string,
    readonly exitCode: number | null,
  ) {
    super(message);
  }
}

/** 每次调用都带上的配置：避免用户全局配置改变输出格式。 */
const BASE_ARGS = [
  "-c", "core.quotepath=off",
  "-c", "log.showSignature=false",
  "-c", "log.follow=false",
  "-c", "color.ui=false",
];

export interface GitOptions {
  /** 写到 git 的 stdin */
  input?: string;
  env?: Record<string, string>;
  /** 超时（毫秒）后结束进程，用于可能卡住的网络操作 */
  timeoutMs?: number;
}

export function gitBuffer(cwd: string, args: string[], opts: GitOptions = {}): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(gitPath, [...BASE_ARGS, ...args], {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C", ...opts.env },
      windowsHide: true,
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let timedOut = false;
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          child.kill();
        }, opts.timeoutMs)
      : undefined;
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => err.push(d));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(new GitError(`Failed to run git: ${e.message}`, "", null));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0 && !timedOut) {
        resolve(Buffer.concat(out));
      } else {
        const stderr = Buffer.concat(err).toString("utf8").trim();
        const msg = timedOut ? `git ${args[0]} timed out after ${Math.round(opts.timeoutMs! / 1000)}s` : stderr || `git ${args[0]} exited with code ${code}`;
        reject(new GitError(msg, stderr, code));
      }
    });
    if (opts.input !== undefined) child.stdin.end(opts.input);
    else child.stdin.end();
  });
}

export async function git(cwd: string, args: string[], opts?: GitOptions): Promise<string> {
  return (await gitBuffer(cwd, args, opts)).toString("utf8");
}

/** 失败时返回 null（用于「可能不存在」的查询）。 */
export async function gitOrNull(cwd: string, args: string[]): Promise<string | null> {
  try {
    return await git(cwd, args);
  } catch {
    return null;
  }
}

export async function repoRoot(dir: string): Promise<string | null> {
  const out = await gitOrNull(dir, ["rev-parse", "--show-toplevel"]);
  return out ? out.trim() : null;
}

/** .git 目录（HEAD 在这）和公共目录（refs 在这；普通仓库两者相同，worktree 不同）。 */
export async function gitDirs(root: string): Promise<{ gitDir: string; commonDir: string } | null> {
  const out = await gitOrNull(root, ["rev-parse", "--absolute-git-dir", "--git-common-dir"]);
  const [gitDir, commonDir] = out?.trim().split("\n") ?? [];
  if (!gitDir || !commonDir) return null;
  return { gitDir, commonDir: path.resolve(root, commonDir) };
}

// ---------------------------------------------------------------- 引用

export async function getRefs(root: string): Promise<Ref[]> {
  const out = await git(root, [
    "for-each-ref",
    "--format=%(objectname)%1f%(*objectname)%1f%(refname)%1f%(symref)%1f%(upstream:short)%1f%(upstream:track,nobracket)",
    "refs/heads",
    "refs/remotes",
    "refs/tags",
  ]);
  return parseRefs(out);
}

/** 解析 `%(upstream:track,nobracket)`：「ahead 1, behind 29」「gone」或空。 */
export function parseTrack(s: string): { ahead: number; behind: number; gone: boolean } {
  return {
    ahead: Number(/ahead (\d+)/.exec(s)?.[1] ?? 0),
    behind: Number(/behind (\d+)/.exec(s)?.[1] ?? 0),
    gone: s.trim() === "gone",
  };
}

function parseRefs(out: string): Ref[] {
  const refs: Ref[] = [];
  /** origin/HEAD 这类指针指向的远程分支短名：origin/main */
  const remoteDefaults = new Set<string>();
  for (const line of out.split("\n")) {
    if (!line) continue;
    const [obj, peeled, full, symref = "", upstream = "", track = ""] = line.split("\x1f");
    let type: Ref["type"];
    let name: string;
    if (full.startsWith("refs/heads/")) {
      type = "head";
      name = full.slice("refs/heads/".length);
    } else if (full.startsWith("refs/remotes/")) {
      name = full.slice("refs/remotes/".length);
      if (name.endsWith("/HEAD")) {
        // origin/HEAD 只是个指针，IDEA 也不显示；记下它指向谁，用来标默认分支
        if (symref.startsWith("refs/remotes/")) remoteDefaults.add(symref.slice("refs/remotes/".length));
        continue;
      }
      type = "remote";
    } else if (full.startsWith("refs/tags/")) {
      type = "tag";
      name = full.slice("refs/tags/".length);
    } else {
      continue;
    }
    const ref: Ref = { name, full, type, hash: peeled || obj };
    if (type === "head" && upstream) ref.track = { upstream, ...parseTrack(track) };
    refs.push(ref);
  }
  for (const r of refs) {
    if (r.type !== "head") continue;
    const up = r.track?.upstream;
    if ((up && remoteDefaults.has(up)) || [...remoteDefaults].some((d) => d.slice(d.indexOf("/") + 1) === r.name)) r.isDefault = true;
  }
  return refs;
}

export async function getHead(root: string): Promise<{ hash: string | null; branch: string | null }> {
  const [hash, branch] = await Promise.all([
    gitOrNull(root, ["rev-parse", "--verify", "-q", "HEAD"]),
    gitOrNull(root, ["symbolic-ref", "-q", "--short", "HEAD"]),
  ]);
  return { hash: hash?.trim() || null, branch: branch?.trim() || null };
}

export async function getUserName(root: string): Promise<string> {
  return (await gitOrNull(root, ["config", "user.name"]))?.trim() ?? "";
}

// ---------------------------------------------------------------- 提交列表

const LOG_FORMAT = "--format=%x1e%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%s";

function parseLog(out: string): Commit[] {
  const commits: Commit[] = [];
  for (const rec of out.split("\x1e")) {
    if (!rec.trim()) continue;
    const f = rec.split("\x1f");
    if (f.length < 6) continue;
    commits.push({
      hash: f[0].trim(),
      parents: f[1] ? f[1].split(" ").filter(Boolean) : [],
      author: f[2],
      email: f[3],
      date: Number(f[4]),
      subject: f.slice(5).join("\x1f").replace(/\n+$/, ""),
    });
  }
  return commits;
}

/** 这些过滤会让 git 跳过中间的提交，父子关系断开，画出来的图就是错的。 */
function graphAllowed(q: LogQuery): boolean {
  return !q.author && !q.search && !q.since && !(q.path && q.follow);
}

function buildLogArgs(q: LogQuery, headHash: string | null, skip: number, count: number): string[] {
  const args = ["log", "--date-order", LOG_FORMAT, `--skip=${skip}`, `--max-count=${count}`];
  const graph = graphAllowed(q);
  if (q.author || q.search) args.push("--regexp-ignore-case", "--fixed-strings");
  if (q.author) args.push(`--author=${q.author}`);
  if (q.search) args.push(`--grep=${q.search}`);
  if (q.since) args.push(`--since=${q.since}`);
  // 按路径过滤时要求 git 改写父提交（跳过没动这个路径的提交后仍连得上），图才画得对。
  if (q.path && graph) args.push("--parents");
  if (q.path && q.follow) args.push("--follow");

  if (q.branch === BRANCH_ALL) {
    args.push("--branches", "--remotes", "--tags");
    if (headHash) args.push("HEAD"); // 游离 HEAD 也要算进来；空仓库没有 HEAD
  } else if (q.branch === BRANCH_HEAD) {
    args.push("HEAD");
  } else {
    args.push(q.branch);
  }
  args.push("--");
  if (q.path) args.push(q.path);
  return args;
}

const HEX_RE = /^[0-9a-f]{4,64}$/i;

export async function getLogPage(
  root: string,
  q: LogQuery,
  headHash: string | null,
  skip: number,
  count: number,
): Promise<LogPage> {
  const graph = graphAllowed(q);
  if (!headHash && q.branch === BRANCH_HEAD) {
    return { commits: [], nextSkip: 0, hasMore: false, graph };
  }
  let commits: Commit[];
  try {
    commits = parseLog(await git(root, buildLogArgs(q, headHash, skip, count)));
  } catch (e) {
    // 空仓库里 --branches 什么都没有时 git 会报错，按空列表处理。
    if (e instanceof GitError && !headHash) return { commits: [], nextSkip: 0, hasMore: false, graph };
    throw e;
  }
  const page: LogPage = { commits, nextSkip: skip + commits.length, hasMore: commits.length === count, graph };

  // 搜索框里填的像哈希：额外按哈希查一次，查到就放在第一页最前面。
  if (skip === 0 && q.search && HEX_RE.test(q.search.trim())) {
    const hash = (await gitOrNull(root, ["rev-parse", "--verify", "-q", `${q.search.trim()}^{commit}`]))?.trim();
    if (hash && !commits.some((c) => c.hash === hash)) {
      const one = parseLog(await git(root, ["log", "-1", LOG_FORMAT, hash, "--"]));
      page.commits = [...one, ...commits];
    }
  }
  return page;
}

// ---------------------------------------------------------------- 提交详情

const STATUS_SET = new Set(["A", "M", "D", "R", "C", "T", "U", "X"]);

/** 解析 `git diff-tree -z --name-status` 的输出。 */
export function parseNameStatus(out: string): FileChange[] {
  const parts = out.split("\0");
  const files: FileChange[] = [];
  let i = 0;
  while (i < parts.length) {
    const code = parts[i++];
    if (!code) continue;
    const letter = code[0];
    const status = (STATUS_SET.has(letter) ? letter : "M") as FileStatus;
    if (status === "R" || status === "C") {
      const oldPath = parts[i++];
      const path = parts[i++];
      if (path === undefined) break;
      files.push({ status, path, oldPath });
    } else {
      const path = parts[i++];
      if (path === undefined) break;
      files.push({ status, path });
    }
  }
  return files;
}

export async function getCommitDetails(root: string, hash: string, parentIndex: number): Promise<CommitDetails> {
  const head = await git(root, [
    "show",
    "-s",
    "--format=%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%cn%x1f%ce%x1f%ct%x1f%B",
    hash,
    "--",
  ]);
  const f = head.split("\x1f");
  const parents = f[1] ? f[1].split(" ").filter(Boolean) : [];
  const comparedTo = parents.length ? parents[Math.min(Math.max(parentIndex, 0), parents.length - 1)] : null;
  const diffArgs = comparedTo
    ? ["diff-tree", "-r", "-M", "-z", "--no-commit-id", "--name-status", comparedTo, f[0]]
    : ["diff-tree", "-r", "-M", "-z", "--no-commit-id", "--name-status", "--root", f[0]];
  const files = parseNameStatus(await git(root, diffArgs));
  return {
    hash: f[0],
    parents,
    author: f[2],
    authorEmail: f[3],
    authorDate: Number(f[4]),
    committer: f[5],
    committerEmail: f[6],
    committerDate: Number(f[7]),
    message: f.slice(8).join("\x1f").replace(/\s+$/, ""),
    comparedTo,
    files,
  };
}

// ---------------------------------------------------------------- 多选提交

/**
 * 把几个提交（从旧到新）各自的改动合成一份：同一个文件只出现一次，
 * 新增后又删掉的不出现，改了名的跟着新名字走、保留最初的旧名。
 */
export function combineChanges(perCommit: { hash: string; parent: string | null; files: FileChange[] }[]): RangeChange[] {
  const map = new Map<string, RangeChange>();
  for (const c of perCommit) {
    for (const f of c.files) {
      const key = f.status === "R" && f.oldPath ? f.oldPath : f.path;
      const prev = map.get(key);
      if (!prev) {
        map.set(f.path, { ...f, from: f.status === "A" ? null : c.parent, to: c.hash });
        continue;
      }
      map.delete(key);
      prev.to = c.hash;
      if (f.status === "D") {
        if (prev.status === "A") continue; // 范围内新增又删除：等于没有
        prev.status = "D";
        if (prev.oldPath) {
          // 先改名再删：对应的是改名前的那个文件
          prev.path = prev.oldPath;
          delete prev.oldPath;
        }
      } else if (f.status === "R") {
        if (prev.status !== "A") {
          prev.oldPath = prev.oldPath ?? key;
          prev.status = "R";
        }
        prev.path = f.path;
      } else if (prev.status === "D") {
        prev.status = "M"; // 删了又加回来
      } else if (prev.status !== "A" && prev.status !== "R") {
        prev.status = "M";
      }
      map.set(prev.path, prev);
    }
  }
  return [...map.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** 选中的几个提交（列表顺序，新的在前）合起来改了哪些文件；合并提交按第一父提交算。 */
export async function getMultiDetails(root: string, commits: { hash: string; parent: string | null }[]): Promise<RangeChange[]> {
  const oldestFirst = [...commits].reverse();
  const per: { hash: string; parent: string | null; files: FileChange[] }[] = new Array(oldestFirst.length);
  let next = 0;
  // 同时最多 8 个 git 进程，选几百个提交也不会把机器拖慢
  const worker = async (): Promise<void> => {
    while (next < oldestFirst.length) {
      const i = next++;
      const { hash, parent } = oldestFirst[i];
      const args = parent
        ? ["diff-tree", "-r", "-M", "-z", "--no-commit-id", "--name-status", parent, hash]
        : ["diff-tree", "-r", "-M", "-z", "--no-commit-id", "--name-status", "--root", hash];
      per[i] = { hash, parent, files: parseNameStatus(await git(root, args)) };
    }
  };
  await Promise.all(Array.from({ length: Math.min(8, oldestFirst.length) }, worker));
  return combineChanges(per);
}

/** 读某个版本的文件内容；文件在该版本不存在时返回空。 */
export async function readBlob(root: string, ref: string, relPath: string): Promise<Uint8Array> {
  if (!ref) return new Uint8Array(0);
  try {
    return await gitBuffer(root, ["cat-file", "blob", `${ref}:${relPath}`]);
  } catch {
    return new Uint8Array(0);
  }
}

// ---------------------------------------------------------------- 未提交的改动

const CONFLICT_CODES = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);

/**
 * 解析 `git status --porcelain=v1 -z`。暂存区和工作区的状态合并成一个（IDEA 的提交视图也不区分暂存与否），
 * 重命名的记录是「新路径\0旧路径\0」。
 */
export function parseStatus(out: string): WorkingChange[] {
  const parts = out.split("\0");
  const changes: WorkingChange[] = [];
  let i = 0;
  while (i < parts.length) {
    const rec = parts[i++];
    if (rec.length < 4) continue;
    const xy = rec.slice(0, 2);
    const p = rec.slice(3);
    const x = xy[0];
    const y = xy[1];
    if (xy === "!!") continue;
    let status: WorkingStatus;
    let oldPath: string | undefined;
    if (xy === "??") status = "?";
    else if (CONFLICT_CODES.has(xy)) status = "U";
    else if (x === "R" || x === "C") {
      oldPath = parts[i++];
      // 复制（C）的原文件还在，当成新增
      status = x === "R" ? "R" : "A";
      if (x === "C") oldPath = undefined;
    } else if (x === "D" || y === "D") status = "D";
    else if (x === "A") status = "A";
    else if (x === "T" || y === "T") status = "T";
    else status = "M";
    changes.push(oldPath ? { path: p, oldPath, status } : { path: p, status });
  }
  return changes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

export async function getStatus(root: string): Promise<WorkingChange[]> {
  return parseStatus(await git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]));
}

/** 路径按字面处理（文件名里的 * ? [ : 不当通配符） */
const LITERAL = { GIT_LITERAL_PATHSPECS: "1" };

/** 某个改动涉及的路径：重命名要同时带上新旧两个路径，否则提交后旧文件还在 */
function changePaths(c: WorkingChange): string[] {
  return c.oldPath ? [c.path, c.oldPath] : [c.path];
}

export async function lastCommitMessage(root: string): Promise<string> {
  try {
    return (await git(root, ["log", "-1", "--format=%B", "HEAD", "--"])).replace(/\s+$/, "");
  } catch {
    return "";
  }
}

/**
 * 只提交勾选的改动（IDEA 的语义）：提交的是这些文件在工作区里的内容，没勾选的文件不受影响，
 * 即使它们已经暂存了也不会被带进这次提交（git commit --only）。
 * 勾选了未跟踪的文件时先 git add。amend 且没有勾选文件时只改提交信息。
 */
export async function commitChanges(
  root: string,
  opts: { message: string; changes: WorkingChange[]; amend: boolean },
): Promise<string> {
  const untracked = opts.changes.filter((c) => c.status === "?").map((c) => c.path);
  const paths = [...new Set(opts.changes.flatMap(changePaths))];
  if (!paths.length && !opts.amend) throw new GitError("No files selected to commit", "", null);
  if (!opts.message.trim()) throw new GitError("Commit message is empty", "", null);

  // 合并 / 拣选 / 还原进行中：git 不允许只提交部分文件（partial commit），勾选的文件（含解决完的冲突）加进暂存区后整体提交
  let merging = false;
  for (const ref of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD"]) {
    if ((await gitOrNull(root, ["rev-parse", "-q", "--verify", ref]))?.trim()) merging = true;
  }
  if (merging) {
    if (opts.amend) throw new GitError("Cannot amend while a merge is in progress", "", null);
    for (const c of opts.changes.filter((x) => x.status === "U")) {
      let text = "";
      try {
        text = fs.readFileSync(path.join(root, c.path), "utf8");
      } catch {
        continue; // 冲突里被删掉的一方
      }
      if (/^<{7}( |$)/m.test(text) && /^>{7}( |$)/m.test(text)) throw new GitError(`${c.path} still has conflict markers; resolve them first`, "", null);
    }
  }

  if (untracked.length && !merging) {
    await git(root, ["add", "--pathspec-from-file=-", "--pathspec-file-nul"], { input: untracked.join("\0"), env: LITERAL });
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "git-log-view-"));
  const msgFile = path.join(dir, "COMMIT_MSG");
  try {
    fs.writeFileSync(msgFile, opts.message);
    if (merging) {
      // 已跟踪的改动全部带上（含解决冲突时删掉的文件——它们已经不在暂存区里，按路径 add 会报 pathspec 不匹配），勾选的新文件也加进去
      await git(root, ["add", "-u"]);
      if (untracked.length) {
        await git(root, ["add", "--pathspec-from-file=-", "--pathspec-file-nul"], { input: untracked.join("\0"), env: LITERAL });
      }
      await git(root, ["commit", "--cleanup=whitespace", "-F", msgFile]);
      return (await git(root, ["rev-parse", "HEAD"])).trim();
    }
    // 用 -F 文件而不是 -m：多行、以 - 开头的信息都原样保留；cleanup=whitespace 不会吃掉 # 开头的行
    const args = ["commit", "--only", "--cleanup=whitespace", "-F", msgFile];
    if (opts.amend) args.push("--amend");
    if (paths.length) {
      args.push("--pathspec-from-file=-", "--pathspec-file-nul");
      await git(root, args, { input: paths.join("\0"), env: LITERAL });
    } else {
      await git(root, args);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return (await git(root, ["rev-parse", "HEAD"])).trim();
}

/**
 * 回滚到 HEAD 的版本。新增的文件只取消跟踪、留在磁盘上（不删用户的文件）；
 * 重命名的：旧文件恢复，新文件取消跟踪。未跟踪和冲突的文件不处理。
 */
export async function rollbackChanges(root: string, changes: WorkingChange[]): Promise<void> {
  const untrack: string[] = [];
  const restore: string[] = [];
  for (const c of changes) {
    if (c.status === "A") untrack.push(c.path);
    else if (c.status === "R") {
      untrack.push(c.path);
      restore.push(c.oldPath!);
    } else if (c.status === "M" || c.status === "D" || c.status === "T") restore.push(c.path);
  }
  if (untrack.length) {
    await git(root, ["rm", "--cached", "-q", "--pathspec-from-file=-", "--pathspec-file-nul"], {
      input: untrack.join("\0"),
      env: LITERAL,
    });
  }
  if (restore.length) {
    await git(root, ["restore", "--source=HEAD", "--staged", "--worktree", "--pathspec-from-file=-", "--pathspec-file-nul"], {
      input: restore.join("\0"),
      env: LITERAL,
    });
  }
}

export interface PushTarget {
  branch: string;
  /** 已有上游：origin/main；没有时为 null */
  upstream: string | null;
  /** 推到哪个远程：有上游时是上游的远程，没有时用 origin（没有 origin 就用第一个） */
  remote: string | null;
  /** 待推送的提交数（没有上游时为 null） */
  ahead: number | null;
}

/** 推送某个本地分支（不传就是当前分支）会推到哪里；游离 HEAD 返回 null */
export async function pushTarget(root: string, branchName?: string): Promise<PushTarget | null> {
  const branch = branchName ?? (await getHead(root)).branch;
  if (!branch) return null;
  const upstream = (await gitOrNull(root, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", `${branch}@{u}`]))?.trim() || null;
  const remotes = ((await gitOrNull(root, ["remote"])) ?? "").split("\n").filter(Boolean);
  const remote = upstream ? upstream.slice(0, upstream.indexOf("/")) : remotes.includes("origin") ? "origin" : (remotes[0] ?? null);
  let ahead: number | null = null;
  if (upstream) ahead = Number((await gitOrNull(root, ["rev-list", "--count", `${upstream}..${branch}`]))?.trim() ?? 0);
  return { branch, upstream, remote, ahead };
}

/** 推送分支：有上游时推到上游，没有时推到 remote 的同名分支并设为上游。refspec 写全，推的一定是这个分支 */
export async function pushBranch(root: string, target: PushTarget): Promise<void> {
  const args = target.upstream
    ? ["push", target.remote!, `refs/heads/${target.branch}:refs/heads/${target.upstream.slice(target.remote!.length + 1)}`]
    : ["push", "-u", target.remote!, `refs/heads/${target.branch}:refs/heads/${target.branch}`];
  await git(root, args, NET);
}

// ---------------------------------------------------------------- 分支操作（Git Log 左边分支树的右键菜单）

/** 网络操作（推送、拉取、删除远程分支）最多等 3 分钟 */
const NET = { timeoutMs: 180000 };

/** 分支名是否合法（git check-ref-format --branch），不合法时返回 git 的说法 */
export async function checkBranchName(root: string, name: string): Promise<string | null> {
  if (!name.trim()) return "Branch name is empty";
  try {
    await git(root, ["check-ref-format", "--branch", name]);
    return null;
  } catch {
    return `"${name}" is not a valid branch name`;
  }
}

export async function branchExists(root: string, name: string): Promise<boolean> {
  return (await gitOrNull(root, ["rev-parse", "--verify", "-q", `refs/heads/${name}`])) !== null;
}

/** 签出本地分支 */
export async function checkoutBranch(root: string, name: string): Promise<void> {
  await git(root, ["switch", name]);
}

/** 签出远程分支：本地已有同名分支就签出它，否则新建一个跟踪这个远程分支的本地分支。返回本地分支名 */
export async function checkoutRemoteBranch(root: string, remoteBranch: string): Promise<string> {
  const local = remoteBranch.slice(remoteBranch.indexOf("/") + 1);
  if (await branchExists(root, local)) await git(root, ["switch", local]);
  else await git(root, ["switch", "--track", "-c", local, `refs/remotes/${remoteBranch}`]);
  return local;
}

/** 签出某个提交（标签），HEAD 变成游离状态 */
export async function checkoutDetached(root: string, rev: string): Promise<void> {
  await git(root, ["switch", "--detach", rev]);
}

/** 从某个位置新建分支并签出 */
export async function createBranch(root: string, name: string, start: string): Promise<void> {
  await git(root, ["switch", "-c", name, start]);
}

export async function renameBranch(root: string, from: string, to: string): Promise<void> {
  await git(root, ["branch", "-m", from, to]);
}

/** 删除本地分支；没有完全合并时 git 会拒绝，返回 "unmerged" 让界面问要不要强制删 */
export async function deleteBranch(root: string, name: string, force: boolean): Promise<"ok" | "unmerged"> {
  try {
    await git(root, ["branch", force ? "-D" : "-d", name]);
    return "ok";
  } catch (e) {
    if (!force && e instanceof GitError && /not fully merged/i.test(e.stderr)) return "unmerged";
    throw e;
  }
}

/** 删除远程分支 origin/x（会推送到远程） */
export async function deleteRemoteBranch(root: string, remoteBranch: string): Promise<void> {
  const i = remoteBranch.indexOf("/");
  await git(root, ["push", remoteBranch.slice(0, i), "--delete", remoteBranch.slice(i + 1)], NET);
}

export async function deleteTag(root: string, name: string): Promise<void> {
  await git(root, ["tag", "-d", name]);
}

/** 把某个分支 / 标签合并到当前分支；有冲突时返回 "conflict"（合并停在一半，冲突在左边「提交」视图里解决） */
export async function mergeIntoCurrent(root: string, rev: string): Promise<"ok" | "conflict"> {
  // 用短名字合并：合并信息才是「Merge branch 'dev'」而不是「Merge branch 'refs/heads/dev'」
  const short = rev.replace(/^refs\/(heads|remotes)\//, "");
  try {
    await git(root, ["merge", "--no-edit", short]);
    return "ok";
  } catch (e) {
    if (await gitOrNull(root, ["rev-parse", "-q", "--verify", "MERGE_HEAD"])) return "conflict";
    throw e;
  }
}

/**
 * 更新本地分支（从它的上游拉取，只做快进）：
 * 当前分支用 git pull --ff-only；别的分支用 git fetch <远程> <远程分支>:<本地分支>，不用切过去。
 * 本地和上游分叉了快进不了时 git 会报错，交给界面提示。
 */
export async function updateBranch(root: string, name: string): Promise<void> {
  const target = await pushTarget(root, name);
  if (!target?.upstream) throw new GitError(`Branch ${name} has no upstream to update from`, "", null);
  const remoteBranch = target.upstream.slice(target.remote!.length + 1);
  const current = (await getHead(root)).branch === name;
  if (current) await git(root, ["pull", "--ff-only", target.remote!, remoteBranch], NET);
  else await git(root, ["fetch", target.remote!, `refs/heads/${remoteBranch}:refs/heads/${name}`], NET);
}

/** 获取所有远程的更新，顺便清掉远程已删除的分支 */
export async function fetchAll(root: string): Promise<void> {
  await git(root, ["fetch", "--all", "--prune"], NET);
}

// ---------------------------------------------------------------- 左侧「提交」视图的项目行

/** 本地分支的上游和领先 / 落后数；没有上游时返回 null（数字是上次 fetch 时的，fetch 之后才准） */
export async function getUpstreamTrack(root: string, branch: string): Promise<{ upstream: string; ahead: number; behind: number; gone: boolean } | null> {
  const out = (await gitOrNull(root, ["for-each-ref", "--format=%(upstream:short)%1f%(upstream:track,nobracket)", `refs/heads/${branch}`])) ?? "";
  const [upstream = "", track = ""] = out.replace(/\n$/, "").split("\x1f");
  return upstream ? { upstream, ...parseTrack(track) } : null;
}

export interface PullResult {
  status: "updated" | "upToDate" | "skipped";
  /** 拉下来的提交数 */
  commits: number;
  /** skipped 的原因 */
  reason?: string;
}

/** 更新当前分支（pull --ff-only）。游离 HEAD、没有上游时跳过；分叉了快进不了时抛错 */
export async function pullCurrent(root: string): Promise<PullResult> {
  const before = await getHead(root);
  if (!before.branch) return { status: "skipped", commits: 0, reason: "HEAD is detached" };
  if (!(await getUpstreamTrack(root, before.branch))) return { status: "skipped", commits: 0, reason: `${before.branch} has no upstream` };
  await updateBranch(root, before.branch);
  const after = (await getHead(root)).hash;
  if (!before.hash || !after || before.hash === after) return { status: "upToDate", commits: 0 };
  const n = Number((await git(root, ["rev-list", "--count", `${before.hash}..${after}`])).trim());
  return { status: "updated", commits: n };
}

/** 分支菜单用：本地分支和远程分支的短名 */
export async function listBranches(root: string): Promise<{ local: string[]; remote: string[] }> {
  const refs = await getRefs(root);
  return {
    local: refs.filter((r) => r.type === "head").map((r) => r.name),
    remote: refs.filter((r) => r.type === "remote").map((r) => r.name),
  };
}
