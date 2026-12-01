// 调 git 命令行并解析输出。不依赖 vscode，单元测试可以直接用。

import { spawn } from "node:child_process";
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
  type Ref,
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

export function gitBuffer(cwd: string, args: string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(gitPath, [...BASE_ARGS, ...args], {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" },
      windowsHide: true,
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => err.push(d));
    child.on("error", (e) => reject(new GitError(`无法运行 git：${e.message}`, "", null)));
    child.on("close", (code) => {
      if (code === 0) {
        resolve(Buffer.concat(out));
      } else {
        const stderr = Buffer.concat(err).toString("utf8").trim();
        reject(new GitError(stderr || `git ${args[0]} 退出码 ${code}`, stderr, code));
      }
    });
  });
}

export async function git(cwd: string, args: string[]): Promise<string> {
  return (await gitBuffer(cwd, args)).toString("utf8");
}

/** 失败时返回 null（用于「可能不存在」的查询）。 */
async function gitOrNull(cwd: string, args: string[]): Promise<string | null> {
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
    "--format=%(objectname)%1f%(*objectname)%1f%(refname)",
    "refs/heads",
    "refs/remotes",
    "refs/tags",
  ]);
  return parseRefs(out);
}

export function parseRefs(out: string): Ref[] {
  const refs: Ref[] = [];
  for (const line of out.split("\n")) {
    if (!line) continue;
    const [obj, peeled, full] = line.split("\x1f");
    let type: Ref["type"];
    let name: string;
    if (full.startsWith("refs/heads/")) {
      type = "head";
      name = full.slice("refs/heads/".length);
    } else if (full.startsWith("refs/remotes/")) {
      name = full.slice("refs/remotes/".length);
      if (name.endsWith("/HEAD")) continue; // origin/HEAD 只是个指针，IDEA 也不显示
      type = "remote";
    } else if (full.startsWith("refs/tags/")) {
      type = "tag";
      name = full.slice("refs/tags/".length);
    } else {
      continue;
    }
    refs.push({ name, full, type, hash: peeled || obj });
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

export function parseLog(out: string): Commit[] {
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
export function graphAllowed(q: LogQuery): boolean {
  return !q.author && !q.search && !q.since && !(q.path && q.follow);
}

export function buildLogArgs(q: LogQuery, headHash: string | null, skip: number, count: number): string[] {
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

/** 读某个版本的文件内容；文件在该版本不存在时返回空。 */
export async function readBlob(root: string, ref: string, relPath: string): Promise<Uint8Array> {
  if (!ref) return new Uint8Array(0);
  try {
    return await gitBuffer(root, ["cat-file", "blob", `${ref}:${relPath}`]);
  } catch {
    return new Uint8Array(0);
  }
}
