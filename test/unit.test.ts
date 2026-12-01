import assert from "node:assert/strict";
import * as path from "node:path";
import { test } from "node:test";
import { getCommitDetails, getHead, getLogPage, getRefs, parseNameStatus, readBlob } from "../src/git";
import { GraphBuilder, type GraphRow } from "../src/shared/graph";
import { BRANCH_ALL, BRANCH_HEAD, type LogQuery } from "../src/shared/protocol";
import { makeFixtureRepo, tmpDir } from "./fixture";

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
