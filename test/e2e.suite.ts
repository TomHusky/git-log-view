// 在真实 VS Code 扩展宿主里运行：打开面板，通过测试钩子驱动 webview，检查界面和 VS Code 的真实反应。

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import type { GitLogViewApi } from "../src/extension";
import { BRANCH_ALL, BRANCH_HEAD } from "../src/shared/protocol";
import { addCommit, type Fixture } from "./fixture";

interface Report {
  layout: {
    width: number;
    narrow: boolean;
    compact: boolean;
    tiny: boolean;
    detailsBelow: boolean;
    detailsRight: boolean;
    authorColumn: boolean;
    dateText: string;
    filtersToggle: boolean;
    authorField: boolean;
    pathField: boolean;
    toolbarHeight: number;
    firstLine: string[];
  };
  root: string | null;
  query: Record<string, unknown>;
  commitCount: number;
  hasMore: boolean;
  graph: boolean;
  error: string;
  status: string;
  selectedHash: string | null;
  commits: { hash: string; subject: string; parents: string[] }[];
  graphRows: { col: number; width: number; segs: number }[];
  domRows: { i: number; subject: string; refs: string[]; paths: number; selected: boolean; top: string }[];
  details: null | {
    hash: string;
    comparedTo: string | null;
    files: string[];
    message: string;
    domFileRows: string[];
    hasCompareSelect: boolean;
    infoText: string;
  };
  toolbar: {
    branch: string;
    branchOptions: string[];
    author: string;
    path: string;
    follow: boolean;
    followVisible: boolean;
    search: string;
    repoSelectVisible: boolean;
    clearVisible: boolean;
  };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** 通过 Chrome DevTools 协议截整个 VS Code 窗口（runE2E 设置了 SHOT_DIR 时才启用）。 */
async function screenshot(name: string): Promise<void> {
  const port = process.env.GLV_CDP_PORT;
  const dir = process.env.GLV_SHOT_DIR;
  if (!port || !dir) return;
  const targets = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as {
    type: string;
    url: string;
    webSocketDebuggerUrl: string;
  }[];
  const page = targets.find((t) => t.type === "page" && t.url.includes("workbench"));
  if (!page) throw new Error(`找不到 workbench 页面：${targets.map((t) => t.url).join(", ")}`);
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener("open", r, { once: true }));
  const data = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("截图超时")), 15000);
    ws.addEventListener("message", (ev) => {
      const m = JSON.parse(String(ev.data)) as { id?: number; result?: { data: string }; error?: unknown };
      if (m.id !== 1) return;
      clearTimeout(timer);
      if (m.result) resolve(m.result.data);
      else reject(new Error(JSON.stringify(m.error)));
    });
    ws.send(JSON.stringify({ id: 1, method: "Page.captureScreenshot", params: { format: "png" } }));
  });
  ws.close();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.png`), Buffer.from(data, "base64"));
  console.log(`    截图：${path.join(dir, `${name}.png`)}`);
}
const DEFAULT_QUERY = { branch: BRANCH_ALL, author: "", search: "", path: "", follow: false, since: "" };

export async function run(): Promise<void> {
  const fx = JSON.parse(process.env.GLV_FIXTURE!) as Fixture & { bulk: string };
  const ext = vscode.extensions.getExtension<GitLogViewApi>("local.git-log-view");
  assert.ok(ext, "扩展没加载");
  const api = await ext.activate();

  const passed: string[] = [];
  const failed: string[] = [];
  const step = async (name: string, fn: () => Promise<void>): Promise<void> => {
    try {
      await fn();
      passed.push(name);
      console.log(`  ✓ ${name}`);
    } catch (e) {
      failed.push(`${name}\n      ${(e as Error).message.split("\n").join("\n      ")}`);
      console.log(`  ✗ ${name}\n      ${(e as Error).message}`);
    }
  };

  const act = (action: string, arg?: unknown): Promise<Report> => api.provider.testCommand(action, arg, 20000) as Promise<Report>;
  /** 执行一个动作，然后反复取报告直到满足条件。 */
  const until = async (pred: (r: Report) => boolean, what: string, first?: () => Promise<Report>, timeout = 20000): Promise<Report> => {
    const t0 = Date.now();
    let r = first ? await first() : await act("report");
    while (!pred(r)) {
      if (Date.now() - t0 > timeout) {
        throw new Error(`等待超时：${what}\n最后状态：${JSON.stringify({ ...r, commits: r.commits.slice(0, 3), graphRows: undefined, domRows: r.domRows.slice(0, 3) })}`);
      }
      await sleep(150);
      r = await act("report");
    }
    return r;
  };
  const activeDiff = async (labelPart: string): Promise<{ tab: vscode.Tab; input: vscode.TabInputTextDiff }> => {
    const t0 = Date.now();
    for (;;) {
      const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
      if (tab?.input instanceof vscode.TabInputTextDiff && tab.label.includes(labelPart)) return { tab, input: tab.input };
      if (Date.now() - t0 > 10000) throw new Error(`没有打开 ${labelPart} 的 diff，当前标签：${tab?.label}`);
      await sleep(100);
    }
  };
  const text = async (uri: vscode.Uri): Promise<string> => (await vscode.workspace.openTextDocument(uri)).getText();
  const hashOf = (subject: string): string => fx.h[subject];

  const SIDEBAR = "workbench.view.extension.gitLogView";
  const PANEL = "workbench.panel.output";
  /** 和用户拖动视图一样把它挪到别的容器（会新建 webview） */
  const moveView = async (destinationId: string): Promise<void> => {
    await vscode.commands.executeCommand("vscode.moveViews", { viewIds: ["gitLogView.log"], destinationId });
  };
  /** 等新 webview 建好并就绪（移动视图会重建 webview），超时时带上事件记录 */
  const viewReady = async (what: string): Promise<void> => {
    const t0 = Date.now();
    for (;;) {
      const s = api.provider.viewStatus();
      if (s.ready && s.visible) return;
      if (Date.now() - t0 > 15000) throw new Error(`${what}：webview 没有就绪 ${JSON.stringify(s)}`);
      await sleep(100);
    }
  };

  await vscode.commands.executeCommand("gitLogView.open");
  console.log("\nGit Log View e2e");

  await step("左侧活动栏打开：上下排布，过滤栏收起，列表去掉作者列", async () => {
    const r = await until((x) => x.commitCount === 7 && x.details !== null, "默认仓库加载完");
    const l = r.layout;
    assert.ok(l.width > 0 && l.width < 640, `侧栏宽度应小于 640，实际 ${l.width}`);
    assert.equal(l.narrow, true);
    assert.equal(l.detailsBelow, true, "详情应在列表下面");
    assert.equal(l.compact, true);
    assert.equal(l.authorColumn, false);
    assert.equal(l.tiny, false, "默认侧栏宽度下应显示日期");
    assert.match(l.dateText, /^(\d{2}:\d{2}|昨天|\d{2}\/\d{2}|\d{4}\/\d{2}\/\d{2})$/, `短日期：${l.dateText}`);
    assert.equal(l.filtersToggle, true);
    assert.equal(l.authorField, false, "没设值的作者过滤应收起");
    assert.deepEqual(l.firstLine, ["search", "branch", "filters-toggle"], "搜索框、分支、筛选按钮应在同一行");
    // 多仓库时仓库下拉单独占一行，再加一行搜索 / 分支 / 筛选
    assert.equal(r.toolbar.repoSelectVisible, true);
    assert.ok(l.toolbarHeight < 64, `收起时过滤栏应只有两行（仓库 + 搜索），实际高 ${l.toolbarHeight}`);
  });

  await step("侧栏里展开 / 收起筛选；设了值的过滤项收起时也显示", async () => {
    let r = await act("toggleFilters");
    assert.equal(r.layout.authorField, true);
    assert.equal(r.layout.pathField, true);
    r = await act("toggleFilters");
    assert.equal(r.layout.authorField, false);
    r = await act("setQuery", { author: "Bob" });
    assert.equal(r.layout.authorField, true, "已按作者过滤时应一直显示作者框");
    assert.equal(r.layout.pathField, false);
    r = await act("setQuery", DEFAULT_QUERY);
    assert.equal(r.commitCount, 7);
  });

  await step("加载默认仓库的全部提交、分支图、引用标签、仓库下拉", async () => {
    const r = await until((x) => x.commitCount === 7 && x.details !== null, "默认仓库加载完");
    assert.equal(r.root, fx.root);
    assert.equal(r.error, "");
    assert.deepEqual(
      r.commits.map((c) => c.subject),
      fx.order,
    );
    assert.equal(r.graph, true);
    assert.deepEqual(
      r.graphRows.map((g) => g.col),
      [0, 0, 0, 0, 1, 1, 0],
    );
    assert.equal(r.domRows.length, 7);
    assert.ok(r.domRows.every((d) => d.paths > 0), "每行都应画出分支图线条");
    assert.deepEqual(r.domRows[0].refs, ["main"]);
    assert.deepEqual(r.domRows[1].refs, ["origin/main"]);
    assert.deepEqual(r.domRows[2].refs, ["v1"]);
    assert.deepEqual(r.domRows[6].refs, ["old"]);
    assert.equal(r.toolbar.repoSelectVisible, true);
    for (const o of ["所有分支", "当前分支 (main)", "main", "feature", "old", "origin/main", "v1"]) {
      assert.ok(r.toolbar.branchOptions.includes(o), `分支下拉缺少 ${o}：${r.toolbar.branchOptions.join(", ")}`);
    }
    assert.ok(!r.toolbar.branchOptions.includes("origin/HEAD"));
    // 默认选中第一行并显示详情
    assert.equal(r.selectedHash, hashOf("feat: 二进制图片"));
    assert.ok(r.domRows[0].selected);
    assert.deepEqual(r.details?.files, ["A img.bin"]);
    assert.match(r.status, /^7 个提交/);
  });

  await step("选中合并提交：显示对比父提交下拉，可切到第二个父提交", async () => {
    let r = await act("select", 2);
    assert.equal(r.details?.hash, hashOf("Merge branch 'feature'"));
    assert.equal(r.details?.hasCompareSelect, true);
    assert.deepEqual(r.details?.files, ["A dir/sub/c.txt"]);
    assert.match(r.details!.infoText, /v1/, "提交信息区应显示 v1 标签");
    assert.match(r.details!.infoText, /父提交（合并）/);
    r = await act("select", 3);
    assert.equal(r.details?.hash, hashOf("refactor: rename a"));
    assert.equal(r.details?.hasCompareSelect, false);
  });

  await step("重命名文件：文件树显示原路径，双击打开 VS Code 原生 diff，左右内容正确", async () => {
    const r = await act("select", 3);
    assert.deepEqual(r.details?.files, ["M dir/b.txt", "R a.txt -> renamed.txt"]);
    assert.ok(
      r.details!.domFileRows.some((t) => t.includes("renamed.txt") && t.includes("← a.txt")),
      `文件树：${r.details!.domFileRows.join(" | ")}`,
    );
    assert.ok(r.details!.domFileRows.some((t) => t.startsWith("▾ dir")), `应有 dir 目录行：${r.details!.domFileRows.join(" | ")}`);
    await act("openFile", "renamed.txt");
    const { tab, input } = await activeDiff("renamed.txt");
    assert.equal(input.original.scheme, "gitlog-rev");
    assert.equal(input.modified.scheme, "gitlog-rev");
    assert.equal(tab.label, `renamed.txt (${hashOf("init: 初始化项目").slice(0, 8)} ↔ ${hashOf("refactor: rename a").slice(0, 8)})`);
    assert.equal(await text(input.original), fx.aOld);
    assert.equal(await text(input.modified), fx.aNew);
    const doc = await vscode.workspace.openTextDocument(input.modified);
    assert.equal(doc.languageId, "plaintext");
  });

  await step("删除的文件：diff 右侧为空；历史版本文件只读", async () => {
    const r = await act("select", 1);
    assert.deepEqual(r.details?.files, ["D dir/b.txt"]);
    assert.match(r.details!.message, /第二行说明/);
    await act("openFile", "dir/b.txt");
    const { input } = await activeDiff("b.txt");
    assert.equal(await text(input.original), "b2\n");
    assert.equal(await text(input.modified), "");
    await assert.rejects(Promise.resolve(vscode.workspace.fs.writeFile(input.original, new Uint8Array([1]))));
  });

  await step("折叠目录", async () => {
    await act("select", 3);
    const r = await act("toggleDir", "dir");
    assert.ok(r.details!.domFileRows.some((t) => t.startsWith("▸ dir")));
    assert.ok(!r.details!.domFileRows.some((t) => t.includes("b.txt")), "折叠后不应显示目录里的文件");
    await act("toggleDir", "dir");
  });

  await step("拖到底部面板：自动变成左右排布，作者列、完整日期、过滤项都回来；拖回侧栏又变回上下排布", async () => {
    const before = api.provider.viewStatus().events.length;
    await moveView(PANEL);
    console.log(`    移到面板后：${JSON.stringify(api.provider.viewStatus())}`);
    // 和输出视图挤在同一个面板容器里只能分到一半宽；藏掉输出视图，等于用户把它拖成面板里单独的一个标签
    await vscode.commands.executeCommand("workbench.panel.output.removeView");
    console.log(`    藏掉输出视图后：${JSON.stringify(api.provider.viewStatus())}`);
    // 藏掉输出视图会让面板重新布局，新 webview 偶尔停在「API 说可见、实际没显示」的状态（消息一直不处理），
    // 用户拖动视图时视图本来就会被显示出来；这里同样显式打开一次
    await vscode.commands.executeCommand("gitLogView.open");
    let r: Report;
    try {
      await viewReady("移到面板");
      assert.ok(api.provider.viewStatus().events.slice(before).includes("resolve"), "移动视图应重建 webview");
      r = await until((x) => !x.layout.narrow && x.commitCount === 7 && x.details !== null, "移到面板后重新加载");
    } catch (e) {
      await screenshot("fail-move-panel").catch(() => undefined);
      throw e;
    }
    const l = r.layout;
    assert.ok(l.width >= 640, `面板宽度 ${l.width}`);
    assert.equal(l.detailsRight, true, "详情应在列表右边");
    assert.equal(l.compact, false);
    assert.equal(l.authorColumn, true);
    assert.match(l.dateText, /^(今天|昨天|\d{4}\/\d{2}\/\d{2}) \d{2}:\d{2}$/, `完整日期：${l.dateText}`);
    assert.equal(l.filtersToggle, false);
    assert.equal(l.authorField, true, "宽的时候过滤项全部显示");
    assert.deepEqual(r.graphRows.map((g) => g.col), [0, 0, 0, 0, 1, 1, 0]);
    if (process.env.GLV_SHOT_DIR) {
      await vscode.commands.executeCommand("workbench.action.toggleMaximizedPanel");
      await act("select", 2);
      await sleep(800);
      await screenshot("panel-dark");
      await vscode.commands.executeCommand("workbench.action.toggleMaximizedPanel");
    }
    await moveView(SIDEBAR);
    await viewReady("移回侧栏");
    r = await until((x) => x.layout.narrow && x.layout.width > 0 && x.commitCount === 7, "移回侧栏");
    assert.equal(r.layout.detailsBelow, true);
  });

  if (process.env.GLV_SHOT_DIR) {
    await step("截图：侧栏（深色 / 浅色主题）", async () => {
      await vscode.commands.executeCommand("workbench.action.closeAllEditors");
      await act("select", 3);
      await act("select", 2);
      await sleep(800);
      await screenshot("sidebar-dark");
      const cfg = vscode.workspace.getConfiguration("workbench");
      await cfg.update("colorTheme", "Default Light Modern", vscode.ConfigurationTarget.Global);
      await sleep(1500);
      await screenshot("sidebar-light");
      await cfg.update("colorTheme", undefined, vscode.ConfigurationTarget.Global);
      await sleep(500);
    });
  }

  await step("按作者过滤：只剩 Bob 的提交，不画分支图并提示原因", async () => {
    const r = await act("setQuery", { author: "Bob" });
    assert.deepEqual(
      r.commits.map((c) => c.subject),
      ["feat: tweak c", "feat: add c"],
    );
    assert.equal(r.graph, false);
    assert.match(r.status, /不显示分支图/);
    assert.equal(r.toolbar.clearVisible, true);
    assert.equal(r.toolbar.author, "Bob");
  });

  await step("搜索框输入哈希前缀：定位到该提交", async () => {
    const r = await act("setQuery", { author: "", search: hashOf("feat: add c").slice(0, 7) });
    assert.deepEqual(
      r.commits.map((c) => c.subject),
      ["feat: add c"],
    );
    assert.equal(r.selectedHash, hashOf("feat: add c"));
  });

  await step("「显示文件历史」命令：切到该文件 + 当前分支 + 跟踪重命名", async () => {
    await vscode.commands.executeCommand("gitLogView.showFileHistory", vscode.Uri.file(`${fx.root}/renamed.txt`));
    const r = await until((x) => x.toolbar.path === "renamed.txt" && x.commitCount === 2, "文件历史加载完");
    assert.equal(r.toolbar.follow, true);
    assert.equal(r.toolbar.followVisible, true);
    assert.equal(r.toolbar.branch, BRANCH_HEAD);
    assert.equal(r.toolbar.search, "", "文件历史应清掉之前的搜索词");
    assert.deepEqual(
      r.commits.map((c) => c.subject),
      ["refactor: rename a", "init: 初始化项目"],
    );
  });

  await step("仓库里有新提交时面板自动刷新", async () => {
    let r = await act("setQuery", DEFAULT_QUERY);
    assert.equal(r.commitCount, 7);
    // 测试窗口在后台没有焦点，内置 Git 扩展不会刷新；这里验证的是自己的 .git 监听
    const newHash = addCommit(fx.root, "new.txt", "feat: 自动刷新测试");
    r = await until((x) => x.commitCount === 8, "新提交出现在列表里", undefined, 30000);
    assert.equal(r.commits[0].hash, newHash);
    assert.deepEqual(r.domRows[0].refs, ["main"]);
    assert.deepEqual(r.domRows[1].refs, [], "main 标签应移到新提交上");
  });

  await step("切换仓库 + 分页加载 + 虚拟滚动（1000 个提交）", async () => {
    let r = await until((x) => x.root === fx.bulk && x.commitCount > 0, "切到 bulk 仓库", () => act("selectRepo", fx.bulk));
    assert.equal(r.commitCount, 400);
    assert.equal(r.hasMore, true);
    assert.ok(r.domRows.length < 80, `只应渲染可见行，实际 ${r.domRows.length}`);
    assert.ok(r.graphRows.every((g) => g.width === 1));
    assert.equal(r.commits[0].subject, "bulk commit 1000");
    r = await until((x) => x.commitCount === 800, "滚到底加载第二页", () => act("scrollTo", 380));
    assert.ok(r.domRows.some((d) => d.i >= 380), "滚动后应渲染对应位置的行");
    assert.ok(r.domRows.length < 80);
    r = await act("loadAll");
    assert.equal(r.commitCount, 1000);
    assert.equal(r.hasMore, false);
    assert.equal(r.commits[999].subject, "bulk commit 1");
    assert.equal(new Set(r.commits.map((c) => c.hash)).size, 1000, "分页之间不应有重复或遗漏");
    assert.match(r.status, /^1000 个提交/);
  });

  console.log(`\n  ${passed.length} 通过，${failed.length} 失败\n`);
  if (failed.length) throw new Error(`e2e 失败：\n  ${failed.join("\n  ")}`);
}
