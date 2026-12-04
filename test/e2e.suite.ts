// 在真实 VS Code 扩展宿主里运行：打开面板，通过测试钩子驱动 webview，检查界面和 VS Code 的真实反应。

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import * as vscode from "vscode";
import type { GitLogViewApi } from "../src/extension";
import { BRANCH_ALL, BRANCH_HEAD } from "../src/shared/protocol";
import { addCommit, type Fixture } from "./fixture";

interface CommitReport {
  rows: string[];
  heads: string[];
  menu: { open: boolean; items: string[]; groups: string[]; selected: string | null };
  headColors: Record<string, string>;
  focus: string[];
  mode: "overview" | "focus" | "single";
  target: string[];
  msgVisible: boolean;
  selected: string[];
  group: string;
  diffOpen: boolean;
  message: string;
  amend: boolean;
  info: string | null;
  commitDisabled: boolean;
  pushDisabled: boolean;
  commitLabel: string | null;
  busy: boolean;
  update: { visible: boolean; text: string | null; title: string };
  firstFileColor: string;
  foreground: string;
  fileIcons: string[];
}

interface Report {
  diffOpen: boolean;
  menu: { open: boolean; items: string[]; groups: string[]; selected: string | null; active: string | null };
  branches: { visible: boolean; rows: string[]; selected: string | null; current: string | null };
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
  picked: number[];
  multi: null | { commitCount: number; files: string[]; domFileRows: string[]; listRows: number; header: string };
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
    selectable: { files: string; branches: string; info: string };
    hasRowButtons: boolean;
    infoText: string;
  };
  toolbar: {
    branch: string;
    branchOptions: string[];
    repoLabel: string | null;
    repoFirst: boolean;
    author: string;
    path: string;
    follow: boolean;
    followVisible: boolean;
    search: string;
    repoSelectVisible: boolean;
    clearVisible: boolean;
    clearOne: string[];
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
  const fx = JSON.parse(process.env.GLV_FIXTURE!) as Fixture & { bulk: string; game: string; busy: string; update: { newer: string; same: string; vsix: string } };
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
      console.log(`  ✗ ${name}\n      ${(e as Error).message}\n${(e as Error).stack}`);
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

  const PANEL = "workbench.view.extension.gitLogView";
  const EXPLORER = "workbench.view.explorer";
  /** 和用户拖动视图一样把它挪到别的容器（会新建 webview） */
  const moveView = async (destinationId: string): Promise<void> => {
    await vscode.commands.executeCommand("vscode.moveViews", { viewIds: ["gitLogView.log"], destinationId });
    // 挪完显式打开一次：用户拖动时视图本来就会显示出来；不打开的话新 webview 偶尔停在没真正显示的状态
    await vscode.commands.executeCommand("gitLogView.open");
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

  await step("底部面板打开：左右排布，左边分支树（本地 / 远程 / 标签、当前分支、默认分支、领先数）", async () => {
    const r = await until((x) => x.commitCount === 7 && x.details !== null && x.branches.rows.length > 0, "默认仓库加载完");
    const l = r.layout;
    assert.ok(l.width >= 640, `面板宽度 ${l.width}`);
    assert.equal(l.narrow, false);
    assert.equal(l.detailsRight, true, "详情应在列表右边");
    assert.equal(l.authorColumn, true);
    assert.match(l.dateText, /^(Today|Yesterday|\d{4}\/\d{2}\/\d{2}) \d{2}:\d{2}$/, `完整日期：${l.dateText}`);
    assert.equal(l.filtersToggle, false);
    assert.equal(l.authorField, true);
    assert.equal(r.branches.visible, true);
    assert.deepEqual(r.branches.rows, [
      "All Branches",
      "HEAD (Current Branch) main",
      "▾ Local 3",
      "main ↗1",
      "feature",
      "old",
      "▸ Remote 1",
      "▸ Tags 1",
    ]);
    assert.equal(r.branches.selected, "All Branches");
    assert.equal(r.branches.current, "main ↗1");
  });

  await step("分支树：点分支只看该分支，展开远程，搜索，点「所有分支」恢复", async () => {
    let r = await act("clickBranch", "refs/heads/feature");
    assert.equal(r.query.branch, "refs/heads/feature");
    assert.equal(r.toolbar.branch, "refs/heads/feature", "上面的分支下拉也要跟着变");
    assert.deepEqual(
      r.commits.map((c) => c.subject),
      ["feat: tweak c", "feat: add c", "init: 初始化项目"],
    );
    assert.equal(r.branches.selected, "feature");
    r = await act("clickBranch", "remote");
    assert.ok(r.branches.rows.includes("▾ Remote 1") && r.branches.rows.includes("▾ origin"), r.branches.rows.join(" | "));
    r = await act("clickBranch", "refs/remotes/origin/main");
    assert.equal(r.commits[0].subject, "chore: remove b");
    r = await act("searchBranch", "fea");
    assert.deepEqual(r.branches.rows, ["▾ Local 3", "feature"]);
    r = await act("searchBranch", "");
    r = await act("clickBranch", "remote");
    r = await act("clickBranch", "*all*");
    assert.equal(r.commitCount, 7);
    assert.equal(r.branches.selected, "All Branches");
  });

  await step("分支树右键菜单：按分支类型给出操作；签出切换当前分支；复制分支名", async () => {
    let r = await act("branchMenu", "refs/heads/feature");
    assert.deepEqual(r.menu.items, ["Checkout", "New Branch from 'feature'…", "Merge into Current (main)", "Push…", "Rename…", "Delete…", "Copy Branch Name"]);
    await act("closeMenu");
    // 当前分支：没有签出 / 合并 / 删除；有上游时可以更新
    r = await act("branchMenu", "refs/heads/main");
    assert.deepEqual(r.menu.items, ["New Branch from 'main'…", "Update (pull from origin/main)", "Push…", "Rename…", "Copy Branch Name"]);
    await act("closeMenu");
    await act("clickBranch", "remote");
    r = await act("branchMenu", "refs/remotes/origin/main");
    assert.deepEqual(r.menu.items, ["Checkout (as local main)", "New Branch from 'origin/main'…", "Merge into Current (main)", "Delete Remote Branch…", "Copy Branch Name", "Fetch All Remotes"]);
    await act("closeMenu");
    r = await act("branchMenu", "remote");
    assert.deepEqual(r.menu.items, ["Fetch All Remotes"]);
    await act("closeMenu");
    await act("clickBranch", "remote");
    await act("clickBranch", "tags");
    r = await act("branchMenu", "refs/tags/v1");
    assert.deepEqual(r.menu.items, ["Checkout (detached HEAD)", "New Branch from 'v1'…", "Merge into Current (main)", "Delete Tag…", "Copy Tag Name"]);
    if (process.env.GLV_SHOT_DIR) {
      await act("closeMenu");
      await act("branchMenu", "refs/heads/feature");
      await sleep(500);
      await screenshot("branch-menu");
    }
    await act("closeMenu");
    await act("clickBranch", "tags");
    // 复制分支名
    await act("branchMenu", "refs/heads/feature");
    await act("menuClick", "copy");
    const t0 = Date.now();
    while ((await vscode.env.clipboard.readText()) !== "feature") {
      if (Date.now() - t0 > 5000) throw new Error("没有复制到分支名");
      await sleep(100);
    }
    // 签出 feature，再签出回 main
    await act("branchMenu", "refs/heads/feature");
    await act("menuClick", "checkout");
    r = await until((x) => x.branches.current === "feature", "签出 feature");
    assert.ok(r.branches.rows.includes("HEAD (Current Branch) feature"), r.branches.rows.join(" | "));
    r = await act("branchMenu", "refs/heads/main");
    assert.equal(r.menu.items[0], "Checkout");
    await act("menuClick", "checkout");
    r = await until((x) => x.branches.current === "main ↗1", "签出回 main");
    assert.equal(r.commitCount, 7);
  });

  await step("下拉菜单：仓库在最左边；分支 / 日期 / 仓库菜单带分组、勾选、搜索，鼠标和键盘都能选；作者联想", async () => {
    let r = await act("report");
    assert.equal(r.toolbar.repoFirst, true, "仓库下拉应是过滤栏的第一个控件");
    assert.equal(r.toolbar.repoLabel?.trim(), "alpha");
    // 分支菜单：分组标题 + 当前项打勾
    r = await act("openMenu", "branch");
    assert.equal(r.menu.open, true);
    assert.deepEqual(r.menu.groups, ["Local Branches", "Remote Branches", "Tags"]);
    assert.deepEqual(r.menu.items, ["All", "Current (main)", "feature", "main", "old", "origin/main", "v1"]);
    assert.equal(r.menu.selected, "All");
    assert.equal(r.menu.active, "All", "键盘高亮从当前项开始");
    // 搜索
    r = await act("menuSearch", "fea");
    assert.deepEqual(r.menu.items, ["feature"]);
    r = await act("menuSearch", "");
    // 键盘：↓ 一下再回车选「当前分支」
    r = await act("menuKey", { key: "ArrowDown" });
    assert.equal(r.menu.active, "Current (main)");
    r = await act("menuKey", { key: "Enter" });
    assert.equal(r.menu.open, false, "选完菜单应关闭");
    assert.equal(r.toolbar.branch, BRANCH_HEAD);
    assert.equal(r.query.branch, BRANCH_HEAD);
    // Esc 关闭、不改值
    await act("openMenu", "branch");
    r = await act("menuKey", { key: "Escape" });
    assert.equal(r.menu.open, false);
    assert.equal(r.toolbar.branch, BRANCH_HEAD);
    // 鼠标点选一个分支
    await act("openMenu", "branch");
    r = await act("menuClick", "refs/heads/feature");
    assert.equal(r.query.branch, "refs/heads/feature");
    assert.deepEqual(r.commits.map((c) => c.subject), ["feat: tweak c", "feat: add c", "init: 初始化项目"]);
    // 点菜单外面关闭
    await act("openMenu", "branch");
    r = await act("closeMenu");
    assert.equal(r.menu.open, false);
    // 日期菜单
    r = await act("openMenu", "since");
    assert.deepEqual(r.menu.items, ["Any Time", "Last 24 Hours", "Last 7 Days", "Last 30 Days", "Last Year"]);
    assert.equal(r.menu.selected, "Any Time");
    r = await act("menuClick", "7.days.ago");
    assert.equal(r.query.since, "7.days.ago");
    assert.equal(r.commitCount, 0, "夹具提交都在 2025 年，最近 7 天里没有");
    r = await act("setQuery", DEFAULT_QUERY);
    assert.equal(r.commitCount, 7);
    // 仓库菜单：每项带所在目录说明
    r = await act("openMenu", "repo");
    assert.deepEqual(r.menu.items.slice(0, 2), ["alpha", "bulk"]);
    assert.equal(r.menu.selected, "alpha");
    r = await act("closeMenu");
    // 作者联想：输入 b 只剩 Bob，↓ 回车选中
    r = await act("typeAuthor", "b");
    assert.equal(r.menu.open, true);
    assert.deepEqual(r.menu.items, ["Bob"]);
    await act("authorKey", "ArrowDown");
    r = await act("authorKey", "Enter");
    assert.equal(r.menu.open, false);
    assert.equal(r.query.author, "Bob");
    assert.equal(r.toolbar.author, "Bob");
    assert.deepEqual(r.commits.map((c) => c.subject), ["feat: tweak c", "feat: add c"]);
    r = await act("setQuery", DEFAULT_QUERY);
    assert.equal(r.commitCount, 7);
    // 作者可以选「我」：候选第一项固定是当前 git 用户（夹具里是 Alice）
    r = await act("typeAuthor", "");
    assert.equal(r.menu.items[0], "me (Alice)");
    await act("authorKey", "ArrowDown");
    r = await act("authorKey", "Enter");
    assert.equal(r.query.author, "Alice");
    assert.ok(r.commits.every((c) => c.subject !== "feat: add c"), "选「我」后不应有 Bob 的提交");
    // 每一项设了值才出现自己的 ×，点了只清这一项
    assert.deepEqual(r.toolbar.clearOne, ["author"]);
    r = await act("clearFilter", "author");
    assert.equal(r.query.author, "");
    assert.equal(r.commitCount, 7);
    assert.deepEqual(r.toolbar.clearOne, []);
    // 直接输入 me 回车也是当前用户
    await act("typeAuthor", "me");
    r = await act("authorKey", "Enter");
    assert.equal(r.query.author, "Alice");
    r = await act("clickBranch", "refs/heads/feature");
    r = await act("setQuery", { search: "c" });
    assert.deepEqual(r.toolbar.clearOne.sort(), ["author", "branch", "search"]);
    r = await act("clearFilter", "branch");
    assert.equal(r.query.branch, BRANCH_ALL);
    assert.equal(r.query.author, "Alice", "清分支不应影响作者");
    assert.equal(r.query.search, "c", "清分支不应影响搜索");
    r = await act("clearFilter", "search");
    assert.equal(r.query.search, "");
    assert.equal(r.toolbar.search, "");
    r = await act("clearFilter", "author");
    assert.deepEqual(r.query, DEFAULT_QUERY);
    assert.equal(r.toolbar.clearVisible, false);
    if (process.env.GLV_SHOT_DIR) {
      await act("typeAuthor", "");
      await sleep(600);
      await screenshot("menu-author");
      await act("closeMenu");
      await act("clickBranch", "refs/heads/feature");
      await act("setQuery", { author: "Alice", since: "1.year.ago" });
      await sleep(500);
      await screenshot("clear-one");
      await act("setQuery", DEFAULT_QUERY);
      await act("openMenu", "branch");
      await sleep(600);
      await screenshot("menu-branch");
      await act("closeMenu");
      await act("openMenu", "repo");
      await sleep(600);
      await screenshot("menu-repo");
      await act("closeMenu");
    }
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
    for (const o of ["All", "Current (main)", "main", "feature", "old", "origin/main", "v1"]) {
      assert.ok(r.toolbar.branchOptions.includes(o), `分支下拉缺少 ${o}：${r.toolbar.branchOptions.join(", ")}`);
    }
    assert.ok(!r.toolbar.branchOptions.includes("origin/HEAD"));
    // 默认选中第一行并显示详情
    assert.equal(r.selectedHash, hashOf("feat: 二进制图片"));
    assert.ok(r.domRows[0].selected);
    assert.deepEqual(r.details?.files, ["A img.bin"]);
    assert.match(r.status, /^7 commits/);
  });

  await step("选中合并提交：显示对比父提交下拉，可切到第二个父提交", async () => {
    let r = await act("select", 2);
    assert.equal(r.details?.hash, hashOf("Merge branch 'feature'"));
    assert.equal(r.details?.hasCompareSelect, true);
    assert.deepEqual(r.details?.files, ["A dir/sub/c.txt"]);
    assert.match(r.details!.infoText, /v1/, "提交信息区应显示 v1 标签");
    assert.match(r.details!.infoText, /Parents \(merge\)/);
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
    // 文件行里不放任何按钮（以前悬停会冒出「打开」）
    assert.equal(r.details!.hasRowButtons, false);
    // 双击文件不应选中文字；提交信息区仍可以选中复制
    assert.equal(r.details!.selectable.files, "none");
    assert.equal(r.details!.selectable.branches, "none");
    assert.notEqual(r.details!.selectable.info, "none");
    // 和 IDEA 一样最上面是仓库根节点（仓库名 + 文件数），文件行尾没有 A / M / D 状态字母
    assert.equal(r.details!.domFileRows[0], "▾ alpha 2 files");
    assert.ok(!r.details!.domFileRows.some((t) => / [AMDR]$/.test(t)), `不应再有状态字母：${r.details!.domFileRows.join(" | ")}`);
    await act("openFile", "renamed.txt");
    const { tab, input } = await activeDiff("renamed.txt");
    // 差异开着时，单击右边别的文件直接切换差异；关掉标签后恢复成只选中
    await until((x) => x.diffOpen, "历史差异开着");
    await act("clickFile", "dir/b.txt");
    const sw = await activeDiff("b.txt");
    assert.equal(await text(sw.input.original), "b1\n", "单击应直接切到 dir/b.txt 的历史差异");
    await act("clickFile", "renamed.txt");
    await activeDiff("renamed.txt");
    await vscode.commands.executeCommand("workbench.action.closeAllEditors");
    await until((x) => !x.diffOpen, "历史差异关掉");
    await act("clickFile", "dir/b.txt");
    await sleep(600);
    assert.equal(vscode.window.tabGroups.all.flatMap((g) => g.tabs).length, 0, "差异没开时单击只选中，不打开标签");
    await act("openFile", "renamed.txt");
    await activeDiff("renamed.txt");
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

  await step("多选提交：Shift 连选 / Cmd 点选 / Shift+方向键，右侧显示合起来的改动，双击看最早到最后的差异", async () => {
    const short = (subject: string): string => hashOf(subject).slice(0, 7);
    const init = short("init: 初始化项目");
    await act("click", { i: 1, mode: "single" });
    let r = await act("click", { i: 3, mode: "range" });
    assert.deepEqual(r.picked, [1, 2, 3]);
    assert.match(r.status, /3 selected/);
    assert.equal(r.domRows.filter((d) => d.selected).length, 3, "三行都应高亮");
    const m1 = (await until((x) => x.multi?.commitCount === 3, "合并所选提交的改动")).multi!;
    assert.deepEqual(m1.files, [
      `D dir/b.txt ${init}..${short("chore: remove b")}`, // 先改后删：合起来是删除
      `A dir/sub/c.txt -..${short("Merge branch 'feature'")}`,
      `R a.txt -> renamed.txt ${init}..${short("refactor: rename a")}`,
    ]);
    assert.match(m1.header, /3 commits, 3 files/);
    assert.equal(m1.listRows, 3, "右下角列出三个提交");
    // 再 Cmd 点选 0 号，再 Cmd 点掉 2 号（合并提交）
    r = await act("click", { i: 0, mode: "toggle" });
    assert.deepEqual(r.picked, [0, 1, 2, 3]);
    r = await act("click", { i: 2, mode: "toggle" });
    assert.deepEqual(r.picked, [0, 1, 3]);
    r = await until((x) => x.multi?.commitCount === 3 && x.multi.files.length === 3 && x.multi.files.some((f) => f.includes("img.bin")), "加选后重新合并");
    assert.deepEqual(r.multi!.files.map((f) => f.split(" ")[1]), ["dir/b.txt", "img.bin", "a.txt"]);
    // 双击：删除的文件，左边是选区最早改动之前的版本，右边为空
    await act("openFile", "dir/b.txt");
    let diff = await activeDiff("b.txt");
    assert.equal(diff.tab.label, `b.txt (${init} ↔ ${short("chore: remove b")})`.replace(init, hashOf("init: 初始化项目").slice(0, 8)).replace(short("chore: remove b"), hashOf("chore: remove b").slice(0, 8)));
    assert.equal(await text(diff.input.original), "b1\n", "应是 init 时的版本，不是 refactor 改过之后的");
    assert.equal(await text(diff.input.modified), "");
    await act("openFile", "renamed.txt");
    diff = await activeDiff("renamed.txt");
    assert.equal(await text(diff.input.original), fx.aOld);
    assert.equal(await text(diff.input.modified), fx.aNew);
    // 键盘：普通选中后 Shift+↑ 连选，不带 Shift 的方向键回到单选
    await act("select", 3);
    await act("key", { key: "ArrowUp", shift: true });
    r = await act("key", { key: "ArrowUp", shift: true });
    assert.deepEqual(r.picked, [1, 2, 3]);
    r = await act("key", { key: "ArrowDown", shift: true });
    assert.deepEqual(r.picked, [2, 3], "反方向收缩选区");
    r = await act("key", { key: "ArrowDown" });
    assert.deepEqual(r.picked, [3]);
    r = await until((x) => x.multi === null && x.details?.hash === hashOf("refactor: rename a"), "回到单个提交的详情");
    assert.deepEqual(r.details?.files, ["M dir/b.txt", "R a.txt -> renamed.txt"]);
    // Shift 点选最旧和最新：全选 7 个
    await act("click", { i: 0, mode: "single" });
    r = await act("click", { i: 6, mode: "range" });
    assert.equal(r.picked.length, 7);
    r = await until((x) => x.multi?.commitCount === 7, "全选");
    assert.ok(r.multi!.files.some((f) => f.includes("img.bin")) && r.multi!.files.some((f) => f.includes("renamed.txt")));
    await act("click", { i: 0, mode: "single" });
  });

  await step("拖到侧栏：上下排布、过滤栏收起、去掉作者列和分支树；拖回底部面板恢复", async () => {
    const before = api.provider.viewStatus().events.length;
    await moveView(EXPLORER);
    await viewReady("移到侧栏");
    assert.ok(api.provider.viewStatus().events.slice(before).includes("resolve"), "移动视图应重建 webview");
    let r = await until((x) => x.layout.narrow && x.commitCount === 7 && x.details !== null, "移到侧栏后重新加载");
    const l = r.layout;
    assert.ok(l.width < 640, `侧栏宽度 ${l.width}`);
    assert.equal(l.detailsBelow, true, "详情应在列表下面");
    assert.equal(l.compact, true);
    assert.equal(l.authorColumn, false);
    assert.match(l.dateText, /^(\d{2}:\d{2}|Yesterday|\d{2}\/\d{2}|\d{4}\/\d{2}\/\d{2})$/, `短日期：${l.dateText}`);
    assert.equal(r.branches.visible, false, "窄的时候不显示分支树");
    assert.equal(l.filtersToggle, true);
    assert.equal(l.authorField, false, "没设值的作者过滤应收起");
    assert.deepEqual(l.firstLine, ["search", "branch", "filters-toggle"]);
    r = await act("toggleFilters");
    assert.equal(r.layout.authorField, true);
    r = await act("toggleFilters");
    assert.equal(r.layout.authorField, false);
    r = await act("setQuery", { author: "Bob" });
    assert.equal(r.layout.authorField, true, "已按作者过滤时应一直显示作者框");
    r = await act("setQuery", DEFAULT_QUERY);
    if (process.env.GLV_SHOT_DIR) {
      await act("select", 2);
      await sleep(800);
      await screenshot("log-in-sidebar");
    }
    await moveView(PANEL);
    await viewReady("移回面板");
    r = await until((x) => !x.layout.narrow && x.layout.width > 0 && x.commitCount === 7, "移回面板");
    assert.equal(r.layout.detailsRight, true);
    assert.equal(r.branches.visible, true);
  });

  await step("按作者过滤：只剩 Bob 的提交，不画分支图并提示原因", async () => {
    const r = await act("setQuery", { author: "Bob" });
    assert.deepEqual(
      r.commits.map((c) => c.subject),
      ["feat: tweak c", "feat: add c"],
    );
    assert.equal(r.graph, false);
    assert.match(r.status, /graph hidden/);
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

  await step("左侧提交视图：多项目总览（分支、改动数、领先数、有改动变色）→ 点项目聚焦；改动列表、勾选、按目录分组、折叠；只提交勾选的文件；修订上次提交只改信息", async () => {
    await vscode.commands.executeCommand("gitLogView.commit.focus");
    const cv = (action: string, arg?: unknown): Promise<CommitReport> => api.commitView.testCommand(action, arg, 20000) as Promise<CommitReport>;
    const cvUntil = async (pred: (r: CommitReport) => boolean, what: string, timeout = 20000): Promise<CommitReport> => {
      const t0 = Date.now();
      let r = await cv("report");
      while (!pred(r)) {
        if (Date.now() - t0 > timeout) throw new Error(`等待超时：${what}\n最后状态：${JSON.stringify(r)}`);
        await sleep(200);
        r = await cv("report");
      }
      return r;
    };
    fs.writeFileSync(path.join(fx.root, "renamed.txt"), fx.aNew + "e2e 改动\n");
    fs.writeFileSync(path.join(fx.root, "dir/sub/c.txt"), "c3\n");
    fs.writeFileSync(path.join(fx.root, "e2e 新文件.txt"), "new\n");
    // 多个项目：先是总览，每个项目一行（有没有改动都在），没有提交框
    let r = await cv("focus", []);
    r = await cvUntil((x) => x.heads.some((h) => h.startsWith("alpha main 3")), "总览里 alpha 显示 3 个改动");
    assert.equal(r.mode, "overview");
    assert.equal(r.msgVisible, false, "总览时没有提交框");
    assert.deepEqual(r.rows, [], "总览时不展开改动");
    const alphaHead = r.heads.find((h) => h.startsWith("alpha"))!;
    assert.match(alphaHead, /^alpha main 3 ↑\d+$/, `alpha 行：分支、改动数、领先上游的提交数：${alphaHead}`);
    assert.ok(r.heads.some((h) => h === "bulk main"), `没有改动、没有上游的项目只有名字和分支：${r.heads.join(" | ")}`);
    assert.notEqual(r.headColors.alpha, r.headColors.bulk, "有改动的项目名字变色");
    // 点项目行：聚焦它，出现改动和提交框
    r = await cv("clickHead", { root: fx.root });
    assert.equal(r.mode, "focus");
    assert.deepEqual(r.focus, [fx.root]);
    r = await cvUntil((x) => x.rows.length >= 5, "改动列表出现");
    // 已跟踪的默认勾选，未跟踪的不勾
    assert.deepEqual(r.rows, ["[x] Changes 2 files", "[x] c.txt dir/sub", "[x] renamed.txt", "[ ] Unversioned Files 1 file", "[ ] e2e 新文件.txt"]);
    assert.equal(r.msgVisible, true);
    assert.deepEqual(r.target, ["main2 files"], "提交框上写着提交到哪个分支、几个文件");
    // ⌘ + 点另一个项目：两个一起聚焦；再点一次去掉；再点 alpha 自己回到总览
    r = await cv("clickHead", { root: fx.bulk, toggle: true });
    assert.deepEqual(r.focus, [fx.root, fx.bulk]);
    r = await cv("clickHead", { root: fx.bulk, toggle: true });
    assert.deepEqual(r.focus, [fx.root]);
    r = await cv("clickHead", { root: fx.root });
    assert.equal(r.mode, "overview");
    r = await cv("focus", fx.root);
    assert.deepEqual(api.changes.counts(), { checked: 2, total: 3 });
    assert.equal(r.info, "2 of 3 files checked");
    assert.notEqual(r.firstFileColor, r.foreground, "修改过的文件名应是蓝色，不是普通文字色");
    assert.equal(r.commitDisabled, true, "还没写提交信息，提交按钮应不可点");
    // 点选
    r = await cv("click", { path: "renamed.txt" });
    assert.deepEqual(r.selected, ["[x] renamed.txt"]);
    // 差异没开时单击只选中；双击打开一个文件的差异后，单击别的文件直接切换差异；差异关掉后又恢复
    await vscode.commands.executeCommand("workbench.action.closeAllEditors");
    r = await cv("click", { path: "dir/sub/c.txt" });
    assert.equal(r.diffOpen, false);
    await sleep(600);
    assert.equal(vscode.window.tabGroups.all.flatMap((g) => g.tabs).length, 0, "差异没开时单击不应打开任何标签");
    await cv("open", "renamed.txt");
    await activeDiff("renamed.txt");
    r = await cvUntil((x) => x.diffOpen, "差异开着");
    await cv("click", { path: "dir/sub/c.txt" });
    const d2 = await activeDiff("c.txt");
    assert.equal(await text(d2.input.modified), "c3\n", "单击应直接切到 c.txt 的差异（右边是工作区里的内容）");
    await cv("click", { path: "renamed.txt", mode: "toggle" });
    assert.equal(vscode.window.tabGroups.activeTabGroup.activeTab?.label.includes("c.txt"), true, "Cmd 多选不应切换差异");
    await vscode.commands.executeCommand("workbench.action.closeAllEditors");
    r = await cvUntil((x) => !x.diffOpen, "差异关掉后恢复成只选中");
    await cv("click", { path: "renamed.txt" });
    await sleep(600);
    assert.equal(vscode.window.tabGroups.all.flatMap((g) => g.tabs).length, 0);
    // 取消勾选 c.txt → 分组变成部分选中；勾上未跟踪的整个分组
    r = await cv("toggle", "dir/sub/c.txt");
    assert.ok(r.rows.includes("[ ] c.txt dir/sub") && r.rows.includes("[-] Changes 2 files"), r.rows.join(" | "));
    r = await cv("toggle", "Unversioned Files");
    assert.ok(r.rows.includes("[x] Unversioned Files 1 file") && r.rows.includes("[x] e2e 新文件.txt"), r.rows.join(" | "));
    const t0 = Date.now();
    while (api.changes.counts().checked !== 2) {
      if (Date.now() - t0 > 10000) throw new Error(`宿主没收到勾选变化：${JSON.stringify(api.changes.counts())}`);
      await sleep(100);
    }
    // 按目录分组
    r = await cv("group", "tree");
    assert.deepEqual(r.rows.slice(1, 4), ["[ ] dir/sub 1 file", "[ ] c.txt", "[x] renamed.txt"], r.rows.join(" | "));
    r = await cv("group", "flat");
    // 折叠 / 展开分组
    r = await cv("collapse", "Changes");
    assert.ok(!r.rows.some((x) => x.includes("renamed.txt")), "折叠后不应显示分组里的文件");
    r = await cv("collapse", "Changes");
    assert.ok(r.rows.some((x) => x.includes("renamed.txt")));
    // 信息框上方的按钮：直接打开底部的 Git Log 面板
    await vscode.commands.executeCommand("workbench.action.closePanel");
    const t1 = Date.now();
    while (api.provider.viewStatus().visible) {
      if (Date.now() - t1 > 10000) throw new Error("面板没关上");
      await sleep(100);
    }
    await cv("openLog");
    const t2 = Date.now();
    while (!api.provider.viewStatus().visible) {
      if (Date.now() - t2 > 10000) throw new Error("点按钮后 Git Log 面板没有打开");
      await sleep(100);
    }
    // 写信息、点提交按钮
    r = await cv("setMessage", "feat: e2e 提交");
    assert.equal(r.commitDisabled, false);
    if (process.env.GLV_SHOT_DIR) {
      await sleep(500);
      await screenshot("commit-view");
    }
    await cv("clickCommit");
    let lr = await until((x) => x.commits[0]?.subject === "feat: e2e 提交", "Git Log 里出现新提交");
    lr = await act("select", 0);
    assert.deepEqual(lr.details?.files, ["A e2e 新文件.txt", "M renamed.txt"]);
    r = await cvUntil((x) => x.rows.length === 2 && x.message === "", "提交后列表只剩没勾选的 c.txt、信息框清空");
    assert.deepEqual(r.rows, ["[ ] Changes 1 file", "[ ] c.txt dir/sub"], "没勾选的 c.txt 应该还在，且仍然不勾");
    assert.ok(r.heads.find((h) => h.startsWith("alpha"))!.startsWith("alpha main 1 ↑"), "提交后领先数增加、改动数变 1");
    assert.equal(r.commitDisabled, true);
    // 修订：不勾任何文件，勾上「修订」自动填入上次信息，只改信息
    r = await cv("amend", true);
    r = await cvUntil((x) => x.message === "feat: e2e 提交", "修订时填入上次提交信息");
    assert.equal(r.commitLabel, "Amend Commit");
    assert.equal(r.commitDisabled, false);
    await cv("setMessage", "feat: e2e 提交（改）");
    await cv("clickCommit");
    lr = await until((x) => x.commits[0]?.subject === "feat: e2e 提交（改）", "修订后的提交");
    assert.equal(lr.commits[1].subject, "feat: 自动刷新测试", "修订不应新增提交");
    lr = await act("select", 0);
    assert.deepEqual(lr.details?.files, ["A e2e 新文件.txt", "M renamed.txt"], "修订只改信息，文件不变");
    r = await cvUntil((x) => !x.amend && x.message === "", "修订完成后复位");
    assert.equal(r.commitLabel, "Commit");
    // 没勾文件、也不是修订：不提交
    assert.equal(await api.commitView.commit("x", false, false), false);
  });

  await step("左侧提交视图：点 ↓N 拉取、工具栏全部更新、点分支名切分支", async () => {
    const cv = (action: string, arg?: unknown): Promise<CommitReport> => api.commitView.testCommand(action, arg, 30000) as Promise<CommitReport>;
    const cvUntil = async (pred: (r: CommitReport) => boolean, what: string, timeout = 30000): Promise<CommitReport> => {
      const t0 = Date.now();
      let r = await cv("report");
      while (!pred(r)) {
        if (Date.now() - t0 > timeout) throw new Error(`等待超时：${what}\n最后状态：${JSON.stringify({ heads: r.heads, menu: r.menu })}`);
        await sleep(200);
        r = await cv("report");
      }
      return r;
    };
    const sh = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd }).toString().trim();
    // 给 bulk 一个真的（本地）远程，再用另一个克隆往远程推两个提交，相当于同事推了代码
    const dir = path.dirname(fx.bulk);
    const orig = sh(fx.bulk, "rev-parse", "HEAD");
    const bare = path.join(dir, "bulk-remote.git");
    const other = path.join(dir, "bulk-colleague");
    sh(dir, "clone", "-q", "--bare", fx.bulk, bare);
    sh(fx.bulk, "remote", "add", "origin", bare);
    sh(fx.bulk, "fetch", "-q", "origin");
    sh(fx.bulk, "branch", "-q", "--set-upstream-to=origin/main", "main");
    sh(dir, "clone", "-q", bare, other);
    addCommit(other, "remote1.txt", "remote 1");
    addCommit(other, "remote2.txt", "remote 2");
    sh(other, "push", "-q");
    try {
      sh(fx.bulk, "fetch", "-q");
      await cv("focus", []);
      await api.changes.refresh();
      await cvUntil((x) => x.heads.includes("bulk main ↓2"), "bulk 显示落后 2 个提交");
      // 点 ↓2：拉取
      await cv("repoAct", { root: fx.bulk, act: "update" });
      await cvUntil((x) => x.heads.includes("bulk main"), "拉取后不再落后");
      assert.equal(sh(fx.bulk, "log", "-1", "--format=%s"), "remote 2");
      // 同事又推了一个：后台自动 fetch 之后不用手动点 Fetch，项目行就显示 ↓1
      addCommit(other, "remote3.txt", "remote 3");
      sh(other, "push", "-q");
      const round = await api.autoFetch.round(true);
      assert.ok(round.fetched.includes(fx.bulk), `自动 fetch 了 bulk：${JSON.stringify(round)}`);
      assert.ok(!round.fetched.includes(fx.root) && round.failed.includes(fx.root), "alpha 的远程不存在：失败只记日志，不影响别的项目");
      await cvUntil((x) => x.heads.includes("bulk main ↓1"), "自动 fetch 后 bulk 显示落后 1 个");
      // 失败的项目下一轮先跳过（退避），不会一直刷
      const again = await api.autoFetch.round();
      assert.ok(again.skipped.includes(fx.root), JSON.stringify(again));
      // 工具栏「全部更新」：不用先 fetch，直接拉到最新（alpha 的远程不存在，会单独报错，不影响别的项目）
      await cv("updateAll");
      const t0 = Date.now();
      while (sh(fx.bulk, "log", "-1", "--format=%s") !== "remote 3") {
        if (Date.now() - t0 > 30000) throw new Error("全部更新后 bulk 没有拉到 remote 3");
        await sleep(200);
      }
      // 点分支名：弹出分支菜单（本地 / 远程分组，当前分支打勾），选一个切过去
      sh(fx.bulk, "branch", "feature-x");
      await cv("clickBranch", fx.bulk);
      let r = await cvUntil((x) => x.menu.open, "分支菜单弹出");
      assert.deepEqual(r.menu.groups, ["Local Branches", "Remote Branches"]);
      assert.equal(r.menu.selected, "main");
      assert.ok(r.menu.items.includes("New Branch…") && r.menu.items.includes("feature-x") && r.menu.items.includes("origin/main"), r.menu.items.join(" | "));
      await cv("pickMenu", "l:feature-x");
      await cvUntil((x) => x.heads.some((h) => h.startsWith("bulk feature-x")), "切到 feature-x");
      assert.equal(sh(fx.bulk, "branch", "--show-current"), "feature-x");
      // 新分支还没推过（没有上游）：在上面提交一次，项目行照样显示还没推的 ↑1
      addCommit(fx.bulk, "fx-local.txt", "feature-x local");
      await api.changes.refresh();
      await cvUntil((x) => x.heads.includes("bulk feature-x ↑1"), "没有上游的新分支显示还没推的提交数");
      await cv("clickBranch", fx.bulk);
      await cvUntil((x) => x.menu.open, "分支菜单弹出");
      await cv("pickMenu", "l:main");
      await cvUntil((x) => x.heads.some((h) => h.startsWith("bulk main")), "切回 main");
    } finally {
      // 后面的步骤还要用 bulk 的 1000 个提交：还原
      sh(fx.bulk, "switch", "-q", "main");
      sh(fx.bulk, "reset", "-q", "--hard", orig);
      sh(fx.bulk, "branch", "-q", "-D", "feature-x");
      sh(fx.bulk, "remote", "remove", "origin");
      await api.changes.refresh();
    }
  });

  await step("合并冲突：Commit 视图横幅、Conflicts 标签页（取一边 / 合并）、三栏合并编辑器（应用 / 追加 / 撤回 / 魔法棒 / Apply）、重新打开冲突、提交合并；变基冲突继续", async () => {
    type CR = CommitReport & { banner: string[]; bannerButtons: string[]; locked: number; conflictActs: string[]; amendVisible: boolean; pushLabel: string; skipLabel: string };
    interface ConflictsReport { head: string; columns: string[]; rows: string[]; selected: string[]; buttons: { ours: string; theirs: string; oursDisabled: boolean; mergeDisabled: boolean; hint: string }; done: string; abort: string }
    interface MergeReport { markers: string[]; counter: string; kinds: string[]; states: string[]; result: string; notice: string; arrows: { L: number; R: number; undo: number }; lineClasses: Record<string, string[]>; words: string[]; ribbons: { L: number; R: number }; heads: string[]; disabled: { wand: boolean; allA: boolean } }
    const game = fx.game;
    const sh = (...args: string[]): string => execFileSync("git", args, { cwd: game }).toString().trim();
    const E = "src/main/java/com/game/enums/AppPackageEnum.java";
    const R = "src/main/java/com/game/enums/RouteEnum.java";
    const L = "src/main/java/com/game/route/LegacyRoute.java";
    const cv = (action: string, arg?: unknown): Promise<CR> => api.commitView.testCommand(action, arg, 30000) as Promise<CR>;
    const poll = async <T>(get: () => Promise<T>, pred: (r: T) => boolean, what: string, timeout = 20000): Promise<T> => {
      const t0 = Date.now();
      let r = await get();
      while (!pred(r)) {
        if (Date.now() - t0 > timeout) throw new Error(`等待超时：${what}\n最后状态：${JSON.stringify(r).slice(0, 1500)}`);
        await sleep(200);
        r = await get();
      }
      return r;
    };
    const cvUntil = (pred: (r: CR) => boolean, what: string): Promise<CR> => poll(() => cv("report"), pred, what);
    const cf = (action: string, arg?: unknown): Promise<ConflictsReport> => api.conflicts.conflictsTest(action, arg, 20000) as Promise<ConflictsReport>;
    const cfUntil = (pred: (r: ConflictsReport) => boolean, what: string): Promise<ConflictsReport> => poll(() => cf("report"), pred, what);
    const mg = (rel: string, action: string, arg?: unknown): Promise<MergeReport> => api.conflicts.mergeTest(game, rel, action, arg) as Promise<MergeReport>;
    const mergeOpen = (rel: string): Promise<boolean> => poll(async () => api.conflicts.hasMerge(game, rel), (x) => x, `${rel} 的合并编辑器打开`);

    // 在终端里合并：冲突
    assert.throws(() => sh("merge", "develop"));
    await api.changes.refresh();
    await cv("focus", game);
    let r = await cvUntil((x) => x.banner.length > 0, "Commit 视图出现合并横幅");
    assert.match(r.banner[0], /^Merging develop into feature-dialog \/ 3 conflicts to resolve$/);
    assert.deepEqual(r.bannerButtons, ["Resolve…", "Abort Merge"]);
    assert.ok(r.heads.some((h) => h.startsWith("game-server feature-dialog 3")), r.heads.join(" | "));
    assert.equal(r.commitLabel, "Commit Merge");
    assert.equal(r.pushLabel, "Commit Merge and Push");
    assert.equal(r.commitDisabled, true, "还有冲突时不能提交");
    assert.match(r.info ?? "", /^3 conflicts left · Resolve…$/);
    assert.equal(r.message, "Merge branch 'develop' into feature-dialog", "提交信息自动填好");
    assert.equal(r.amendVisible, false, "合并时不能修订");
    assert.ok(r.locked >= 2, "自动合并好的文件勾选框锁住");
    // 合并时勾选框锁住：点了不会取消，提示行说明原因
    const before = r.rows.filter((x) => x.startsWith("[x]")).length;
    r = await cv("clickCheckbox", "Changes");
    assert.equal(r.rows.filter((x) => x.startsWith("[x]")).length, before, "锁住的勾选框点了不变");
    assert.match(r.info ?? "", /All changes are included: git cannot commit only part of a merge/);
    assert.ok(r.rows.some((x) => /^\[x\] Changes \d+ files · all included$/.test(x)), r.rows.join(" | "));
    // 提交区：默认够高、按钮不被挤出去；拖上沿的把手能调高
    const h0 = (r as unknown as { height: { message: number; buttonsVisible: boolean } }).height;
    assert.ok(h0.buttonsVisible, `按钮完整显示：${JSON.stringify(h0)}`);
    const dragged = (await cv("dragSplitter", 60)) as unknown as { height: { message: number; buttonsVisible: boolean } };
    assert.ok(dragged.height.message >= h0.message + 50, `往上拖 60px 后变高：${h0.message} → ${dragged.height.message}`);
    assert.ok(r.conflictActs.includes("AppPackageEnum.java:c-merge") && r.conflictActs.includes("LegacyRoute.java:c-ours") && !r.conflictActs.includes("LegacyRoute.java:c-merge"), r.conflictActs.join(" | "));

    // 单击冲突文件就打开它的合并编辑器，再点另一个就切过去（前一个还开着）
    await cv("clickFile", R);
    await mergeOpen(R);
    await cv("clickFile", E);
    await mergeOpen(E);
    assert.ok(api.conflicts.hasMerge(game, R), "切换时前一个合并编辑器还开着");
    const activeLabel = (): string | undefined => vscode.window.tabGroups.activeTabGroup.activeTab?.label;
    await poll(async () => activeLabel(), (x) => x === "AppPackageEnum.java (Merge)", "切到 AppPackageEnum 的合并编辑器");
    await cv("clickFile", R);
    await poll(async () => activeLabel(), (x) => x === "RouteEnum.java (Merge)", "再点 RouteEnum 切回它");
    // 一边删了的文件没法逐块合并：单击后切到 Conflicts 列表并选中它
    await cv("clickFile", L);
    await poll(() => cf("report"), (x) => x.selected[0] === L, "Conflicts 列表选中 LegacyRoute");

    // 横幅上的 Resolve…：打开 Conflicts 标签页
    await cv("banner", "resolve");
    let c = await cfUntil((x) => x.rows.length === 3, "Conflicts 标签页列出 3 个文件");
    if (process.env.GLV_SHOT_DIR) {
      await sleep(800);
      await screenshot("conflicts-dark");
    }
    assert.equal(c.head, "Merging branch develop into branch feature-dialog");
    assert.deepEqual(c.columns, ["Name", "Yours (feature-dialog)", "Theirs (develop)"]);
    assert.deepEqual(c.rows, [
      "AppPackageEnum.javasrc/main/java/com/game/enums | Modified | Modified",
      "RouteEnum.javasrc/main/java/com/game/enums | Modified | Modified",
      "LegacyRoute.javasrc/main/java/com/game/route | Modified | Deleted",
    ]);
    assert.equal(c.abort, "Abort Merge…");
    // 一边删了的文件：不能合并，只能取一边；取他们的 = 删掉
    c = await cf("select", [L]);
    assert.equal(c.buttons.mergeDisabled, true);
    assert.match(c.buttons.hint, /deleted on one side/);
    await cf("theirs");
    c = await cfUntil((x) => x.rows.length === 2, "LegacyRoute 解决后剩 2 个");
    assert.equal(fs.existsSync(path.join(game, L)), false);

    // RouteEnum：两边改的是不同行，魔法棒一键两边都保留
    await cf("select", [R]);
    await cf("merge");
    await mergeOpen(R);
    let m = await poll(() => mg(R, "report"), (x) => x.kinds.length > 0, "RouteEnum 合并编辑器加载");
    assert.deepEqual(m.kinds, ["C*"]);
    assert.equal(m.counter, "1 change. 1 conflict.");
    assert.equal(m.disabled.wand, false);
    assert.deepEqual(m.heads, ["Changes from feature-dialog", "Resultsrc/main/java/com/game/enums/RouteEnum.java", "Changes from develop"]);
    assert.ok(m.words.includes("/list") && m.words.includes("index"), `改动的词单独高亮：${m.words.join(",")}`);
    assert.ok(m.ribbons.L >= 1 && m.ribbons.R >= 1, "两边都有连线");
    m = await mg(R, "wand");
    assert.equal(m.counter, "All changes have been processed.");
    assert.match(m.notice, /All changes have been processed\.Save changes and finish merging/);
    assert.ok(m.result.includes('HOME("/index"),\n    ORDER("/order/list"),\n    DIALOG("/dialog"),'), m.result);
    await mg(R, "apply-all-and-finish");
    c = await cfUntil((x) => x.rows.length === 1, "RouteEnum 合并好后剩 1 个");
    assert.equal(fs.readFileSync(path.join(game, R), "utf8"), m.result);
    assert.equal(sh("diff", "--cached", "--name-only", "--diff-filter=U"), E, "RouteEnum 的合并结果已 git add，只剩 AppPackageEnum 没解决");

    // 后悔了：Commit 视图里重新打开 RouteEnum 的冲突，再取他们的
    r = await cvUntil((x) => x.conflictActs.some((a) => a === "RouteEnum.java:c-reopen") || x.rows.some((row) => row.includes("RouteEnum.java")), "RouteEnum 在已解决的文件里");
    await cv("rowAct", { path: R, act: "c-reopen" });
    r = await cvUntil((x) => x.conflictActs.includes("RouteEnum.java:c-theirs"), "RouteEnum 又成了冲突");
    await cv("rowAct", { path: R, act: "c-theirs" });
    r = await cvUntil((x) => !x.conflictActs.includes("RouteEnum.java:c-theirs") && x.conflictActs.includes("RouteEnum.java:c-reopen"), "RouteEnum 取了他们的（还能再重新打开）");
    assert.match(fs.readFileSync(path.join(game, R), "utf8"), /HOME\("\/index"\)/);

    // AppPackageEnum：两处只有你改、一处只有他们改、一处同一位置都插了一行（冲突）
    await cf("select", [E]);
    await cf("merge");
    await mergeOpen(E);
    m = await poll(() => mg(E, "report"), (x) => x.kinds.length > 0, "AppPackageEnum 合并编辑器加载");
    assert.deepEqual(m.kinds, ["L", "L", "C", "R"]);
    assert.equal(m.counter, "4 changes. 1 conflict.");
    assert.deepEqual(m.arrows, { L: 3, R: 2, undo: 0 });
    assert.deepEqual(m.markers, ["ins", "mod", "cf", "ins"], "右边标记条：每处没处理的改动一个色块");
    m = await mg(E, "jump", { i: 2 });
    assert.equal(m.markers.length, 4);
    assert.ok(m.words.includes("v2/"), `PRO 那行只高亮 v2/：${m.words.join(",")}`);
    if (process.env.GLV_SHOT_DIR) {
      await mg(E, "next");
      await sleep(600);
      await screenshot("merge-editor-dark");
      const cfg = vscode.workspace.getConfiguration("workbench");
      await cfg.update("colorTheme", "Default Light Modern", vscode.ConfigurationTarget.Global);
      await sleep(1500);
      await screenshot("merge-editor-light");
      await cfg.update("colorTheme", undefined, vscode.ConfigurationTarget.Global);
      await sleep(1000);
    }
    // 先放左边（你的 MERCHANT），右边的箭头变成追加；再放右边（LAUNCHER）
    m = await mg(E, "apply", { i: 2, side: "L" });
    assert.equal(m.counter, "3 changes. 0 conflicts.");
    m = await mg(E, "apply", { i: 2, side: "R" });
    assert.ok(m.result.includes("MERCHANT") && m.result.indexOf("MERCHANT") < m.result.indexOf("LAUNCHER"), "追加：先左后右");
    // 撤回这一块：回到没处理的样子
    m = await mg(E, "undo", { i: 2 });
    assert.equal(m.states[2], "pending");
    assert.ok(!m.result.includes("MERCHANT") && !m.result.includes("LAUNCHER"));
    m = await mg(E, "apply", { i: 2, side: "R" });
    m = await mg(E, "apply", { i: 2, side: "L" });
    assert.ok(m.result.indexOf("LAUNCHER") < m.result.indexOf("MERCHANT"), "先点右边就先右后左");
    // 非冲突的一次全放进去；手动改一下结果
    m = await mg(E, "allA");
    assert.equal(m.counter, "All changes have been processed.");
    assert.deepEqual(m.markers, [], "全部处理完，标记条清空");
    m = await mg(E, "type", { text: "// merged\n" });
    assert.ok(m.result.startsWith("// merged\npackage com.game.enums;\n") && m.result.includes("import com.game.common.exception.BusinessException;\n"), m.result.slice(0, 160));
    await mg(E, "apply-all-and-finish");
    c = await cfUntil((x) => x.done === "All conflicts resolved", "Conflicts 标签页显示全部解决");
    const merged = fs.readFileSync(path.join(game, E), "utf8");
    assert.ok(merged.includes("apk/v2/pro.apk") && merged.includes("supportVirtual") && merged.includes("LAUNCHER") && merged.includes("MERCHANT"), merged);
    if (process.env.GLV_SHOT_DIR) {
      await sleep(400);
      await screenshot("conflicts-done-dark");
    }

    // Go to Commit：提交合并
    await cf("goCommit");
    r = await cvUntil((x) => x.banner[0]?.startsWith("Merging develop into feature-dialog / All conflicts resolved") && !x.commitDisabled, "可以提交合并");
    await cv("clickCommit");
    await poll(async () => sh("rev-list", "--parents", "-1", "HEAD").split(" ").length, (n) => n === 3, "生成了合并提交");
    assert.equal(sh("log", "-1", "--format=%s"), "Merge branch 'develop' into feature-dialog");
    r = await cvUntil((x) => !x.banner.length, "横幅消失");
    assert.equal(r.message, "", "提交后信息框清空");
    assert.equal(api.conflicts.conflictsOpen, false, "合并结束后 Conflicts 标签页自动关掉");

    // 变基：冲突后取一边，Continue Rebase（用改过的信息）
    sh("switch", "-q", "-c", "rb", "main");
    fs.writeFileSync(path.join(game, "src/main/resources/application.yml"), "server:\n  port: 9090\n");
    sh("commit", "-q", "-am", "rb port");
    assert.throws(() => sh("-c", "core.editor=true", "rebase", "develop"));
    await api.changes.refresh();
    r = await cvUntil((x) => x.banner[0]?.startsWith("Rebasing rb onto develop"), "变基横幅");
    assert.equal(r.commitLabel, "Continue Rebase");
    assert.equal(r.skipLabel, "Skip Commit");
    assert.equal(r.pushLabel, "");
    assert.equal(r.message, "rb port");
    await cv("rowAct", { path: "src/main/resources/application.yml", act: "c-theirs" });
    r = await cvUntil((x) => !x.commitDisabled, "冲突解决后可以继续变基");
    await cv("setMessage", "rb port (rebased)");
    await cv("clickCommit");
    await poll(async () => sh("log", "-1", "--format=%s"), (x) => x === "rb port (rebased)", "变基完成");
    r = await cvUntil((x) => !x.banner.length, "变基横幅消失");
    sh("switch", "-q", "feature-dialog");

    // 分组超过 2000 个文件：先画 2000 个，最后一行「Show N more files」点了全部显示
    const many = path.join(game, "many");
    fs.mkdirSync(many);
    for (let i = 0; i < 2012; i++) fs.writeFileSync(path.join(many, `f${String(i).padStart(4, "0")}.txt`), "x\n");
    try {
      await api.changes.refresh();
      r = await cvUntil((x) => x.rows.some((row) => row.includes("Unversioned Files 2012 files")), "未跟踪 2012 个文件");
      assert.equal(r.rows.filter((row) => row.includes("f0")).length + r.rows.filter((row) => row.includes("f1")).length + r.rows.filter((row) => row.includes("f2")).length, 2000);
      assert.equal(r.rows[r.rows.length - 1], "Show 12 more files");
      r = await cv("showMore");
      assert.ok(!r.rows.some((row) => row.startsWith("Show ")), "点了之后全部显示");
      assert.ok(r.rows.some((row) => row.includes("f2011.txt")));
    } finally {
      fs.rmSync(many, { recursive: true, force: true });
      await api.changes.refresh();
    }
  });

  await step("从远程机器同步：没风险直接同步；本机改过会被覆盖要问；本机有远程没有的提交不让同步；连不上给原因；工具栏 sync；推送按钮只在有要推的提交时出现", async () => {
    interface SR { busy: string | null; card: string | null; cardText: string; attn: string | null; last: number | null }
    type CR2 = CommitReport & { sync: Record<string, SR>; syncAllVisible: boolean; syncMenu: string[] | null; syncMenuOpen: boolean; repoMenus: Record<string, string[]>; acts: Record<string, string[]>; chips: string[] };
    const cv = (action: string, arg?: unknown): Promise<CR2> => api.commitView.testCommand(action, arg, 30000) as Promise<CR2>;
    const cvUntil = async (pred: (r: CR2) => boolean, what: string, timeout = 30000): Promise<CR2> => {
      const t0 = Date.now();
      let r = await cv("report");
      while (!pred(r)) {
        if (Date.now() - t0 > timeout) throw new Error(`等待超时：${what}\n最后状态：${JSON.stringify({ sync: r.sync, acts: r.acts }).slice(0, 1500)}`);
        await sleep(200);
        r = await cv("report");
      }
      return r;
    };
    const game = fx.game;
    const label = "game-server";
    const remote = path.join(path.dirname(game), "game-server-remote");
    const shared = path.join(path.dirname(game), "remote-machine");
    const sh = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd }).toString().trim();
    // 「远程机器上的项目」：从本机克隆一份（测试里用本机目录代替 user@host:path）
    execFileSync("git", ["clone", "-q", game, remote]);
    sh(remote, "config", "user.name", "Remote");
    sh(remote, "config", "user.email", "remote@example.com");
    const idle = (x: CR2): boolean => !!x.sync[label] && !x.sync[label].busy;
    try {
      // 推送按钮只在有要推的提交时出现；同步按钮只在配过的项目上
      let r = await cv("focus", []);
      assert.ok(!r.acts.bulk.includes("push"), `bulk 没有要推的：${r.acts.bulk}`);
      assert.ok(!r.acts[label].includes("sync:sync"));
      assert.equal(r.syncAllVisible, false);
      // 还没配：工具栏只有一个淡的 sync（点了填工作区地址），没有 ▾；项目菜单里只有这个项目自己的「Sync from Remote…」
      assert.equal(r.syncMenu, null);
      assert.deepEqual(r.repoMenus[label], ["Sync from Remote…"]);

      await api.syncs.useConfig(game, { src: remote, exclude: ["node_modules", "dist", "out", "target"] });
      r = await cvUntil((x) => !!x.sync[label] && x.syncAllVisible && x.acts[label].includes("sync:sync"), "配置后出现同步按钮和工具栏 sync");
      // 第一次同步：本机未提交的改动会被覆盖时先问
      await cv("focus", game);
      await cv("syncAct", { root: game, action: "sync" });
      r = await cvUntil((x) => idle(x) && (x.sync[label].last !== null || x.sync[label].card !== null), "第一次同步结束或停下来");
      if (r.sync[label].card === "dirty") {
        await cv("syncAct", { root: game, action: "overwrite" });
        r = await cvUntil((x) => idle(x) && x.sync[label].last !== null, "覆盖后同步完成");
      }
      assert.equal(r.sync[label].card, null, JSON.stringify(r.sync[label]));
      assert.equal(sh(game, "rev-parse", "HEAD"), sh(remote, "rev-parse", "HEAD"), "本机和远程是同一个提交");

      // 远程提交了：本机没动过 -> 直接同步，不问
      await sleep(1100);
      fs.writeFileSync(path.join(remote, "remote-only.txt"), "from remote\n");
      sh(remote, "add", "-A");
      sh(remote, "commit", "-q", "-m", "remote commit");
      const last0 = r.sync[label].last!;
      await cv("syncAct", { root: game, action: "sync" });
      r = await cvUntil((x) => idle(x) && (x.sync[label].last ?? 0) > last0, "远程提交后直接同步");
      assert.equal(sh(game, "log", "-1", "--format=%s"), "remote commit");
      assert.ok(r.chips.some((c) => /^Sync· just now$/.test(c ?? "")), `操作条上写上次同步：${r.chips.join(" | ")}`);

      // 本机改了文件、远程也改了：会被覆盖，问一句
      await sleep(1100);
      fs.writeFileSync(path.join(game, "remote-only.txt"), "edited here\n");
      fs.writeFileSync(path.join(remote, "remote-only.txt"), "edited on remote\n");
      await cv("syncAct", { root: game, action: "sync" });
      r = await cvUntil((x) => idle(x) && x.sync[label].card === "dirty", "本机改过的文件要被覆盖：先问");
      assert.match(r.sync[label].cardText, /1 file you changed here will be overwritten.*remote-only\.txt/);
      if (process.env.GLV_SHOT_DIR) {
        await vscode.commands.executeCommand("gitLogView.commit.focus");
        await sleep(600);
        await screenshot("sync-dirty-dark");
      }
      await cv("syncAct", { root: game, action: "overwrite" });
      r = await cvUntil((x) => idle(x) && x.sync[label].card === null, "确认后覆盖并同步");
      assert.equal(fs.readFileSync(path.join(game, "remote-only.txt"), "utf8"), "edited on remote\n");

      // 本机提交了：远程没有 -> 不让同步；远程拉过去之后 Check Again 就能同步
      await sleep(1100);
      fs.writeFileSync(path.join(game, "local-only.txt"), "mine\n");
      sh(game, "add", "local-only.txt");
      sh(game, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "local only commit");
      await cv("syncAct", { root: game, action: "sync" });
      r = await cvUntil((x) => idle(x) && x.sync[label].card === "blocked", "本机有远程没有的提交：不让同步");
      assert.match(r.sync[label].cardText, /Can't sync: 1 commit here isn't on this machine yet.*local only commit/);
      if (process.env.GLV_SHOT_DIR) {
        await sleep(400);
        await screenshot("sync-blocked-dark");
      }
      assert.equal(fs.existsSync(path.join(game, "local-only.txt")), true, "没有同步，本机的提交还在");
      sh(remote, "pull", "-q", "--no-rebase", game, sh(game, "branch", "--show-current"));
      await cv("syncAct", { root: game, action: "sync" });
      r = await cvUntil((x) => idle(x) && x.sync[label].card === null && sh(game, "log", "-1", "--format=%s") !== "", "远程拉过去后可以同步了");
      assert.ok(sh(game, "log", "--format=%s").includes("local only commit"));

      // 连不上 / 地址不对：一句原因
      await api.syncs.useConfig(game, { src: path.join(path.dirname(game), "no-such-dir"), exclude: [] });
      await cv("syncAct", { root: game, action: "sync" });
      r = await cvUntil((x) => idle(x) && x.sync[label].card === "error", "远程目录不对：给出原因");
      assert.match(r.sync[label].cardText, /game-server isn't on this machine/);

      // 工具栏 sync：有问题的跳过并标出来
      await cv("syncAct", { root: game, action: "all" });
      r = await cvUntil((x) => idle(x) && !!x.sync[label].attn, "全部同步：有问题的项目标出原因");
      assert.equal(r.sync[label].attn, "not on this machine");
      if (process.env.GLV_SHOT_DIR) {
        await cv("focus", []);
        await sleep(600);
        await screenshot("sync-overview-dark");
      }

      // 工作区地址：配一次，工作区里的项目默认都用它（<地址>/<项目相对工作区的路径>）；远程没有的项目单独列出来，可以不同步它
      const wsRoot = api.syncs.workspaceRoot()!;
      const rel = path.relative(wsRoot, game);
      assert.ok(rel && !rel.startsWith(".."), `测试项目在工作区目录下：${wsRoot} / ${game}`);
      fs.mkdirSync(path.dirname(path.join(shared, rel)), { recursive: true });
      execFileSync("git", ["clone", "-q", game, path.join(shared, rel)]);
      await api.syncs.useConfig(game, undefined);
      await api.syncs.setBase(shared);
      r = await cvUntil((x) => Object.keys(x.sync).length > 1 && !!x.sync[label] && x.syncAllVisible, "工作区地址：工作区里的项目都能同步");
      const others = Object.keys(r.sync).filter((k) => k !== label);
      // 全局配置在工具栏 sync 旁边的 ▾ 里，项目菜单里只有项目自己的
      assert.deepEqual(r.syncMenu, ["Workspace Remote Address…", "Folders Not Synced…", "Remove Workspace Address"]);
      // ▾ 菜单：点开；点外面收起；再点 ▾ 也收起
      await cv("syncAct", { root: "", action: "menu" });
      assert.equal((await cv("report")).syncMenuOpen, true, "点 ▾ 打开");
      await cv("syncAct", { root: "", action: "outside" });
      assert.equal((await cv("report")).syncMenuOpen, false, "点外面收起");
      await cv("syncAct", { root: "", action: "menu" });
      assert.equal((await cv("report")).syncMenuOpen, true);
      await cv("syncAct", { root: "", action: "menu" });
      assert.equal((await cv("report")).syncMenuOpen, false, "再点 ▾ 收起");
      assert.deepEqual(r.repoMenus[label], ["Sync from this machine", "This Project's Address…", "Don't Sync This Project"]);
      assert.equal(api.syncs.config(game)?.src, `${shared}/${rel.split(path.sep).join("/")}`);
      await cv("syncAct", { root: game, action: "sync" });
      r = await cvUntil((x) => idle(x) && (x.sync[label].card !== null || (x.sync[label].last ?? 0) > 0), "统一地址：第一次同步");
      if (r.sync[label].card === "dirty") {
        await cv("syncAct", { root: game, action: "overwrite" });
        r = await cvUntil((x) => idle(x) && x.sync[label].card === null && (x.sync[label].last ?? 0) > 0, "覆盖后同步完成");
      }
      assert.equal(r.sync[label].card, null, JSON.stringify(r.sync[label]));
      await cv("syncAct", { root: game, action: "all" });
      r = await cvUntil((x) => Object.values(x.sync).every((v) => !v.busy) && others.every((o) => x.sync[o].attn !== null), "全部同步：远程没有的项目标出来");
      assert.equal(r.sync[label].card, null, "game-server 同步成功");
      for (const o of others) assert.equal(r.sync[o].attn, "not on this machine", `${o}: ${JSON.stringify(r.sync[o])}`);
      // 展开远程没有的项目：卡片说明并给「Set Address… / Don't Sync」
      const other = others[0];
      const otherRoot = api.repos.list().find((x) => x.label === other)!.root;
      await cv("focus", otherRoot);
      r = await cvUntil((x) => /Set Address…/.test(x.sync[other].cardText), "远程没有的项目：卡片");
      assert.match(r.sync[other].cardText, /isn't on this machine.*doesn't exist there.*Set Address…Don't Sync/);
      if (process.env.GLV_SHOT_DIR) {
        await sleep(400);
        await screenshot("sync-missing-dark");
      }
      // 不同步这个项目：它的同步按钮消失，别的不受影响
      await cv("syncAct", { root: otherRoot, action: "remove" });
      r = await cvUntil((x) => !x.sync[other], "不同步这个项目");
      assert.ok(r.sync[label], "game-server 还在同步");
      assert.equal(api.syncs.config(otherRoot), undefined);
      assert.deepEqual(r.repoMenus[other], ["Sync This Project"]);
      // 重新同步它：又用回工作区地址
      await cv("syncAct", { root: otherRoot, action: "enable" });
      r = await cvUntil((x) => !!x.sync[other] && !x.sync[other].busy && x.sync[other].card === "error", "重新同步这个项目");
      assert.ok(api.syncs.config(otherRoot)?.src.startsWith(shared));
      // 项目自己配了地址：用项目自己的，不用工作区地址
      await api.syncs.useConfig(game, { src: remote, exclude: [] });
      assert.equal(api.syncs.config(game)?.src, remote);
      r = await cvUntil((x) => !!x.sync[label], "项目自己的地址");
      // 去掉工作区地址：没有自己地址的项目都不同步了，自己配了地址的不受影响
      await api.syncs.clearWorkspace();
      r = await cvUntil((x) => Object.keys(x.sync).length === 1 && !!x.sync[label], "去掉工作区地址后只剩自己配了地址的项目");
      assert.deepEqual(r.syncMenu, ["Set Workspace Remote Address…", "Folders Not Synced…"]);
      await api.syncs.setBase(shared);
      await api.syncs.useConfig(game, undefined);
      assert.equal(api.syncs.config(game)?.src, `${shared}/${rel.split(path.sep).join("/")}`, "清掉后回到工作区地址");
    } finally {
      await api.syncs.setBase(undefined);
      for (const x of api.repos.list()) await api.syncs.useConfig(x.root, undefined);
      fs.rmSync(remote, { recursive: true, force: true });
      fs.rmSync(shared, { recursive: true, force: true });
      await api.changes.refresh();
    }
  });

  await step("检测新版本：有新版本时工具栏出现更新按钮，已是最新时消失；安装包能从发布仓库取下来", async () => {
    const cv = (action: string, arg?: unknown): Promise<CommitReport> => api.commitView.testCommand(action, arg, 20000) as Promise<CommitReport>;
    const cvUntil = async (pred: (r: CommitReport) => boolean, what: string): Promise<CommitReport> => {
      const t0 = Date.now();
      let r = await cv("report");
      while (!pred(r)) {
        if (Date.now() - t0 > 20000) throw new Error(`等待超时：${what}\n最后状态：${JSON.stringify(r.update)}`);
        await sleep(200);
        r = await cv("report");
      }
      return r;
    };
    const cfg = vscode.workspace.getConfiguration("gitLogView.update");
    assert.equal(cfg.get("enabled"), false, "测试环境默认关闭自动检查，不连真正的 GitHub");
    assert.equal((await cv("report")).update.visible, false);
    await cfg.update("repository", fx.update.newer, vscode.ConfigurationTarget.Global);
    await cfg.update("enabled", true, vscode.ConfigurationTarget.Global);
    await api.updater.check(true); // 和启动后 4 秒的自动检查走同一条路径：静默
    let r = await cvUntil((x) => x.update.visible, "出现更新按钮");
    assert.equal(r.update.text, "Update v99.0.0");
    assert.match(r.update.title, /99\.0\.0 is available \(you have /);
    assert.equal(api.updater.available?.version, "99.0.0");
    if (process.env.GLV_SHOT_DIR) {
      await vscode.commands.executeCommand("gitLogView.commit.focus");
      await sleep(800);
      await screenshot("update-button");
    }
    // 安装包能完整取下来
    const dest = path.join(os.tmpdir(), `glv-e2e-${Date.now()}.vsix`);
    await api.updater.downloadLatest(dest);
    assert.equal(fs.readFileSync(dest).toString("base64"), fx.update.vsix);
    fs.rmSync(dest);
    // 远程版本和当前一样：按钮消失
    await cfg.update("repository", fx.update.same, vscode.ConfigurationTarget.Global);
    await api.updater.check(true);
    r = await cvUntil((x) => !x.update.visible, "更新按钮消失");
    assert.equal(api.updater.available, null);
    // 检查失败（仓库不存在）静默：按钮状态不变，不抛错
    await cfg.update("repository", `file://${os.tmpdir()}/no-such-update-repo.git`, vscode.ConfigurationTarget.Global);
    await api.updater.check(true);
    assert.equal((await cv("report")).update.visible, false);
    await cfg.update("repository", undefined, vscode.ConfigurationTarget.Global);
    await cfg.update("enabled", false, vscode.ConfigurationTarget.Global);
  });

  await step("装好后第一次启动：自动打开 Commit 视图和 Git Log 面板，只做一次", async () => {
    const cfg = vscode.workspace.getConfiguration("gitLogView");
    await cfg.update("welcome.autoOpen", true, vscode.ConfigurationTarget.Global);
    try {
      assert.equal(await api.welcome(), true, "第一次应该打开");
      for (let i = 0; i < 100 && !(api.provider.viewStatus().visible && api.commitView.isVisible); i++) await sleep(100);
      assert.ok(api.provider.viewStatus().visible, "Git Log 面板应已打开");
      assert.ok(api.commitView.isVisible, "Commit 视图应已打开");
      assert.equal(await api.welcome(), false, "第二次不再打开");
    } finally {
      await cfg.update("welcome.autoOpen", undefined, vscode.ConfigurationTarget.Global);
    }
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
    assert.match(r.status, /^1000 commits/);
  });

  if (process.env.GLV_SHOT_DIR) {
    await step("截图：底部面板 + 左侧提交视图（深色 / 浅色）", async () => {
      const shotRoot = fx.busy || fx.root;
      await act("selectRepo", shotRoot);
      await until((x) => x.root === shotRoot && x.commitCount > 0, "切到截图仓库");
      fs.writeFileSync(path.join(fx.root, "renamed.txt"), fx.aNew + "截图用的改动\n");
      // 造一批 IDEA 截图里那样的文件：先提交再改，有修改、删除、未跟踪
      const demo = ["agent.ts", "AiService.java", "case-design.tsx", "execution.md", "catalog.json", "executor-v1.5.3.md", "command-palette.tsx"];
      for (const f of demo) addCommit(fx.root, f, `add ${f}`);
      for (const f of demo) if (f !== "executor-v1.5.3.md") fs.writeFileSync(path.join(fx.root, f), `${f} 改过\n`);
      fs.rmSync(path.join(fx.root, "executor-v1.5.3.md"));
      fs.writeFileSync(path.join(fx.root, "local-mcp.py"), "print(1)\n");
      fs.writeFileSync(path.join(fx.root, "styles.css"), "a{}\n");
      await vscode.commands.executeCommand("workbench.action.closeAllEditors");
      await vscode.commands.executeCommand("gitLogView.commit.focus");
      await vscode.commands.executeCommand("gitLogView.open");
      // 面板放大，接近平时看日志的样子
      await vscode.commands.executeCommand("workbench.action.toggleMaximizedPanel");
      await act("click", { i: 1, mode: "single" });
      await act("click", { i: 4, mode: "range" });
      await sleep(1500);
      await sleep(1500);
      await screenshot("panel-dark");
      await vscode.commands.executeCommand("gitLogView.commit.focus");
      await api.changes.refresh();
      await api.commitView.testCommand("focus", []);
      await sleep(1200);
      await screenshot("commit-overview-dark");
      await api.commitView.testCommand("focus", fx.root);
      await sleep(1200);
      await screenshot("commit-ide-dark");
      if (process.env.GLV_WIDE_SHOT) {
        // 收起分支树 + 选中单个提交让列表更宽，标题不被截断，用来对比字体粗细
        await act("toggleBranches");
        await act("select", 0);
        await sleep(800);
        await screenshot("log-wide");
        await act("toggleBranches");
      }
      const cfg = vscode.workspace.getConfiguration("workbench");
      await cfg.update("colorTheme", "Default Light Modern", vscode.ConfigurationTarget.Global);
      await sleep(1500);
      await screenshot("panel-light");
      await screenshot("commit-ide-light");
      await cfg.update("colorTheme", undefined, vscode.ConfigurationTarget.Global);
    });
  }

  console.log(`\n  ${passed.length} 通过，${failed.length} 失败\n`);
  if (failed.length) throw new Error(`e2e 失败：\n  ${failed.join("\n  ")}`);
}
