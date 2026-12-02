// 检测新版本（逻辑参考 claude-chat 的更新检查）：从发布仓库的指定分支读 package.json 的版本号，
// 比当前版本新就能把仓库里 release/ 下的安装包取出来。
// 取文件有三条路，按顺序试：
//   1. GitHub contents API（和 claude-chat 一样，不经过 raw CDN 缓存，能立刻看到最新提交）——但匿名每个出口 IP 每小时只有 60 次，
//      公司里大家共用一个出口 IP，很容易被限流（HTTP 403）；
//   2. raw.githubusercontent.com（不算 API 次数，CDN 最多晚几分钟）——公开仓库被限流时走这条；
//   3. 本机的 git（浅取一个提交）——GitHub 仓库先用 https 地址（公开仓库不需要任何密钥），不行再用设置里的原地址
//      （私有仓库，用你已经配好的 SSH 密钥 / 凭据，插件自己不接触任何令牌）。
// 不依赖 vscode，单元测试可以直接用本地 http 服务和本地裸仓库。

import * as fs from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import * as path from "node:path";
import { git, gitBuffer } from "./git";

/** 仓库里放安装包的位置 */
export const VSIX_PATH = "release/git-log-view.vsix";

export const GITHUB_API = "https://api.github.com";
export const GITHUB_RAW = "https://raw.githubusercontent.com";

/** "1.2.3" -> [1,2,3]；不是纯数字版本号返回 null */
export function parseVersion(v: string): number[] | null {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** remote 是否比 current 新（解析不了的一律当作不新，不打扰用户） */
export function isNewer(remote: string, current: string): boolean {
  const a = parseVersion(remote);
  const b = parseVersion(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}

export interface RemoteOptions {
  /** 发布仓库地址：git@github.com:Owner/repo.git、https://github.com/Owner/repo(.git)，测试里是 file:// */
  url: string;
  branch: string;
  /** git 这条路用的专用裸仓库（不碰任何工作区仓库） */
  cacheDir: string;
  /** GitHub API 地址，测试里换成本地服务 */
  apiBase?: string;
  /** raw.githubusercontent.com 地址，测试里换成本地服务 */
  rawBase?: string;
}

/** 从仓库地址里认出 GitHub 的 owner / repo；不是 GitHub 地址返回 null */
export function githubRepo(url: string): { owner: string; repo: string } | null {
  const m = /^(?:git@github\.com:|ssh:\/\/git@github\.com\/|https?:\/\/(?:[^@/]+@)?github\.com\/)([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m ? { owner: m[1], repo: m[2] } : null;
}

/** GET 一个地址（跟随重定向，20 秒超时）；limited：GitHub 说匿名次数用完了 */
function httpGet(url: string, depth = 0): Promise<{ status: number; body: string; data: Buffer; limited: boolean }> {
  return new Promise((resolve, reject) => {
    if (depth > 5) return reject(new Error("Too many redirects"));
    const get = url.startsWith("https:") ? https.get : http.get;
    const req = get(url, { headers: { "User-Agent": "git-log-view", Accept: "application/vnd.github+json" } }, (res) => {
      const code = res.statusCode ?? 0;
      if (code >= 300 && code < 400 && res.headers.location) {
        res.resume();
        resolve(httpGet(new URL(res.headers.location, url).toString(), depth + 1));
        return;
      }
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const data = Buffer.concat(chunks);
        const limited = (code === 403 || code === 429) && res.headers["x-ratelimit-remaining"] === "0";
        resolve({ status: code, body: data.toString("utf8"), data, limited });
      });
    });
    req.on("error", reject);
    req.setTimeout(20000, () => req.destroy(new Error("Request timed out")));
  });
}

/** 经 GitHub contents API 读仓库里的一个文件（返回原始字节） */
async function readViaApi(o: RemoteOptions, rel: string): Promise<Buffer> {
  const gh = githubRepo(o.url);
  if (!gh) throw new Error("Not a GitHub repository");
  const url = `${o.apiBase ?? GITHUB_API}/repos/${gh.owner}/${gh.repo}/contents/${rel}?ref=${encodeURIComponent(o.branch)}`;
  const { status, body, limited } = await httpGet(url);
  if (status !== 200) throw new Error(limited ? `HTTP ${status} (anonymous rate limit reached)` : `HTTP ${status}`);
  const obj = JSON.parse(body) as { content?: string; encoding?: string };
  if (!obj.content) throw new Error("The response has no content (file too large for the contents API?)");
  return Buffer.from(obj.content, (obj.encoding as BufferEncoding) || "base64");
}

/** 经 raw.githubusercontent.com 读（公开仓库；不占 API 次数） */
async function readViaRaw(o: RemoteOptions, rel: string): Promise<Buffer> {
  const gh = githubRepo(o.url);
  if (!gh) throw new Error("Not a GitHub repository");
  const url = `${o.rawBase ?? GITHUB_RAW}/${gh.owner}/${gh.repo}/${encodeURIComponent(o.branch)}/${rel}`;
  const { status, data } = await httpGet(url);
  if (status !== 200) throw new Error(`HTTP ${status}`);
  return data;
}

/** git 这条路要试的地址：GitHub 仓库先试 https（公开仓库不用密钥，也不会因为没连过 github.com 卡在 SSH 主机指纹上），再试原地址 */
export function gitUrls(url: string): string[] {
  const gh = githubRepo(url);
  if (!gh) return [url];
  const https = `https://github.com/${gh.owner}/${gh.repo}.git`;
  return url.trim() === https ? [https] : [https, url.trim()];
}

/** 联网的 git 操作不能卡住：不弹交互、ssh 不问密码、最多等 45 秒 */
const NET_ENV = {
  GIT_TERMINAL_PROMPT: "0",
  GCM_INTERACTIVE: "never", // Windows 的 Git Credential Manager 不弹登录窗
  GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes -o ConnectTimeout=15",
};

/** 经本机 git 读仓库里的一个文件：在专用裸仓库里浅取远程分支，再从取到的提交里读 */
async function readViaGit(o: RemoteOptions, rel: string): Promise<Buffer> {
  fs.mkdirSync(o.cacheDir, { recursive: true });
  if (!fs.existsSync(path.join(o.cacheDir, "HEAD"))) await git(o.cacheDir, ["init", "--bare", "-q"]);
  let last: unknown;
  for (const url of gitUrls(o.url)) {
    try {
      await git(o.cacheDir, ["fetch", "--depth", "1", "--no-tags", "--quiet", url, o.branch], { env: NET_ENV, timeoutMs: 45000 });
      return await gitBuffer(o.cacheDir, ["cat-file", "blob", `FETCH_HEAD:${rel}`]);
    } catch (e) {
      last = e;
    }
  }
  throw last;
}

const firstLine = (e: unknown): string => (e instanceof Error ? e.message : String(e)).split("\n").find((l) => l.trim()) ?? "";

/** 读远程仓库里的一个文件：GitHub API -> raw -> 本地 git，谁先成功用谁；全失败时错误里带上每条路的原因 */
export async function readRemoteFile(o: RemoteOptions, rel: string): Promise<Buffer> {
  const routes: [string, (o: RemoteOptions, rel: string) => Promise<Buffer>][] = githubRepo(o.url)
    ? [["GitHub API", readViaApi], ["raw", readViaRaw], ["git", readViaGit]]
    : [["git", readViaGit]];
  const errors: string[] = [];
  for (const [name, read] of routes) {
    try {
      return await read(o, rel);
    } catch (e) {
      errors.push(routes.length > 1 ? `${name}: ${firstLine(e)}` : firstLine(e));
    }
  }
  throw new Error(errors.join("; "));
}

/** 远程分支上 package.json 的版本号 */
export async function fetchRemoteVersion(o: RemoteOptions): Promise<string> {
  const pkg = JSON.parse((await readRemoteFile(o, "package.json")).toString("utf8")) as { version?: string };
  if (!pkg.version) throw new Error("The remote package.json has no version");
  return pkg.version;
}

/** 把远程的安装包写到 dest；内容不是 zip（空文件、LFS 指针、被改坏）时拒绝 */
export async function downloadVsix(o: RemoteOptions, dest: string): Promise<void> {
  const data = await readRemoteFile(o, VSIX_PATH);
  if (data.length < 1024 || data[0] !== 0x50 || data[1] !== 0x4b) throw new Error(`${VSIX_PATH} on the remote is not a valid VSIX`);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, data);
}
