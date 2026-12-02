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

/** 截图用：分支多、来回合并的「真实感」仓库（feat/xxx 合到 develop、develop 合回 master、远程分支、标签）。 */
export function makeBusyRepo(root: string): void {
  fs.mkdirSync(root, { recursive: true });
  const env = makeEnv(path.dirname(root));
  let t = BASE_TIME + 86400 * 300;
  let who = "luowj";
  const run = (args: string[]): string =>
    execFileSync("git", args, {
      cwd: root,
      env: {
        ...env,
        GIT_AUTHOR_NAME: who,
        GIT_AUTHOR_EMAIL: `${who}@example.com`,
        GIT_COMMITTER_NAME: who,
        GIT_COMMITTER_EMAIL: `${who}@example.com`,
        GIT_AUTHOR_DATE: `${t} +0800`,
        GIT_COMMITTER_DATE: `${t} +0800`,
      },
    }).toString();
  let n = 0;
  const commit = (msg: string, by = "luowj"): void => {
    who = by;
    t += 1800;
    n++;
    const dir = path.join(root, "src", `m${n % 7}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `File${n}.java`), `class File${n} {}\n`);
    run(["add", "-A"]);
    run(["commit", "-q", "-m", msg]);
  };
  const merge = (branch: string, into: string, by = "luowj"): void => {
    who = by;
    t += 600;
    run(["checkout", "-q", into]);
    run(["merge", "-q", "--no-ff", branch, "-m", `Merge branch '${branch}' into ${into}`]);
  };
  run(["init", "-q", "-b", "master"]);
  commit("init: 项目骨架", "yang.li");
  commit("feat: 用户中心接口", "yang.li");
  commit("fix: 登录态过期后跳转错误", "xuhaoyuan");
  run(["branch", "develop"]);
  const people = ["luowj", "yang.li", "ye xiaoqi", "xuhaoyuan", "mk"];
  const subjects = [
    "新增退款审核任务并记录执行日志",
    "活动公告使用详情原始创建时间判断新旧",
    "收窄 ES 同步账号范围并优化限速与续跑",
    "解析金刚区来源并保留区域埋点 ID",
    "租号王外挂预警只 @ 负责人",
    "银联 H5 下单补传 clientIp 并记录日志",
    "王者日租订单期间封号按整单时长结单",
    "兼容 QQ 找回密码新版页面的手机号提取",
    "补充多款游戏的 AI 售后退款规则",
    "停止银联与有赞后端访问微信短链",
  ];
  for (let i = 0; i < 10; i++) {
    const by = people[i % people.length];
    const branch = i % 3 === 0 ? `fix/luowj/2026111${i}-fix-${i}` : `feat/${by.replace(/ /g, "")}/2026112${i}-feature-${i}`;
    run(["checkout", "-q", i % 2 ? "develop" : "master"]);
    run(["checkout", "-q", "-b", branch]);
    commit(`${i % 3 === 0 ? "fix" : "feat"}(${by})：${subjects[i]}`, by);
    if (i % 2 === 0) commit(`fix: ${subjects[i]}（补充单测）`, by);
    run(["checkout", "-q", "master"]);
    if (i % 4 === 1) commit(`chore: 调整配置 ${i}`, "mk");
    if (i % 3 !== 2) merge(branch, "develop", by);
    if (i % 4 === 3) merge("develop", "master", "yang.li");
    if (i % 5 === 4) run(["tag", "-a", `v1.${i}`, "-m", `release 1.${i}`]);
  }
  run(["checkout", "-q", "master"]);
  commit("fix: 三角洲行动登录受限和账号冻结售后校验", "yang.li");
  commit("fix(luowj)：持久化数据库加密密钥并统一服务启动配置", "luowj"); // 和 IDEA 截图里同一行文字，用来比较字体粗细
  // 远程分支：master / develop 和一半的功能分支
  for (const ref of run(["for-each-ref", "--format=%(refname:short)", "refs/heads"]).trim().split("\n")) {
    if (ref === "master" || ref === "develop" || ref.includes("-feature-") || ref.endsWith("-3")) {
      run(["update-ref", `refs/remotes/origin/${ref}`, ref]);
    }
  }
  run(["update-ref", "refs/remotes/origin/master", "master~1"]);
  run(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/master"]);
  run(["remote", "add", "origin", path.join(path.dirname(root), "no-such-remote.git")]);
  run(["branch", "-q", "--set-upstream-to=origin/master", "master"]);
}

/**
 * 造一个「发布仓库」：裸仓库，main 分支上有 package.json（给定版本）和 release/git-log-view.vsix（一段以 PK 开头的假安装包）。
 * 返回 file:// 地址（浅取要求用 file:// 才生效）和假安装包的内容。
 */
export function makeUpdateRemote(base: string, version: string): { url: string; vsix: Buffer } {
  const bare = path.join(base, "update-remote.git");
  const work = path.join(base, "update-work");
  fs.mkdirSync(work, { recursive: true });
  const env = makeEnv(base);
  const run = (args: string[], cwd: string): void => {
    execFileSync("git", args, { cwd, env });
  };
  run(["init", "-q", "--bare", "-b", "main", bare], base);
  run(["init", "-q", "-b", "main"], work);
  run(["config", "user.name", "Release"], work);
  run(["config", "user.email", "release@example.com"], work);
  fs.writeFileSync(path.join(work, "package.json"), JSON.stringify({ name: "git-log-view", version }));
  fs.mkdirSync(path.join(work, "release"), { recursive: true });
  const vsix = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from(`fake vsix ${version} `.repeat(200))]);
  fs.writeFileSync(path.join(work, "release", "git-log-view.vsix"), vsix);
  run(["add", "-A"], work);
  run(["commit", "-q", "-m", `release ${version}`], work);
  run(["push", "-q", bare, "main"], work);
  return { url: `file://${bare}`, vsix };
}

/** 冲突用的文件内容（和设计稿里一样的 Java 枚举） */
export const CONFLICT_FILES = {
  enumBase: [
    "package com.game.enums;",
    "",
    "/**",
    " * 游戏包名",
    " */",
    "public enum AppPackageEnum {",
    "",
    '    PRO("com.demo.pro", "https://cdn.example.com/apk/pro.apk"),',
    '    RENT("com.demo.rent", "https://cdn.example.com/apk/rent.apk"),',
    "    ;",
    "",
    "    private String packageName;",
    "    private String downloadUrl;",
    "    private Integer appType;",
    "",
    "    public String getPackageName() {",
    "        return packageName;",
    "    }",
    "}",
  ],
  routeBase: ["package com.game.enums;", "", "public enum RouteEnum {", "", '    HOME("/home"),', '    ORDER("/order"),', "    ;", "", "    private final String path;", "}"],
};

/**
 * 冲突演示仓库 game-server：feature-dialog 和 develop 都从 main 分出来，
 * 把 develop 合并进 feature-dialog 会有 3 个冲突（两个 Java 文件两边都改了、LegacyRoute.java 一边改一边删），
 * 另外 UserService.java、application.yml 会自动合并成功。当前在 feature-dialog。
 */
export function makeConflictRepo(root: string): void {
  fs.mkdirSync(path.join(root, "src/main/java/com/game/enums"), { recursive: true });
  fs.mkdirSync(path.join(root, "src/main/java/com/game/route"), { recursive: true });
  fs.mkdirSync(path.join(root, "src/main/java/com/game/service"), { recursive: true });
  fs.mkdirSync(path.join(root, "src/main/resources"), { recursive: true });
  const env = { ...makeEnv(path.dirname(root)), GIT_AUTHOR_NAME: "Alice", GIT_AUTHOR_EMAIL: "alice@example.com", GIT_COMMITTER_NAME: "Alice", GIT_COMMITTER_EMAIL: "alice@example.com" };
  const run = (...args: string[]): void => void execFileSync("git", args, { cwd: root, env });
  const w = (rel: string, lines: string[]): void => fs.writeFileSync(path.join(root, rel), lines.join("\n") + "\n");
  const E = "src/main/java/com/game/enums/AppPackageEnum.java";
  const R = "src/main/java/com/game/enums/RouteEnum.java";
  const L = "src/main/java/com/game/route/LegacyRoute.java";
  const U = "src/main/java/com/game/service/UserService.java";
  const Y = "src/main/resources/application.yml";
  const { enumBase, routeBase } = CONFLICT_FILES;
  run("init", "-q", "-b", "main");
  run("config", "user.name", "Alice");
  run("config", "user.email", "alice@example.com");
  w(E, enumBase);
  w(R, routeBase);
  w(L, ["package com.game.route;", "", "public class LegacyRoute {", "}"]);
  w(U, ["package com.game.service;", "", "public class UserService {", "    // users", "", "    // orders", "}"]);
  w(Y, ["server:", "  port: 8080", "spring:", "  profiles: dev"]);
  run("add", "-A");
  run("commit", "-q", "-m", "init");
  run("switch", "-q", "-c", "develop");
  const dev = [...enumBase];
  dev.splice(9, 0, '    LAUNCHER("com.demo.launcher", "https://cdn.example.com/launch/launcher.apk"),');
  dev.splice(15, 0, "    private Boolean supportVirtual;");
  w(E, dev);
  w(R, routeBase.map((l) => l.replace('"/home"', '"/index"')));
  fs.rmSync(path.join(root, L));
  w(U, ["package com.game.service;", "", "public class UserService {", "    // users from develop", "", "    // orders", "}"]);
  w(Y, ["server:", "  port: 8080", "spring:", "  profiles: test"]);
  run("add", "-A");
  run("commit", "-q", "-m", "develop work");
  run("switch", "-q", "-c", "feature-dialog", "main");
  const feat = [...enumBase];
  feat.splice(1, 0, "import com.game.common.exception.BusinessException;", "");
  feat[9] = feat[9].replace("apk/pro.apk", "apk/v2/pro.apk");
  feat.splice(11, 0, '    MERCHANT("com.demo.merchant", "https://cdn.example.com/apk/merchant.apk"),');
  w(E, feat);
  w(R, routeBase.flatMap((l) => (l.includes('"/order"') ? ['    ORDER("/order/list"),', '    DIALOG("/dialog"),'] : [l])));
  w(L, ["package com.game.route;", "", "public class LegacyRoute {", "    // dialog", "}"]);
  w(U, ["package com.game.service;", "", "public class UserService {", "    // users", "", "    // orders for dialog", "}"]);
  run("add", "-A");
  run("commit", "-q", "-m", "dialog work");
}
