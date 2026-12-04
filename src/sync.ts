// 从远程机器同步代码（远程 → 本机的镜像）：rsync -az --delete 把远程目录连同 .git 整个同步过来。
// 同步前先查有没有风险，没风险直接同步，有风险才停下来：
//   - 连不上 / 远程目录不对：error；
//   - 本机有远程没有的提交（同步会把它们覆盖掉）：blocked，不允许同步；
//   - 上次同步之后你在本机改过、而且这次会被覆盖的文件：dirty，问一句再同步。
// 「你在本机改过」靠上次同步时记下的每个文件的大小和修改时间来判断——同步过来的远程未提交改动不算。
// 不依赖 vscode：远程地址也可以是本机路径（没有 host:），单元测试直接用两个本地目录。
// 登录：默认只用 SSH 密钥（BatchMode，不弹密码）；配了密码时改用 SSH_ASKPASS 把密码交给 ssh（不需要终端，密码不进命令行）。

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getStatus, git, gitOrNull } from "./git";

export interface SyncConfig {
  /** user@host:path（也可以是本机路径，测试用） */
  src: string;
  /** 不同步的目录 / 文件名（rsync --exclude，任何一层同名都算），本机原样保留 */
  exclude: string[];
  /** 这台机器的登录密码（只在内存里，不存进配置）；没有就只用 SSH 密钥 */
  password?: string;
}

export const DEFAULT_EXCLUDE = ["node_modules", "dist", "out", "target"];

export interface Remote {
  /** user@host；null = 本机路径 */
  host: string | null;
  path: string;
}

/** 解析 user@host:path；本机绝对路径（/… 或 ~/…）当本机目录；格式不对返回 null */
export function parseSrc(src: string): Remote | null {
  const s = src.trim().replace(/\/+$/, "");
  const m = /^((?:[^\s@:/]+@)?[^\s@:/]+):(.+)$/.exec(s);
  if (m && !/^[A-Za-z]$/.test(m[1])) return { host: m[1], path: m[2].trim() };
  if (s.startsWith("/") || s.startsWith("~/") || s === "~") return { host: null, path: s };
  return null;
}

/** 工作区地址（远程放项目的目录）+ 项目文件夹名 = 这个项目在远程的位置；rel 为空时就是地址本身 */
export function projectSrc(base: string, rel: string): string {
  const b = base.trim().replace(/\/+$/, "");
  const r = rel.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  return r ? `${b}/${r}` : b;
}

/** 远程机器的名字（user@host 里的 host），本机路径时是 "this machine" */
export function hostName(src: string): string {
  const r = parseSrc(src);
  return r?.host ? r.host.replace(/^.*@/, "") : "this machine";
}

const expandHome = (p: string): string => (p === "~" ? os.homedir() : p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p);
const shq = (s: string): string => `'${s.replace(/'/g, "'\\''")}'`;
/** 远程 shell 里 cd 过去（~ 要留给远程展开） */
const remoteCd = (p: string): string => (p === "~" ? "cd ~" : p.startsWith("~/") ? `cd ~/${shq(p.slice(2))}` : `cd ${shq(p)}`);

const SSH_OPTS = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10"];

/** 一次连接用的 ssh 参数和环境变量 */
export interface SshAuth {
  opts: string[];
  env: NodeJS.ProcessEnv;
}

let askpassFile: string | undefined;
/**
 * 给 SSH_ASKPASS 用的小脚本：ssh 问密码时调用它，它把环境变量里的密码打出来。脚本本身不含密码。
 * 只回答问密码的提示（user@host's password: / Password:），别的（密钥口令、确认主机指纹）一律拒绝。
 * 放在只有自己能访问的临时目录里，免得被别人换掉。
 */
export function askpassPath(): string {
  if (askpassFile && fs.existsSync(askpassFile)) return askpassFile;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "glv-askpass-"));
  if (process.platform === "win32") {
    askpassFile = path.join(dir, "askpass.cmd");
    fs.writeFileSync(askpassFile, '@echo off\r\necho %~1| findstr /i "assword" >nul || exit /b 1\r\nsetlocal EnableDelayedExpansion\r\necho(!GLV_SSH_PASSWORD!\r\n');
  } else {
    askpassFile = path.join(dir, "askpass.sh");
    fs.writeFileSync(askpassFile, '#!/bin/sh\ncase "$1" in\n  *assword*) printf \'%s\\n\' "$GLV_SSH_PASSWORD" ;;\n  *) exit 1 ;;\nesac\n', { mode: 0o700 });
  }
  return askpassFile;
}

/** 有密码：允许交互认证、密码经 SSH_ASKPASS 给 ssh，只试一次（输错不会连试把账号锁了）；没密码：只用密钥 */
export function sshAuth(password?: string): SshAuth {
  if (!password) return { opts: SSH_OPTS, env: {} };
  return {
    opts: ["-o", "BatchMode=no", "-o", "NumberOfPasswordPrompts=1", "-o", "ConnectTimeout=10"],
    env: { SSH_ASKPASS: askpassPath(), SSH_ASKPASS_REQUIRE: "force", DISPLAY: process.env.DISPLAY || ":0", GLV_SSH_PASSWORD: password },
  };
}

export class RunError extends Error {
  constructor(
    message: string,
    readonly stderr: string,
  ) {
    super(message);
  }
}

/** 跑一个命令；onLine：每读到一行 stdout 调一次 */
function run(cmd: string, args: string[], opts: { input?: string; cwd?: string; timeoutMs?: number; onLine?: (l: string) => void; env?: NodeJS.ProcessEnv } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: { ...process.env, ...opts.env, LC_ALL: "C" }, windowsHide: true });
    let out = "";
    let err = "";
    let buf = "";
    const timer = opts.timeoutMs ? setTimeout(() => child.kill(), opts.timeoutMs) : undefined;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d: string) => {
      out += d;
      if (!opts.onLine) return;
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        opts.onLine(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
    });
    child.stderr.on("data", (d: Buffer) => (err += d.toString()));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(new RunError(`${cmd}: ${e.message}`, (e as NodeJS.ErrnoException).code === "ENOENT" ? `${cmd}: command not found` : e.message));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (buf && opts.onLine) opts.onLine(buf);
      if (code === 0) resolve(out);
      else reject(new RunError((err.trim() || `${cmd} exited with ${code}`).split("\n")[0], err.trim()));
    });
    if (opts.input !== undefined) child.stdin.end(opts.input);
    else child.stdin.end();
  });
}

/** 在远程仓库里跑 git（本机路径时直接跑） */
async function remoteGit(r: Remote, auth: SshAuth, args: string[], input?: string): Promise<string> {
  if (!r.host) return git(expandHome(r.path), args, { input });
  return run("ssh", [...auth.opts, r.host, `${remoteCd(r.path)} && git -c core.quotepath=off ${args.map(shq).join(" ")}`], { input, timeoutMs: 60_000, env: auth.env });
}

// ---------------------------------------------------------------- 上次同步的记录

export interface SyncRecord {
  /** 上次同步完本机各分支指向的提交（= 当时远程的） */
  heads: string[];
  /** 上次同步完每个文件的 [大小, 修改时间（秒）] */
  files: Record<string, [number, number]>;
  /** 上次同步的时间（毫秒） */
  at: number;
  /** 从哪同步的（地址换了，这份记录就不作数） */
  src?: string;
}

/** 简单的通配：* 匹配除 / 以外的任意字符，? 一个字符 */
function excludeMatcher(exclude: string[]): (name: string) => boolean {
  const res = exclude.map((p) => new RegExp(`^${p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]")}$`));
  return (name) => res.some((r) => r.test(name));
}

/** 工作区里每个文件的大小和修改时间（不含 .git 和排除的目录） */
export function scanFiles(root: string, exclude: string[]): Record<string, [number, number]> {
  const skip = excludeMatcher(exclude);
  const out: Record<string, [number, number]> = {};
  const walk = (dir: string, rel: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if ((!rel && e.name === ".git") || skip(e.name)) continue;
      const p = path.join(dir, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(p, r);
      else if (e.isFile() || e.isSymbolicLink()) {
        try {
          const st = fs.lstatSync(p);
          out[r] = [st.size, Math.floor(st.mtimeMs / 1000)];
        } catch {
          // 刚被删掉
        }
      }
    }
  };
  walk(root, "");
  return out;
}

// ---------------------------------------------------------------- rsync

export interface Plan {
  updated: string[];
  added: string[];
  deleted: string[];
  /** .git 里要变的条目数（不列出来） */
  gitData: number;
  /** 要处理的条目总数（算进度用） */
  total: number;
}

function rsyncArgs(cfg: SyncConfig, root: string, dryRun: boolean): string[] {
  const r = parseSrc(cfg.src)!;
  const src = r.host ? `${r.host}:${r.path}/` : `${expandHome(r.path)}/`;
  return [
    "-az",
    "--delete",
    "--itemize-changes",
    ...(dryRun ? ["--dry-run"] : []),
    ...cfg.exclude.map((e) => `--exclude=${e}`),
    ...(r.host ? ["-e", `ssh ${sshAuth(cfg.password).opts.join(" ")}`] : []),
    src,
    `${root.replace(/\/+$/, "")}/`,
  ];
}

/** 解析 rsync -i 的一行：返回 [类型, 路径]；目录、没变化的返回 null */
export function parseItem(line: string): ["A" | "M" | "D", string] | null {
  const l = line.trimEnd();
  if (l.startsWith("*deleting ")) {
    const p = l.slice("*deleting ".length).trim();
    return p.endsWith("/") ? null : ["D", p];
  }
  const m = /^([<>ch.][fdLDS])(\S*)\s+(.+)$/.exec(l);
  if (!m || m[1][1] === "d") return null;
  return [m[2].startsWith("+++") ? "A" : "M", m[3]];
}

export async function dryRun(root: string, cfg: SyncConfig): Promise<Plan> {
  const plan: Plan = { updated: [], added: [], deleted: [], gitData: 0, total: 0 };
  const out = await run("rsync", rsyncArgs(cfg, root, true), { timeoutMs: 180_000, env: sshAuth(cfg.password).env });
  for (const line of out.split("\n")) {
    const it = parseItem(line);
    if (!it) continue;
    plan.total++;
    const [k, p] = it;
    if (p === ".git" || p.startsWith(".git/")) plan.gitData++;
    else (k === "A" ? plan.added : k === "M" ? plan.updated : plan.deleted).push(p);
  }
  return plan;
}

// ---------------------------------------------------------------- 同步前检查

export type Check =
  | { kind: "ok"; plan: Plan }
  | { kind: "dirty"; plan: Plan; files: string[] }
  | { kind: "blocked"; commits: { hash: string; subject: string }[]; total: number }
  | { kind: "error"; message: string; hint?: string; cmd?: string; missing?: boolean; auth?: "key" | "password" };

/** 把连不上 / 找不到目录这类报错翻成一句好懂的话，附上怎么解决 */
export function explainError(e: unknown, cfg: SyncConfig): Check {
  const raw = e instanceof RunError ? e.stderr || e.message : e instanceof Error ? e.message : String(e);
  const line = raw.split("\n").find((l) => l.trim() && !/^Warning: Permanently added/.test(l))?.trim() ?? raw;
  const r = parseSrc(cfg.src);
  const host = r?.host ?? "";
  if (/command not found/.test(raw) && /rsync/.test(raw)) return { kind: "error", message: "rsync is not installed on this machine", hint: process.platform === "win32" ? "Install it (for example through WSL or MSYS2) and make sure rsync is on PATH." : "Install rsync and try again." };
  // 登录被拒（只认 ssh 认证失败的说法，不把远程文件的「Permission denied (13)」当成登录问题）：
  // 用密码登的就是密码不对；没用密码的给两条路（配密钥 / 用密码）
  if (/Permission denied \((?:publickey|password|keyboard-interactive|gssapi|hostbased)|Permission denied, please try again/.test(raw)) {
    if (cfg.password) return { kind: "error", message: `The password for ${host} was rejected.`, hint: "Check it and enter it again.", auth: "password" };
    return { kind: "error", message: line, hint: "Use this machine's login password, or set up an SSH key once:", cmd: `ssh-copy-id ${host}`, auth: "key" };
  }
  if (/Host key verification failed/.test(raw)) return { kind: "error", message: line, hint: `Connect once in a terminal to trust ${hostName(cfg.src)}:`, cmd: `ssh ${host}` };
  if (/Could not resolve hostname|Name or service not known|nodename nor servname/.test(raw)) return { kind: "error", message: line, hint: "Check the remote address." };
  if (/Connection refused|timed out|No route to host|Network is unreachable/.test(raw)) return { kind: "error", message: line, hint: `Check that ${hostName(cfg.src)} is on and Remote Login (SSH) is enabled.` };
  if (/No such file or directory|can't cd|cannot change/.test(raw)) return { kind: "error", message: `${r?.path ?? cfg.src} doesn't exist there.`, hint: "Set this project's path if it's somewhere else there, or stop syncing it.", missing: true };
  if (/not a git repository/.test(raw)) return { kind: "error", message: line, hint: "The remote folder is not a git repository." };
  return { kind: "error", message: line };
}

export async function checkSync(root: string, cfg: SyncConfig, rec: SyncRecord | null): Promise<Check> {
  const remote = parseSrc(cfg.src);
  if (!remote) return { kind: "error", message: `Not a valid remote: ${cfg.src}`, hint: "Use user@host:path, e.g. luowj@luowj-mac:~/work/project" };
  if (!remote.host && !fs.existsSync(expandHome(remote.path))) return explainError(new RunError("No such file or directory", "No such file or directory"), cfg);
  const auth = sshAuth(cfg.password);
  // 1. 连得上、远程是个仓库：拿远程各分支指向的提交
  try {
    await remoteGit(remote, auth, ["for-each-ref", "--format=%(objectname)", "refs/heads"]);
  } catch (e) {
    return explainError(e, cfg);
  }
  // 2. 本机有、远程没有的提交：上次同步之后本机新提交的（没推到任何远程的），再到远程确认一下有没有
  const known: string[] = [];
  for (const h of rec?.heads ?? []) if (await gitOrNull(root, ["cat-file", "-e", `${h}^{commit}`])) known.push(h);
  const cand = ((await gitOrNull(root, ["rev-list", "--max-count=500", "--branches", "--not", "--remotes", ...known])) ?? "").split("\n").filter(Boolean);
  if (cand.length) {
    let missing: string[];
    try {
      const out = await remoteGit(remote, auth, ["cat-file", "--batch-check"], `${cand.join("\n")}\n`);
      missing = out.split("\n").filter((l) => / missing$/.test(l)).map((l) => l.split(" ")[0]);
    } catch (e) {
      return explainError(e, cfg);
    }
    if (missing.length) {
      const shown = missing.slice(0, 10);
      const log = (await gitOrNull(root, ["log", "--no-walk=unsorted", "--format=%h%x00%s", ...shown])) ?? "";
      const commits = log.split("\n").filter(Boolean).map((l) => {
        const [hash, subject] = l.split("\0");
        return { hash, subject };
      });
      return { kind: "blocked", commits, total: missing.length };
    }
  }
  // 3. 这次会改哪些文件（rsync 预演）
  let plan: Plan;
  try {
    plan = await dryRun(root, cfg);
  } catch (e) {
    return explainError(e, cfg);
  }
  // 4. 上次同步之后你在本机改过、而且这次会被覆盖或删掉的文件
  const touched = new Set([...plan.updated, ...plan.deleted]);
  let edited: string[];
  if (rec) {
    const now = scanFiles(root, cfg.exclude);
    edited = Object.keys(now).filter((p) => {
      const was = rec.files[p];
      return !was || was[0] !== now[p][0] || was[1] !== now[p][1];
    });
  } else {
    // 第一次同步：本机没提交的改动都算你的（本机还不是仓库时没有）
    edited = await getStatus(root).then((cs) => cs.map((c) => c.path), () => []);
  }
  let files = edited.filter((p) => touched.has(p)).sort();
  // 内容其实一样、只是修改时间不同的不算（比如本机提交推上去、远程 pull 下来的文件）：两边各算一次内容哈希比一下
  const same = await sameContent(root, remote, auth, files.filter((p) => plan.updated.includes(p)).slice(0, 500));
  files = files.filter((p) => !same.has(p));
  return files.length ? { kind: "dirty", plan, files } : { kind: "ok", plan };
}

/** 两边内容完全相同的文件（git hash-object 比较）；算不出来就当都不同 */
async function sameContent(root: string, remote: Remote, auth: SshAuth, files: string[]): Promise<Set<string>> {
  const same = new Set<string>();
  if (!files.length || files.some((f) => f.includes("\n"))) return same;
  const input = files.join("\n") + "\n";
  try {
    const [here, there] = await Promise.all([git(root, ["hash-object", "--stdin-paths"], { input }), remoteGit(remote, auth, ["hash-object", "--stdin-paths"], input)]);
    const a = here.trim().split("\n");
    const b = there.trim().split("\n");
    if (a.length === files.length && b.length === files.length) files.forEach((f, i) => a[i] === b[i] && same.add(f));
  } catch {
    // 某个文件读不了之类：保守处理，照常问
  }
  return same;
}

// ---------------------------------------------------------------- 执行

export interface SyncResult {
  updated: number;
  added: number;
  deleted: number;
  record: SyncRecord;
}

/** 真正同步；onProgress：0~100 */
export async function runSync(root: string, cfg: SyncConfig, total: number, onProgress?: (pct: number) => void): Promise<SyncResult> {
  let done = 0;
  const n = { updated: 0, added: 0, deleted: 0 };
  await run("rsync", rsyncArgs(cfg, root, false), {
    timeoutMs: 30 * 60_000,
    env: sshAuth(cfg.password).env,
    onLine: (line) => {
      const it = parseItem(line);
      if (!it) return;
      done++;
      if (!(it[1] === ".git" || it[1].startsWith(".git/"))) n[it[0] === "A" ? "added" : it[0] === "M" ? "updated" : "deleted"]++;
      if (total) onProgress?.(Math.min(99, Math.round((done / total) * 100)));
    },
  });
  onProgress?.(100);
  const heads = ((await gitOrNull(root, ["for-each-ref", "--format=%(objectname)", "refs/heads"])) ?? "").split("\n").filter(Boolean);
  return { ...n, record: { heads, files: scanFiles(root, cfg.exclude), at: Date.now() } };
}

/** 远程机器上 git pull 的命令（「Copy git pull」） */
export function pullCommand(cfg: SyncConfig): string {
  const r = parseSrc(cfg.src);
  if (!r) return "git pull";
  return `cd ${r.path} && git pull`;
}
