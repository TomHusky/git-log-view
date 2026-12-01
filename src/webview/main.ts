// Git Log 视图的 webview 端。布局参考 IDEA 的 Git → Log：
//   顶部过滤栏 | 左：提交列表（分支图 + 提交信息 + 引用标签、作者、日期） | 右：变更文件树 + 提交信息
// 放在窄的侧栏里时（默认在左侧活动栏）改成上下排布：列表在上、详情在下，作者 / 日期 / 路径过滤收进「筛选」；
// 拖到底部面板或把侧栏拉宽后自动回到左右排布。
// 列表是虚拟滚动的（只渲染可见行），滚到底自动加载下一页。

import { GraphBuilder, type GraphRow } from "../shared/graph";
import {
  BRANCH_ALL,
  BRANCH_HEAD,
  type Commit,
  type CommitDetails,
  type FileChange,
  type LogQuery,
  type Ref,
  type RepoState,
  type ToHost,
  type ToWebview,
} from "../shared/protocol";

declare function acquireVsCodeApi(): {
  postMessage(m: unknown): void;
  getState(): unknown;
  setState(s: unknown): void;
};

const vsc = acquireVsCodeApi();
const send = (m: ToHost): void => vsc.postMessage(m);

const ROW_H = 22;
const LANE_W = 12;
const OVERSCAN = 10;
const PALETTE = 8;
const SVG_NS = "http://www.w3.org/2000/svg";
/** 视图比这窄（侧栏）：详情放到列表下面 */
const NARROW_W = 640;
/** 列表比这窄：不显示作者列，日期用短格式 */
const COMPACT_W = 520;
/** 再窄：日期也不显示（悬停提交标题能看到）。默认侧栏约 300px，那时日期还要显示 */
const TINY_W = 240;

// ================================================================ 小工具

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function svgEl<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>): SVGElementTagNameMap[K] {
  const e = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
  return e;
}

const pad = (n: number): string => String(n).padStart(2, "0");

function fmtDate(sec: number): string {
  const d = new Date(sec * 1000);
  const now = new Date();
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (d.getTime() >= today) return `今天 ${hm}`;
  if (d.getTime() >= today - 86400000) return `昨天 ${hm}`;
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${hm}`;
}

/** 窄列表用：今天只显示时间，昨天、今年省掉年份 */
function fmtShortDate(sec: number): string {
  const d = new Date(sec * 1000);
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (d.getTime() >= today) return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (d.getTime() >= today - 86400000) return "昨天";
  if (d.getFullYear() === now.getFullYear()) return `${pad(d.getMonth() + 1)}/${pad(d.getDate())}`;
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}`;
}

function fmtFullDate(sec: number): string {
  const d = new Date(sec * 1000);
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function defaultQuery(): LogQuery {
  return { branch: BRANCH_ALL, author: "", search: "", path: "", follow: false, since: "" };
}

const sameQuery = (a: LogQuery, b: LogQuery): boolean =>
  a.branch === b.branch &&
  a.author === b.author &&
  a.search === b.search &&
  a.path === b.path &&
  a.follow === b.follow &&
  a.since === b.since;

// ================================================================ 状态

interface Persist {
  /** 左右排布时详情区宽度（px） */
  detailsWidth: number;
  /** 详情区里提交信息占的高度比例 */
  infoRatio: number;
  /** 上下排布时详情区占的高度比例 */
  detailsRatio: number;
  /** 上下排布时是否展开作者 / 日期 / 路径过滤 */
  filtersOpen: boolean;
  /** 左右排布时是否显示左边的分支树、宽度、哪些分组折叠了 */
  branchesOpen: boolean;
  branchesWidth: number;
  collapsedBranches: string[];
}
const persist: Persist = {
  detailsWidth: 420,
  infoRatio: 0.42,
  detailsRatio: 0.45,
  filtersOpen: false,
  branchesOpen: true,
  branchesWidth: 250,
  // 远程分支和标签通常很多，默认收起
  collapsedBranches: ["remote", "tags"],
  ...((vsc.getState() as Partial<Persist> | undefined) ?? {}),
};
const savePersist = (): void => vsc.setState(persist);

let repo: RepoState | null = null;
let repoMissing = false;
let query: LogQuery = defaultQuery();

let commits: Commit[] = [];
let graphRows: GraphRow[] = [];
let graphOn = true;
let builder = new GraphBuilder();
let nextSkip = 0;
let hasMore = false;
let loading = false;
let loadError = "";
let reqCounter = 0;
let expectLogReq = -1;
let pendingSelectHash: string | null = null;
let restoreScroll: number | null = null;
let selected = -1;
let refsByHash = new Map<string, Ref[]>();
const authors = new Set<string>();

let details: CommitDetails | null = null;
let detailsError = "";
let detailsLoading = false;
let detailsTimer: ReturnType<typeof setTimeout> | undefined;
let expectDetailsReq = -1;
let parentIndex = 0;
let selectedFile: string | null = null;
const collapsedDirs = new Set<string>();

let reloadTimer: ReturnType<typeof setTimeout> | undefined;
let reloadKeep = false;
let narrow = false;

const rowEls = new Map<number, HTMLElement>();

// ================================================================ DOM

const app = document.getElementById("app")!;

const toolbar = el("div", "toolbar");
const searchInput = el("input", "search");
searchInput.type = "text";
searchInput.placeholder = "文本或哈希";
searchInput.title = "按提交信息过滤（不区分大小写）；输入哈希前缀可直接定位提交";

const branchSel = el("select", "branch");
branchSel.title = "分支";
const authorInput = el("input", "author");
authorInput.type = "text";
authorInput.placeholder = "作者";
authorInput.setAttribute("list", "authors");
const authorList = el("datalist");
authorList.id = "authors";
const sinceSel = el("select", "since");
sinceSel.title = "日期";
for (const [v, t] of [
  ["", "全部时间"],
  ["1.day.ago", "最近 24 小时"],
  ["7.days.ago", "最近 7 天"],
  ["30.days.ago", "最近 30 天"],
  ["1.year.ago", "最近一年"],
]) {
  const o = el("option", undefined, t);
  o.value = v;
  sinceSel.appendChild(o);
}
const pathInput = el("input", "path");
pathInput.type = "text";
pathInput.placeholder = "路径";
pathInput.title = "只看改动了这个文件或目录的提交（相对仓库根目录）";
const followWrap = el("label", "follow");
const followChk = el("input");
followChk.type = "checkbox";
followWrap.append(followChk, document.createTextNode("跟踪重命名"));
followWrap.title = "单个文件的历史里包含改名之前的提交（git log --follow）";
const clearBtn = el("button", "clear", "清除过滤");
const repoSel = el("select", "repo");
repoSel.title = "仓库";
// 只在上下排布（窄）时出现：展开 / 收起作者、日期、路径过滤
const filtersBtn = el("button", "filters-toggle");
filtersBtn.title = "更多过滤条件：作者、日期、路径";
// 只在左右排布时出现：显示 / 隐藏左边的分支树
const branchesBtn = el("button", "branches-toggle", "分支树");
branchesBtn.title = "显示 / 隐藏左边的分支树";

function labeled(label: string, control: HTMLElement, cls: string): HTMLElement {
  const w = el("label", `field ${cls}`);
  w.append(el("span", "field-label", label), control);
  return w;
}

// 窄布局下 secondary 的过滤项默认收起，已经设了值的（active）始终显示
const authorField = labeled("作者", authorInput, "f-author secondary");
const sinceField = labeled("日期", sinceSel, "f-since secondary");
const pathField = labeled("路径", pathInput, "f-path secondary");

toolbar.append(
  branchesBtn,
  searchInput,
  labeled("分支", branchSel, "f-branch"),
  filtersBtn,
  authorField,
  sinceField,
  pathField,
  followWrap,
  clearBtn,
  el("span", "spacer"),
  repoSel,
  authorList,
);

const main = el("div", "main");
const listPane = el("div", "list-pane");
const listHeader = el("div", "list-header");
listHeader.append(el("div", "c-subject", "提交"), el("div", "c-author", "作者"), el("div", "c-date", "日期"));
const scroll = el("div", "list-scroll");
scroll.tabIndex = 0;
const spacer = el("div", "list-spacer");
scroll.appendChild(spacer);
const statusEl = el("div", "list-status");
listPane.append(listHeader, scroll, statusEl);

const vSplit = el("div", "splitter-v");
const detailsPane = el("div", "details-pane");
const filesHeader = el("div", "files-header");
const filesEl = el("div", "files");
filesEl.tabIndex = 0;
const hSplit = el("div", "splitter-h");
const infoEl = el("div", "info");
detailsPane.append(filesHeader, filesEl, hSplit, infoEl);

// 左边的分支树（IDEA 的 Branches）：点哪个分支就只看哪个分支的提交
const branchesPane = el("div", "branches-pane");
const branchSearch = el("input", "branch-search");
branchSearch.type = "text";
branchSearch.placeholder = "分支或标签";
const branchTree = el("div", "branch-tree");
branchTree.tabIndex = 0;
branchesPane.append(branchSearch, branchTree);
const bSplit = el("div", "splitter-b");

main.append(branchesPane, bSplit, listPane, vSplit, detailsPane);
app.append(toolbar, main);

function applyLayout(): void {
  if (narrow) {
    detailsPane.style.width = "";
    detailsPane.style.flexBasis = `${persist.detailsRatio * 100}%`;
  } else {
    detailsPane.style.flexBasis = "";
    const branchesW = branchesOn() ? persist.branchesWidth + 4 : 0;
    const max = Math.max(200, main.clientWidth - 280 - branchesW);
    detailsPane.style.width = `${Math.min(persist.detailsWidth, max)}px`;
  }
  branchesPane.style.width = `${persist.branchesWidth}px`;
  filesEl.style.flexBasis = `${(1 - persist.infoRatio) * 100}%`;
  infoEl.style.flexBasis = `${persist.infoRatio * 100}%`;
}

/** 按视图宽度切换左右 / 上下排布（侧栏、底部面板、被拖宽拖窄都走这里）。 */
function updateMode(): void {
  const w = app.clientWidth;
  if (!w) return; // 视图被隐藏时宽度是 0，保持原样
  narrow = w < NARROW_W;
  app.classList.toggle("narrow", narrow);
  app.classList.toggle("branches-on", branchesOn());
  applyLayout();
}

const branchesOn = (): boolean => !narrow && persist.branchesOpen;

function updateListMode(): void {
  const w = listPane.clientWidth;
  if (!w) return;
  listPane.classList.toggle("compact", w < COMPACT_W);
  listPane.classList.toggle("tiny", w < TINY_W);
}

function applyFiltersOpen(): void {
  app.classList.toggle("filters-open", persist.filtersOpen);
  filtersBtn.classList.toggle("on", persist.filtersOpen);
  filtersBtn.textContent = persist.filtersOpen ? "筛选 ▴" : "筛选 ▾";
}

new ResizeObserver(updateMode).observe(app);
new ResizeObserver(updateListMode).observe(listPane);
updateMode();
updateListMode();
applyFiltersOpen();

filtersBtn.addEventListener("click", () => {
  persist.filtersOpen = !persist.filtersOpen;
  savePersist();
  applyFiltersOpen();
});

branchesBtn.classList.toggle("on", persist.branchesOpen);
branchesBtn.addEventListener("click", () => {
  persist.branchesOpen = !persist.branchesOpen;
  branchesBtn.classList.toggle("on", persist.branchesOpen);
  savePersist();
  updateMode();
});

// ================================================================ 分支树

interface BNode {
  /** 折叠状态的键：local、local/feat、remote/origin … */
  key: string;
  label: string;
  kind: "all" | "head" | "group" | "folder" | "ref";
  /** 点了之后设成 query.branch */
  value?: string;
  ref?: Ref;
  children?: BNode[];
}

let branchNodes: BNode[] = [];

function buildBranchTree(): BNode[] {
  const refs = repo?.refs ?? [];
  const out: BNode[] = [
    { key: "all", label: "所有分支", kind: "all", value: BRANCH_ALL },
    { key: "head", label: "HEAD（当前分支）", kind: "head", value: BRANCH_HEAD },
  ];
  const insert = (group: BNode, ref: Ref): void => {
    const parts = ref.name.split("/");
    let node = group;
    let key = group.key;
    for (const part of parts.slice(0, -1)) {
      key += "/" + part;
      let child = node.children!.find((c) => c.kind === "folder" && c.label === part);
      if (!child) {
        child = { key, label: part, kind: "folder", children: [] };
        node.children!.push(child);
      }
      node = child;
    }
    node.children!.push({ key: `ref:${ref.full}`, label: parts[parts.length - 1], kind: "ref", value: ref.full, ref });
  };
  const groups: [Ref["type"], string, string][] = [
    ["head", "local", "本地"],
    ["remote", "remote", "远程"],
    ["tag", "tags", "标签"],
  ];
  for (const [type, key, label] of groups) {
    const group: BNode = { key, label, kind: "group", children: [] };
    for (const r of refs) if (r.type === type) insert(group, r);
    if (!group.children!.length) continue;
    sortBranches(group);
    out.push(group);
  }
  return out;
}

/** 默认分支（加星的）、当前分支排最前，然后是文件夹，再是其他分支 */
function sortBranches(n: BNode): void {
  const rank = (c: BNode): number =>
    c.ref?.isDefault ? 0 : c.ref?.type === "head" && c.ref.name === repo?.headBranch ? 1 : c.kind === "folder" ? 2 : 3;
  n.children!.sort((a, b) => rank(a) - rank(b) || a.label.localeCompare(b.label, undefined, { numeric: true }));
  for (const c of n.children!) if (c.children) sortBranches(c);
}

const countRefs = (n: BNode): number => (n.ref ? 1 : (n.children ?? []).reduce((s, c) => s + countRefs(c), 0));

function branchIcon(n: BNode): SVGSVGElement {
  const svg = svgEl("svg", { class: "b-icon", width: 14, height: 14, viewBox: "0 0 16 16" });
  const add = (tag: "path" | "circle", attrs: Record<string, string | number>): void => {
    svg.appendChild(svgEl(tag, attrs));
  };
  if (n.ref?.isDefault) {
    svg.classList.add("star");
    add("path", { d: "M8 1.8l1.9 3.9 4.3.6-3.1 3 .7 4.3L8 11.6l-3.8 2 .7-4.3-3.1-3 4.3-.6z" });
  } else if (n.kind === "folder" || n.kind === "group") {
    add("path", { d: "M1.5 4.5v8.5h13V6h-6.6L6.4 4.5z" });
  } else if (n.ref?.type === "tag") {
    add("path", { d: "M2 2h5.6l6.4 6.4-5.6 5.6L2 7.6z" });
    add("circle", { cx: 5, cy: 5, r: 1 });
  } else if (n.kind === "all") {
    add("path", { d: "M2.5 4h11M2.5 8h11M2.5 12h11" });
  } else {
    add("circle", { cx: 4.5, cy: 3.5, r: 1.6 });
    add("circle", { cx: 4.5, cy: 12.5, r: 1.6 });
    add("circle", { cx: 11.5, cy: 5.5, r: 1.6 });
    add("path", { d: "M4.5 5.1v5.8M11.5 7.1c0 2.6-3.6 2.8-5.6 4.1" });
  }
  return svg;
}

function renderBranches(): void {
  const keepScroll = branchTree.scrollTop;
  branchTree.textContent = "";
  const filter = branchSearch.value.trim().toLowerCase();
  const collapsed = new Set(persist.collapsedBranches);
  const hit = (n: BNode): boolean => (n.ref ? n.ref.name.toLowerCase().includes(filter) : (n.children ?? []).some(hit));
  const walk = (nodes: BNode[], depth: number): void => {
    for (const n of nodes) {
      if (filter && (n.kind === "all" || n.kind === "head" || !hit(n))) continue;
      const open = filter ? true : !collapsed.has(n.key);
      const row = el("div", `b-row b-${n.kind}`);
      row.style.paddingLeft = `${4 + depth * 14}px`;
      row.dataset.key = n.key;
      if (n.value) row.dataset.value = n.value;
      row.append(el("span", "twisty", n.children ? (open ? "▾" : "▸") : ""), branchIcon(n), el("span", "b-name", n.label));
      if (n.kind === "head") row.appendChild(el("span", "b-dim", repo?.headBranch ?? "游离"));
      if (n.kind === "group") row.appendChild(el("span", "b-dim", String(countRefs(n))));
      const t = n.ref?.track;
      let tip = n.ref ? n.ref.name : n.label;
      if (t) {
        tip += `\n上游：${t.upstream}`;
        if (t.gone) {
          row.appendChild(el("span", "b-gone", "上游已删除"));
          tip += "（已删除）";
        }
        if (t.behind) {
          const b = el("span", "b-in", `↙${t.behind}`);
          row.appendChild(b);
          tip += `\n落后 ${t.behind} 个提交（可以拉取）`;
        }
        if (t.ahead) {
          row.appendChild(el("span", "b-out", `↗${t.ahead}`));
          tip += `\n领先 ${t.ahead} 个提交（还没推送）`;
        }
      }
      if (n.ref?.isDefault) tip += "\n远程默认分支";
      if (n.ref?.type === "head" && n.ref.name === repo?.headBranch) {
        row.classList.add("current");
        tip += "\n当前分支";
      }
      row.title = tip;
      if (n.value !== undefined && n.value === query.branch) row.classList.add("selected");
      branchTree.appendChild(row);
      if (n.children && open) walk(n.children, depth + 1);
    }
  };
  walk(branchNodes, 0);
  if (!branchTree.childElementCount) branchTree.appendChild(el("div", "placeholder", filter ? "没有匹配的分支" : "没有分支"));
  branchTree.scrollTop = keepScroll;
}

function toggleBranchGroup(key: string): void {
  const set = new Set(persist.collapsedBranches);
  if (set.has(key)) set.delete(key);
  else set.add(key);
  persist.collapsedBranches = [...set];
  savePersist();
  renderBranches();
}

branchTree.addEventListener("click", (e) => {
  const row = (e.target as HTMLElement).closest<HTMLElement>(".b-row");
  if (!row) return;
  if (row.dataset.value !== undefined) applyQuery({ ...query, branch: row.dataset.value });
  else if (!branchSearch.value.trim()) toggleBranchGroup(row.dataset.key!);
});
branchSearch.addEventListener("input", renderBranches);
branchSearch.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    branchSearch.value = "";
    renderBranches();
  }
});

// ================================================================ 过滤栏

function syncToolbar(): void {
  searchInput.value = query.search;
  authorInput.value = query.author;
  sinceSel.value = query.since;
  pathInput.value = query.path;
  followChk.checked = query.follow;
  followWrap.hidden = !query.path;
  if ([...branchSel.options].some((o) => o.value === query.branch)) branchSel.value = query.branch;
  clearBtn.hidden = sameQuery(query, defaultQuery());
  authorField.classList.toggle("active", !!query.author);
  sinceField.classList.toggle("active", !!query.since);
  pathField.classList.toggle("active", !!query.path);
  for (const r of branchTree.querySelectorAll<HTMLElement>(".b-row")) r.classList.toggle("selected", r.dataset.value === query.branch);
}

function applyQuery(q: LogQuery): void {
  if (sameQuery(q, query)) return;
  query = q;
  syncToolbar();
  scheduleReload(false);
}

function fillRepoAndBranches(): void {
  repoSel.textContent = "";
  for (const r of repo?.repos ?? []) {
    const o = el("option", undefined, r.label);
    o.value = r.root;
    o.title = r.root;
    repoSel.appendChild(o);
  }
  repoSel.hidden = (repo?.repos.length ?? 0) <= 1;
  if (repo) repoSel.value = repo.root;

  branchSel.textContent = "";
  const add = (parent: HTMLElement, value: string, text: string): void => {
    const o = el("option", undefined, text);
    o.value = value;
    parent.appendChild(o);
  };
  add(branchSel, BRANCH_ALL, "所有分支");
  add(branchSel, BRANCH_HEAD, repo?.headBranch ? `当前分支 (${repo.headBranch})` : "HEAD（游离）");
  const groups: [Ref["type"], string][] = [
    ["head", "本地分支"],
    ["remote", "远程分支"],
    ["tag", "标签"],
  ];
  for (const [type, label] of groups) {
    const refs = (repo?.refs ?? []).filter((r) => r.type === type);
    if (!refs.length) continue;
    const g = el("optgroup");
    g.label = label;
    for (const r of refs) add(g, r.full, r.name);
    branchSel.appendChild(g);
  }
  if (![...branchSel.options].some((o) => o.value === query.branch)) query = { ...query, branch: BRANCH_ALL };
  branchSel.value = query.branch;

  refsByHash = new Map();
  for (const r of repo?.refs ?? []) {
    const list = refsByHash.get(r.hash);
    if (list) list.push(r);
    else refsByHash.set(r.hash, [r]);
  }
  if (repo?.userName) addAuthors([repo.userName]);
  branchNodes = buildBranchTree();
  renderBranches();
}

function addAuthors(names: string[]): void {
  let changed = false;
  for (const n of names) {
    if (authors.size >= 300) break;
    if (n && !authors.has(n)) {
      authors.add(n);
      changed = true;
    }
  }
  if (!changed) return;
  authorList.textContent = "";
  for (const n of authors) {
    const o = el("option");
    o.value = n;
    if (n === repo?.userName) o.label = `${n}（我）`;
    authorList.appendChild(o);
  }
}

let searchTimer: ReturnType<typeof setTimeout> | undefined;
searchInput.addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => applyQuery({ ...query, search: searchInput.value.trim() }), 500);
});
searchInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    clearTimeout(searchTimer);
    applyQuery({ ...query, search: searchInput.value.trim() });
  } else if (e.key === "Escape") {
    clearTimeout(searchTimer);
    applyQuery({ ...query, search: "" });
  }
});
branchSel.addEventListener("change", () => applyQuery({ ...query, branch: branchSel.value }));
authorInput.addEventListener("change", () => applyQuery({ ...query, author: authorInput.value.trim() }));
authorInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") applyQuery({ ...query, author: authorInput.value.trim() });
});
sinceSel.addEventListener("change", () => applyQuery({ ...query, since: sinceSel.value }));
const normPath = (p: string): string => p.trim().replace(/\\/g, "/").replace(/^\.?\/+/, "").replace(/\/+$/, "");
pathInput.addEventListener("change", () => {
  const path = normPath(pathInput.value);
  applyQuery({ ...query, path, follow: path ? query.follow : false });
});
pathInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") pathInput.blur();
});
followChk.addEventListener("change", () => applyQuery({ ...query, follow: followChk.checked }));
clearBtn.addEventListener("click", () => applyQuery(defaultQuery()));
repoSel.addEventListener("change", () => send({ type: "selectRepo", root: repoSel.value }));

// ================================================================ 加载提交

function scheduleReload(keepSelection: boolean): void {
  reloadKeep = reloadKeep || keepSelection;
  if (reloadTimer !== undefined) return;
  reloadTimer = setTimeout(() => {
    reloadTimer = undefined;
    const keep = reloadKeep;
    reloadKeep = false;
    reload(keep);
  }, 0);
}

function reload(keep: boolean): void {
  pendingSelectHash = keep ? (commits[selected]?.hash ?? null) : null;
  restoreScroll = keep ? scroll.scrollTop : null;
  commits = [];
  graphRows = [];
  builder = new GraphBuilder();
  nextSkip = 0;
  hasMore = false;
  loadError = "";
  selected = -1;
  clearRows();
  updateSpacer();
  if (!keep) {
    scroll.scrollTop = 0;
    setDetails(null);
  }
  if (!repo) {
    loading = false;
    updateStatus();
    return;
  }
  loading = true;
  expectLogReq = ++reqCounter;
  send({ type: "loadLog", reqId: expectLogReq, query: { ...query }, skip: 0 });
  updateStatus();
}

function loadMore(): void {
  if (loading || !hasMore || !repo) return;
  loading = true;
  expectLogReq = ++reqCounter;
  send({ type: "loadLog", reqId: expectLogReq, query: { ...query }, skip: nextSkip });
  updateStatus();
}

function onLogPage(m: Extract<ToWebview, { type: "logPage" }>): void {
  if (m.reqId !== expectLogReq) return;
  loading = false;
  if (m.error || !m.page) {
    loadError = m.error ?? "未知错误";
    updateStatus();
    return;
  }
  const page = m.page;
  graphOn = page.graph;
  for (const c of page.commits) {
    commits.push(c);
    if (graphOn) graphRows.push(builder.add(c.hash, c.parents));
  }
  nextSkip = page.nextSkip;
  hasMore = page.hasMore;
  addAuthors(page.commits.map((c) => c.author));
  updateSpacer();

  if (m.skip === 0) {
    if (restoreScroll !== null) scroll.scrollTop = restoreScroll;
    restoreScroll = null;
    let idx = pendingSelectHash ? commits.findIndex((c) => c.hash === pendingSelectHash) : -1;
    pendingSelectHash = null;
    if (idx < 0 && commits.length) idx = 0;
    if (idx >= 0) selectIndex(idx, "nearest");
    else setDetails(null);
  }
  renderRows();
  updateStatus();
  maybeLoadMore();
}

function maybeLoadMore(): void {
  const lastVisible = Math.ceil((scroll.scrollTop + scroll.clientHeight) / ROW_H);
  if (hasMore && !loading && lastVisible > commits.length - 60) loadMore();
}

function updateStatus(): void {
  let text: string;
  if (repoMissing) text = "当前工作区没有 git 仓库";
  else if (!repo) text = "正在查找仓库…";
  else if (loadError) text = `git 出错：${loadError}`;
  else if (loading && commits.length === 0) text = "加载中…";
  else if (commits.length === 0) text = repo.headHash || repo.refs.length ? "没有符合条件的提交" : "仓库里还没有提交";
  else {
    text = `${commits.length} 个提交`;
    if (loading) text += "，加载中…";
    else if (hasMore) text += "，向下滚动加载更多";
    if (!graphOn) text += " · 按作者 / 文本 / 日期过滤或跟踪重命名时不显示分支图";
  }
  statusEl.textContent = text;
  statusEl.title = text; // 窄的时候会被省略号截掉
  statusEl.classList.toggle("error", !!loadError);
}

// ================================================================ 提交列表（虚拟滚动）

function updateSpacer(): void {
  spacer.style.height = `${commits.length * ROW_H}px`;
}

function clearRows(): void {
  for (const e of rowEls.values()) e.remove();
  rowEls.clear();
}

function renderRows(): void {
  const top = scroll.scrollTop;
  const height = scroll.clientHeight || 400;
  const first = Math.max(0, Math.floor(top / ROW_H) - OVERSCAN);
  const last = Math.min(commits.length - 1, Math.ceil((top + height) / ROW_H) + OVERSCAN);
  for (const [i, e] of rowEls) {
    if (i < first || i > last) {
      e.remove();
      rowEls.delete(i);
    }
  }
  for (let i = first; i <= last; i++) {
    let e = rowEls.get(i);
    if (!e) {
      e = buildRow(i);
      rowEls.set(i, e);
      spacer.appendChild(e);
    }
    e.classList.toggle("selected", i === selected);
  }
}

function buildRow(i: number): HTMLElement {
  const c = commits[i];
  const row = el("div", "row");
  row.style.top = `${i * ROW_H}px`;
  row.dataset.i = String(i);
  if (c.parents.length > 1) row.classList.add("merge");

  const subj = el("div", "c-subject");
  const isHead = c.hash === repo?.headHash;
  subj.appendChild(graphOn && graphRows[i] ? graphSvg(graphRows[i], isHead) : plainDot(isHead));
  const text = el("span", "subject", c.subject);
  text.title = `${c.subject}\n\n${c.hash.slice(0, 10)} · ${c.author} · ${fmtFullDate(c.date)}`;
  subj.appendChild(text);
  const refs = refsByHash.get(c.hash);
  if (refs || (isHead && !repo?.headBranch)) subj.appendChild(refBadges(refs ?? [], c.hash));

  const author = el("div", "c-author", c.author);
  author.title = `${c.author} <${c.email}>`;
  // 两种格式都放上，列表宽窄变化时由 CSS 切换，不用重建行
  const date = el("div", "c-date");
  date.append(el("span", "d-long", fmtDate(c.date)), el("span", "d-short", fmtShortDate(c.date)));
  date.title = fmtFullDate(c.date);
  row.append(subj, author, date);
  return row;
}

function graphSvg(r: GraphRow, isHead: boolean): SVGSVGElement {
  const svg = svgEl("svg", { class: "graph", width: r.width * LANE_W, height: ROW_H });
  const X = (lane: number): number => lane * LANE_W + LANE_W / 2;
  for (const s of r.segs) {
    const x1 = X(s.x1);
    const x2 = X(s.x2);
    const y1 = s.y1 * ROW_H;
    const y2 = s.y2 * ROW_H;
    const ym = (y1 + y2) / 2;
    const d = x1 === x2 ? `M${x1} ${y1}V${y2}` : `M${x1} ${y1}C${x1} ${ym} ${x2} ${ym} ${x2} ${y2}`;
    svg.appendChild(svgEl("path", { d, class: `g${s.c % PALETTE}` }));
  }
  svg.appendChild(
    svgEl("circle", {
      cx: X(r.col),
      cy: ROW_H / 2,
      r: isHead ? 4.5 : 3.5,
      class: `g${r.color % PALETTE}${isHead ? " head" : ""}`,
    }),
  );
  return svg;
}

function plainDot(isHead: boolean): SVGSVGElement {
  const svg = svgEl("svg", { class: "graph", width: LANE_W, height: ROW_H });
  svg.appendChild(svgEl("circle", { cx: LANE_W / 2, cy: ROW_H / 2, r: 3, class: `plain${isHead ? " head" : ""}` }));
  return svg;
}

interface Label {
  text: string;
  kind: "current" | "detached" | "head" | "remote" | "tag";
  title: string;
}

/** 同一个提交上的本地分支和同名远程分支合成一个标签，和 IDEA 一样显示成「origin & main」。 */
function refLabels(refs: Ref[], hash: string): Label[] {
  const out: Label[] = [];
  if (repo && !repo.headBranch && repo.headHash === hash) out.push({ text: "HEAD", kind: "detached", title: "HEAD（游离）" });
  const remotes = refs.filter((r) => r.type === "remote");
  const used = new Set<string>();
  for (const h of refs.filter((r) => r.type === "head")) {
    const tracked = remotes.filter((r) => r.name.slice(r.name.indexOf("/") + 1) === h.name);
    tracked.forEach((r) => used.add(r.name));
    const prefixes = tracked.map((r) => r.name.slice(0, r.name.indexOf("/")));
    const current = repo?.headBranch === h.name;
    out.push({
      text: prefixes.length ? `${prefixes.join(" & ")} & ${h.name}` : h.name,
      kind: current ? "current" : "head",
      title: [h.name + (current ? "（当前分支）" : ""), ...tracked.map((r) => r.name)].join("\n"),
    });
  }
  for (const r of remotes) if (!used.has(r.name)) out.push({ text: r.name, kind: "remote", title: r.name });
  for (const t of refs.filter((r) => r.type === "tag")) out.push({ text: t.name, kind: "tag", title: `标签 ${t.name}` });
  const order = { detached: 0, current: 1, head: 2, remote: 3, tag: 4 };
  return out.sort((a, b) => order[a.kind] - order[b.kind]);
}

function refBadges(refs: Ref[], hash: string, max = 3): HTMLElement {
  const wrap = el("span", "refs");
  const labels = refLabels(refs, hash);
  for (const l of labels.slice(0, max)) {
    const b = el("span", `ref ref-${l.kind}`, l.text);
    b.title = l.title;
    wrap.appendChild(b);
  }
  if (labels.length > max) {
    const more = el("span", "ref ref-more", `+${labels.length - max}`);
    more.title = labels
      .slice(max)
      .map((l) => l.text)
      .join("\n");
    wrap.appendChild(more);
  }
  return wrap;
}

function selectIndex(i: number, reveal: "none" | "nearest" | "center"): void {
  if (i < 0 || i >= commits.length) return;
  selected = i;
  for (const [j, e] of rowEls) e.classList.toggle("selected", j === i);
  if (reveal !== "none") revealRow(i, reveal);
  if (!details || details.hash !== commits[i].hash) {
    parentIndex = 0;
    requestDetails();
  }
}

function revealRow(i: number, mode: "nearest" | "center"): void {
  const top = i * ROW_H;
  const h = scroll.clientHeight;
  if (mode === "center") scroll.scrollTop = Math.max(0, top - h / 2 + ROW_H / 2);
  else if (top < scroll.scrollTop) scroll.scrollTop = top;
  else if (top + ROW_H > scroll.scrollTop + h) scroll.scrollTop = top + ROW_H - h;
  renderRows();
}

scroll.addEventListener("scroll", () => {
  renderRows();
  maybeLoadMore();
});
new ResizeObserver(() => {
  renderRows();
  maybeLoadMore();
}).observe(scroll);

spacer.addEventListener("mousedown", (e) => {
  const row = (e.target as HTMLElement).closest<HTMLElement>(".row");
  if (!row) return;
  selectIndex(Number(row.dataset.i), "none");
});

scroll.addEventListener("keydown", (e) => {
  if (!commits.length) return;
  const page = Math.max(1, Math.floor(scroll.clientHeight / ROW_H) - 1);
  let next = selected;
  switch (e.key) {
    case "ArrowDown":
      next = selected + 1;
      break;
    case "ArrowUp":
      next = selected - 1;
      break;
    case "PageDown":
      next = selected + page;
      break;
    case "PageUp":
      next = selected - page;
      break;
    case "Home":
      next = 0;
      break;
    case "End":
      next = commits.length - 1;
      break;
    default:
      return;
  }
  e.preventDefault();
  selectIndex(Math.min(commits.length - 1, Math.max(0, next)), "nearest");
});

// ================================================================ 提交详情

function requestDetails(): void {
  clearTimeout(detailsTimer);
  detailsLoading = true;
  // 键盘连按上下时别每一行都跑一次 git
  detailsTimer = setTimeout(() => {
    detailsTimer = undefined;
    const c = commits[selected];
    if (!c) {
      detailsLoading = false;
      return;
    }
    expectDetailsReq = ++reqCounter;
    send({ type: "loadDetails", reqId: expectDetailsReq, hash: c.hash, parentIndex });
  }, 60);
}

function onDetails(m: Extract<ToWebview, { type: "details" }>): void {
  if (m.reqId !== expectDetailsReq) return;
  detailsLoading = false;
  detailsError = m.error ?? "";
  setDetails(m.details ?? null);
}

function setDetails(d: CommitDetails | null): void {
  if (!d || d.hash !== details?.hash) selectedFile = null;
  details = d;
  renderDetails();
}

function renderDetails(): void {
  filesHeader.textContent = "";
  filesEl.textContent = "";
  infoEl.textContent = "";
  const d = details;
  if (!d) {
    filesEl.appendChild(el("div", "placeholder", detailsError ? `读取提交失败：${detailsError}` : "选中一个提交查看变更"));
    return;
  }

  filesHeader.appendChild(el("span", "files-count", `${d.files.length} 个文件`));
  if (d.parents.length > 1) {
    const sel = el("select", "compare");
    d.parents.forEach((p, i) => {
      const o = el("option", undefined, `对比父提交 ${i + 1}（${p.slice(0, 8)}）`);
      o.value = String(i);
      sel.appendChild(o);
    });
    sel.value = String(Math.max(0, d.parents.indexOf(d.comparedTo ?? "")));
    sel.addEventListener("change", () => {
      parentIndex = Number(sel.value);
      requestDetails();
    });
    filesHeader.appendChild(sel);
  }
  renderFileTree(d);
  renderInfo(d);
}

interface DirNode {
  name: string;
  path: string;
  dirs: Map<string, DirNode>;
  files: FileChange[];
}

function buildTree(files: FileChange[]): DirNode {
  const root: DirNode = { name: "", path: "", dirs: new Map(), files: [] };
  for (const f of files) {
    const parts = f.path.split("/");
    let node = root;
    for (let i = 0; i < parts.length - 1; i++) {
      let child = node.dirs.get(parts[i]);
      if (!child) {
        child = { name: parts[i], path: parts.slice(0, i + 1).join("/"), dirs: new Map(), files: [] };
        node.dirs.set(parts[i], child);
      }
      node = child;
    }
    node.files.push(f);
  }
  return root;
}

const fileName = (p: string): string => p.slice(p.lastIndexOf("/") + 1);
const STATUS_TEXT: Record<string, string> = {
  A: "新增",
  M: "修改",
  D: "删除",
  R: "重命名",
  C: "复制",
  T: "类型变更",
  U: "未合并",
  X: "未知",
};

function renderFileTree(d: CommitDetails): void {
  if (!d.files.length) {
    filesEl.appendChild(el("div", "placeholder", "这个提交没有改动文件"));
    return;
  }
  const walk = (node: DirNode, depth: number): void => {
    const dirs = [...node.dirs.values()].sort((a, b) => a.name.localeCompare(b.name));
    for (let dir of dirs) {
      // 只有一个子目录且没有文件的目录链压成一行：src/webview
      let name = dir.name;
      while (dir.files.length === 0 && dir.dirs.size === 1) {
        dir = [...dir.dirs.values()][0];
        name += "/" + dir.name;
      }
      const collapsed = collapsedDirs.has(dir.path);
      const row = el("div", "file-row dir");
      row.style.paddingLeft = `${6 + depth * 14}px`;
      row.dataset.dir = dir.path;
      row.append(el("span", "twisty", collapsed ? "▸" : "▾"), el("span", "dirname", name));
      row.appendChild(el("span", "count", String(countFiles(dir))));
      filesEl.appendChild(row);
      if (!collapsed) walk(dir, depth + 1);
    }
    const files = [...node.files].sort((a, b) => fileName(a.path).localeCompare(fileName(b.path)));
    for (const f of files) {
      const row = el("div", `file-row file s-${f.status}`);
      row.style.paddingLeft = `${6 + depth * 14}px`;
      row.dataset.path = f.path;
      row.title = `${STATUS_TEXT[f.status] ?? f.status}：${f.oldPath ? `${f.oldPath} → ` : ""}${f.path}\n双击查看差异`;
      row.append(el("span", "twisty"), el("span", "status", f.status), el("span", "fname", fileName(f.path)));
      if (f.oldPath) row.appendChild(el("span", "dim", `← ${f.oldPath}`));
      if (f.status !== "D") {
        const open = el("button", "open-file", "打开");
        open.title = "打开工作区中的这个文件";
        open.dataset.open = f.path;
        row.appendChild(open);
      }
      if (f.path === selectedFile) row.classList.add("selected");
      filesEl.appendChild(row);
    }
  };
  walk(buildTree(d.files), 0);
}

function countFiles(n: DirNode): number {
  let c = n.files.length;
  for (const d of n.dirs.values()) c += countFiles(d);
  return c;
}

function selectFile(p: string | null): void {
  selectedFile = p;
  for (const r of filesEl.querySelectorAll<HTMLElement>(".file-row.file")) {
    const on = r.dataset.path === p;
    r.classList.toggle("selected", on);
    if (on) r.scrollIntoView({ block: "nearest" });
  }
}

function openDiff(p: string): void {
  const d = details;
  const change = d?.files.find((f) => f.path === p);
  if (!d || !change) return;
  send({ type: "openDiff", hash: d.hash, parent: d.comparedTo, change });
}

filesEl.addEventListener("click", (e) => {
  const t = e.target as HTMLElement;
  const openBtn = t.closest<HTMLElement>("[data-open]");
  if (openBtn) {
    send({ type: "openWorkingFile", path: openBtn.dataset.open! });
    return;
  }
  const row = t.closest<HTMLElement>(".file-row");
  if (!row) return;
  if (row.dataset.dir !== undefined) {
    const p = row.dataset.dir;
    if (collapsedDirs.has(p)) collapsedDirs.delete(p);
    else collapsedDirs.add(p);
    renderDetails();
  } else {
    selectFile(row.dataset.path ?? null);
  }
});
filesEl.addEventListener("dblclick", (e) => {
  const row = (e.target as HTMLElement).closest<HTMLElement>(".file-row.file");
  if (row && !(e.target as HTMLElement).closest("[data-open]")) openDiff(row.dataset.path!);
});
filesEl.addEventListener("keydown", (e) => {
  const rows = [...filesEl.querySelectorAll<HTMLElement>(".file-row.file")];
  if (!rows.length) return;
  const cur = rows.findIndex((r) => r.dataset.path === selectedFile);
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    const next = e.key === "ArrowDown" ? Math.min(rows.length - 1, cur + 1) : Math.max(0, cur - 1);
    selectFile(rows[next].dataset.path ?? null);
  } else if (e.key === "Enter" && selectedFile) {
    e.preventDefault();
    openDiff(selectedFile);
  }
});

function renderInfo(d: CommitDetails): void {
  const nl = d.message.indexOf("\n");
  const subject = nl === -1 ? d.message : d.message.slice(0, nl);
  const body = nl === -1 ? "" : d.message.slice(nl + 1).replace(/^\n+/, "");
  infoEl.appendChild(el("div", "msg-subject", subject));
  if (body) infoEl.appendChild(el("pre", "msg-body", body));

  const meta = el("div", "meta");
  const line = (label: string, ...nodes: (Node | string)[]): void => {
    const r = el("div", "meta-row");
    r.append(el("span", "meta-label", label), ...nodes);
    meta.appendChild(r);
  };
  const hash = el("a", "hash", d.hash);
  hash.title = "点击复制";
  hash.addEventListener("click", () => send({ type: "copy", text: d.hash }));
  line("提交", hash);
  line("作者", `${d.author} <${d.authorEmail}>，${fmtFullDate(d.authorDate)}`);
  if (d.committer !== d.author || d.committerEmail !== d.authorEmail || d.committerDate !== d.authorDate) {
    line("提交者", `${d.committer} <${d.committerEmail}>，${fmtFullDate(d.committerDate)}`);
  }
  if (d.parents.length) {
    const links = d.parents.map((p) => {
      const a = el("a", "hash", p.slice(0, 8));
      a.title = `跳到父提交 ${p}`;
      a.addEventListener("click", () => jumpTo(p));
      return a;
    });
    const nodes: (Node | string)[] = [];
    links.forEach((a, i) => nodes.push(...(i ? [" ", a] : [a])));
    line(d.parents.length > 1 ? "父提交（合并）" : "父提交", ...nodes);
  }
  const refs = refsByHash.get(d.hash);
  if (refs?.length) line("引用", refBadges(refs, d.hash, 50));
  infoEl.appendChild(meta);
}

/** 跳到某个提交：已加载就直接选中，否则用哈希搜索把它找出来。 */
function jumpTo(hash: string): void {
  const i = commits.findIndex((c) => c.hash === hash);
  if (i >= 0) {
    selectIndex(i, "center");
    scroll.focus();
  } else {
    applyQuery({ ...defaultQuery(), branch: BRANCH_ALL, search: hash });
  }
}

// ================================================================ 分隔条

function drag(handle: HTMLElement, onMove: (dx: number, dy: number) => void, cursor: () => string): void {
  handle.addEventListener("mousedown", (e) => {
    e.preventDefault();
    const sx = e.clientX;
    const sy = e.clientY;
    document.body.style.cursor = cursor();
    handle.classList.add("active");
    const move = (ev: MouseEvent): void => onMove(ev.clientX - sx, ev.clientY - sy);
    const up = (): void => {
      document.removeEventListener("mousemove", move);
      document.removeEventListener("mouseup", up);
      document.body.style.cursor = "";
      handle.classList.remove("active");
      savePersist();
    };
    document.addEventListener("mousemove", move);
    document.addEventListener("mouseup", up);
  });
}

{
  // 分支树和列表之间的分隔条
  let startBW = 0;
  bSplit.addEventListener("mousedown", () => (startBW = persist.branchesWidth));
  drag(
    bSplit,
    (dx) => {
      persist.branchesWidth = Math.round(Math.min(520, Math.max(140, startBW + dx)));
      applyLayout();
    },
    () => "col-resize",
  );

  // 列表和详情之间的分隔条：左右排布时调宽度，上下排布时调高度比例
  let startW = 0;
  let startDetailsRatio = 0;
  vSplit.addEventListener("mousedown", () => {
    startW = detailsPane.getBoundingClientRect().width;
    startDetailsRatio = persist.detailsRatio;
  });
  drag(
    vSplit,
    (dx, dy) => {
      if (narrow) {
        const h = main.clientHeight;
        if (h <= 0) return;
        persist.detailsRatio = Math.min(0.8, Math.max(0.15, startDetailsRatio - dy / h));
      } else {
        const max = Math.max(200, main.clientWidth - 280);
        persist.detailsWidth = Math.round(Math.min(max, Math.max(200, startW - dx)));
      }
      applyLayout();
    },
    () => (narrow ? "row-resize" : "col-resize"),
  );
  let startRatio = 0;
  hSplit.addEventListener("mousedown", () => (startRatio = persist.infoRatio));
  drag(
    hSplit,
    (_dx, dy) => {
      const h = detailsPane.clientHeight - filesHeader.offsetHeight;
      if (h <= 0) return;
      persist.infoRatio = Math.min(0.85, Math.max(0.15, startRatio - dy / h));
      applyLayout();
    },
    () => "row-resize",
  );
}

// ================================================================ 消息

window.addEventListener("message", (ev: MessageEvent<ToWebview>) => {
  const m = ev.data;
  switch (m.type) {
    case "repoState": {
      repo = m.state;
      repoMissing = m.state === null;
      if (m.reason === "switched") query = defaultQuery();
      fillRepoAndBranches();
      syncToolbar();
      if (repo) scheduleReload(m.reason === "changed");
      else reload(false);
      break;
    }
    case "setFilter":
      query = { ...defaultQuery(), ...m.query };
      syncToolbar();
      scheduleReload(false);
      break;
    case "logPage":
      onLogPage(m);
      break;
    case "details":
      onDetails(m);
      break;
    case "test":
      void runTest(m.action, m.arg);
      break;
  }
});

// ================================================================ e2e 测试钩子

function idle(timeoutMs = 8000): Promise<void> {
  const t0 = Date.now();
  return new Promise((resolve) => {
    const tick = (): void => {
      const busy = loading || detailsLoading || detailsTimer !== undefined || reloadTimer !== undefined;
      if (!busy || Date.now() - t0 > timeoutMs) resolve();
      else setTimeout(tick, 20);
    };
    tick();
  });
}

async function runTest(action: string, arg: unknown): Promise<void> {
  await idle();
  switch (action) {
    case "select":
      selectIndex(arg as number, "center");
      break;
    case "setQuery":
      applyQuery({ ...query, ...(arg as Partial<LogQuery>) });
      break;
    case "openFile":
      selectFile(arg as string);
      openDiff(arg as string);
      break;
    case "toggleDir": {
      const p = arg as string;
      if (collapsedDirs.has(p)) collapsedDirs.delete(p);
      else collapsedDirs.add(p);
      renderDetails();
      break;
    }
    case "loadAll":
      while (hasMore) {
        loadMore();
        await idle();
      }
      break;
    case "scrollTo":
      scroll.scrollTop = (arg as number) * ROW_H;
      renderRows();
      maybeLoadMore();
      break;
    case "selectRepo":
      send({ type: "selectRepo", root: arg as string });
      break;
    case "toggleFilters":
      filtersBtn.click();
      break;
    case "clickBranch": {
      const row = [...branchTree.querySelectorAll<HTMLElement>(".b-row")].find((r) => (r.dataset.value ?? r.dataset.key) === arg);
      row?.click();
      break;
    }
    case "searchBranch":
      branchSearch.value = arg as string;
      renderBranches();
      break;
  }
  await new Promise((r) => setTimeout(r, 30));
  await idle();
  send({ type: "testReport", report: report() });
}

function report(): unknown {
  const rows = [...rowEls.entries()].sort((a, b) => a[0] - b[0]);
  const shown = (e: Element | null): boolean => !!e && (e as HTMLElement).getClientRects().length > 0;
  const listBox = listPane.getBoundingClientRect();
  const detailsBox = detailsPane.getBoundingClientRect();
  const firstRow = rows[0]?.[1];
  return {
    branches: {
      visible: shown(branchesPane),
      rows: [...branchTree.querySelectorAll<HTMLElement>(".b-row")].map((r) => r.innerText.replace(/\s+/g, " ").trim()),
      selected: branchTree.querySelector<HTMLElement>(".b-row.selected")?.innerText.replace(/\s+/g, " ").trim() ?? null,
      current: branchTree.querySelector<HTMLElement>(".b-row.current")?.innerText.replace(/\s+/g, " ").trim() ?? null,
    },
    layout: {
      width: app.clientWidth,
      narrow,
      compact: listPane.classList.contains("compact"),
      tiny: listPane.classList.contains("tiny"),
      // 详情区在列表下面 / 右边
      detailsBelow: detailsBox.top >= listBox.bottom - 1 && detailsBox.height > 0,
      detailsRight: detailsBox.left >= listBox.right - 1 && detailsBox.width > 0,
      authorColumn: shown(listHeader.querySelector(".c-author")),
      dateText: firstRow ? ((firstRow.querySelector(".c-date") as HTMLElement | null)?.innerText ?? "") : "",
      filtersToggle: shown(filtersBtn),
      authorField: shown(authorField),
      pathField: shown(pathField),
      toolbarHeight: toolbar.offsetHeight,
      // 第一行（搜索框所在行）放下了哪些控件
      firstLine: [searchInput, branchSel, filtersBtn, authorInput, sinceSel, pathInput]
        .filter((e) => shown(e) && Math.abs(e.getBoundingClientRect().top - searchInput.getBoundingClientRect().top) < 4)
        .map((e) => e.className),
    },
    root: repo?.root ?? null,
    query,
    commitCount: commits.length,
    hasMore,
    graph: graphOn,
    error: loadError,
    status: statusEl.textContent,
    selectedHash: commits[selected]?.hash ?? null,
    commits: commits.map((c) => ({ hash: c.hash, subject: c.subject, parents: c.parents })),
    graphRows: graphRows.map((r) => ({ col: r.col, width: r.width, segs: r.segs.length })),
    domRows: rows.map(([i, e]) => ({
      i,
      subject: e.querySelector(".subject")?.textContent ?? "",
      refs: [...e.querySelectorAll(".ref")].map((b) => b.textContent ?? ""),
      paths: e.querySelectorAll("svg.graph path").length,
      selected: e.classList.contains("selected"),
      top: e.style.top,
    })),
    details: details && {
      hash: details.hash,
      comparedTo: details.comparedTo,
      files: details.files.map((f) => `${f.status} ${f.oldPath ? f.oldPath + " -> " : ""}${f.path}`),
      message: details.message,
      domFileRows: [...filesEl.querySelectorAll(".file-row")].map((e) => (e as HTMLElement).innerText.replace(/\s+/g, " ").trim()),
      hasCompareSelect: !!filesHeader.querySelector("select"),
      infoText: infoEl.innerText,
    },
    toolbar: {
      branch: branchSel.value,
      branchOptions: [...branchSel.options].map((o) => o.textContent),
      author: authorInput.value,
      path: pathInput.value,
      follow: followChk.checked,
      followVisible: !followWrap.hidden,
      search: searchInput.value,
      repoSelectVisible: !repoSel.hidden,
      clearVisible: !clearBtn.hidden,
    },
  };
}

send({ type: "ready" });
