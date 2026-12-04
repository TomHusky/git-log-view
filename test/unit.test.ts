import assert from "node:assert/strict";
import * as path from "node:path";
import { test } from "node:test";
import * as fs from "node:fs";
import {
  branchExists,
  checkBranchName,
  checkoutBranch,
  checkoutRemoteBranch,
  combineChanges,
  commitChanges,
  createBranch,
  deleteBranch,
  deleteRemoteBranch,
  fetchAll,
  getCommitDetails,
  getHead,
  getLogPage,
  getMultiDetails,
  getRefs,
  getStatus,
  getUpstreamTrack,
  listBranches,
  pullCurrent,
  mergeIntoCurrent,
  git,
  lastCommitMessage,
  parseNameStatus,
  parseStatus,
  parseTrack,
  pushBranch,
  pushTarget,
  readBlob,
  renameBranch,
  rollbackChanges,
  updateBranch,
} from "../src/git";
import { GraphBuilder, type GraphRow } from "../src/shared/graph";
import * as http from "node:http";
import { maybeWelcome } from "../src/welcome";
import { checkSync, explainError, hostName, parseItem, parseSrc, projectSrc, RunError, runSync, sshAuth } from "../src/sync";
import { execFileSync } from "node:child_process";
import { diffLines, merge3, splitLines, type Hunk } from "../src/shared/merge3";
import { abortOperation, acceptSide, continueRebase, getOperation, inCommitOperation, listConflicts, readMergeInput, reopenConflict, saveResolved } from "../src/conflicts";
import { downloadVsix, fetchRemoteVersion, githubRepo, gitUrls, isNewer, parseVersion, readRemoteFile } from "../src/update";
import { fileIconName, folderIconName } from "../src/webview/fileIcons";
import { ICON_SVG } from "../src/webview/fileIconData";
import { BRANCH_ALL, BRANCH_HEAD, type LogQuery } from "../src/shared/protocol";
import { isolateGitConfig, makeFixtureRepo, makeUpdateRemote, makeWorkRepo, tmpDir } from "./fixture";

// ------------------------------------------------------------------ 分支图

function build(list: [string, string[]][]): GraphRow[] {
  const b = new GraphBuilder();
  return list.map(([h, p]) => b.add(h, p));
}

/** 相邻两行在边界上的泳道必须一一对上，否则线会断开或凭空出现。 */
function assertContinuous(rows: GraphRow[]): void {
  for (let k = 0; k + 1 < rows.length; k++) {
    const bottom = new Set(rows[k].segs.filter((s) => s.y2 === 1).map((s) => s.x2));
    const top = new Set(rows[k + 1].segs.filter((s) => s.y1 === 0).map((s) => s.x1));
    assert.deepEqual([...bottom].sort(), [...top].sort(), `第 ${k} / ${k + 1} 行边界不连续`);
  }
}

test("分支图：线性历史全部在第 0 道", () => {
  const rows = build([
    ["c", ["b"]],
    ["b", ["a"]],
    ["a", []],
  ]);
  assert.deepEqual(
    rows.map((r) => r.col),
    [0, 0, 0],
  );
  assert.deepEqual(rows[0].segs, [{ x1: 0, y1: 0.5, x2: 0, y2: 1, c: 0 }]); // 顶端没有上半段
  assert.deepEqual(rows[2].segs, [{ x1: 0, y1: 0, x2: 0, y2: 0.5, c: 0 }]); // 根没有下半段
  assertContinuous(rows);
});

test("分支图：合并提交分出第二道，两条线在共同祖先处汇合", () => {
  const rows = build([
    ["M", ["A2", "B2"]],
    ["A2", ["A1"]],
    ["B2", ["B1"]],
    ["B1", ["A1"]],
    ["A1", ["R"]],
    ["R", []],
  ]);
  assert.deepEqual(
    rows.map((r) => r.col),
    [0, 0, 1, 1, 0, 0],
  );
  assert.equal(rows[0].width, 2);
  // 合并提交伸出一条斜线到第 1 道
  assert.ok(rows[0].segs.some((s) => s.x1 === 0 && s.y1 === 0.5 && s.x2 === 1 && s.y2 === 1));
  // A1 处第 1 道斜着汇入第 0 道
  assert.ok(rows[4].segs.some((s) => s.x1 === 1 && s.y1 === 0 && s.x2 === 0 && s.y2 === 0.5));
  assert.equal(rows[5].width, 1);
  // 两条道颜色不同
  assert.notEqual(rows[0].color, rows[2].color);
  assertContinuous(rows);
});

test("分支图：两个分支顶端 + 空出来的道会被复用", () => {
  const rows = build([
    ["X", ["P"]],
    ["Y", ["P"]],
    ["P", []],
    ["Z", []], // 和前面无关的另一段历史
  ]);
  assert.deepEqual(
    rows.map((r) => r.col),
    [0, 1, 0, 0],
  );
  assert.equal(rows[3].width, 1);
  assertContinuous(rows.slice(0, 3));
});

test("分支图：中间的泳道结束后，右边的泳道斜着左移补位（不留空道）", () => {
  const rows = build([
    ["T1", ["a"]], // 道 0
    ["T2", ["b"]], // 道 1
    ["T3", ["c"]], // 道 2
    ["b", []], // 道 1 在这里结束
    ["c", ["a"]], // 道 2 应已左移到 1
    ["a", []],
  ]);
  assert.deepEqual(
    rows.map((r) => r.col),
    [0, 1, 2, 1, 1, 0],
  );
  // b 那一行：道 2 斜着移到 1
  assert.ok(rows[3].segs.some((s) => s.x1 === 2 && s.y1 === 0 && s.x2 === 1 && s.y2 === 1), JSON.stringify(rows[3].segs));
  assert.equal(rows[4].width, 2);
  assertContinuous(rows);
});

test("分支图：随机 DAG 上边界始终连续、所有泳道最终收尾", () => {
  let seed = 42;
  const rand = (): number => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  for (let round = 0; round < 50; round++) {
    const n = 40 + Math.floor(rand() * 60);
    // 第 i 个提交的父提交只从更旧的（序号更大的）里挑，保证子提交先输出
    const list: [string, string[]][] = [];
    for (let i = 0; i < n; i++) {
      const parents: string[] = [];
      const k = i === n - 1 ? 0 : rand() < 0.15 ? 2 : rand() < 0.03 ? 0 : 1;
      for (let j = 0; j < k; j++) {
        const p = i + 1 + Math.floor(rand() * Math.min(8, n - i - 1));
        if (!parents.includes(`c${p}`)) parents.push(`c${p}`);
      }
      list.push([`c${i}`, parents]);
    }
    const b = new GraphBuilder();
    const rows = list.map(([h, p]) => b.add(h, p));
    assertContinuous(rows);
    const last = rows[rows.length - 1];
    assert.equal(last.segs.filter((s) => s.y2 === 1).length, 0, "最后一行之后不应还有线");
  }
});

// ------------------------------------------------------------------ git 解析

const fx = makeFixtureRepo(path.join(tmpDir("glv-unit-"), "alpha"));
const Q = (q: Partial<LogQuery> = {}): LogQuery => ({
  branch: BRANCH_ALL,
  author: "",
  search: "",
  path: "",
  follow: false,
  since: "",
  ...q,
});
const subjects = (cs: { subject: string }[]): string[] => cs.map((c) => c.subject);

test("引用：本地 / 远程 / 附注标签解引用到提交，origin/HEAD 被过滤", async () => {
  const refs = await getRefs(fx.root);
  const byName = Object.fromEntries(refs.map((r) => [r.name, r]));
  assert.equal(byName["main"].type, "head");
  assert.equal(byName["main"].hash, fx.h["feat: 二进制图片"]);
  assert.equal(byName["old"].hash, fx.h["init: 初始化项目"]);
  assert.equal(byName["origin/main"].type, "remote");
  assert.equal(byName["v1"].type, "tag");
  assert.equal(byName["v1"].hash, fx.h["Merge branch 'feature'"], "附注标签应解引用到合并提交");
  assert.equal(byName["origin/HEAD"], undefined);
  assert.deepEqual(byName["main"].track, { upstream: "origin/main", ahead: 1, behind: 0, gone: false });
  assert.equal(byName["main"].isDefault, true, "origin/HEAD 指向 origin/main，本地 main 是默认分支");
  assert.equal(byName["feature"].track, undefined);
  assert.equal(byName["feature"].isDefault, undefined);
  const head = await getHead(fx.root);
  assert.deepEqual(head, { hash: fx.h["feat: 二进制图片"], branch: "main" });
});

test("提交列表：所有分支、日期顺序、合并提交两个父提交、中文标题", async () => {
  const head = (await getHead(fx.root)).hash;
  const page = await getLogPage(fx.root, Q(), head, 0, 100);
  assert.deepEqual(subjects(page.commits), fx.order);
  assert.equal(page.hasMore, false);
  assert.equal(page.graph, true);
  const merge = page.commits.find((c) => c.subject.startsWith("Merge"))!;
  assert.deepEqual(merge.parents, [fx.h["refactor: rename a"], fx.h["feat: tweak c"]]);
  assert.equal(page.commits[0].author, "Carol");
  assert.equal(page.commits[0].email, "carol@example.com");

  // 分支图在真实输出上也连续
  const b = new GraphBuilder();
  const rows = page.commits.map((c) => b.add(c.hash, c.parents));
  assertContinuous(rows);
  assert.deepEqual(
    rows.map((r) => r.col),
    [0, 0, 0, 0, 1, 1, 0],
  );
});

test("提交列表：分页拼起来和一次取完一致", async () => {
  const head = (await getHead(fx.root)).hash;
  const all: string[] = [];
  let skip = 0;
  for (;;) {
    const p = await getLogPage(fx.root, Q(), head, skip, 3);
    all.push(...subjects(p.commits));
    skip = p.nextSkip;
    if (!p.hasMore) break;
  }
  assert.deepEqual(all, fx.order);
});

test("过滤：分支 / 作者 / 文本 / 哈希", async () => {
  const head = (await getHead(fx.root)).hash;
  const get = async (q: Partial<LogQuery>) => getLogPage(fx.root, Q(q), head, 0, 100);

  assert.deepEqual(subjects((await get({ branch: "refs/heads/feature" })).commits), [
    "feat: tweak c",
    "feat: add c",
    "init: 初始化项目",
  ]);
  assert.deepEqual(subjects((await get({ branch: BRANCH_HEAD })).commits), fx.order);

  const bob = await get({ author: "bob" });
  assert.deepEqual(subjects(bob.commits), ["feat: tweak c", "feat: add c"]);
  assert.equal(bob.graph, false, "按作者过滤时不画图");

  assert.deepEqual(subjects((await get({ search: "二进制" })).commits), ["feat: 二进制图片"]);
  assert.deepEqual(subjects((await get({ search: "MERGE" })).commits), ["Merge branch 'feature'"]);
  // 搜索词是正则特殊字符时按字面匹配
  assert.deepEqual(subjects((await get({ search: "'feature'" })).commits), ["Merge branch 'feature'"]);

  const byHash = await get({ search: fx.h["feat: add c"].slice(0, 7) });
  assert.deepEqual(subjects(byHash.commits), ["feat: add c"]);
});

test("过滤：路径（改写父提交后图仍然连得上）与 --follow", async () => {
  const head = (await getHead(fx.root)).hash;
  const dir = await getLogPage(fx.root, Q({ path: "dir" }), head, 0, 100);
  assert.equal(dir.graph, true);
  const set = new Set(dir.commits.map((c) => c.hash));
  for (const c of dir.commits) {
    for (const p of c.parents) assert.ok(set.has(p), `${c.subject} 的父提交 ${p.slice(0, 7)} 不在结果里，图会断`);
  }
  assert.ok(!subjects(dir.commits).includes("feat: 二进制图片"));
  const b = new GraphBuilder();
  assertContinuous(dir.commits.map((c) => b.add(c.hash, c.parents)));

  const noFollow = await getLogPage(fx.root, Q({ path: "renamed.txt" }), head, 0, 100);
  assert.deepEqual(subjects(noFollow.commits), ["refactor: rename a"]);
  const follow = await getLogPage(fx.root, Q({ path: "renamed.txt", follow: true, branch: BRANCH_HEAD }), head, 0, 100);
  assert.deepEqual(subjects(follow.commits), ["refactor: rename a", "init: 初始化项目"]);
  assert.equal(follow.graph, false);

  const uni = await getLogPage(fx.root, Q({ path: "目录 x/文件 1.txt" }), head, 0, 100);
  assert.deepEqual(subjects(uni.commits), ["init: 初始化项目"]);
});

test("提交详情：重命名、根提交、合并提交按父提交切换、多行信息", async () => {
  const rename = await getCommitDetails(fx.root, fx.h["refactor: rename a"], 0);
  assert.deepEqual(rename.files, [
    { status: "R", oldPath: "a.txt", path: "renamed.txt" },
    { status: "M", path: "dir/b.txt" },
  ].sort((a, b) => (a.path < b.path ? -1 : 1)));
  assert.equal(rename.comparedTo, fx.h["init: 初始化项目"]);

  const root = await getCommitDetails(fx.root, fx.h["init: 初始化项目"], 0);
  assert.equal(root.comparedTo, null);
  assert.deepEqual(
    root.files.map((f) => `${f.status} ${f.path}`),
    ["A a.txt", "A dir/b.txt", "A 目录 x/文件 1.txt"],
  );

  const merge1 = await getCommitDetails(fx.root, fx.h["Merge branch 'feature'"], 0);
  assert.deepEqual(merge1.files.map((f) => `${f.status} ${f.path}`), ["A dir/sub/c.txt"]);
  const merge2 = await getCommitDetails(fx.root, fx.h["Merge branch 'feature'"], 1);
  assert.equal(merge2.comparedTo, fx.h["feat: tweak c"]);
  assert.deepEqual(
    merge2.files.map((f) => `${f.status} ${f.oldPath ?? ""}${f.path}`),
    ["M dir/b.txt", "R a.txtrenamed.txt"],
  );

  const body = await getCommitDetails(fx.root, fx.h["chore: remove b"], 0);
  assert.equal(body.message, "chore: remove b\n\n删除不再使用的 b.txt\n第二行说明");
  assert.deepEqual(body.files, [{ status: "D", path: "dir/b.txt" }]);
  assert.equal(body.author, "Alice");
  assert.equal(body.authorEmail, "alice@example.com");
});

test("读取历史版本：文本、已删除文件为空、二进制原样", async () => {
  const dec = (u: Uint8Array): string => Buffer.from(u).toString("utf8");
  assert.equal(dec(await readBlob(fx.root, fx.h["init: 初始化项目"], "a.txt")), fx.aOld);
  assert.equal(dec(await readBlob(fx.root, fx.h["refactor: rename a"], "renamed.txt")), fx.aNew);
  assert.equal((await readBlob(fx.root, fx.h["chore: remove b"], "dir/b.txt")).length, 0);
  assert.equal((await readBlob(fx.root, "", "a.txt")).length, 0);
  assert.deepEqual([...(await readBlob(fx.root, fx.h["feat: 二进制图片"], "img.bin"))], fx.binary);
  assert.equal(dec(await readBlob(fx.root, fx.h["init: 初始化项目"], "目录 x/文件 1.txt")), "中文内容\n");
});

test("parseNameStatus：复制 / 重命名带相似度、空输出", () => {
  assert.deepEqual(parseNameStatus(""), []);
  assert.deepEqual(parseNameStatus("R087\0old name.txt\0new name.txt\0C100\0a\0b\0M\0x\0"), [
    { status: "R", oldPath: "old name.txt", path: "new name.txt" },
    { status: "C", oldPath: "a", path: "b" },
    { status: "M", path: "x" },
  ]);
});

// ------------------------------------------------------------------ 未提交的改动

test("parseTrack / parseStatus：领先落后、重命名、冲突、未跟踪、暂存 + 工作区合并", () => {
  assert.deepEqual(parseTrack("ahead 1, behind 29"), { ahead: 1, behind: 29, gone: false });
  assert.deepEqual(parseTrack("behind 3"), { ahead: 0, behind: 3, gone: false });
  assert.deepEqual(parseTrack("gone"), { ahead: 0, behind: 0, gone: true });
  assert.deepEqual(parseTrack(""), { ahead: 0, behind: 0, gone: false });
  const out = ["MM a.txt", "R  new name.txt", "old name.txt", " D gone.txt", "AM added.txt", "UU conflict.txt", "?? 新文件.txt", "!! ignored.log", ""].join("\0");
  assert.deepEqual(parseStatus(out), [
    { path: "a.txt", status: "M" },
    { path: "added.txt", status: "A" },
    { path: "conflict.txt", status: "U" },
    { path: "gone.txt", status: "D" },
    { path: "new name.txt", oldPath: "old name.txt", status: "R" },
    { path: "新文件.txt", status: "?" },
  ]);
  assert.deepEqual(parseStatus(""), []);
});

function workRepo(): string {
  const root = path.join(tmpDir("glv-work-"), "repo");
  makeWorkRepo(root);
  isolateGitConfig(root);
  return root;
}
const write = (root: string, rel: string, text: string): void => fs.writeFileSync(path.join(root, rel), text);
const read = (root: string, rel: string): string => fs.readFileSync(path.join(root, rel), "utf8");
const show = (root: string, spec: string): Promise<string> => git(root, ["show", spec]);

test("提交：只提交勾选的文件（含未跟踪），没勾选的改动原样留着，即使已暂存", async () => {
  const root = workRepo();
  write(root, "a.txt", "a2\n");
  write(root, "b.txt", "b2\n");
  await git(root, ["add", "b.txt"]); // b 已暂存但不勾选
  write(root, "dir/c.txt", "c2\n");
  write(root, "new 文件[1].txt", "n\n"); // 文件名带通配符字符
  const status = await getStatus(root);
  assert.deepEqual(
    status.map((c) => `${c.status} ${c.path}`),
    ["M a.txt", "M b.txt", "M dir/c.txt", "? new 文件[1].txt"],
  );
  const pick = status.filter((c) => c.path === "a.txt" || c.path === "new 文件[1].txt");
  const hash = await commitChanges(root, { message: "feat: 第一行\n\n# 不是注释\n- 列表", changes: pick, amend: false });
  assert.equal((await getHead(root)).hash, hash);
  assert.equal(await lastCommitMessage(root), "feat: 第一行\n\n# 不是注释\n- 列表");
  assert.equal(await show(root, "HEAD:a.txt"), "a2\n");
  assert.equal(await show(root, "HEAD:new 文件[1].txt"), "n\n");
  assert.equal(await show(root, "HEAD:b.txt"), "b1\n", "没勾选的 b 不应被提交");
  assert.equal(await show(root, "HEAD:dir/c.txt"), "c1\n");
  const after = await getStatus(root);
  assert.deepEqual(
    after.map((c) => `${c.status} ${c.path}`),
    ["M b.txt", "M dir/c.txt"],
  );
  assert.equal(await git(root, ["diff", "--cached", "--name-only"]), "b.txt\n", "b 仍是暂存状态");
});

test("提交：重命名带上新旧两个路径；删除；amend 只改信息时不带进已暂存的改动", async () => {
  const root = workRepo();
  await git(root, ["mv", "a.txt", "a-renamed.txt"]);
  fs.rmSync(path.join(root, "dir/c.txt"));
  const status = await getStatus(root);
  assert.deepEqual(status, [
    { path: "a-renamed.txt", oldPath: "a.txt", status: "R" },
    { path: "dir/c.txt", status: "D" },
  ]);
  await commitChanges(root, { message: "refactor: rename", changes: status, amend: false });
  assert.deepEqual(await getStatus(root), []);
  const files = (await git(root, ["ls-tree", "-r", "--name-only", "HEAD"])).trim().split("\n");
  assert.deepEqual(files, ["a-renamed.txt", "b.txt"]);

  write(root, "b.txt", "b2\n");
  await git(root, ["add", "b.txt"]);
  const before = (await getHead(root)).hash;
  await commitChanges(root, { message: "refactor: 改个名", changes: [], amend: true });
  assert.notEqual((await getHead(root)).hash, before);
  assert.equal(await lastCommitMessage(root), "refactor: 改个名");
  assert.equal(await show(root, "HEAD:b.txt"), "b1\n", "amend 只改信息，不应带进已暂存的 b");
  assert.equal((await git(root, ["rev-list", "--count", "HEAD"])).trim(), "2", "amend 不新增提交");

  await assert.rejects(commitChanges(root, { message: "x", changes: [], amend: false }), /No files selected/);
  await assert.rejects(commitChanges(root, { message: "  ", changes: await getStatus(root), amend: false }), /message is empty/);
});

test("回滚：修改和删除恢复成 HEAD，新增的取消跟踪但文件留在磁盘，重命名还原", async () => {
  const root = workRepo();
  write(root, "a.txt", "a2\n");
  fs.rmSync(path.join(root, "b.txt"));
  write(root, "added.txt", "x\n");
  await git(root, ["add", "added.txt"]);
  await git(root, ["mv", "dir/c.txt", "dir/c2.txt"]);
  const status = await getStatus(root);
  assert.deepEqual(
    status.map((c) => `${c.status} ${c.path}`),
    ["M a.txt", "A added.txt", "D b.txt", "R dir/c2.txt"],
  );
  await rollbackChanges(root, status);
  assert.equal(read(root, "a.txt"), "a1\n");
  assert.equal(read(root, "b.txt"), "b1\n");
  assert.equal(read(root, "dir/c.txt"), "c1\n");
  assert.equal(read(root, "added.txt"), "x\n", "新增的文件不能被删掉");
  assert.deepEqual(
    (await getStatus(root)).map((c) => `${c.status} ${c.path}`),
    ["? added.txt", "? dir/c2.txt"],
  );
});

test("推送目标：有上游时给出领先数，没有上游时建议 origin 同名分支，游离 HEAD 不能推", async () => {
  const t = await pushTarget(fx.root);
  assert.deepEqual(t, { branch: "main", upstream: "origin/main", remote: "origin", ahead: 1 });
  const root = workRepo();
  assert.deepEqual(await pushTarget(root), { branch: "main", upstream: null, remote: null, ahead: null });
  await git(root, ["remote", "add", "origin", "/nonexistent"]);
  assert.deepEqual(await pushTarget(root), { branch: "main", upstream: null, remote: "origin", ahead: null });
  await git(root, ["checkout", "-q", "--detach"]);
  assert.equal(await pushTarget(root), null);
});

test("提交：合并冲突时整体提交成合并提交；还有冲突标记时拒绝", async () => {
  const root = workRepo();
  await git(root, ["checkout", "-q", "-b", "other"]);
  write(root, "a.txt", "other\n");
  await git(root, ["commit", "-q", "-am", "other"]);
  await git(root, ["checkout", "-q", "main"]);
  write(root, "a.txt", "main\n");
  await git(root, ["commit", "-q", "-am", "main"]);
  await assert.rejects(git(root, ["merge", "-q", "other"]));
  write(root, "b.txt", "b2\n"); // 合并时顺手改的
  let status = await getStatus(root);
  assert.deepEqual(
    status.map((c) => `${c.status} ${c.path}`),
    ["U a.txt", "M b.txt"],
  );
  await assert.rejects(commitChanges(root, { message: "merge", changes: status, amend: false }), /conflict markers/);
  await assert.rejects(commitChanges(root, { message: "merge", changes: status, amend: true }), /merge is in progress/);
  write(root, "a.txt", "resolved\n");
  status = await getStatus(root);
  await commitChanges(root, { message: "Merge branch 'other'", changes: status, amend: false });
  const parents = (await git(root, ["rev-list", "--parents", "-n", "1", "HEAD"])).trim().split(" ");
  assert.equal(parents.length, 3, "应是有两个父提交的合并提交");
  assert.equal(await show(root, "HEAD:a.txt"), "resolved\n");
  assert.equal(await show(root, "HEAD:b.txt"), "b2\n");
  assert.deepEqual(await getStatus(root), []);
});

test("多选提交：改动合并（多次修改一次、增后删抵消、改名跟到新名、删了又加回）", async () => {
  const out = combineChanges([
    { hash: "c1", parent: "p0", files: [{ status: "A", path: "new.txt" }, { status: "M", path: "a.txt" }, { status: "M", path: "keep.txt" }] },
    { hash: "c2", parent: "c1", files: [{ status: "M", path: "a.txt" }, { status: "R", path: "b2.txt", oldPath: "b.txt" }, { status: "D", path: "gone.txt" }] },
    { hash: "c3", parent: "c2", files: [{ status: "D", path: "new.txt" }, { status: "M", path: "b2.txt" }, { status: "A", path: "gone.txt" }] },
  ]);
  assert.deepEqual(out, [
    { status: "M", path: "a.txt", from: "p0", to: "c2" },
    { status: "R", path: "b2.txt", oldPath: "b.txt", from: "c1", to: "c3" },
    { status: "M", path: "gone.txt", from: "c1", to: "c3" },
    { status: "M", path: "keep.txt", from: "p0", to: "c1" },
  ]);
  // 先改名再删除：对应改名前的文件
  assert.deepEqual(
    combineChanges([
      { hash: "c1", parent: "p0", files: [{ status: "R", path: "n.txt", oldPath: "o.txt" }] },
      { hash: "c2", parent: "c1", files: [{ status: "D", path: "n.txt" }] },
    ]),
    [{ status: "D", path: "o.txt", from: "p0", to: "c2" }],
  );
  // 真实仓库：选 refactor（改名 + 改 b）和 chore（删 b）
  const files = await getMultiDetails(fx.root, [
    { hash: fx.h["chore: remove b"], parent: fx.h["Merge branch 'feature'"] },
    { hash: fx.h["refactor: rename a"], parent: fx.h["init: 初始化项目"] },
  ]);
  assert.deepEqual(
    files.map((f) => `${f.status} ${f.oldPath ? f.oldPath + " -> " : ""}${f.path} ${f.from?.slice(0, 7)}..${f.to.slice(0, 7)}`),
    [
      `D dir/b.txt ${fx.h["init: 初始化项目"].slice(0, 7)}..${fx.h["chore: remove b"].slice(0, 7)}`,
      `R a.txt -> renamed.txt ${fx.h["init: 初始化项目"].slice(0, 7)}..${fx.h["refactor: rename a"].slice(0, 7)}`,
    ],
  );
});

test("文件图标：按文件名 / 扩展名 / 组合扩展名 / 目录名挑图标，没见过的类型用通用文件图标，所有图标都有 SVG", () => {
  const cases: Record<string, string> = {
    "Main.java": "java",
    "style.css": "css",
    "app.js": "javascript",
    "index.html": "html",
    "a.md": "markdown",
    "README.md": "readme",
    "package.json": "nodejs",
    "pom.xml": "maven",
    Dockerfile: "docker",
    "foo.d.ts": "typescript-def",
    "x.test.ts": "test-ts",
    "App.tsx": "react_ts",
    "c.sql": "database",
    "UserMapper.xml": "xml",
    "notes.txt": "document",
    ".gitignore": "git",
    "z.zzz": "file",
    "无扩展名": "file",
  };
  for (const [name, icon] of Object.entries(cases)) assert.equal(fileIconName(name), icon, name);
  assert.equal(fileIconName("MAIN.JAVA"), "java", "不区分大小写");
  assert.equal(folderIconName("src", false), "folder-src");
  assert.equal(folderIconName("node_modules", false), "folder-node");
  assert.equal(folderIconName("weird", false), "folder");
  assert.equal(folderIconName("weird", true), "folder-open");
  assert.ok(folderIconName("src", true).startsWith("folder-src"));
  for (const name of Object.values(cases).concat(["folder", "folder-open", "file"])) {
    assert.match(ICON_SVG[name] ?? "", /^<svg[\s\S]*<\/svg>$/, `${name} 缺少 SVG`);
  }
  assert.ok(!Object.values(ICON_SVG).some((svg) => /\sstyle=|<style/.test(svg)), "图标不能带内联 style（webview 的 CSP 会拦掉）");
});

// ------------------------------------------------------------------ 分支操作

const headOf = async (root: string, ref = "HEAD"): Promise<string> => (await git(root, ["rev-parse", ref])).trim();

test("分支操作：新建 / 签出 / 重命名 / 合并（含冲突）/ 删除（未合并时要强制）/ 分支名校验", async () => {
  const root = workRepo();
  assert.equal(await checkBranchName(root, "feat/ok-1"), null);
  assert.match((await checkBranchName(root, "bad..name")) ?? "", /not a valid branch name/);
  assert.match((await checkBranchName(root, "  ")) ?? "", /name is empty/);

  await createBranch(root, "feat/x", "main");
  assert.equal((await getHead(root)).branch, "feat/x");
  write(root, "a.txt", "a-x\n");
  await git(root, ["commit", "-qam", "x"]);
  await checkoutBranch(root, "main");
  assert.equal((await getHead(root)).branch, "main");
  assert.equal(await deleteBranch(root, "feat/x", false), "unmerged", "没合并的分支不能直接删");
  await renameBranch(root, "feat/x", "feat/y");
  assert.equal(await branchExists(root, "feat/x"), false);
  assert.equal(await branchExists(root, "feat/y"), true);
  assert.equal(await mergeIntoCurrent(root, "feat/y"), "ok");
  assert.equal(read(root, "a.txt"), "a-x\n");
  assert.equal(await deleteBranch(root, "feat/y", false), "ok", "合并后可以直接删");

  // 冲突：两边改同一行
  await createBranch(root, "c1", "main");
  write(root, "b.txt", "c1\n");
  await git(root, ["commit", "-qam", "c1"]);
  await checkoutBranch(root, "main");
  write(root, "b.txt", "main\n");
  await git(root, ["commit", "-qam", "main"]);
  assert.equal(await mergeIntoCurrent(root, "c1"), "conflict");
  assert.deepEqual((await getStatus(root)).map((c) => `${c.status} ${c.path}`), ["U b.txt"]);
  await git(root, ["merge", "--abort"]);
  assert.equal(await deleteBranch(root, "c1", true), "ok", "强制删除");
});

test("分支操作：推送（无上游时设上游）/ 更新当前和非当前分支（快进）/ 签出远程分支 / 删除远程分支 / fetch", async () => {
  const base = tmpDir("glv-remote-");
  const bare = path.join(base, "remote.git");
  const a = path.join(base, "a");
  makeWorkRepo(a);
  isolateGitConfig(a);
  await git(base, ["init", "-q", "--bare", "-b", "main", bare]);
  await git(a, ["remote", "add", "origin", bare]);

  let t = (await pushTarget(a))!;
  assert.deepEqual(t, { branch: "main", upstream: null, remote: "origin", ahead: null });
  await pushBranch(a, t);
  t = (await pushTarget(a))!;
  assert.equal(t.upstream, "origin/main", "第一次推送后设好上游");
  assert.equal(t.ahead, 0);

  // 另一个克隆当作同事的机器
  await git(base, ["clone", "-q", bare, "b"]);
  const b = path.join(base, "b");
  await git(b, ["config", "user.name", "Bob"]);
  await git(b, ["config", "user.email", "bob@example.com"]);

  write(a, "a.txt", "a2\n");
  await git(a, ["commit", "-qam", "a2"]);
  assert.equal((await pushTarget(a))!.ahead, 1);
  await pushBranch(a, (await pushTarget(a))!);
  assert.equal(await headOf(bare, "main"), await headOf(a));

  await updateBranch(b, "main"); // 当前分支：pull --ff-only
  assert.equal(await headOf(b), await headOf(a));

  // a 上新建 dev 推上去；b 获取后签出远程分支
  await createBranch(a, "dev", "main");
  write(a, "dir/c.txt", "c-dev\n");
  await git(a, ["commit", "-qam", "dev"]);
  await pushBranch(a, (await pushTarget(a))!);
  await fetchAll(b);
  assert.equal(await checkoutRemoteBranch(b, "origin/dev"), "dev");
  assert.equal((await getHead(b)).branch, "dev");
  assert.equal((await pushTarget(b))!.upstream, "origin/dev", "签出的本地分支跟踪远程分支");

  // a 的 main 再前进；b 停在 dev，更新非当前分支 main（不用切过去）
  await checkoutBranch(a, "main");
  write(a, "b.txt", "b2\n");
  await git(a, ["commit", "-qam", "main 2"]);
  await pushBranch(a, (await pushTarget(a))!);
  await updateBranch(b, "main");
  assert.equal(await headOf(b, "refs/heads/main"), await headOf(a, "main"));
  assert.equal((await getHead(b)).branch, "dev", "更新别的分支不切换当前分支");

  await assert.rejects(updateBranch(b, "no-such"), /no upstream/);
  await deleteRemoteBranch(b, "origin/dev");
  assert.equal((await git(bare, ["branch", "--list", "dev"])).trim(), "", "远程的 dev 已删除");
});

// ------------------------------------------------------------------ 检测新版本

test("提交视图的项目行：领先 / 落后数、更新当前分支（拉下几个提交）、没有上游或游离 HEAD 时跳过、分支列表", async () => {
  const base = tmpDir("glv-pull-");
  const bare = path.join(base, "remote.git");
  const a = path.join(base, "a");
  makeWorkRepo(a);
  isolateGitConfig(a);
  await git(base, ["init", "-q", "--bare", "-b", "main", bare]);
  await git(a, ["remote", "add", "origin", bare]);
  assert.equal(await getUpstreamTrack(a, "main"), null, "还没有上游");
  assert.deepEqual(await pullCurrent(a), { status: "skipped", commits: 0, reason: "main has no upstream" });
  await pushBranch(a, (await pushTarget(a))!);
  assert.deepEqual(await getUpstreamTrack(a, "main"), { upstream: "origin/main", ahead: 0, behind: 0, gone: false });

  await git(base, ["clone", "-q", bare, "b"]);
  const b = path.join(base, "b");
  await git(b, ["config", "user.name", "Bob"]);
  await git(b, ["config", "user.email", "bob@example.com"]);
  // 同事推了两个提交；我这边本地也有一个没推的
  for (const n of [1, 2]) {
    write(b, `b${n}.txt`, `${n}\n`);
    await git(b, ["add", "-A"]);
    await git(b, ["commit", "-qm", `b${n}`]);
  }
  await git(b, ["push", "-q"]);
  write(a, "local.txt", "x\n");
  await git(a, ["add", "-A"]);
  await git(a, ["commit", "-qm", "local"]);
  assert.deepEqual(await getUpstreamTrack(a, "main"), { upstream: "origin/main", ahead: 1, behind: 0, gone: false }, "fetch 之前不知道落后");
  await fetchAll(a);
  assert.deepEqual(await getUpstreamTrack(a, "main"), { upstream: "origin/main", ahead: 1, behind: 2, gone: false });
  // 分叉了：快进不了，报错（界面翻译成「先合并或变基」）
  await assert.rejects(pullCurrent(a));
  await git(a, ["reset", "-q", "--hard", "HEAD~1"]);
  assert.deepEqual(await pullCurrent(a), { status: "updated", commits: 2 });
  assert.deepEqual(await pullCurrent(a), { status: "upToDate", commits: 0 });
  assert.deepEqual(await getUpstreamTrack(a, "main"), { upstream: "origin/main", ahead: 0, behind: 0, gone: false });

  await git(a, ["branch", "dev"]);
  assert.deepEqual(await listBranches(a), { local: ["dev", "main"], remote: ["origin/main"] });
  await git(a, ["switch", "-q", "--detach", "HEAD"]);
  assert.deepEqual(await pullCurrent(a), { status: "skipped", commits: 0, reason: "HEAD is detached" });
});

test("版本比较：只有远程版本严格更新才算有更新，解析不了的不打扰", () => {
  assert.deepEqual(parseVersion("0.6.10"), [0, 6, 10]);
  assert.equal(parseVersion("0.6"), null);
  assert.equal(parseVersion("1.0.0-beta"), null);
  assert.equal(isNewer("0.6.1", "0.6.0"), true);
  assert.equal(isNewer("0.10.0", "0.9.9"), true, "按数字比，不是按字符串");
  assert.equal(isNewer("1.0.0", "0.99.99"), true);
  assert.equal(isNewer("0.6.0", "0.6.0"), false);
  assert.equal(isNewer("0.5.9", "0.6.0"), false);
  assert.equal(isNewer("garbage", "0.6.0"), false);
  assert.equal(isNewer("0.6.1", "dev"), false);
});

test("仓库地址：认出 GitHub 的 owner / repo（SSH、HTTPS、带 .git 或不带），其它地址返回 null", () => {
  assert.deepEqual(githubRepo("git@github.com:TomHusky/git-log-view.git"), { owner: "TomHusky", repo: "git-log-view" });
  assert.deepEqual(githubRepo("https://github.com/TomHusky/git-log-view"), { owner: "TomHusky", repo: "git-log-view" });
  assert.deepEqual(githubRepo("https://github.com/TomHusky/git-log-view.git/"), { owner: "TomHusky", repo: "git-log-view" });
  assert.deepEqual(githubRepo("ssh://git@github.com/a/b.git"), { owner: "a", repo: "b" });
  assert.equal(githubRepo("git@gitlab.com:a/b.git"), null);
  assert.equal(githubRepo("file:///tmp/x.git"), null);
});

test("检测新版本（本地 git 这条路）：读版本号、取安装包；再发布后能发现；远程有问题时报错", async () => {
  const base = tmpDir("glv-update-");
  const remote = makeUpdateRemote(base, "9.1.0");
  const o = { url: remote.url, branch: "main", cacheDir: path.join(base, "cache") };
  assert.equal(await fetchRemoteVersion(o), "9.1.0");
  const out = path.join(base, "out", "x.vsix");
  await downloadVsix(o, out);
  assert.deepEqual(fs.readFileSync(out), remote.vsix);

  // 发布 9.2.0 后，同一个缓存仓库再检测就是新版本
  const work = path.join(base, "update-work");
  fs.writeFileSync(path.join(work, "package.json"), JSON.stringify({ name: "git-log-view", version: "9.2.0" }));
  fs.writeFileSync(path.join(work, "release", "git-log-view.vsix"), Buffer.concat([Buffer.from([0x50, 0x4b]), Buffer.alloc(2000, 7)]));
  await git(work, ["commit", "-qam", "release 9.2.0"]);
  await git(work, ["push", "-q", path.join(base, "update-remote.git"), "main"]);
  assert.equal(await fetchRemoteVersion(o), "9.2.0");
  await downloadVsix(o, out);
  assert.equal(fs.readFileSync(out)[2], 7);

  await assert.rejects(fetchRemoteVersion({ ...o, url: `file://${base}/nope.git` }));
  await assert.rejects(fetchRemoteVersion({ ...o, branch: "no-such-branch" }));

  // 远程上的安装包不是 zip（空文件 / 被改坏）时拒绝安装
  fs.writeFileSync(path.join(work, "release", "git-log-view.vsix"), "not a zip");
  await git(work, ["commit", "-qam", "bad vsix"]);
  await git(work, ["push", "-q", path.join(base, "update-remote.git"), "main"]);
  await assert.rejects(downloadVsix(o, out), /not a valid VSIX/);
});

test("检测新版本（GitHub API / raw 两条路）：API 成功就不碰别的；API 被限流（403）退回 raw；都不行退回本地 git；全失败时错误里有每条路的原因", async () => {
  const base = tmpDir("glv-api-");
  const remote = makeUpdateRemote(base, "9.3.0");
  // 本地假的 GitHub：Pub/pub 的 API 正常（9.9.9）；Lim/lim 的 API 被限流、raw 能读到（9.8.0）；其它一律 404（和私有仓库匿名访问一样）
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    const u = req.url ?? "";
    seen.push(u);
    if (u.startsWith("/repos/Pub/pub/contents/package.json?ref=main")) {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ encoding: "base64", content: Buffer.from(JSON.stringify({ version: "9.9.9" })).toString("base64") }));
    } else if (u.startsWith("/repos/Lim/")) {
      res.statusCode = 403;
      res.setHeader("X-RateLimit-Remaining", "0");
      res.end("{}");
    } else if (u === "/raw/Lim/lim/main/package.json") {
      res.end(JSON.stringify({ version: "9.8.0" }));
    } else {
      res.statusCode = 404;
      res.end("{}");
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const apiBase = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const rawBase = `${apiBase}/raw`;
  try {
    const cache = path.join(base, "cache");
    // 公开仓库：走 API，不会去 raw，也不会动缓存仓库
    assert.equal(await fetchRemoteVersion({ url: "https://github.com/Pub/pub", branch: "main", cacheDir: cache, apiBase, rawBase }), "9.9.9");
    assert.equal(fs.existsSync(cache), false, "API 成功时不应该用 git");
    assert.ok(!seen.some((u) => u.startsWith("/raw/")));
    // API 被限流（公司共用出口 IP）：退回 raw，SSH 地址也照样认得
    assert.equal(await fetchRemoteVersion({ url: "git@github.com:Lim/lim.git", branch: "main", cacheDir: cache, apiBase, rawBase }), "9.8.0");
    assert.equal(fs.existsSync(cache), false, "raw 成功时不应该用 git");
    // 私有仓库：API、raw 都 404 后退回本机 git；这里 git 也取不到，所以错误信息要带每条路的原因（限流会说明白）
    await assert.rejects(
      readRemoteFile({ url: "https://github.com/Priv/priv", branch: "main", cacheDir: path.join(base, "cache2"), apiBase, rawBase }, "package.json"),
      /GitHub API: HTTP 404; raw: HTTP 404; git: /,
    );
    assert.ok(seen.some((u) => u.startsWith("/repos/Priv/priv/contents/package.json")));
    // 非 GitHub 地址不会去问 API / raw
    seen.length = 0;
    assert.equal(await fetchRemoteVersion({ url: remote.url, branch: "main", cacheDir: path.join(base, "cache3"), apiBase, rawBase }), "9.3.0");
    assert.deepEqual(seen, []);
  } finally {
    server.close();
  }
  // git 这条路：GitHub 仓库先试 https（同事没连过 github.com 时 SSH 会卡在主机指纹上），再试原地址
  assert.deepEqual(gitUrls("git@github.com:TomHusky/git-log-view.git"), ["https://github.com/TomHusky/git-log-view.git", "git@github.com:TomHusky/git-log-view.git"]);
  assert.deepEqual(gitUrls("https://github.com/TomHusky/git-log-view.git"), ["https://github.com/TomHusky/git-log-view.git"]);
  assert.deepEqual(gitUrls("https://github.com/TomHusky/git-log-view"), ["https://github.com/TomHusky/git-log-view.git", "https://github.com/TomHusky/git-log-view"]);
  assert.deepEqual(gitUrls("file:///tmp/x.git"), ["file:///tmp/x.git"]);
});

test("welcome：第一次打开视图，之后不再；关掉设置不打开也不记", async () => {
  const store = new Map<string, unknown>();
  const state = { get: <T>(k: string) => store.get(k) as T | undefined, update: async (k: string, v: unknown) => void store.set(k, v) };
  let opened = 0;
  const open = async (): Promise<void> => void opened++;
  assert.equal(await maybeWelcome(state, false, open), false);
  assert.equal(opened, 0);
  assert.equal(await maybeWelcome(state, true, open), true);
  assert.equal(await maybeWelcome(state, true, open), false);
  assert.equal(opened, 1);
  // 打开时出错：也已经记下，不会每次启动都来
  const s2 = new Map<string, unknown>();
  const st2 = { get: <T>(k: string) => s2.get(k) as T | undefined, update: async (k: string, v: unknown) => void s2.set(k, v) };
  await assert.rejects(maybeWelcome(st2, true, async () => Promise.reject(new Error("x"))));
  assert.equal(await maybeWelcome(st2, true, open), false);
});

// ------------------------------------------------------------------ 三方合并的比较

test("按行比较：Myers 结果套回去等于新文本；随机文本也一样", () => {
  const apply = (a: string[], b: string[], hs: Hunk[]): string[] => {
    const out: string[] = [];
    let pos = 0;
    for (const h of hs) {
      assert.ok(h.baseStart >= pos, "改动块要按顺序、不重叠");
      out.push(...a.slice(pos, h.baseStart), ...b.slice(h.start, h.end));
      pos = h.baseEnd;
    }
    return [...out, ...a.slice(pos)];
  };
  assert.deepEqual(diffLines(["a", "b", "c"], ["a", "b", "c"]), []);
  assert.deepEqual(diffLines(["a", "b", "c"], ["a", "x", "c"]), [{ baseStart: 1, baseEnd: 2, start: 1, end: 2 }]);
  assert.deepEqual(diffLines([], ["x"]), [{ baseStart: 0, baseEnd: 0, start: 0, end: 1 }]);
  // 在空行前插入「import + 空行」：是一整块插入，不是拆成两处
  assert.deepEqual(diffLines(["pkg", "", "/**"], ["pkg", "import X;", "", "", "/**"]), [{ baseStart: 1, baseEnd: 1, start: 1, end: 3 }]);
  let seed = 7;
  const rnd = (n: number): number => ((seed = (seed * 1103515245 + 12345) % 2147483648) % n);
  for (let t = 0; t < 300; t++) {
    const a = Array.from({ length: rnd(30) }, () => "abcde"[rnd(5)]);
    const b = Array.from({ length: rnd(30) }, () => "abcde"[rnd(5)]);
    const hs = diffLines(a, b);
    assert.deepEqual(apply(a, b, hs), b, `第 ${t} 组`);
    // 改动块之间至少隔一行相同的（不会出现紧挨着的两块）
    for (let k = 1; k < hs.length; k++) assert.ok(hs[k].baseStart > hs[k - 1].baseEnd);
  }
});

test("三方合并切块：只有你改 / 只有他们改 / 两边一样 / 冲突；不同行的冲突是简单冲突，能两边都保留", () => {
  const base = ["package a;", "", "enum E {", "  PRO(1),", "  RENT(2),", "  ;", "  String name;", "}"];
  const ours = ["package a;", "import X;", "", "enum E {", "  PRO(9),", "  RENT(2),", "  MERCHANT(3),", "  ;", "  String name;", "}"];
  const theirs = ["package a;", "", "enum E {", "  PRO(1),", "  RENT(2),", "  LAUNCHER(4),", "  ;", "  String name;", "  Boolean virt;", "}"];
  const cs = merge3(base, ours, theirs);
  // PRO 那行只有你改了、和下面的插入隔着一行 RENT：不算冲突
  assert.deepEqual(cs.map((c) => c.kind), ["L", "L", "C", "R"]);
  assert.deepEqual(cs[0], { kind: "L", base: [1, 1], ours: [1, 2], theirs: [1, 1] });
  assert.deepEqual(cs[1], { kind: "L", base: [3, 4], ours: [4, 5], theirs: [3, 4] });
  // 两边都在 RENT 后面插了一行：同一位置插入，不是简单冲突
  assert.deepEqual(cs[2], { kind: "C", base: [5, 5], ours: [6, 7], theirs: [5, 6], simple: false });
  assert.deepEqual(cs[3], { kind: "R", base: [7, 7], ours: [9, 9], theirs: [8, 9] });

  // 一边改 HOME、一边改 ORDER（紧挨着，git 算冲突），但不是同一行：简单冲突，两边都保留
  const b2 = ["enum R {", '  HOME("/home"),', '  ORDER("/order"),', "}"];
  const o2 = ["enum R {", '  HOME("/home"),', '  ORDER("/order/list"),', '  DIALOG("/dialog"),', "}"];
  const t2 = ["enum R {", '  HOME("/index"),', '  ORDER("/order"),', "}"];
  const c2 = merge3(b2, o2, t2);
  assert.equal(c2.length, 1);
  assert.equal(c2[0].kind, "C");
  assert.equal(c2[0].simple, true);
  assert.deepEqual(c2[0].combined, ['  HOME("/index"),', '  ORDER("/order/list"),', '  DIALOG("/dialog"),']);

  // 两边改得一模一样
  assert.deepEqual(merge3(["a", "b"], ["a", "B"], ["a", "B"]).map((c) => c.kind), ["B"]);
  // 两边都是新文件（没有共同祖先）
  const both = merge3([], ["x", "y"], ["x", "z"]);
  assert.equal(both.length, 1);
  assert.equal(both[0].kind, "C");
  assert.equal(both[0].simple, false);
  // 忽略空白：只改了缩进不算改动
  assert.deepEqual(merge3(["  a", "b"], ["a", "b"], ["  a", "c"], "trim").map((c) => c.kind), ["R"]);
  assert.deepEqual(merge3(["  a", "b"], ["a", "b"], ["  a", "c"]).map((c) => c.kind), ["C"]);
});

test("拆行：记住换行符和末尾换行", () => {
  assert.deepEqual(splitLines("a\r\nb\r\n"), { lines: ["a", "b"], eol: "\r\n", finalNewline: true });
  assert.deepEqual(splitLines("a\nb"), { lines: ["a", "b"], eol: "\n", finalNewline: false });
  assert.deepEqual(splitLines(""), { lines: [], eol: "\n", finalNewline: false });
});

// ------------------------------------------------------------------ 冲突：合并 / 变基 / 拣选

const gitc = (root: string, args: string[]): Promise<string> => git(root, args);

test("合并冲突：认出正在合并谁、列出冲突文件（两边改了 / 一边删了 / 二进制）、整文件取一边、重新打开、保存合并结果、提交合并", async () => {
  const root = workRepo();
  fs.writeFileSync(path.join(root, "bin.dat"), Buffer.from([1, 0, 2]));
  await gitc(root, ["add", "-A"]);
  await gitc(root, ["commit", "-q", "-m", "bin"]);
  await gitc(root, ["switch", "-q", "-c", "dev"]);
  write(root, "a.txt", "a-dev\n");
  await gitc(root, ["rm", "-q", "b.txt"]);
  fs.writeFileSync(path.join(root, "bin.dat"), Buffer.from([1, 0, 3]));
  write(root, "dir/c.txt", "c1\nc-dev\n");
  await gitc(root, ["commit", "-q", "-am", "dev work"]);
  await gitc(root, ["switch", "-q", "main"]);
  write(root, "a.txt", "a-main\n");
  write(root, "b.txt", "b-main\n");
  fs.writeFileSync(path.join(root, "bin.dat"), Buffer.from([1, 0, 4]));
  await gitc(root, ["commit", "-q", "-am", "main work"]);

  assert.equal(await getOperation(root), null);
  assert.equal(await mergeIntoCurrent(root, "refs/heads/dev"), "conflict");
  const op = await getOperation(root);
  assert.equal(op?.kind, "merge");
  assert.equal(op?.branch, "main");
  assert.equal(op?.other, "dev");
  assert.equal(op?.message, "Merge branch 'dev'");
  assert.ok(await inCommitOperation(root));
  assert.deepEqual(await listConflicts(root), [
    { path: "a.txt", yours: "Modified", theirs: "Modified", binary: false },
    { path: "b.txt", yours: "Modified", theirs: "Deleted", binary: false },
    { path: "bin.dat", yours: "Modified", theirs: "Modified", binary: true },
  ]);
  const input = await readMergeInput(root, "a.txt");
  assert.deepEqual(input, { base: "a1\n", ours: "a-main\n", theirs: "a-dev\n", binary: false });
  assert.deepEqual(await readMergeInput(root, "b.txt"), { base: "b1\n", ours: "b-main\n", theirs: null, binary: false });
  assert.equal(await readMergeInput(root, "dir/c.txt"), null, "自动合并成功的文件不在冲突里");

  // 整文件取一边：b.txt 取他们的（删掉），bin.dat 取你的
  await acceptSide(root, ["b.txt"], "theirs");
  await acceptSide(root, ["bin.dat"], "ours");
  assert.equal(fs.existsSync(path.join(root, "b.txt")), false);
  assert.deepEqual([...fs.readFileSync(path.join(root, "bin.dat"))], [1, 0, 4]);
  assert.deepEqual((await listConflicts(root)).map((c) => c.path), ["a.txt"]);
  assert.deepEqual((await getOperation(root))?.reopenable, ["b.txt", "bin.dat"]);
  // 后悔了：重新打开冲突
  await reopenConflict(root, ["bin.dat"]);
  assert.deepEqual((await listConflicts(root)).map((c) => c.path), ["a.txt", "bin.dat"]);
  await acceptSide(root, ["bin.dat"], "theirs");
  assert.deepEqual([...fs.readFileSync(path.join(root, "bin.dat"))], [1, 0, 3]);

  // 合并编辑器保存的结果
  await saveResolved(root, "a.txt", "a-main\na-dev\n");
  assert.deepEqual(await listConflicts(root), []);
  const st = await getStatus(root);
  assert.ok(!st.some((c) => c.status === "U"));
  // 提交合并：两个父提交，合并状态结束
  await commitChanges(root, { message: op!.message, changes: st, amend: false });
  assert.equal(await getOperation(root), null);
  assert.equal((await gitc(root, ["rev-list", "--parents", "-1", "HEAD"])).trim().split(" ").length, 3);
  assert.equal(read(root, "a.txt"), "a-main\na-dev\n");
  assert.equal(read(root, "dir/c.txt"), "c1\nc-dev\n");

  // 放弃合并：回到合并前
  await gitc(root, ["switch", "-q", "-c", "other", "HEAD~1"]);
  write(root, "a.txt", "a-other\n");
  await gitc(root, ["commit", "-q", "-am", "other"]);
  assert.equal(await mergeIntoCurrent(root, "refs/heads/dev"), "conflict");
  await abortOperation(root, "merge");
  assert.equal(await getOperation(root), null);
  assert.deepEqual(await getStatus(root), []);
});

test("变基冲突：认出变基到谁、第几个提交；解决后用改过的信息继续；拣选冲突提交后结束", async () => {
  const root = workRepo();
  await gitc(root, ["switch", "-q", "-c", "feature"]);
  write(root, "b.txt", "b-feature\n");
  await gitc(root, ["commit", "-q", "-am", "feature one"]);
  write(root, "a.txt", "a-feature\n");
  await gitc(root, ["commit", "-q", "-am", "feature two"]);
  await gitc(root, ["switch", "-q", "main"]);
  write(root, "a.txt", "a-main\n");
  await gitc(root, ["commit", "-q", "-am", "main change"]);
  await gitc(root, ["switch", "-q", "feature"]);
  await assert.rejects(gitc(root, ["-c", "core.editor=true", "rebase", "main"]));
  const op = await getOperation(root);
  assert.equal(op?.kind, "rebase");
  assert.equal(op?.branch, "feature");
  assert.equal(op?.other, "main");
  assert.equal(op?.step, 2);
  assert.equal(op?.total, 2);
  assert.equal(op?.commit?.subject, "feature two");
  assert.equal(op?.message, "feature two");
  assert.equal(await inCommitOperation(root), false, "变基不是用提交结束，而是继续");
  await acceptSide(root, ["a.txt"], "theirs");
  assert.equal(await continueRebase(root, "feature two (resolved)"), "done");
  assert.equal(await getOperation(root), null);
  assert.equal((await gitc(root, ["log", "-1", "--format=%s"])).trim(), "feature two (resolved)");
  assert.equal(read(root, "a.txt"), "a-feature\n");
  assert.equal((await gitc(root, ["rev-parse", "HEAD~2"])).trim(), (await gitc(root, ["rev-parse", "main"])).trim());

  // 拣选：把 main 的改动拣到另一个改过 a.txt 的分支上
  await gitc(root, ["switch", "-q", "-c", "pick", "main~1"]);
  write(root, "a.txt", "a-pick\n");
  await gitc(root, ["commit", "-q", "-am", "pick base"]);
  await assert.rejects(gitc(root, ["cherry-pick", "main"]));
  const pick = await getOperation(root);
  assert.equal(pick?.kind, "cherry-pick");
  assert.equal(pick?.commit?.subject, "main change");
  assert.ok(pick?.message.startsWith("main change"));
  assert.ok(await inCommitOperation(root));
  await saveResolved(root, "a.txt", "a-pick\na-main\n");
  await commitChanges(root, { message: pick!.message, changes: await getStatus(root), amend: false });
  assert.equal(await getOperation(root), null);
  assert.equal((await gitc(root, ["log", "-1", "--format=%s"])).trim(), "main change");
});

// ------------------------------------------------------------------ 从远程机器同步

test("同步：解析远程地址、rsync 逐项输出", () => {
  assert.deepEqual(parseSrc("luowj@luowj-mac:~/work/game-server"), { host: "luowj@luowj-mac", path: "~/work/game-server" });
  assert.deepEqual(parseSrc("mac:/data/proj/"), { host: "mac", path: "/data/proj" });
  assert.deepEqual(parseSrc("/tmp/proj"), { host: null, path: "/tmp/proj" });
  assert.equal(parseSrc("luowj@mac"), null);
  assert.equal(parseSrc("proj"), null);
  assert.equal(hostName("luowj@luowj-mac:~/x"), "luowj-mac");
  assert.equal(projectSrc("luowj@mac:~/work/", "game-server"), "luowj@mac:~/work/game-server");
  assert.equal(projectSrc(" /tmp/r ", "a"), "/tmp/r/a");
  assert.equal(projectSrc("h:~/work", "server\\game"), "h:~/work/server/game");
  assert.equal(projectSrc("h:~/work/game/", ""), "h:~/work/game", "工作区就是这个项目");
  // macOS 自带的 openrsync 和 GNU rsync 的格式
  assert.deepEqual(parseItem(">f+++++++ sub/b.txt"), ["A", "sub/b.txt"]);
  assert.deepEqual(parseItem(">f.st...... src/a b.java"), ["M", "src/a b.java"]);
  assert.deepEqual(parseItem("*deleting   old/g.txt"), ["D", "old/g.txt"]);
  assert.equal(parseItem("*deleting old/"), null);
  assert.equal(parseItem("cd+++++++++ sub/"), null);
  assert.equal(parseItem(".d..t...... src/"), null);
});

test("同步：登录被拒时分清没配密码 / 密码不对；远程文件的 Permission denied 不算登录问题；有密码时经 askpass 交给 ssh", () => {
  const cfg = { src: "luowenjie@192.168.2.188:~/work/game-server", exclude: [] };
  const denied = new RunError("x", "luowenjie@192.168.2.188: Permission denied (publickey,password,keyboard-interactive).");
  const noPw = explainError(denied, cfg);
  assert.equal(noPw.kind, "error");
  assert.equal(noPw.kind === "error" && noPw.auth, "key");
  assert.equal(noPw.kind === "error" && noPw.cmd, "ssh-copy-id luowenjie@192.168.2.188");
  const withPw = explainError(denied, { ...cfg, password: "pw" });
  assert.equal(withPw.kind === "error" && withPw.auth, "password");
  assert.match(withPw.kind === "error" ? withPw.message : "", /password for luowenjie@192\.168\.2\.188 was rejected/);
  assert.equal(withPw.kind === "error" && withPw.cmd, undefined, "密码不对时不再提示 ssh-copy-id");
  const again = explainError(new RunError("x", "Permission denied, please try again."), { ...cfg, password: "pw" });
  assert.equal(again.kind === "error" && again.auth, "password");
  const file = explainError(new RunError("x", 'rsync: opendir "/data/x" failed: Permission denied (13)'), cfg);
  assert.equal(file.kind === "error" && file.auth, undefined, "远程文件没权限不是登录问题");

  // 没密码：只用密钥，不弹任何输入
  const key = sshAuth();
  assert.ok(key.opts.includes("BatchMode=yes"));
  assert.deepEqual(key.env, {});
  // 有密码：允许交互认证但只试一次，密码只在环境变量里、不进命令行
  const pw = "p@ss w'rd\"$HOME`x`\\!%";
  const a = sshAuth(pw);
  assert.ok(a.opts.includes("BatchMode=no") && a.opts.includes("NumberOfPasswordPrompts=1"));
  assert.ok(!a.opts.join(" ").includes(pw));
  assert.equal(a.env.SSH_ASKPASS_REQUIRE, "force");
  assert.equal(a.env.GLV_SSH_PASSWORD, pw);
  if (process.platform !== "win32") {
    const ask = (prompt: string): string => execFileSync(a.env.SSH_ASKPASS!, [prompt], { env: { ...process.env, ...a.env } }).toString();
    assert.equal(ask("luowenjie@192.168.2.188's password: "), `${pw}\n`, "密码原样给出，特殊字符不被 shell 展开");
    assert.equal(ask("(luowenjie@192.168.2.188) Password:"), `${pw}\n`, "keyboard-interactive 的提示也认");
    assert.throws(() => ask("Enter passphrase for key '/Users/x/.ssh/id_ed25519': "), "密钥口令不回答");
    assert.throws(() => ask("Are you sure you want to continue connecting (yes/no/[fingerprint])? "), "确认主机指纹不回答");
    assert.equal(fs.statSync(path.dirname(a.env.SSH_ASKPASS!)).mode & 0o077, 0, "脚本目录只有自己能访问");
  }
});

test("同步：没风险直接同步；本机改过会被覆盖的文件要问；本机有远程没有的提交不让同步；排除的目录原样保留", async () => {
  const base = tmpDir("glv-sync-");
  const remote = path.join(base, "remote");
  makeWorkRepo(remote);
  isolateGitConfig(remote);
  const local = path.join(base, "local");
  fs.mkdirSync(path.join(local, "node_modules"), { recursive: true });
  fs.writeFileSync(path.join(local, "node_modules", "keep.js"), "keep\n");
  const cfg = { src: remote, exclude: ["node_modules", "dist"] };
  // 远程还有没提交的改动：也一起同步过来
  write(remote, "a.txt", "a-remote-wip\n");

  // 第一次：本机还不是仓库，没风险
  let c = await checkSync(local, cfg, null);
  assert.equal(c.kind, "ok");
  assert.ok(c.kind === "ok" && c.plan.added.includes("a.txt") && c.plan.gitData > 0);
  let res = await runSync(local, cfg, c.kind === "ok" ? c.plan.total : 0);
  let rec = res.record;
  assert.equal(read(local, "a.txt"), "a-remote-wip\n");
  assert.equal(fs.readFileSync(path.join(local, "node_modules", "keep.js"), "utf8"), "keep\n", "排除的目录不会被 --delete 删掉");
  const tracked = async (): Promise<string[]> => (await getStatus(local)).filter((x) => x.status !== "?").map((x) => x.path);
  assert.deepEqual(await tracked(), ["a.txt"], "远程没提交的改动也同步过来了");

  // 远程提交、改文件：本机没动过 -> 直接同步（同步过来的未提交改动不算「你改的」）
  await new Promise((r) => setTimeout(r, 1100));
  write(remote, "b.txt", "b2\n");
  await git(remote, ["commit", "-q", "-am", "remote work"]);
  c = await checkSync(local, cfg, rec);
  assert.equal(c.kind, "ok", JSON.stringify(c));
  res = await runSync(local, cfg, c.kind === "ok" ? c.plan.total : 0);
  rec = res.record;
  assert.equal((await git(local, ["log", "-1", "--format=%s"])).trim(), "remote work");
  assert.deepEqual(await tracked(), []);

  // 本机改了一个文件，远程也改了它：会被覆盖，要问
  await new Promise((r) => setTimeout(r, 1100));
  write(local, "dir/c.txt", "c-local-edit\n");
  write(remote, "dir/c.txt", "c-remote\n");
  c = await checkSync(local, cfg, rec);
  assert.equal(c.kind, "dirty");
  assert.deepEqual(c.kind === "dirty" && c.files, ["dir/c.txt"]);
  res = await runSync(local, cfg, c.kind === "dirty" ? c.plan.total : 0);
  rec = res.record;
  assert.equal(read(local, "dir/c.txt"), "c-remote\n");

  // 本机提交了：远程没有这个提交 -> 不让同步
  await new Promise((r) => setTimeout(r, 1100));
  write(local, "local.txt", "mine\n");
  await git(local, ["add", "local.txt"]);
  await git(local, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "local only"]);
  c = await checkSync(local, cfg, rec);
  assert.equal(c.kind, "blocked");
  assert.ok(c.kind === "blocked" && c.total === 1 && c.commits[0].subject === "local only");
  // 远程把它拉过去之后就可以同步了
  await git(remote, ["checkout", "--", "."]);
  await git(remote, ["pull", "-q", "--ff-only", local, "main"]);
  // 远程那份的修改时间和本机不同（pull 晚了几秒），内容一样：不算「你在本机改过」，直接同步
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(path.join(remote, "local.txt"), later, later);
  c = await checkSync(local, cfg, rec);
  assert.equal(c.kind, "ok", JSON.stringify(c));
  // 内容真不一样时照常要问
  write(remote, "local.txt", "changed on remote\n");
  c = await checkSync(local, cfg, rec);
  assert.equal(c.kind, "dirty", JSON.stringify(c));
  assert.deepEqual(c.kind === "dirty" && c.files, ["local.txt"]);

  // 远程目录不对：一句话说明
  c = await checkSync(local, { src: path.join(base, "nope"), exclude: [] }, rec);
  assert.equal(c.kind, "error");
  assert.ok(c.kind === "error" && c.missing, JSON.stringify(c));
});
