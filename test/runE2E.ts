// 起一个真的 VS Code（默认用本机已装的），加载本扩展，跑 e2e.suite。
//   VSCODE_PATH=/path/to/Code  可指定别的 VS Code 可执行文件；不存在时由 test-electron 下载稳定版。

import * as fs from "node:fs";
import * as path from "node:path";
import { runTests } from "@vscode/test-electron";
import { makeBulkRepo, makeBusyRepo, makeConflictRepo, makeFixtureRepo, makeUpdateRemote, tmpDir } from "./fixture";

async function main(): Promise<void> {
  const base = tmpDir("glv-e2e-");
  const fx = makeFixtureRepo(path.join(base, "alpha"));
  const bulk = path.join(base, "bulk");
  makeBulkRepo(bulk, 1000);
  // 合并冲突用的仓库
  const game = path.join(base, "game-server");
  makeConflictRepo(game);
  // 截图时再加一个分支多、来回合并的仓库，看真实效果
  const busy = process.env.SHOT_DIR ? path.join(base, "funny-games") : "";
  if (busy) makeBusyRepo(busy);
  const mk = (d: string): string => (fs.mkdirSync(d, { recursive: true }), d);
  // 假的「发布仓库」：一个版本比当前新（99.0.0），一个和当前一样，用来测更新检测，不连真正的 GitHub
  const current = (JSON.parse(fs.readFileSync(path.resolve(__dirname, "..", "package.json"), "utf8")) as { version: string }).version;
  const newer = makeUpdateRemote(mk(path.join(base, "update-newer")), "99.0.0");
  const same = makeUpdateRemote(mk(path.join(base, "update-same")), current);
  const workspace = path.join(base, "test.code-workspace");
  const folders = [{ path: fx.root }, { path: bulk }, { path: game }, ...(busy ? [{ path: busy }] : [])];
  fs.writeFileSync(workspace, JSON.stringify({ folders }));

  const candidates = [process.env.VSCODE_PATH, "/Applications/Visual Studio Code.app/Contents/MacOS/Code"];
  const vscodeExecutablePath = candidates.find((p) => p && fs.existsSync(p));
  const root = path.resolve(__dirname, "..");

  const userData = path.join(base, "user-data");
  fs.mkdirSync(path.join(userData, "User"), { recursive: true });
  fs.writeFileSync(
    path.join(userData, "User", "settings.json"),
    JSON.stringify({ "window.newWindowDimensions": "maximized", "workbench.startupEditor": "none", "gitLogView.update.enabled": false, "gitLogView.welcome.autoOpen": false, "gitLogView.autoFetch.enabled": false }),
  );

  // SHOT_DIR=目录：通过 Chrome DevTools 协议给测试窗口截图（看界面用）
  const shotDir = process.env.SHOT_DIR;
  const cdpPort = shotDir ? "9339" : "";

  await runTests({
    vscodeExecutablePath,
    extensionDevelopmentPath: root,
    extensionTestsPath: path.join(__dirname, "e2e.suite.js"),
    extensionTestsEnv: {
      GLV_FIXTURE: JSON.stringify({ ...fx, bulk, game, busy, update: { newer: newer.url, same: same.url, vsix: newer.vsix.toString("base64") } }),
      GLV_SHOT_DIR: shotDir ?? "",
      GLV_CDP_PORT: cdpPort,
      GLV_WIDE_SHOT: process.env.GLV_WIDE_SHOT ?? "",
      // 扩展里会真的提交：不受用户全局 git 配置（签名、钩子）影响
      GIT_CONFIG_GLOBAL: path.join(base, "gitconfig"),
      GIT_CONFIG_NOSYSTEM: "1",
    },
    launchArgs: [
      workspace,
      ...(cdpPort ? [`--remote-debugging-port=${cdpPort}`] : []),
      "--disable-extensions",
      `--user-data-dir=${userData}`,
      `--extensions-dir=${path.join(base, "extensions")}`,
      "--disable-workspace-trust",
      "--skip-welcome",
      "--skip-release-notes",
    ],
  });
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
