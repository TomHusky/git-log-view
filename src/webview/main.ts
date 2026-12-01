// Git Log 视图的 webview 端。布局参考 IDEA 的 Git → Log：
//   顶部过滤栏 | 左：提交列表（分支图 + 提交信息 + 引用标签、作者、日期） | 右：变更文件树 + 提交信息
// 放在窄的侧栏里时（默认在左侧活动栏）改成上下排布：列表在上、详情在下，作者 / 日期 / 路径过滤收进「筛选」；
// 拖到底部面板或把侧栏拉宽后自动回到左右排布。
// 列表是虚拟滚动的（只渲染可见行），滚到底自动加载下一页。

import { GraphBuilder, type GraphRow } from "../shared/graph";
import { el, icon, svgEl } from "./dom";
import { treeFileIconEl } from "./fileIcons";
import { clickMenuItem, Dropdown, menuState, PopupMenu, type MenuItem } from "./menu";
import {
  BRANCH_ALL,
  BRANCH_HEAD,
  type Commit,
  type CommitDetails,
  type BranchAction,
  type FileChange,
  type LogQuery,
  type RangeChange,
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

/** 提交列表的行高、泳道宽（量自 IDEA 的 Git Log：行距 26px） */
const ROW_H = 26;
const LANE_W = 14;
const OVERSCAN = 10;
const PALETTE = 8;
/** 视图比这窄（侧栏）：详情放到列表下面 */
const NARROW_W = 640;
/** 列表比这窄：不显示作者列，日期用短格式 */
const COMPACT_W = 560;
/** 再窄：日期也不显示（悬停提交标题能看到）。默认侧栏约 300px，那时日期还要显示 */
const TINY_W = 240;

// ================================================================ 小工具

/** 树的展开箭头；open 为 null 表示没有子项（只占位） */
function twisty(open: boolean | null): HTMLElement {
  const t = el("span", `twisty${open ? " open" : ""}`);
  if (open !== null) t.appendChild(icon("chevron"));
  return t;
}

const pad = (n: number): string => String(n).padStart(2, "0");

function fmtDate(sec: number): string {
  const d = new Date(sec * 1000);
  const now = new Date();
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (d.getTime() >= today) return `Today ${hm}`;
  if (d.getTime() >= today - 86400000) return `Yesterday ${hm}`;
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${hm}`;
}

/** 窄列表用：今天只显示时间，昨天、今年省掉年份 */
function fmtShortDate(sec: number): string {
  const d = new Date(sec * 1000);
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (d.getTime() >= today) return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (d.getTime() >= today - 86400000) return "Yesterday";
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
/** 光标所在的行（键盘移动的起点、详情显示的主提交） */
let selected = -1;
/** Shift 选一段时的起点 */
let anchor = -1;
/** 选中的全部行（IDEA 一样可以 Shift 连选、Cmd/Ctrl 点选），一定包含 selected */
const picked = new Set<number>();
/** 选了多个提交时右侧显示的合并结果 */
let multi: { commits: Commit[]; files: RangeChange[] } | null = null;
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
/** 当前可见范围里最宽的分支图有几条道 */
let graphCols = 1;

// ================================================================ DOM

const app = document.getElementById("app")!;

const toolbar = el("div", "toolbar");
const searchInput = el("input", "search");
searchInput.type = "text";
searchInput.placeholder = "Text or hash";
searchInput.title = "Filter by commit message (case-insensitive); a hash prefix jumps to that commit";

const branchDd = new Dropdown({ name: "branch", title: "Branch", searchable: true });
const authorInput = el("input", "author");
authorInput.type = "text";
authorInput.placeholder = "User";
authorInput.autocomplete = "off";
const sinceDd = new Dropdown({ name: "since", title: "Date" });
sinceDd.setItems([
  { value: "", label: "Any Time", buttonLabel: "Date" },
  { value: "1.day.ago", label: "Last 24 Hours" },
  { value: "7.days.ago", label: "Last 7 Days" },
  { value: "30.days.ago", label: "Last 30 Days" },
  { value: "1.year.ago", label: "Last Year" },
]);
const pathInput = el("input", "path");
pathInput.type = "text";
pathInput.placeholder = "Paths";
pathInput.title = "Only commits that touch this file or directory (relative to the repository root)";
const followWrap = el("label", "follow");
const followChk = el("input");
followChk.type = "checkbox";
followWrap.append(followChk, document.createTextNode("Follow renames"));
followWrap.title = "Include commits from before the file was renamed (git log --follow)";
const clearBtn = el("button", "clear", "Clear Filters");
const repoDd = new Dropdown({ name: "repo", title: "Repository", icon: icon("repo") });
// 只在上下排布（窄）时出现：展开 / 收起作者、日期、路径过滤
const filtersBtn = el("button", "filters-toggle");
filtersBtn.title = "More filters: user, date, paths";
// 只在左右排布时出现：显示 / 隐藏左边的分支树
const branchesBtn = el("button", "icon-btn branches-toggle");
branchesBtn.appendChild(icon("sidebar"));
branchesBtn.title = "Show / hide the branches pane";
const searchBox = el("span", "search-box");
searchBox.append(icon("search"), searchInput);

/** 只清掉这一项过滤的小 × 按钮（这一项设了值时才显示，CSS 控制） */
function clearOne(name: string, onClear: () => void): HTMLButtonElement {
  const b = el("button", "clear-one");
  b.type = "button";
  b.title = "Clear";
  b.dataset.for = name;
  b.appendChild(icon("close"));
  b.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    onClear();
  });
  return b;
}

function labeled(label: string, control: HTMLElement, cls: string, clear?: HTMLButtonElement): HTMLElement {
  // 下拉按钮不能放在 <label> 里（点标签文字会再触发一次按钮点击）
  const w = el(control instanceof HTMLButtonElement ? "div" : "label", `field ${cls}`);
  w.append(el("span", "field-label", label), control);
  if (clear) w.appendChild(clear);
  return w;
}

// 窄布局下 secondary 的过滤项默认收起，已经设了值的（active）始终显示
const authorField = labeled("User", authorInput, "f-author secondary", clearOne("author", () => applyQuery({ ...query, author: "" })));
const sinceField = labeled("Date", sinceDd.el, "f-since secondary", clearOne("since", () => applyQuery({ ...query, since: "" })));
const pathField = labeled("Paths", pathInput, "f-path secondary", clearOne("path", () => applyQuery({ ...query, path: "", follow: false })));
searchBox.appendChild(clearOne("search", () => applyQuery({ ...query, search: "" })));

const branchField = (): HTMLElement => branchDd.el.parentElement!;
// 仓库放最左边（IDEA 的项目切换也在最左）；只有一个仓库时隐藏
toolbar.append(
  repoDd.el,
  branchesBtn,
  searchBox,
  labeled("Branch:", branchDd.el, "f-branch", clearOne("branch", () => applyQuery({ ...query, branch: BRANCH_ALL }))),
  filtersBtn,
  authorField,
  sinceField,
  pathField,
  followWrap,
  clearBtn,
  el("span", "spacer"),
);

const main = el("div", "main");
const listPane = el("div", "list-pane");
const scroll = el("div", "list-scroll");
scroll.tabIndex = 0;
const spacer = el("div", "list-spacer");
scroll.appendChild(spacer);
const statusEl = el("div", "list-status");
// 和 IDEA 一样不要列标题；作者、日期一看就知道
listPane.append(scroll, statusEl);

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
branchSearch.placeholder = "Branch or tag";
const branchTree = el("div", "branch-tree");
branchTree.tabIndex = 0;
const branchSearchBox = el("span", "search-box branch-search-box");
branchSearchBox.append(icon("search"), branchSearch);
branchesPane.append(branchSearchBox, branchTree);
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
  filtersBtn.textContent = persist.filtersOpen ? "Filters ▴" : "Filters ▾";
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
    { key: "all", label: "All Branches", kind: "all", value: BRANCH_ALL },
    { key: "head", label: "HEAD (Current Branch)", kind: "head", value: BRANCH_HEAD },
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
    ["head", "local", "Local"],
    ["remote", "remote", "Remote"],
    ["tag", "tags", "Tags"],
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
      row.style.paddingLeft = `${4 + depth * 16}px`;
      row.dataset.key = n.key;
      if (n.value) row.dataset.value = n.value;
      if (n.children) row.setAttribute("aria-expanded", String(open));
      if (n.ref) row.classList.add(`t-${n.ref.type}`);
      row.append(twisty(n.children ? open : null), branchIcon(n), el("span", "b-name", n.label));
      if (n.kind === "head") row.appendChild(el("span", "b-dim", repo?.headBranch ?? "detached"));
      if (n.kind === "group") row.appendChild(el("span", "b-dim", String(countRefs(n))));
      const t = n.ref?.track;
      let tip = n.ref ? n.ref.name : n.label;
      if (t) {
        tip += `\nUpstream: ${t.upstream}`;
        if (t.gone) {
          row.appendChild(el("span", "b-gone", "upstream gone"));
          tip += " (gone)";
        }
        if (t.behind) {
          const b = el("span", "b-in", `↙${t.behind}`);
          row.appendChild(b);
          tip += `\n${t.behind} incoming commit${t.behind === 1 ? "" : "s"}`;
        }
        if (t.ahead) {
          row.appendChild(el("span", "b-out", `↗${t.ahead}`));
          tip += `\n${t.ahead} outgoing commit${t.ahead === 1 ? "" : "s"}`;
        }
      }
      if (n.ref?.isDefault) tip += "\nDefault branch of the remote";
      if (n.ref?.type === "head" && n.ref.name === repo?.headBranch) {
        row.classList.add("current");
        tip += "\nCurrent branch";
      }
      row.title = tip;
      if (n.value !== undefined && n.value === query.branch) row.classList.add("selected");
      branchTree.appendChild(row);
      if (n.children && open) walk(n.children, depth + 1);
    }
  };
  walk(branchNodes, 0);
  if (!branchTree.childElementCount) branchTree.appendChild(el("div", "placeholder", filter ? "No matching branches" : "No branches"));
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
/** 在鼠标位置弹菜单：用一个 1×1 的隐形锚点 */
function menuAt(x: number, y: number, items: MenuItem[], onPick: (v: string) => void): void {
  const anchor = el("div", "menu-anchor");
  anchor.style.cssText = `position:fixed;left:${x}px;top:${y - 4}px;width:1px;height:1px`;
  document.body.appendChild(anchor);
  new PopupMenu({ anchor, items, minWidth: 200, onPick, onClose: () => anchor.remove() }).open();
}

/** 分支树右键菜单的内容（和 IDEA 的分支菜单一样，按分支类型、是不是当前分支给出不同的操作） */
function branchMenuItems(row: HTMLElement): MenuItem[] {
  const key = row.dataset.key ?? "";
  const fetch: MenuItem = { value: "fetch", label: "Fetch All Remotes" };
  if (row.dataset.value === undefined) return key === "remote" || key.startsWith("remote/") ? [fetch] : [];
  const ref = repo?.refs.find((r) => r.full === row.dataset.value);
  if (!ref) return [];
  const cur = repo?.headBranch ?? null;
  const items: MenuItem[] = [];
  const merge = (): void => {
    if (cur && !(ref.type === "head" && ref.name === cur)) items.push({ value: "merge", label: `Merge into Current (${cur})`, separator: true });
  };
  if (ref.type === "head") {
    const isCur = ref.name === cur;
    if (!isCur) items.push({ value: "checkout", label: "Checkout" });
    items.push({ value: "newBranch", label: `New Branch from '${ref.name}'…` });
    merge();
    if (ref.track && !ref.track.gone) items.push({ value: "update", label: `Update (pull from ${ref.track.upstream})`, separator: true });
    items.push({ value: "push", label: "Push…", separator: !(ref.track && !ref.track.gone) });
    items.push({ value: "rename", label: "Rename…", separator: true });
    if (!isCur) items.push({ value: "delete", label: "Delete…" });
    items.push({ value: "copy", label: "Copy Branch Name", separator: true });
  } else if (ref.type === "remote") {
    items.push({ value: "checkout", label: `Checkout (as local ${ref.name.slice(ref.name.indexOf("/") + 1)})` });
    items.push({ value: "newBranch", label: `New Branch from '${ref.name}'…` });
    merge();
    items.push({ value: "delete", label: "Delete Remote Branch…", separator: true });
    items.push({ value: "copy", label: "Copy Branch Name", separator: true });
    items.push(fetch);
  } else {
    items.push({ value: "checkout", label: "Checkout (detached HEAD)" });
    items.push({ value: "newBranch", label: `New Branch from '${ref.name}'…` });
    merge();
    items.push({ value: "delete", label: "Delete Tag…", separator: true });
    items.push({ value: "copy", label: "Copy Tag Name", separator: true });
  }
  return items;
}

branchTree.addEventListener("contextmenu", (e) => {
  const row = (e.target as HTMLElement).closest<HTMLElement>(".b-row");
  if (!row) return;
  e.preventDefault();
  const items = branchMenuItems(row);
  if (!items.length) return;
  const full = row.dataset.value ?? "";
  menuAt(e.clientX, e.clientY, items, (action) => send({ type: "branchAction", action: action as BranchAction, ref: full }));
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
  sinceDd.value = query.since;
  pathInput.value = query.path;
  followChk.checked = query.follow;
  followWrap.hidden = !query.path;
  if (branchDd.has(query.branch)) branchDd.value = query.branch;
  clearBtn.hidden = sameQuery(query, defaultQuery());
  authorField.classList.toggle("active", !!query.author);
  sinceField.classList.toggle("active", !!query.since);
  pathField.classList.toggle("active", !!query.path);
  branchField().classList.toggle("active", query.branch !== BRANCH_ALL);
  searchBox.classList.toggle("active", !!query.search);
  for (const r of branchTree.querySelectorAll<HTMLElement>(".b-row")) r.classList.toggle("selected", r.dataset.value === query.branch);
}

function applyQuery(q: LogQuery): void {
  if (sameQuery(q, query)) return;
  query = q;
  syncToolbar();
  scheduleReload(false);
}

function fillRepoAndBranches(): void {
  const dirName = (root: string): string => root.split("/").slice(-2, -1)[0] ?? "";
  repoDd.setItems((repo?.repos ?? []).map((r) => ({ value: r.root, label: r.label, title: r.root, hint: dirName(r.root) })));
  repoDd.el.hidden = (repo?.repos.length ?? 0) <= 1;
  if (repo) repoDd.value = repo.root;

  const items: MenuItem[] = [
    { value: BRANCH_ALL, label: "All" },
    { value: BRANCH_HEAD, label: repo?.headBranch ? `Current (${repo.headBranch})` : "HEAD (detached)" },
  ];
  const groups: [Ref["type"], string][] = [
    ["head", "Local Branches"],
    ["remote", "Remote Branches"],
    ["tag", "Tags"],
  ];
  for (const [type, group] of groups) {
    for (const r of (repo?.refs ?? []).filter((x) => x.type === type)) {
      const t = r.track;
      const hint = t ? [t.ahead ? `↗${t.ahead}` : "", t.behind ? `↙${t.behind}` : ""].filter(Boolean).join(" ") : "";
      items.push({ value: r.full, label: r.name, group, hint: hint || undefined, title: r.name });
    }
  }
  branchDd.setItems(items);
  if (!branchDd.has(query.branch)) query = { ...query, branch: BRANCH_ALL };
  branchDd.value = query.branch;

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
  if (changed && authorMenu?.isOpen) authorMenu.update(authorItems());
}

// 作者联想：输入框下面弹出自绘的候选菜单（焦点留在输入框，↑ ↓ 回车选择）
let authorMenu: PopupMenu | null = null;

/** 作者框里填 me / 我 表示当前的 git 用户（user.name） */
function resolveAuthor(text: string): string {
  const t = text.trim();
  return /^(me|我)$/i.test(t) && repo?.userName ? repo.userName : t;
}

function authorItems(): MenuItem[] {
  const q = authorInput.value.trim().toLowerCase();
  const me = repo?.userName;
  const items: MenuItem[] = [];
  // 「我」固定放第一项（IDEA 的 User 过滤也有 me）
  if (me && (!q || "me".startsWith(q) || "我".startsWith(q) || me.toLowerCase().includes(q))) {
    items.push({ value: me, label: `me (${me})` });
  }
  for (const n of authors) {
    if (items.length >= 13) break;
    if (n !== me && (!q || n.toLowerCase().includes(q))) items.push({ value: n, label: n });
  }
  return items;
}

function showAuthorMenu(): void {
  const items = authorItems();
  if (!items.length) {
    authorMenu?.close();
    return;
  }
  if (authorMenu?.isOpen) {
    authorMenu.update(items);
    return;
  }
  authorMenu = new PopupMenu({
    anchor: authorInput,
    items,
    capture: false,
    minWidth: 180,
    emptyText: "No matching users",
    onPick: (v) => {
      authorInput.value = v;
      applyQuery({ ...query, author: v });
    },
  });
  authorMenu.open();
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
branchDd.onChange = (v) => applyQuery({ ...query, branch: v });
authorInput.addEventListener("change", () => applyQuery({ ...query, author: resolveAuthor(authorInput.value) }));
authorInput.addEventListener("focus", showAuthorMenu);
authorInput.addEventListener("input", showAuthorMenu);
authorInput.addEventListener("blur", () => authorMenu?.close());
authorInput.addEventListener("keydown", (e) => {
  if (authorMenu?.isOpen) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      authorMenu.move(e.key === "ArrowDown" ? 1 : -1);
      return;
    }
    if (e.key === "Enter" && authorMenu.pickActive()) {
      e.preventDefault();
      return;
    }
    if (e.key === "Escape") {
      authorMenu.close();
      return;
    }
  }
  if (e.key === "Enter") applyQuery({ ...query, author: resolveAuthor(authorInput.value) });
});
sinceDd.onChange = (v) => applyQuery({ ...query, since: v });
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
repoDd.onChange = (root) => send({ type: "selectRepo", root });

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
  anchor = -1;
  picked.clear();
  multi = null;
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
    loadError = m.error ?? "unknown error";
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
  if (repoMissing) text = "No git repository in this workspace";
  else if (!repo) text = "Looking for repositories…";
  else if (loadError) text = `git error: ${loadError}`;
  else if (loading && commits.length === 0) text = "Loading…";
  else if (commits.length === 0) text = repo.headHash || repo.refs.length ? "No commits match the filters" : "No commits yet";
  else {
    text = `${commits.length} commit${commits.length === 1 ? "" : "s"}`;
    if (picked.size > 1) text += `, ${picked.size} selected`;
    if (loading) text += ", loading…";
    else if (hasMore) text += ", scroll for more";
    if (!graphOn) text += " · graph hidden while filtering by user / text / date or following renames";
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
  // 看得见的这些行用同一个图宽，提交标题才能从同一列开始（和 IDEA 一样）
  let cols = 1;
  if (graphOn) for (let i = first; i <= last; i++) cols = Math.max(cols, graphRows[i]?.width ?? 1);
  if (cols !== graphCols) {
    graphCols = cols;
    for (const e of rowEls.values()) e.querySelector("svg.graph")?.setAttribute("width", String(graphCols * LANE_W));
  }
  for (let i = first; i <= last; i++) {
    let e = rowEls.get(i);
    if (!e) {
      e = buildRow(i);
      rowEls.set(i, e);
      spacer.appendChild(e);
    }
    e.classList.toggle("selected", picked.has(i));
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
  const svg = svgEl("svg", { class: "graph", width: graphCols * LANE_W, height: ROW_H });
  const X = (lane: number): number => lane * LANE_W + LANE_W / 2;
  for (const s of r.segs) {
    const x1 = X(s.x1);
    const x2 = X(s.x2);
    const y1 = s.y1 * ROW_H;
    const y2 = s.y2 * ROW_H;
    // 换道画成直线斜接（IDEA 的样子），比曲线利落
    const d = x1 === x2 ? `M${x1} ${y1}V${y2}` : `M${x1} ${y1}L${x2} ${y2}`;
    svg.appendChild(svgEl("path", { d, class: `g${s.c % PALETTE}` }));
  }
  const g = `g${r.color % PALETTE}`;
  // HEAD：实心点外加一圈
  if (isHead) svg.appendChild(svgEl("circle", { cx: X(r.col), cy: ROW_H / 2, r: 6.5, class: `${g} head-ring` }));
  svg.appendChild(svgEl("circle", { cx: X(r.col), cy: ROW_H / 2, r: 4.2, class: `${g} node` }));
  return svg;
}

function plainDot(isHead: boolean): SVGSVGElement {
  const svg = svgEl("svg", { class: "graph", width: LANE_W, height: ROW_H });
  if (isHead) svg.appendChild(svgEl("circle", { cx: LANE_W / 2, cy: ROW_H / 2, r: 6.5, class: "plain head-ring" }));
  svg.appendChild(svgEl("circle", { cx: LANE_W / 2, cy: ROW_H / 2, r: 4.2, class: "plain node" }));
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
  if (repo && !repo.headBranch && repo.headHash === hash) out.push({ text: "HEAD", kind: "detached", title: "HEAD (detached)" });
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
      title: [h.name + (current ? " (current branch)" : ""), ...tracked.map((r) => r.name)].join("\n"),
    });
  }
  for (const r of remotes) if (!used.has(r.name)) out.push({ text: r.name, kind: "remote", title: r.name });
  for (const t of refs.filter((r) => r.type === "tag")) out.push({ text: t.name, kind: "tag", title: `Tag ${t.name}` });
  const order = { detached: 0, current: 1, head: 2, remote: 3, tag: 4 };
  return out.sort((a, b) => order[a.kind] - order[b.kind]);
}

function refBadges(refs: Ref[], hash: string, max = 3): HTMLElement {
  const wrap = el("span", "refs");
  const labels = refLabels(refs, hash);
  for (const l of labels.slice(0, max)) {
    const b = el("span", `ref ref-${l.kind}`);
    b.append(icon("tag", "ref-icon"), el("span", "ref-text", l.text));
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

type SelectMode = "single" | "range" | "toggle";

function selectIndex(i: number, reveal: "none" | "nearest" | "center", mode: SelectMode = "single"): void {
  if (i < 0 || i >= commits.length) return;
  if (mode === "range" && anchor >= 0 && anchor < commits.length) {
    picked.clear();
    for (let k = Math.min(anchor, i); k <= Math.max(anchor, i); k++) picked.add(k);
  } else if (mode === "toggle") {
    if (picked.has(i)) {
      if (picked.size === 1) return; // 至少留一个
      picked.delete(i);
      // 光标挪到剩下的里面离它最近的一个
      i = [...picked].sort((a, b) => Math.abs(a - i) - Math.abs(b - i))[0];
    } else {
      picked.add(i);
    }
    anchor = i;
  } else {
    picked.clear();
    picked.add(i);
    anchor = i;
  }
  selected = i;
  for (const [j, e] of rowEls) e.classList.toggle("selected", picked.has(j));
  if (reveal !== "none") revealRow(i, reveal);
  updateStatus();
  if (picked.size > 1) {
    requestDetails();
  } else if (details && details.hash === commits[i].hash && !detailsError) {
    // 从多选回到单选：详情还是这个提交的，直接换回来
    if (multi) {
      multi = null;
      renderDetails();
    }
  } else {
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
  const mode: SelectMode = e.shiftKey ? "range" : e.metaKey || e.ctrlKey ? "toggle" : "single";
  selectIndex(Number(row.dataset.i), "none", mode);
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
  // Shift + 方向键 / PageUp / PageDown / Home / End：从起点连选到这里
  selectIndex(Math.min(commits.length - 1, Math.max(0, next)), "nearest", e.shiftKey ? "range" : "single");
});

// ================================================================ 提交详情

function requestDetails(): void {
  clearTimeout(detailsTimer);
  detailsLoading = true;
  // 键盘连按上下时别每一行都跑一次 git
  detailsTimer = setTimeout(() => {
    detailsTimer = undefined;
    if (picked.size > 1) {
      const list = [...picked]
        .sort((a, b) => a - b)
        .map((i) => commits[i])
        .filter(Boolean);
      if (list.length > MULTI_MAX) {
        detailsLoading = false;
        multi = null;
        details = null;
        detailsError = `Changes can be combined for at most ${MULTI_MAX} commits (${list.length} selected)`;
        renderDetails();
        return;
      }
      expectDetailsReq = ++reqCounter;
      send({ type: "loadMulti", reqId: expectDetailsReq, commits: list.map((c) => ({ hash: c.hash, parent: c.parents[0] ?? null })) });
      return;
    }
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
  multi = null;
  setDetails(m.details ?? null);
}

function onMulti(m: Extract<ToWebview, { type: "multi" }>): void {
  if (m.reqId !== expectDetailsReq) return;
  detailsLoading = false;
  detailsError = m.error ?? "";
  const list = [...picked]
    .sort((a, b) => a - b)
    .map((i) => commits[i])
    .filter(Boolean);
  multi = m.files ? { commits: list, files: m.files } : null;
  selectedFile = null;
  renderDetails();
}

function setDetails(d: CommitDetails | null): void {
  if (!d || d.hash !== details?.hash) selectedFile = null;
  details = d;
  renderDetails();
}

/** 一次最多合并查看多少个提交的改动 */
const MULTI_MAX = 500;

function renderDetails(): void {
  filesHeader.textContent = "";
  filesEl.textContent = "";
  infoEl.textContent = "";
  if (multi) {
    filesHeader.appendChild(el("span", "files-count", `${multi.commits.length} commits, ${multi.files.length} file${multi.files.length === 1 ? "" : "s"}`));
    renderFileTree(multi.files);
    renderMultiInfo(multi.commits);
    return;
  }
  const d = details;
  if (!d) {
    const text = detailsError
      ? picked.size > 1
        ? detailsError
        : `Failed to read commit: ${detailsError}`
      : picked.size > 1
        ? "Combining changes of the selected commits…"
        : "Select a commit to view changes";
    filesEl.appendChild(el("div", "placeholder", text));
    return;
  }

  filesHeader.appendChild(el("span", "files-count", `${d.files.length} file${d.files.length === 1 ? "" : "s"}`));
  if (d.parents.length > 1) {
    const dd = new Dropdown({ name: "compare", title: "Compare with parent" });
    dd.setItems(d.parents.map((p, i) => ({ value: String(i), label: `Compare with parent ${i + 1} (${p.slice(0, 8)})`, title: p })));
    dd.value = String(Math.max(0, d.parents.indexOf(d.comparedTo ?? "")));
    dd.onChange = (v) => {
      parentIndex = Number(v);
      requestDetails();
    };
    filesHeader.appendChild(dd.el);
  }
  renderFileTree(d.files);
  renderInfo(d);
}

/** 多选时右下角：所选提交的清单（新的在前，和列表顺序一致） */
function renderMultiInfo(list: Commit[]): void {
  infoEl.appendChild(el("div", "msg-subject", `${list.length} commits selected`));
  infoEl.appendChild(
    el("div", "multi-hint", "The file list combines the changes of these commits: a file changed several times appears once, and double-clicking shows the diff from before its first change to after its last."),
  );
  const box = el("div", "multi-list");
  for (const c of list.slice(0, 300)) {
    const r = el("div", `multi-row${c.parents.length > 1 ? " merge" : ""}`);
    const h = el("a", "hash", c.hash.slice(0, 8));
    h.title = "Click to copy the full hash";
    h.addEventListener("click", () => send({ type: "copy", text: c.hash }));
    const subj = el("span", "multi-subject", c.subject);
    subj.title = c.subject;
    r.append(h, subj, el("span", "multi-author", c.author), el("span", "multi-date", fmtShortDate(c.date)));
    box.appendChild(r);
  }
  if (list.length > 300) box.appendChild(el("div", "placeholder", `…and ${list.length - 300} more`));
  infoEl.appendChild(box);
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
  A: "Added",
  M: "Modified",
  D: "Deleted",
  R: "Renamed",
  C: "Copied",
  T: "Type changed",
  U: "Unmerged",
  X: "Unknown",
};

/** 根节点（仓库名）折叠状态用的键，不会和真实目录路径重名 */
const ROOT_KEY = "\0root";

function renderFileTree(files: FileChange[]): void {
  if (!files.length) {
    filesEl.appendChild(el("div", "placeholder", multi ? "These commits have no changed files in total" : "This commit changes no files"));
    return;
  }
  const folder = (open: boolean): HTMLElement => {
    // 朴素的灰色线框文件夹（IDEA 的样子），不用彩色的 Material 文件夹
    const f = icon("folder", "plain-folder");
    f.classList.toggle("open", open);
    return f as unknown as HTMLElement;
  };
  const dirRow = (key: string, name: string, count: number, depth: number, collapsed: boolean, extra?: string): HTMLElement => {
    const row = el("div", "file-row dir");
    row.style.paddingLeft = `${4 + depth * 18}px`;
    row.dataset.dir = key;
    row.setAttribute("aria-expanded", String(!collapsed));
    row.append(twisty(!collapsed), folder(!collapsed), el("span", "dirname", name), el("span", "count", `${count} file${count === 1 ? "" : "s"}`));
    if (extra) row.appendChild(el("span", "count", extra));
    return row;
  };

  const walk = (node: DirNode, depth: number): void => {
    const dirs = [...node.dirs.values()].sort((a, b) => a.name.localeCompare(b.name));
    for (let dir of dirs) {
      // 只有一个子目录且没有文件的目录链压成一行：src/main/java/com/game
      let name = dir.name;
      while (dir.files.length === 0 && dir.dirs.size === 1) {
        dir = [...dir.dirs.values()][0];
        name += "/" + dir.name;
      }
      const collapsed = collapsedDirs.has(dir.path);
      filesEl.appendChild(dirRow(dir.path, name, countFiles(dir), depth, collapsed));
      if (!collapsed) walk(dir, depth + 1);
    }
    const sorted = [...node.files].sort((a, b) => fileName(a.path).localeCompare(fileName(b.path)));
    for (const f of sorted) {
      const row = el("div", `file-row file s-${f.status}`);
      row.style.paddingLeft = `${4 + depth * 18}px`;
      row.dataset.path = f.path;
      row.title = `${STATUS_TEXT[f.status] ?? f.status}: ${f.oldPath ? `${f.oldPath} → ` : ""}${f.path}\nDouble-click to show the diff`;
      row.append(twisty(null), treeFileIconEl(fileName(f.path)), el("span", "fname", fileName(f.path)));
      if (f.oldPath) row.appendChild(el("span", "dim", `← ${f.oldPath}`));
      // 状态用文件名颜色表示（修改蓝 / 新增绿 / 删除灰），行尾不放任何按钮
      if (f.path === selectedFile) row.classList.add("selected");
      filesEl.appendChild(row);
    }
  };

  // 最上面是仓库根节点：仓库名 + 文件总数，和 IDEA 一样
  const rootName = repo?.repos.find((r) => r.root === repo?.root)?.label ?? "Repository";
  const rootCollapsed = collapsedDirs.has(ROOT_KEY);
  filesEl.appendChild(dirRow(ROOT_KEY, rootName, files.length, 0, rootCollapsed));
  if (!rootCollapsed) walk(buildTree(files), 1);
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
  if (multi) {
    const change = multi.files.find((f) => f.path === p);
    if (change) send({ type: "openDiff", hash: change.to, parent: change.from, change });
    return;
  }
  const d = details;
  const change = d?.files.find((f) => f.path === p);
  if (!d || !change) return;
  send({ type: "openDiff", hash: d.hash, parent: d.comparedTo, change });
}

/** 从这里打开的差异还开着：这时单击（或方向键切到）别的文件就直接切换差异，不用再双击 */
let diffOpen = false;

function clickFilePath(path: string, plain: boolean): void {
  selectFile(path);
  if (diffOpen && plain) openDiff(path);
}

filesEl.addEventListener("click", (e) => {
  const t = e.target as HTMLElement;
  const row = t.closest<HTMLElement>(".file-row");
  if (!row) return;
  if (row.dataset.dir !== undefined) {
    const p = row.dataset.dir;
    if (collapsedDirs.has(p)) collapsedDirs.delete(p);
    else collapsedDirs.add(p);
    renderDetails();
  } else {
    clickFilePath(row.dataset.path ?? "", !e.shiftKey && !e.metaKey && !e.ctrlKey);
  }
});
filesEl.addEventListener("dblclick", (e) => {
  const row = (e.target as HTMLElement).closest<HTMLElement>(".file-row.file");
  if (row) openDiff(row.dataset.path!);
});
filesEl.addEventListener("keydown", (e) => {
  const rows = [...filesEl.querySelectorAll<HTMLElement>(".file-row.file")];
  if (!rows.length) return;
  const cur = rows.findIndex((r) => r.dataset.path === selectedFile);
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    const next = e.key === "ArrowDown" ? Math.min(rows.length - 1, cur + 1) : Math.max(0, cur - 1);
    clickFilePath(rows[next].dataset.path ?? "", true);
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
  hash.title = "Click to copy";
  hash.addEventListener("click", () => send({ type: "copy", text: d.hash }));
  line("Commit", hash);
  line("Author", `${d.author} <${d.authorEmail}> on ${fmtFullDate(d.authorDate)}`);
  if (d.committer !== d.author || d.committerEmail !== d.authorEmail || d.committerDate !== d.authorDate) {
    line("Committer", `${d.committer} <${d.committerEmail}> on ${fmtFullDate(d.committerDate)}`);
  }
  if (d.parents.length) {
    const links = d.parents.map((p) => {
      const a = el("a", "hash", p.slice(0, 8));
      a.title = `Go to parent ${p}`;
      a.addEventListener("click", () => jumpTo(p));
      return a;
    });
    const nodes: (Node | string)[] = [];
    links.forEach((a, i) => nodes.push(...(i ? [" ", a] : [a])));
    line(d.parents.length > 1 ? "Parents (merge)" : "Parent", ...nodes);
  }
  const refs = refsByHash.get(d.hash);
  if (refs?.length) line("Refs", refBadges(refs, d.hash, 50));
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
    case "multi":
      onMulti(m);
      break;
    case "diffOpen":
      diffOpen = m.open;
      break;
    case "test":
      // 测试钩子只在开发 / 测试构建里有，生产构建（npm run build / package）整段不打包
      if (__TEST__) void runTest(m.action, m.arg);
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
    case "click": {
      // 模拟点击：{ i, mode } 对应普通点击 / Shift 点击 / Cmd(Ctrl) 点击
      const a = arg as { i: number; mode: SelectMode };
      selectIndex(a.i, "nearest", a.mode);
      break;
    }
    case "key": {
      // 模拟列表里的按键：{ key, shift }
      const a = arg as { key: string; shift?: boolean };
      scroll.dispatchEvent(new KeyboardEvent("keydown", { key: a.key, shiftKey: !!a.shift, bubbles: true, cancelable: true }));
      break;
    }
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
    case "clickFile":
      // 模拟单击右边变更文件树里的一个文件
      clickFilePath(arg as string, true);
      break;
    case "toggleBranches":
      branchesBtn.click();
      break;
    case "openMenu": {
      // 打开某个下拉菜单：branch / since / repo / author
      const name = arg as string;
      if (name === "author") {
        authorInput.focus();
        showAuthorMenu();
      } else {
        const dd = { branch: branchDd, since: sinceDd, repo: repoDd }[name];
        dd?.close();
        dd?.open();
      }
      break;
    }
    case "branchMenu": {
      // 在分支树的某一行（按引用全名或分组键找）上右键
      const row = [...branchTree.querySelectorAll<HTMLElement>(".b-row")].find((r) => (r.dataset.value ?? r.dataset.key) === arg);
      const box = row?.getBoundingClientRect();
      row?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: (box?.left ?? 0) + 40, clientY: (box?.top ?? 0) + 10 }));
      break;
    }
    case "clearFilter":
      toolbar.querySelector<HTMLButtonElement>(`.clear-one[data-for="${arg as string}"]`)?.click();
      break;
    case "menuClick":
      clickMenuItem(arg as string);
      break;
    case "menuKey": {
      const m = document.querySelector<HTMLElement>(".menu");
      const a = arg as { key: string };
      (document.activeElement && m?.contains(document.activeElement) ? document.activeElement : (m ?? document.body)).dispatchEvent(
        new KeyboardEvent("keydown", { key: a.key, bubbles: true, cancelable: true }),
      );
      break;
    }
    case "authorKey":
      authorInput.dispatchEvent(new KeyboardEvent("keydown", { key: arg as string, bubbles: true, cancelable: true }));
      break;
    case "menuSearch": {
      const input = document.querySelector<HTMLInputElement>(".menu-search");
      if (input) {
        input.value = arg as string;
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }
      break;
    }
    case "closeMenu":
      document.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      break;
    case "typeAuthor":
      authorInput.focus();
      authorInput.value = arg as string;
      authorInput.dispatchEvent(new Event("input", { bubbles: true }));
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

/** 树行的文字；可展开的行前面加 ▾ / ▸ 表示展开状态 */
function rowText(r: HTMLElement): string {
  const e = r.getAttribute("aria-expanded");
  return (e === "true" ? "▾ " : e === "false" ? "▸ " : "") + r.innerText.replace(/\s+/g, " ").trim();
}
const maybeText = (r: HTMLElement | null): string | null => (r ? rowText(r) : null);

function report(): unknown {
  const rows = [...rowEls.entries()].sort((a, b) => a[0] - b[0]);
  const shown = (e: Element | null): boolean => !!e && (e as HTMLElement).getClientRects().length > 0;
  const listBox = listPane.getBoundingClientRect();
  const detailsBox = detailsPane.getBoundingClientRect();
  const firstRow = rows[0]?.[1];
  return {
    diffOpen,
    menu: menuState(),
    branches: {
      visible: shown(branchesPane),
      rows: [...branchTree.querySelectorAll<HTMLElement>(".b-row")].map(rowText),
      selected: maybeText(branchTree.querySelector<HTMLElement>(".b-row.selected")),
      current: maybeText(branchTree.querySelector<HTMLElement>(".b-row.current")),
    },
    layout: {
      width: app.clientWidth,
      narrow,
      compact: listPane.classList.contains("compact"),
      tiny: listPane.classList.contains("tiny"),
      // 详情区在列表下面 / 右边
      detailsBelow: detailsBox.top >= listBox.bottom - 1 && detailsBox.height > 0,
      detailsRight: detailsBox.left >= listBox.right - 1 && detailsBox.width > 0,
      authorColumn: shown(firstRow?.querySelector(".c-author") ?? null),
      dateText: firstRow ? ((firstRow.querySelector(".c-date") as HTMLElement | null)?.innerText ?? "") : "",
      filtersToggle: shown(filtersBtn),
      authorField: shown(authorField),
      pathField: shown(pathField),
      toolbarHeight: toolbar.offsetHeight,
      // 第一行（搜索框所在行）放下了哪些控件
      firstLine: [searchInput, branchDd.el, filtersBtn, authorInput, sinceDd.el, pathInput]
        .filter((e) => shown(e) && Math.abs(e.getBoundingClientRect().top - searchInput.getBoundingClientRect().top) < 4)
        .map((e) => e.dataset.name ?? e.className),
    },
    root: repo?.root ?? null,
    query,
    commitCount: commits.length,
    hasMore,
    graph: graphOn,
    error: loadError,
    status: statusEl.textContent,
    selectedHash: commits[selected]?.hash ?? null,
    picked: [...picked].sort((a, b) => a - b),
    multi: multi && {
      commitCount: multi.commits.length,
      files: multi.files.map((f) => `${f.status} ${f.oldPath ? f.oldPath + " -> " : ""}${f.path} ${f.from?.slice(0, 7) ?? "-"}..${f.to.slice(0, 7)}`),
      domFileRows: [...filesEl.querySelectorAll<HTMLElement>(".file-row")].map(rowText),
      listRows: infoEl.querySelectorAll(".multi-row").length,
      header: filesHeader.innerText.trim(),
    },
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
    details: !multi && details && {
      hash: details.hash,
      comparedTo: details.comparedTo,
      files: details.files.map((f) => `${f.status} ${f.oldPath ? f.oldPath + " -> " : ""}${f.path}`),
      message: details.message,
      domFileRows: [...filesEl.querySelectorAll<HTMLElement>(".file-row")].map(rowText),
      hasCompareSelect: !!filesHeader.querySelector(".dd"),
      hasRowButtons: !!filesEl.querySelector("button"),
      selectable: { files: getComputedStyle(filesEl).userSelect, branches: getComputedStyle(branchTree).userSelect, info: getComputedStyle(infoEl).userSelect },
      infoText: infoEl.innerText,
    },
    toolbar: {
      branch: branchDd.value,
      branchOptions: branchDd.options.map((o) => o.label),
      repoLabel: repoDd.el.textContent,
      repoFirst: toolbar.firstElementChild === repoDd.el,
      author: authorInput.value,
      path: pathInput.value,
      follow: followChk.checked,
      followVisible: !followWrap.hidden,
      search: searchInput.value,
      repoSelectVisible: !repoDd.el.hidden,
      clearVisible: !clearBtn.hidden,
      clearOne: [...toolbar.querySelectorAll<HTMLElement>(".clear-one")].filter((b) => shown(b)).map((b) => b.dataset.for ?? ""),
    },
  };
}

send({ type: "ready" });
