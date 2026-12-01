// 测试用的真实 git 仓库。时间戳固定，提交顺序可预期；隔离用户的全局 git 配置。

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface Fixture {
  root: string;
  /** 按提交标题索引的哈希 */
  h: Record<string, string>;
  /** 按 git log --date-order 的顺序（新 -> 旧）排列的标题 */
  order: string[];
  aOld: string;
  aNew: string;
  binary: number[];
}

const BASE_TIME = 1735700000; // 2025-01-01

export function tmpDir(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function makeEnv(home: string): NodeJS.ProcessEnv {
  const cfg = path.join(home, "gitconfig");
  if (!fs.existsSync(cfg)) fs.writeFileSync(cfg, "");
  return {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: cfg,
    HOME: home,
    LC_ALL: "C",
  };
}

export function makeFixtureRepo(root: string): Fixture {
  fs.mkdirSync(root, { recursive: true });
  const env = makeEnv(path.dirname(root));
  let tick = 0;
  const run = (args: string[], who = "Alice", input?: string): string => {
    const t = `${BASE_TIME + tick * 3600} +0800`;
    return execFileSync("git", args, {
      cwd: root,
      input,
      env: {
        ...env,
        GIT_AUTHOR_NAME: who,
        GIT_AUTHOR_EMAIL: `${who.toLowerCase()}@example.com`,
        GIT_COMMITTER_NAME: who,
        GIT_COMMITTER_EMAIL: `${who.toLowerCase()}@example.com`,
        GIT_AUTHOR_DATE: t,
        GIT_COMMITTER_DATE: t,
      },
    }).toString();
  };
  const write = (rel: string, content: string | Buffer): void => {
    const p = path.join(root, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  };
  const h: Record<string, string> = {};
  const commit = (subject: string, who = "Alice", body = ""): void => {
    tick++;
    run(["commit", "-q", "-m", body ? `${subject}\n\n${body}` : subject], who);
    h[subject] = run(["rev-parse", "HEAD"]).trim();
  };

  const aOld = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
  const aNew = aOld + "line 13 新增\n";
  const binary = [0, 1, 2, 255, 254, 0, 10, 13];

  run(["init", "-q", "-b", "main"]);
  run(["config", "user.name", "Alice"]);
  run(["config", "user.email", "alice@example.com"]);
  write("a.txt", aOld);
  write("dir/b.txt", "b1\n");
  write("目录 x/文件 1.txt", "中文内容\n");
  run(["add", "-A"]);
  commit("init: 初始化项目");

  run(["checkout", "-q", "-b", "feature"]);
  write("dir/sub/c.txt", "c1\n");
  run(["add", "-A"]);
  commit("feat: add c", "Bob");
  write("dir/sub/c.txt", "c2\n");
  run(["add", "-A"]);
  commit("feat: tweak c", "Bob");

  run(["checkout", "-q", "main"]);
  run(["mv", "a.txt", "renamed.txt"]);
  write("renamed.txt", aNew);
  write("dir/b.txt", "b2\n");
  run(["add", "-A"]);
  commit("refactor: rename a");

  tick++;
  run(["merge", "-q", "--no-ff", "feature", "-m", "Merge branch 'feature'"]);
  h["Merge branch 'feature'"] = run(["rev-parse", "HEAD"]).trim();
  run(["tag", "-a", "v1", "-m", "release v1"]);

  run(["rm", "-q", "dir/b.txt"]);
  commit("chore: remove b", "Alice", "删除不再使用的 b.txt\n第二行说明");

  write("img.bin", Buffer.from(binary));
  run(["add", "-A"]);
  commit("feat: 二进制图片", "Carol");

  run(["branch", "old", h["init: 初始化项目"]]);
  run(["update-ref", "refs/remotes/origin/main", h["chore: remove b"]]);
  run(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
  // main 跟踪 origin/main（领先 1 个提交）；远程地址不存在也没关系，只用来算领先 / 落后
  run(["remote", "add", "origin", path.join(path.dirname(root), "no-such-remote.git")]);
  run(["branch", "-q", "--set-upstream-to=origin/main", "main"]);

  const order = [
    "feat: 二进制图片",
    "chore: remove b",
    "Merge branch 'feature'",
    "refactor: rename a",
    "feat: tweak c",
    "feat: add c",
    "init: 初始化项目",
  ];
  return { root, h, order, aOld, aNew, binary };
}

/** 用 fast-import 快速造一个 n 个提交的线性仓库（测分页 / 虚拟滚动）。 */
export function makeBulkRepo(root: string, n: number): void {
  fs.mkdirSync(root, { recursive: true });
  const env = makeEnv(path.dirname(root));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root, env });
  let stream = "";
  for (let i = 1; i <= n; i++) {
    const msg = `bulk commit ${i}`;
    const content = `v${i}\n`;
    stream += `commit refs/heads/main\nmark :${i}\n`;
    stream += `author Dave <dave@example.com> ${BASE_TIME + i * 60} +0000\n`;
    stream += `committer Dave <dave@example.com> ${BASE_TIME + i * 60} +0000\n`;
    stream += `data ${Buffer.byteLength(msg)}\n${msg}\n`;
    if (i > 1) stream += `from :${i - 1}\n`;
    stream += `M 644 inline file.txt\ndata ${Buffer.byteLength(content)}\n${content}\n`;
  }
  execFileSync("git", ["fast-import", "--quiet"], { cwd: root, env, input: stream });
  execFileSync("git", ["reset", "-q", "--hard"], { cwd: root, env });
}

/** 在仓库里追加一个提交（测自动刷新）。 */
export function addCommit(root: string, file: string, subject: string): string {
  const env = makeEnv(path.dirname(root));
  fs.writeFileSync(path.join(root, file), `${subject}\n`);
  execFileSync("git", ["add", "-A"], { cwd: root, env });
  execFileSync("git", ["commit", "-q", "-m", subject], {
    cwd: root,
    env: { ...env, GIT_AUTHOR_NAME: "Alice", GIT_AUTHOR_EMAIL: "alice@example.com", GIT_COMMITTER_NAME: "Alice", GIT_COMMITTER_EMAIL: "alice@example.com" },
  });
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, env }).toString().trim();
}

/** 让被测代码里直接调用的 git 也用隔离的配置（不受用户全局的 gpgsign、hooksPath 等影响）。 */
export function isolateGitConfig(root: string): void {
  const env = makeEnv(path.dirname(root));
  process.env.GIT_CONFIG_GLOBAL = env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_NOSYSTEM = "1";
}

/** 普通的线性小仓库：a.txt、b.txt、dir/c.txt 各一个提交，用来测提交 / 回滚。 */
export function makeWorkRepo(root: string): void {
  fs.mkdirSync(root, { recursive: true });
  const env = makeEnv(path.dirname(root));
  const run = (args: string[]): void => {
    execFileSync("git", args, { cwd: root, env });
  };
  run(["init", "-q", "-b", "main"]);
  run(["config", "user.name", "Alice"]);
  run(["config", "user.email", "alice@example.com"]);
  fs.writeFileSync(path.join(root, "a.txt"), "a1\n");
  fs.writeFileSync(path.join(root, "b.txt"), "b1\n");
  fs.mkdirSync(path.join(root, "dir"));
  fs.writeFileSync(path.join(root, "dir", "c.txt"), "c1\n");
  run(["add", "-A"]);
  run(["commit", "-q", "-m", "init"]);
}
