// 左侧「提交」视图的界面（参考 IDEA 的 Commit 工具窗口），工作区里有多个项目时：
//   总览：每个项目一行——名字（有改动时变色）、分支（点了切分支）、改动数、↓落后（点了拉取）、↑领先（点了推送），
//         悬停换成 拉取 / 推送 / ⋯ 按钮；工具栏可以全部拉取、全部 fetch。没有提交框，不会提交错地方。
//   聚焦：点一个项目，其它项目收起，它展开改动（勾选框 + 文件图标 + 着色的文件名），下面升起提交框，
//         提交框上写着提交到哪；⌘ / Ctrl + 点可以同时聚焦几个项目一起提交。Esc 或「All projects」回到总览。
// 只有一个项目时一直是聚焦状态。草稿（每个项目各一份）、分组方式、折叠、聚焦的项目都存在 webview 状态里。

import { opText, PLAIN_TEXT, type Seg } from "../shared/opText";
import type { ChangeRow, CommitSnapshot, CommitToHost, CommitToWebview, ConflictAction, FileRef, RepoAction, RepoSnapshot, SyncAction } from "../shared/protocol";
import { el, icon, svgIcon, type IconName } from "./dom";
import { fileIconEl, folderIconEl } from "./fileIcons";
import { clickMenuItem, menuState, PopupMenu, type MenuItem } from "./menu";

declare function acquireVsCodeApi(): {
  postMessage(m: unknown): void;
  getState(): unknown;
  setState(s: unknown): void;
};

const vsc = acquireVsCodeApi();
const send = (m: CommitToHost): void => vsc.postMessage(m);
const isMac = navigator.platform.toLowerCase().includes("mac");

interface Persist {
  /** 每组聚焦项目各自的提交信息草稿（键是项目路径用换行连起来） */
  drafts: Record<string, string>;
  amend: boolean;
  /** 勾选「修订」时自动填进来的上次提交信息：取消勾选时如果没改过就清掉 */
  filled: string;
  /** flat：平铺（文件名 + 灰色目录，IDEA 的默认）；tree：按目录分组 */
  group: "flat" | "tree";
  collapsed: string[];
  /** 提交信息区的高度（px） */
  msgHeight: number;
  /** 布局版本：老版本默认高度 190 偏矮，升级时换成新的默认值 */
  layoutV?: number;
  /** 聚焦的项目（多个项目时） */
  focus: string[];
  /** 合并 / 变基时自动填进去的信息：哪次操作填的、填的是什么（操作结束时没改过就清掉） */
  opFilled: Record<string, { key: string; message: string }>;
}
const persist: Persist = {
  drafts: {},
  amend: false,
  filled: "",
  group: "flat",
  collapsed: [],
  msgHeight: 280,
  focus: [],
  opFilled: {},
  ...((vsc.getState() as Partial<Persist> | undefined) ?? {}),
};
const save = (): void => vsc.setState(persist);

let snap: CommitSnapshot = { repos: [], busy: false, syncBase: "", syncExclude: [], syncHosts: [] };
/** 选中的行（和勾选是两回事：选中用来右键 / 回滚 / 看差异，勾选决定提交什么） */
const selected = new Set<string>();
let anchorKey = "";
/** 左边某个文件的差异开着：这时单击（或方向键切换到）别的文件就直接切换差异，不用再双击 */
let diffOpen = false;

// ================================================================ 小工具

/** 勾选框：0 未选 / 1 全选 / 2 部分选 */
function checkbox(state: 0 | 1 | 2): HTMLElement {
  const c = el("span", `cb${state === 1 ? " on" : state === 2 ? " mixed" : ""}`);
  c.dataset.cb = "1";
  if (state) {
    c.appendChild(svgIcon([state === 1 ? "M3 7.3l2.6 2.6L11 4.4" : "M3.5 7h7"], "", "0 0 14 14"));
  }
  return c;
}

const baseName = (p: string): string => p.slice(p.lastIndexOf("/") + 1);
const dirName = (p: string): string => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
const keyOf = (root: string, p: string): string => `${root}\0${p}`;
const plural = (n: number, w: string): string => `${n} ${w}${n === 1 ? "" : "s"}`;

const isMulti = (): boolean => snap.repos.length > 1;
/** 聚焦的项目：多个项目时是用户点的；只有一个项目时就是它 */
function focusRoots(): string[] {
  if (!isMulti()) return snap.repos.map((r) => r.root);
  const live = new Set(snap.repos.map((r) => r.root));
  return persist.focus.filter((r) => live.has(r));
}
const focusedRepos = (): RepoSnapshot[] => {
  const f = new Set(focusRoots());
  return snap.repos.filter((r) => f.has(r.root));
};
const draftKey = (): string => focusRoots().join("\n");
const repoOf = (root: string): RepoSnapshot | undefined => snap.repos.find((r) => r.root === root);

/** 项目的状态色：有冲突 = 红，有已跟踪的改动 = 蓝，只有未跟踪的新文件 = 粉，干净 = 默认 */
function repoState(r: RepoSnapshot): "" | "C" | "M" | "U" {
  if (!r.changes.length) return "";
  if (r.changes.some((c) => c.status === "U")) return "C";
  return r.changes.some((c) => c.status !== "?") ? "M" : "U";
}

// ================================================================ DOM

const app = document.getElementById("app")!;

const toolbar = el("div", "toolbar");
function toolBtn(name: IconName, title: string, onClick: () => void): HTMLButtonElement {
  const b = el("button", "tool");
  b.type = "button";
  b.title = title;
  b.appendChild(icon(name));
  b.addEventListener("click", onClick);
  return b;
}
const updateAllBtn = toolBtn("download", "Update All Projects", () => {
  if (isMulti()) send({ type: "allAction", action: "update" });
  else if (snap.repos[0]) send({ type: "repoAction", root: snap.repos[0].root, action: "update" });
});
const fetchBtn = toolBtn("fetch", "Fetch All Projects", () => {
  if (isMulti()) send({ type: "allAction", action: "fetch" });
  else if (snap.repos[0]) send({ type: "repoAction", root: snap.repos[0].root, action: "fetch" });
});
const refreshBtn = toolBtn("refresh", "Refresh", () => send({ type: "refresh" }));
const rollbackBtn = toolBtn("rollback", "Rollback (selected files, or checked files when nothing is selected)", () => rollback());
const groupBtn = toolBtn("tree", "Group by Directory", () => {
  persist.group = persist.group === "flat" ? "tree" : "flat";
  save();
  render();
});
const expandBtn = toolBtn("expand", "Expand All", () => setAllCollapsed(false));
const collapseBtn = toolBtn("collapse", "Collapse All", () => setAllCollapsed(true));
// 有新版本时才出现，在工具栏最右边（逻辑和 claude-chat 的更新提示一样：点一下重新检查，确认后下载安装）
const updateBtn = el("button", "update-btn");
updateBtn.type = "button";
updateBtn.hidden = true;
updateBtn.addEventListener("click", () => send({ type: "installUpdate" }));
// 工具栏最右边：从远程机器同步（带文字，不会被当成刷新）。左边 sync 同步全部；右边 ▾ 是全局配置（工作区地址、不同步的目录）。
// 还没配：sync 淡一点，点了就是填工作区地址；▾ 一直在
const syncGroup = el("span", "tsplit");
const syncAllBtn = el("button", "tbtn sync-all");
syncAllBtn.type = "button";
syncAllBtn.addEventListener("click", () => send({ type: "syncAll" }));
const syncMenuBtn = el("button", "tbtn sync-menu");
syncMenuBtn.type = "button";
syncMenuBtn.title = "Sync Settings (this workspace)";
syncMenuBtn.appendChild(svgIcon(["M4 6.2l4 4 4-4"], "icon"));
syncMenuBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  openSyncMenu();
});
syncGroup.append(syncAllBtn, syncMenuBtn);
toolbar.append(updateAllBtn, fetchBtn, refreshBtn, rollbackBtn, el("span", "tool-sep"), groupBtn, expandBtn, collapseBtn, el("span", "tool-spacer"), syncGroup, updateBtn);

/** 工具栏 sync 旁边 ▾ 的菜单：全局（这个工作区）的同步设置 */
function syncSettingsItems(): MenuItem[] {
  const base = snap.syncBase;
  const ex = snap.syncExclude;
  const hosts = snap.syncHosts ?? [];
  const nSaved = hosts.filter((h) => h.saved).length;
  return [
    { value: "address", label: base ? "Workspace Remote Address…" : "Set Workspace Remote Address…", hint: base ? base.replace(/^[^@]*@/, "") : "not set", title: base || "The folder on the remote machine that holds these projects; each project syncs from <address>/<its folder name>" },
    { value: "exclude", label: "Folders Not Synced…", hint: ex.length ? (ex.length > 2 ? `${ex.slice(0, 2).join(", ")} +${ex.length - 2}` : ex.join(", ")) : "none", title: ex.join(", ") },
    ...(hosts.length
      ? [
          {
            value: "password",
            label: "Login Password…",
            hint: hosts.length === 1 ? (nSaved ? "saved" : "SSH key only") : `${nSaved}/${hosts.length} saved`,
            title: `Log in to ${hosts.map((h) => h.login).join(", ")} with a password instead of an SSH key (kept in your system keychain)`,
          },
        ]
      : []),
    ...(base ? [{ value: "clear", label: "Remove Workspace Address", separator: true, title: "Projects without their own address stop syncing; files here are untouched" }] : []),
  ];
}
let syncMenu: PopupMenu | undefined;
/** 点 ▾ 打开；再点一次收起；点外面 / 按 Esc / 切走窗口也收起（PopupMenu 自己处理） */
function openSyncMenu(): void {
  if (syncMenu?.isOpen) {
    syncMenu.close();
    return;
  }
  syncMenu = new PopupMenu({ anchor: syncMenuBtn, items: syncSettingsItems(), minWidth: 240, onPick: (v) => send({ type: "syncSettings", action: v as "address" | "exclude" | "password" | "clear" }) });
  syncMenu.open();
}

// 聚焦时顶上的「‹ All projects」
const crumb = el("div", "crumb");
const crumbIn = el("div", "crumb-in");
const backBtn = el("button", "back");
backBtn.type = "button";
backBtn.title = "Back to all projects (Esc)";
backBtn.append(icon("chevron"), el("span", "", "All projects"));
backBtn.addEventListener("click", () => setFocus([]));
const crumbInfo = el("span", "crumb-info");
crumbIn.append(backBtn, el("span", "tool-spacer"), crumbInfo);
crumb.appendChild(el("div", "fold")).appendChild(crumbIn);

const changesEl = el("div", "changes");
changesEl.tabIndex = 0;

// 总览时底部的提示
const idle = el("div", "idle");

const msgWrap = el("div", "msg-wrap");
const msgFold = el("div", "fold");
const splitter = el("div", "splitter");
const msgPane = el("div", "msg-pane");
const target = el("div", "target");
const amendRow = el("div", "amend-row");
const amendLabel = el("label", "amend");
const amendChk = el("input");
amendChk.type = "checkbox";
amendLabel.append(amendChk, el("span", "amend-text", "Amend"));
amendLabel.title = "Add the checked changes and the new message to the last commit (git commit --amend)";
const historyBtn = el("button", "tool history");
historyBtn.type = "button";
historyBtn.title = "Open Git Log";
historyBtn.appendChild(icon("log"));
amendRow.append(amendLabel, historyBtn);

const msg = el("textarea", "message");
msg.spellcheck = false;

const info = el("div", "info");
const buttons = el("div", "buttons");
const commitBtn = el("button", "primary", "Commit");
const pushBtn = el("button", "secondary", "Commit and Push");
// 变基时：跳过当前提交
const skipBtn = el("button", "secondary", "Skip Commit");
skipBtn.hidden = true;
commitBtn.title = `${isMac ? "⌘" : "Ctrl"}+Enter`;
buttons.append(commitBtn, pushBtn, skipBtn);
msgPane.append(target, amendRow, msg, info, buttons);
msgFold.append(splitter, msgPane);
msgWrap.appendChild(msgFold);

app.append(toolbar, crumb, changesEl, idle, msgWrap);

msg.value = persist.drafts[persist.focus.join("\n")] ?? "";
amendChk.checked = persist.amend;

// 老版本的默认高度（190）放不下 COMMIT TO + 冲突提示 + 两个按钮：没拖过的换成新默认值
if (!persist.layoutV) {
  if (persist.msgHeight === 190) persist.msgHeight = 280;
  persist.layoutV = 1;
  save();
}

/** 提交区至少要这么高：信息框以外的东西（COMMIT TO、Amend、提示、按钮）都放得下，信息框至少 3 行 */
function minMsgHeight(): number {
  const others = [target, amendRow, info, buttons].reduce((h, e) => h + (e.hidden || !e.offsetParent ? 0 : e.offsetHeight + 8), 0);
  return Math.max(150, others + 18 + 64);
}
function applyLayout(): void {
  const max = Math.max(minMsgHeight(), app.clientHeight - 140);
  msgPane.style.height = `${Math.max(minMsgHeight(), Math.min(persist.msgHeight, max))}px`;
}
applyLayout();
new ResizeObserver(applyLayout).observe(app);

// ================================================================ 数据 → 行

interface RowNode {
  kind: "group" | "dir" | "file";
  key: string;
  depth: number;
  label: string;
  /** 这一行代表的全部文件（勾选框用） */
  files: FileRef[];
  checked: 0 | 1 | 2;
  /** 可折叠的行是否已折叠 */
  collapsed?: boolean;
  count?: number;
  dim?: string;
  row?: ChangeRow;
  root?: string;
  /** 被省略号截掉的文件数 */
  more?: number;
  /** 合并 / 变基进行中：勾选框锁住 */
  locked?: boolean;
}

const GROUPS: { id: string; label: string; test: (c: ChangeRow) => boolean }[] = [
  { id: "conflicts", label: "Merge Conflicts", test: (c) => c.status === "U" },
  { id: "changes", label: "Changes", test: (c) => c.status !== "U" && c.status !== "?" },
  { id: "untracked", label: "Unversioned Files", test: (c) => c.status === "?" },
];
/** 一个分组最多画这么多行（node_modules 没忽略时未跟踪文件可能有几万个） */
const GROUP_CAP = 2000;
/** 点过「Show N more files」的分组：全部画出来 */
const expandedGroups = new Set<string>();

const triState = (rows: { checked: boolean }[]): 0 | 1 | 2 => {
  const n = rows.filter((r) => r.checked).length;
  return n === 0 ? 0 : n === rows.length ? 1 : 2;
};

/** 当前画出来的行（只有聚焦的项目才有） */
let nodes: RowNode[] = [];

function buildNodes(repo: RepoSnapshot): RowNode[] {
  const out: RowNode[] = [];
  const collapsed = new Set(persist.collapsed);
  const depth = 1;
  for (const g of GROUPS) {
    const list = repo.changes.filter(g.test);
    if (!list.length) continue;
    const gKey = `group:${repo.root}:${g.id}`;
    const isCollapsed = collapsed.has(gKey);
    out.push({
      kind: "group",
      key: gKey,
      depth,
      label: g.label,
      count: list.length,
      files: list.map((c) => ({ root: repo.root, path: c.path })),
      checked: triState(list),
      collapsed: isCollapsed,
      root: repo.root,
      locked: list.every((c) => c.locked),
    });
    if (isCollapsed) continue;
    if (persist.group === "flat") pushFlat(out, repo, list, depth + 1, gKey);
    else pushTree(out, repo, list, depth + 1, collapsed, gKey);
  }
  return out;
}

function fileNode(repo: RepoSnapshot, c: ChangeRow, depth: number, flat: boolean): RowNode {
  const dir = dirName(c.path);
  const rename = c.oldPath ? `← ${c.oldPath}` : "";
  return {
    kind: "file",
    key: keyOf(repo.root, c.path),
    depth,
    label: baseName(c.path),
    dim: flat ? [dir, rename].filter(Boolean).join("  ") : rename,
    files: [{ root: repo.root, path: c.path }],
    checked: c.checked ? 1 : 0,
    row: c,
    root: repo.root,
    locked: c.locked,
  };
}

function pushFlat(out: RowNode[], repo: RepoSnapshot, list: ChangeRow[], depth: number, gKey: string): void {
  const sorted = [...list].sort((a, b) => baseName(a.path).toLowerCase().localeCompare(baseName(b.path).toLowerCase()) || (a.path < b.path ? -1 : 1));
  const cap = expandedGroups.has(gKey) ? Infinity : GROUP_CAP;
  for (const c of sorted.slice(0, cap)) out.push(fileNode(repo, c, depth, true));
  if (sorted.length > cap) out.push({ kind: "file", key: `more:${gKey}`, depth, label: "", files: [], checked: 0, more: sorted.length - GROUP_CAP });
}

interface Dir {
  name: string;
  path: string;
  dirs: Map<string, Dir>;
  files: ChangeRow[];
}

function pushTree(out: RowNode[], repo: RepoSnapshot, list: ChangeRow[], depth: number, collapsed: Set<string>, gKey: string): void {
  const root: Dir = { name: "", path: "", dirs: new Map(), files: [] };
  for (const c of list) {
    const parts = c.path.split("/");
    let d = root;
    for (let i = 0; i < parts.length - 1; i++) {
      let child = d.dirs.get(parts[i]);
      if (!child) {
        child = { name: parts[i], path: parts.slice(0, i + 1).join("/"), dirs: new Map(), files: [] };
        d.dirs.set(parts[i], child);
      }
      d = child;
    }
    d.files.push(c);
  }
  const all = (d: Dir): ChangeRow[] => [...d.files, ...[...d.dirs.values()].flatMap(all)];
  const walk = (d: Dir, depth: number): void => {
    for (let dir of [...d.dirs.values()].sort((a, b) => a.name.localeCompare(b.name))) {
      let name = dir.name;
      // 只有一个子目录、没有文件的目录链压成一行
      while (dir.files.length === 0 && dir.dirs.size === 1) {
        dir = [...dir.dirs.values()][0];
        name += "/" + dir.name;
      }
      const files = all(dir);
      const dKey = `dir:${gKey}:${dir.path}`;
      const isCollapsed = collapsed.has(dKey);
      out.push({
        kind: "dir",
        key: dKey,
        depth,
        label: name,
        count: files.length,
        files: files.map((c) => ({ root: repo.root, path: c.path })),
        checked: triState(files),
        collapsed: isCollapsed,
        root: repo.root,
        locked: files.every((c) => c.locked),
      });
      if (!isCollapsed) walk(dir, depth + 1);
    }
    for (const c of [...d.files].sort((a, b) => baseName(a.path).toLowerCase().localeCompare(baseName(b.path).toLowerCase()))) {
      out.push(fileNode(repo, c, depth, false));
    }
  };
  walk(root, depth);
}

// ================================================================ 项目块

interface Block {
  el: HTMLElement;
  head: HTMLElement;
  bin: HTMLElement;
  clearTimer?: ReturnType<typeof setTimeout>;
}
const blocks = new Map<string, Block>();

function blockFor(root: string): Block {
  let b = blocks.get(root);
  if (!b) {
    const blockEl = el("div", "repo");
    blockEl.dataset.root = root;
    const fold = blockEl.appendChild(el("div", "fold"));
    const head = fold.appendChild(el("div", "row rhead"));
    head.dataset.root = root;
    const body = fold.appendChild(el("div", "rbody"));
    const bin = body.appendChild(el("div", "fold"));
    b = { el: blockEl, head, bin };
    blocks.set(root, b);
  }
  return b;
}

function pill(cls: string, text: string, title: string, act?: RepoAction): HTMLElement {
  const p = el("span", `pill ${cls}`, text);
  p.title = title;
  if (act) p.dataset.act = act;
  return p;
}

function actBtn(name: IconName, title: string, act: string): HTMLElement {
  const b = el("span", "act");
  b.title = title;
  b.dataset.act = act;
  b.appendChild(icon(name));
  return b;
}

function buildHead(r: RepoSnapshot, focused: boolean): Element[] {
  const out: Element[] = [];
  const tw = el("span", `twisty${focused ? " open" : ""}`);
  if (isMulti()) tw.appendChild(icon("chevron"));
  out.push(tw, icon("repo", "node-icon ricon"));
  const name = el("span", "pname", r.label);
  name.title = r.root;
  out.push(name);
  const br = el("span", "branch");
  br.dataset.branch = "1";
  br.title = r.upstream ? `${r.branch} → ${r.upstream}\nClick to switch branch` : r.branch ? `${r.branch} (no upstream)\nClick to switch branch` : "Detached HEAD\nClick to switch branch";
  br.append(icon("branch"), el("span", "bn", r.branch ?? "detached HEAD"), icon("caret", "caret"));
  out.push(br);
  // 配过同步：分支后面一个小显示器（平时淡，刚同步完绿色，需要你处理时琥珀色加个点；悬停时隐藏）
  if (r.sync) {
    const fresh = r.sync.last && Date.now() - r.sync.last < 60_000;
    const syn = el("span", `syn${r.sync.attn || r.sync.card ? " attn" : fresh ? " ok" : ""}`);
    syn.title = r.sync.attn ? `Not synced: ${r.sync.attn} — click the project` : r.sync.card ? "Sync needs you — click the project" : `Synced from ${r.sync.host} · ${ago(r.sync.last)}`;
    syn.appendChild(icon("sync"));
    out.push(syn);
  }
  out.push(el("span", "tool-spacer"));
  const syncing = !!r.sync?.busy;
  const badges = el("span", "badges");
  if (r.busy || syncing) badges.appendChild(el("span", "spin"));
  else {
    if (r.error) badges.appendChild(pill("err", "!", r.error));
    const nc = r.conflicts?.length ?? 0;
    if (nc) {
      const p = el("span", "pill cfp");
      p.title = `${plural(nc, "conflict")} — click the project, or use Resolve…`;
      p.append(icon("warning"), el("span", "", String(nc)));
      badges.appendChild(p);
    }
    if (r.changes.length) badges.appendChild(pill("chg", String(r.changes.length), plural(r.changes.length, "uncommitted change")));
    if (r.behind) badges.appendChild(pill("down", `↓${r.behind}`, `${r.behind} behind ${r.upstream} — click to update`, "update"));
    if (r.ahead) badges.appendChild(pill("up", `↑${r.ahead}`, upTitle(r), "push"));
  }
  out.push(badges);
  // 悬停时换成操作按钮：改动数、冲突数留着；落后 / 领先的数字直接写在拉取 / 推送按钮上
  const acts = el("span", "acts");
  const update = actBtn("download", r.behind ? `Update (pull ${plural(r.behind, "commit")} from ${r.upstream})` : "Update (pull)", "update");
  const push = actBtn("upload", r.ahead ? `Push… (${upTitle(r)})` : "Push…", "push");
  if (r.behind && !r.busy) update.append(el("span", "n down", String(r.behind)));
  if (r.ahead && !r.busy) push.append(el("span", "n up", String(r.ahead)));
  // 拉取一直在（可能还没 fetch 到新提交）；推送只在有要推的提交时出现；同步只在配过远程时出现
  acts.append(update);
  if (r.ahead) acts.append(push);
  if (r.sync) acts.append(syncBtn(r, actBtn("sync", `Sync from ${r.sync.host}`, "sync")));
  acts.append(actBtn("more", "More Actions…", "more"));
  out.push(acts);
  // 同步时项目行底部的细进度线
  if (syncing) {
    const line = el("span", `pline${r.sync!.busy === "checking" ? " ind" : ""}`);
    line.dataset.pline = r.root;
    const bar = line.appendChild(el("span"));
    if (r.sync!.busy === "running") bar.style.width = `${r.sync!.pct}%`;
    out.push(line);
  }
  return out;
}

/** 把一个按钮变成同步按钮（点了发 syncAction） */
function syncBtn(r: RepoSnapshot, b: HTMLElement, action: SyncAction = "sync"): HTMLElement {
  delete b.dataset.act;
  b.dataset.sync = action;
  return b;
}

/** 多久以前 */
function ago(t: number | null | undefined): string {
  if (!t) return "never";
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

/** 同步停下来时的卡片：只有一句话 + 必要的文件 / 提交 + 两三个按钮 */
function buildSyncCard(r: RepoSnapshot): HTMLElement | null {
  const c = r.sync?.card;
  if (!c) return null;
  const host = r.sync!.host;
  const box = el("div", `sc ${c.kind === "dirty" ? "warn" : "bad"}`);
  const title = el("div", "t2");
  title.append(icon("warning"), el("span", "", c.kind === "dirty" ? `${plural(c.files.length, "file")} you changed here will be overwritten` : c.kind === "blocked" ? `Can't sync: ${plural(c.total, "commit")} here ${c.total === 1 ? "isn't" : "aren't"} on ${host} yet` : c.missing ? `${r.label} isn't on ${host}` : `Can't sync from ${host}`));
  box.appendChild(title);
  const body = el("div", "b2");
  if (c.kind === "dirty") {
    for (const f of c.files.slice(0, 8)) {
      const it = el("div", "it");
      it.append(fileIconEl(baseName(f)), el("span", "nm", baseName(f)), el("span", "dim", dirName(f)));
      it.title = f;
      body.appendChild(it);
    }
    if (c.files.length > 8) body.appendChild(el("div", "hint2", `…and ${c.files.length - 8} more`));
    body.appendChild(el("div", "hint2", `They were edited here after the last sync; the version from ${host} replaces them.`));
  } else if (c.kind === "blocked") {
    for (const x of c.commits) {
      const it = el("div", "it");
      it.append(el("span", "h", x.hash), el("span", "nm", x.subject));
      body.appendChild(it);
    }
    if (c.total > c.commits.length) body.appendChild(el("div", "hint2", `…and ${c.total - c.commits.length} more`));
    const hint = el("div", "hint2");
    hint.append(document.createTextNode("Syncing would lose them. Push them, then run "), el("code", "in", "git pull"), document.createTextNode(` on ${host}.`));
    body.appendChild(hint);
  } else {
    body.appendChild(el("div", "", c.message));
    if (c.hint) body.appendChild(el("div", "hint2", c.hint));
    if (c.cmd) body.appendChild(el("code", "", c.cmd));
  }
  box.appendChild(body);
  const bb = el("div", "bb2");
  const btn = (label: string, action: SyncAction, primary = false): HTMLButtonElement => {
    const b = el("button", `b${primary ? " p" : ""}`, label);
    b.type = "button";
    b.dataset.sync = action;
    return b;
  };
  if (c.kind === "dirty") bb.append(btn("Overwrite and Sync", "overwrite", true), btn("Cancel", "cancel"));
  else if (c.kind === "blocked") {
    const push = btn(c.pushed ? "Pushed ✓" : `Push ${plural(c.total, "Commit")}…`, "push", !c.pushed);
    if (c.pushed) push.disabled = true;
    bb.append(push, btn(c.copied ? "Copied ✓" : "Copy git pull", "copyPull"), btn("Check Again", "sync", !!(c.pushed && c.copied)), btn("Cancel", "cancel"));
  } else if (c.missing) bb.append(btn("Set Address…", "path", true), btn("Don't Sync", "remove"), btn("Retry", "sync"), btn("Cancel", "cancel"));
  else if (c.auth) bb.append(btn(c.auth === "password" ? "Change Password…" : "Use Password…", "password", true), btn("Retry", "sync"), btn("Edit Address…", r.sync!.own ? "path" : "workspace"), btn("Cancel", "cancel"));
  else bb.append(btn("Retry", "sync", true), btn("Edit Address…", r.sync!.own ? "path" : "workspace"), btn("Cancel", "cancel"));
  box.appendChild(bb);
  return box;
}

/** ↑N 的说明：有上游时是领先几个；没上游（新分支）时是还没推到远程的几个 */
function upTitle(r: RepoSnapshot): string {
  return r.unpublished
    ? `${plural(r.ahead, "commit")} not pushed yet — ${r.branch} has no upstream; click to push and set it`
    : `${r.ahead} ahead of ${r.upstream} — click to push`;
}

function chip(name: IconName, label: string, act: string, n?: string, cls = ""): HTMLElement {
  const c = el("button", `chip ${cls}`.trim());
  c.type = "button";
  c.dataset.act = act;
  c.append(icon(name), el("span", "", label));
  if (n) c.appendChild(el("span", "n", n));
  return c;
}

function buildBody(r: RepoSnapshot): { els: HTMLElement[]; nodes: RowNode[] } {
  const els: HTMLElement[] = [];
  const bar = el("div", "abar");
  // 推送只在有要推的提交时出现；同步只在配过远程时出现，上面写状态
  bar.append(chip("download", "Update", "update", r.behind ? `↓${r.behind}` : undefined, r.behind ? "down" : ""));
  if (r.ahead) bar.append(chip("upload", "Push", "push", `↑${r.ahead}`, "up"));
  if (r.sync) {
    const s = r.sync;
    const c = chip("sync", "Sync", "sync", undefined, `syncc${s.busy ? " busy" : ""}`);
    syncBtn(r, c);
    if (s.busy) {
      c.replaceChildren(el("span", "spin"), el("span", "", s.busy === "checking" ? "Checking…" : `Syncing ${s.pct}%`));
      c.dataset.syncPct = r.root;
      delete c.dataset.sync;
    } else c.appendChild(el("span", "n muted", `· ${ago(s.last)}`));
    c.title = `Sync from ${s.src}`;
    bar.append(c);
  }
  bar.append(chip("log", "Log", "log"));
  els.push(bar);
  const card = buildSyncCard(r);
  if (card) els.push(card);
  if (r.op || r.conflicts?.length) els.push(buildBanner(r));
  if (r.error) els.push(el("div", "note error", r.error));
  else if (!r.changes.length) {
    const n = el("div", "note clean");
    n.append(svgIcon(["M8 2a6 6 0 1 0 0 12A6 6 0 0 0 8 2z", "M5.3 8.2l1.9 1.9 3.6-3.8"], "icon"), el("span", "", "No uncommitted changes"));
    els.push(n);
  }
  const ns = buildNodes(r);
  for (const n of ns) els.push(buildRow(n));
  return { els, nodes: ns };
}

const segs = (parts: Seg[]): Node[] => parts.map((p) => (typeof p === "string" ? document.createTextNode(p) : el("b", "", p.b)));
const textOf = (r: RepoSnapshot) => (r.op ? opText(r.op) : PLAIN_TEXT);

/** 合并 / 变基进行中的横幅：在做什么、还剩几个冲突、Resolve… / Skip / Abort */
function buildBanner(r: RepoSnapshot): HTMLElement {
  const t = textOf(r);
  const nc = r.conflicts?.length ?? 0;
  const b = el("div", `mbar${nc ? "" : " ok"}`);
  const line = el("div", "t");
  line.append(icon(nc ? "warning" : "check"), el("span"));
  line.lastElementChild!.append(...segs(nc || r.op ? t.banner : ["All conflicts resolved"]));
  b.appendChild(line);
  if (t.sub) {
    const sub = el("div", "s");
    sub.append(...segs(t.sub));
    b.appendChild(sub);
  }
  b.appendChild(
    el(
      "div",
      "s",
      nc
        ? `${plural(nc, "conflict")} to resolve`
        : r.op?.kind === "rebase"
          ? "All conflicts resolved. Continue the rebase below."
          : `All conflicts resolved. Commit to finish the ${t.what}.`,
    ),
  );
  const bb = el("div", "bb");
  const btn = (label: string, act: string, primary = false): HTMLElement => {
    const x = el("button", `sbtn${primary ? " p" : ""}`);
    x.type = "button";
    x.dataset.op = act;
    // 放弃合并：前面加个 ×，一眼看出是取消
    if (act === "abort") {
      x.classList.add("abort");
      x.title = `${label}: discard this ${textOf(r).what} and go back to where you were`;
      x.appendChild(icon("close"));
    }
    x.appendChild(el("span", "", label));
    return x;
  };
  if (nc) bb.appendChild(btn("Resolve…", "resolve", true));
  if (t.skip) bb.appendChild(btn(t.skip, "skip"));
  if (r.op) bb.appendChild(btn(t.abort, "abort"));
  if (bb.childElementCount) b.appendChild(bb);
  return b;
}

// ================================================================ 渲染

function render(): void {
  const keepScroll = changesEl.scrollTop;
  const multi = isMulti();
  const focus = new Set(focusRoots());
  const focused = focus.size > 0;
  app.classList.toggle("multi", multi);
  app.classList.toggle("focus", multi && focused);
  app.classList.toggle("overview", multi && !focused);
  app.classList.toggle("clean", focused && focusedRepos().every((r) => !r.changes.length));

  nodes = [];
  const order: HTMLElement[] = [];
  for (const r of snap.repos) {
    const b = blockFor(r.root);
    const isCur = focus.has(r.root);
    b.el.classList.toggle("cur", isCur);
    b.el.classList.remove("rs-C", "rs-M", "rs-U");
    const st = repoState(r);
    if (st) b.el.classList.add(`rs-${st}`);
    b.head.replaceChildren(...buildHead(r, isCur));
    clearTimeout(b.clearTimer);
    if (isCur) {
      const body = buildBody(r);
      b.bin.replaceChildren(...body.els);
      nodes.push(...body.nodes);
    } else if (b.bin.childElementCount) {
      // 刚取消聚焦：等收起的动画放完再清掉内容
      b.clearTimer = setTimeout(() => {
        if (!focusRoots().includes(r.root)) b.bin.replaceChildren();
      }, 400);
    }
    order.push(b.el);
  }
  const live = new Set(snap.repos.map((r) => r.root));
  for (const [root, b] of blocks) {
    if (!live.has(root)) {
      b.el.remove();
      blocks.delete(root);
    }
  }
  // 顺序不变就不动 DOM（移动元素会打断动画）
  const cur = [...changesEl.querySelectorAll<HTMLElement>(":scope > .repo")];
  if (cur.length !== order.length || cur.some((e, i) => e !== order[i])) changesEl.replaceChildren(...order);
  changesEl.querySelector(":scope > .empty")?.remove();
  if (!snap.repos.length) changesEl.appendChild(el("div", "empty", "No git repository in this workspace"));
  changesEl.scrollTop = keepScroll;

  // 选中项里已经不存在的去掉
  const liveFiles = new Set(nodes.filter((n) => n.kind === "file" && n.row).map((n) => n.key));
  for (const k of [...selected]) if (!liveFiles.has(k)) selected.delete(k);
  for (const r of changesEl.querySelectorAll<HTMLElement>(".row.file")) r.classList.toggle("selected", selected.has(r.dataset.key!));

  // 工具栏
  groupBtn.replaceChildren(icon(persist.group === "flat" ? "tree" : "list"));
  groupBtn.title = persist.group === "flat" ? "Group by Directory" : "Flat List";
  groupBtn.classList.toggle("on", persist.group === "tree");
  expandBtn.disabled = collapseBtn.disabled = !nodes.some((n) => n.collapsed !== undefined);
  groupBtn.disabled = !focused;
  rollbackBtn.disabled = !focusedRepos().some((r) => r.changes.length) || snap.busy;
  updateAllBtn.title = multi ? "Update All Projects (pull)" : "Update Project (pull)";
  fetchBtn.title = multi ? "Fetch All Projects" : "Fetch";
  updateAllBtn.disabled = fetchBtn.disabled = !snap.repos.length;
  const nSync = snap.repos.filter((r) => r.sync).length;
  syncGroup.classList.toggle("setup", !nSync);
  // ▾ 一直在：全局设置的入口（还没配时里面是 Set Workspace Remote Address…）
  syncAllBtn.replaceChildren(icon("sync"), el("span", "", "sync"), ...(nSync > 1 ? [el("span", "cnt2", String(nSync))] : []));
  syncAllBtn.title = nSync
    ? `Sync ${plural(nSync, "project")} from ${snap.syncBase ? snap.syncBase : nSync === 1 ? "its remote machine" : "their remote machines"}`
    : "Sync from a remote machine: set where this workspace is on it (user@host:path)";
  syncAllBtn.disabled = snap.repos.some((r) => r.sync?.busy);

  // 面包屑、总览提示
  crumbInfo.textContent = focus.size > 1 ? `${focus.size} selected` : "";
  const withChanges = snap.repos.filter((r) => r.changes.length).length;
  const behind = snap.repos.filter((r) => r.behind).length;
  idle.replaceChildren(
    el("b", "", "Select a project to commit."),
    document.createTextNode(` ${withChanges} of ${snap.repos.length} have uncommitted changes${behind ? `, ${behind} behind remote` : ""}. `),
    el("span", "hint", `${isMac ? "⌘" : "Ctrl"}-click to commit several projects together.`),
  );
  syncOpMessage();
  renderTarget();
  refreshState();
  applyLayout();
}

/** 聚焦的唯一一个项目正在合并 / 变基时返回它 */
function opRepo(): RepoSnapshot | undefined {
  const rs = focusedRepos();
  return rs.length === 1 && rs[0].op ? rs[0] : undefined;
}

/** 合并 / 变基开始：信息框是空的就填上 git 准备好的信息；结束了：自动填的信息没改过就清掉 */
function syncOpMessage(): void {
  let changed = false;
  for (const [root, f] of Object.entries(persist.opFilled)) {
    if (repoOf(root)?.op) continue;
    if (persist.drafts[root] === f.message) delete persist.drafts[root];
    if (draftKey() === root && msg.value === f.message) msg.value = "";
    delete persist.opFilled[root];
    changed = true;
  }
  const r = opRepo();
  if (r?.op) {
    const k = `${r.op.kind}|${r.op.other}|${r.op.commit?.hash ?? ""}`;
    const prev = persist.opFilled[r.root];
    if (prev?.key !== k) {
      if (!msg.value.trim() || msg.value === prev?.message) msg.value = r.op.message;
      persist.opFilled[r.root] = { key: k, message: r.op.message };
      changed = true;
    }
    if (amendChk.checked) {
      amendChk.checked = false;
      persist.amend = false;
      changed = true;
    }
  }
  if (changed) saveDraft();
}

/** 提交框顶上的「COMMIT TO」：一个项目时只写分支（项目名在上面高亮的那一行），几个项目时每个一行 */
function renderTarget(): void {
  const repos = focusedRepos().filter((r) => r.changes.length || r.op);
  target.replaceChildren();
  if (!repos.length) return;
  target.appendChild(el("div", "lbl", "Commit to"));
  for (const r of repos) {
    const line = el("div", "t");
    if (repos.length > 1) line.append(icon("repo", "ricon"), el("span", "tname", r.label));
    const br = el("span", "tbr");
    br.append(icon("branch"), el("span", "", r.op?.branch ?? r.branch ?? "detached HEAD"));
    const n = r.changes.filter((c) => c.checked).length;
    line.append(br, el("span", "tcount", r.op ? opText(r.op).target : plural(n, "file")));
    target.appendChild(line);
  }
}

function buildRow(n: RowNode): HTMLElement {
  const r = el("div", `row ${n.kind}`);
  r.dataset.key = n.key;
  r.style.paddingLeft = `${4 + n.depth * 16}px`;
  if (n.more) {
    r.classList.add("more");
    const b = el("button", "show-more", `Show ${plural(n.more, "more file")}`);
    b.type = "button";
    b.title = "Only the first files are listed to keep the view fast; checking the group includes all of them";
    r.appendChild(b);
    return r;
  }
  if (n.collapsed !== undefined) {
    const t = el("span", `twisty${n.collapsed ? "" : " open"}`);
    t.appendChild(icon("chevron"));
    t.dataset.twisty = "1";
    r.appendChild(t);
  } else {
    r.appendChild(el("span", "twisty"));
  }
  if (n.files.length) {
    const cb = r.appendChild(checkbox(n.checked));
    if (n.locked) {
      cb.classList.add("lock");
      cb.title = "Included: a merge commit must contain all changes";
    }
  }
  if (n.kind === "dir") r.appendChild(folderIconEl(n.label.split("/").pop() ?? n.label, !n.collapsed));
  if (n.kind === "file") {
    r.appendChild(fileIconEl(n.label));
    r.classList.add(`s-${n.row!.status === "?" ? "U2" : n.row!.status}`);
    if (selected.has(n.key)) r.classList.add("selected");
  }
  const name = el("span", "name", n.label);
  r.appendChild(name);
  if (n.count !== undefined) r.appendChild(el("span", "count", plural(n.count, "file") + (n.kind === "group" && n.locked && n.files.length ? " · all included" : "")));
  if (n.dim) {
    const d = el("span", "dim", n.dim);
    d.title = n.dim;
    r.appendChild(d);
  } else r.appendChild(el("span", "tool-spacer"));
  // 悬停出现的按钮：冲突文件是 取你的 / 取他们的 / 合并；解决过的可以重新打开冲突；其它是回滚（合并进行中已跟踪的不能回滚）
  const repo = n.root ? repoOf(n.root) : undefined;
  const rowOf = (f: FileRef): ChangeRow | undefined => repoOf(f.root)?.changes.find((c) => c.path === f.path);
  const facts = el("span", "facts");
  if (n.kind === "file" && n.row!.status === "U" && repo) {
    const t = textOf(repo);
    const info = repo.conflicts?.find((c) => c.path === n.row!.path);
    facts.append(actBtn("yours", `${t.acceptYours} (${t.yoursDetail})`, "c-ours"), actBtn("theirs", `${t.acceptTheirs} (${t.theirsDetail})`, "c-theirs"));
    if (info && !info.binary && info.yours !== "Deleted" && info.theirs !== "Deleted") facts.appendChild(actBtn("merge", "Merge…", "c-merge"));
  } else {
    if (n.kind === "file" && repo?.op?.reopenable.includes(n.row!.path)) facts.appendChild(actBtn("rollback", "Reopen Conflict (undo the resolution)", "c-reopen"));
    const rollable = n.files.filter((f) => {
      const c = rowOf(f);
      return c && c.status !== "U" && !c.locked;
    });
    if (rollable.length) {
      const allNew = rollable.every((f) => rowOf(f)?.status === "?");
      facts.appendChild(actBtn("rollback", n.kind === "file" ? (allNew ? "Delete…" : "Rollback…") : allNew ? "Delete All…" : "Rollback All…", "rollback-row"));
    }
  }
  if (facts.childElementCount) r.appendChild(facts);
  if (n.kind === "file") {
    const st = n.row!.status;
    r.title = `${{ A: "Added", M: "Modified", D: "Deleted", R: "Renamed", T: "Type changed", U: "Conflict", "?": "Unversioned" }[st]}: ${n.row!.oldPath ? `${n.row!.oldPath} → ` : ""}${n.row!.path}\n${st === "U" ? "Double-click to merge" : "Double-click to show the diff"}`;
  }
  return r;
}

function checkedCount(): { checked: number; total: number } {
  let checked = 0;
  let total = 0;
  for (const r of focusedRepos()) {
    total += r.changes.length;
    checked += r.changes.filter((c) => c.checked).length;
  }
  return { checked, total };
}

/** 提交按钮、提示行的状态 */
function refreshState(): void {
  const { checked, total } = checkedCount();
  const repos = focusedRepos();
  const withChanges = repos.filter((r) => r.changes.length).length;
  const several = withChanges > 1;
  const hasRepo = repos.length > 0;
  const op = opRepo();
  const t = op ? textOf(op) : null;
  const conflicts = repos.reduce((n, r) => n + (r.conflicts?.length ?? 0), 0);
  // 合并 / 变基进行中不能修订上一个提交
  amendRow.hidden = repos.some((r) => r.op);
  info.classList.toggle("warn", conflicts > 0);
  if (!hasRepo) info.textContent = "";
  else if (snap.busy) info.textContent = "Working…";
  else if (conflicts) {
    const link = el("a", "", "Resolve…");
    link.dataset.op = "resolve";
    info.replaceChildren(document.createTextNode(`${plural(conflicts, "conflict")} left · `), link);
  } else if (op?.op?.kind === "rebase") info.textContent = `Continues the rebase with this message${op.op.step && op.op.total ? ` (${op.op.step} of ${op.op.total})` : ""}`;
  else if (op) info.textContent = `${plural(total, "file")} · a ${t!.what} commit includes all changes`;
  else if (total === 0) info.textContent = amendChk.checked ? "No changes: amend will only edit the message" : "";
  else info.textContent = `${checked} of ${plural(total, "file")} checked${several ? " · one commit in each project" : ""}`;
  const canCommit = hasRepo && !snap.busy && msg.value.trim() !== "" && !conflicts && (checked > 0 || amendChk.checked || !!op);
  commitBtn.disabled = !canCommit;
  pushBtn.disabled = !canCommit;
  commitBtn.textContent = t ? t.finish : amendChk.checked ? "Amend Commit" : "Commit";
  pushBtn.textContent = t?.finishPush ?? (amendChk.checked ? "Amend and Push" : "Commit and Push");
  pushBtn.hidden = !!t && !t.finishPush;
  skipBtn.hidden = !t?.skip;
  if (t?.skip) skipBtn.textContent = t.skip;
  skipBtn.disabled = snap.busy;
  msg.placeholder = several ? `Commit message (used for all ${withChanges} projects)` : "Commit Message";
  msg.disabled = snap.busy;
}

// ================================================================ 交互

/** 切换聚焦的项目；提交信息草稿跟着项目走 */
function setFocus(roots: string[]): void {
  if (!isMulti()) return;
  saveDraft();
  persist.focus = roots;
  msg.value = persist.drafts[draftKey()] ?? "";
  if (amendChk.checked) {
    amendChk.checked = false;
    persist.amend = false;
    persist.filled = "";
  }
  selected.clear();
  save();
  render();
  changesEl.scrollTop = 0;
  if (roots.length) changesEl.focus({ preventScroll: true });
}

function clickHead(root: string, toggleMode: boolean): void {
  if (!isMulti()) return;
  const cur = focusRoots();
  if (toggleMode) {
    const next = cur.includes(root) ? cur.filter((r) => r !== root) : [...cur, root];
    const order = snap.repos.map((r) => r.root);
    setFocus(next.sort((a, b) => order.indexOf(a) - order.indexOf(b)));
  } else setFocus(cur.length === 1 && cur[0] === root ? [] : [root]);
}

function setAllCollapsed(on: boolean): void {
  // 平铺时可折叠的是分组；按目录分组时折叠目录，分组保持展开才看得到东西
  const set = new Set(persist.collapsed);
  if (on) {
    for (const n of nodes) if (persist.group === "flat" ? n.kind === "group" : n.kind === "dir") set.add(n.key);
  } else {
    const roots = focusRoots();
    for (const k of [...set]) if (roots.some((r) => k.includes(`:${r}:`))) set.delete(k);
  }
  persist.collapsed = [...set];
  save();
  render();
}

const fileNodes = (): RowNode[] => nodes.filter((n) => n.kind === "file" && n.row);

function selectKey(key: string, mode: "single" | "range" | "toggle"): void {
  const files = fileNodes();
  if (mode === "range" && anchorKey) {
    const a = files.findIndex((n) => n.key === anchorKey);
    const b = files.findIndex((n) => n.key === key);
    if (a >= 0 && b >= 0) {
      selected.clear();
      for (let i = Math.min(a, b); i <= Math.max(a, b); i++) selected.add(files[i].key);
    }
  } else if (mode === "toggle") {
    if (selected.has(key)) selected.delete(key);
    else selected.add(key);
    anchorKey = key;
  } else {
    selected.clear();
    selected.add(key);
    anchorKey = key;
  }
  for (const r of changesEl.querySelectorAll<HTMLElement>(".row.file")) r.classList.toggle("selected", selected.has(r.dataset.key!));
}

const nodeByKey = (key: string): RowNode | undefined => nodes.find((n) => n.key === key);

function toggleCollapsed(key: string): void {
  const set = new Set(persist.collapsed);
  if (set.has(key)) set.delete(key);
  else set.add(key);
  persist.collapsed = [...set];
  save();
  render();
}

function setChecked(files: FileRef[], on: boolean): void {
  // 先在本地改一下，不用等宿主回来才有反应
  const set = new Set(files.map((f) => keyOf(f.root, f.path)));
  for (const r of snap.repos) for (const c of r.changes) if (set.has(keyOf(r.root, c.path))) c.checked = on;
  render();
  send({ type: "setChecked", items: files, on });
}

function selectedFiles(): FileRef[] {
  return fileNodes()
    .filter((n) => selected.has(n.key))
    .map((n) => ({ root: n.root!, path: n.row!.path }));
}

/** 工具栏的回滚：选中的文件；没选中时回滚勾选的文件（只在聚焦的项目里） */
function rollback(): void {
  let items = selectedFiles();
  if (!items.length) {
    items = focusedRepos().flatMap((r) => r.changes.filter((c) => c.checked && !c.locked).map((c) => ({ root: r.root, path: c.path })));
  }
  if (!items.length) return;
  send({ type: "rollback", items });
}

/** 单击文件：选中；差异已经开着时（且是普通单击，不是多选）顺便把差异切到这个文件 */
function clickFile(n: RowNode, mode: "single" | "range" | "toggle", byMouse = false): void {
  selectKey(n.key, mode);
  if (mode !== "single" || !n.row) return;
  // 冲突文件：单击就打开它的合并编辑器（开着就切过去），焦点留在列表里，接着点下一个就切换
  if (n.row.status === "U") {
    if (byMouse) send({ type: "conflictAction", root: n.root!, paths: [n.row.path], action: "open" });
    return;
  }
  if (diffOpen) send({ type: "openDiff", item: { root: n.root!, path: n.row.path } });
}

/** 分支名上的菜单：先向宿主要分支列表，回来了再弹 */
let branchAnchor: { root: string; el: HTMLElement } | null = null;

function openBranchMenu(root: string, current: string | null, local: string[], remote: string[]): void {
  const anchor = branchAnchor?.root === root && branchAnchor.el.isConnected ? branchAnchor.el : blocks.get(root)?.head.querySelector<HTMLElement>(".branch");
  branchAnchor = null;
  if (!anchor) return;
  const items: MenuItem[] = [{ value: "new", label: "New Branch…" }];
  for (const b of local) items.push({ value: `l:${b}`, label: b, group: "Local Branches" });
  for (const b of remote) items.push({ value: `r:${b}`, label: b, group: "Remote Branches" });
  new PopupMenu({
    anchor,
    items,
    selected: current ? `l:${current}` : undefined,
    searchable: items.length > 10,
    minWidth: 240,
    onPick: (v) => {
      if (v === "new") send({ type: "repoAction", root, action: "newBranch" });
      else if (v !== `l:${current}`) send({ type: "checkout", root, branch: v.slice(2), remote: v.startsWith("r:") });
    },
  }).open();
}

/** 行上的按钮（其余 data-act 是项目行的操作） */
const ROW_ACTS = new Set(["rollback-row", "c-ours", "c-theirs", "c-merge", "c-reopen"]);

const REPO_MENU: MenuItem[] = [
  { value: "update", label: "Update", hint: "pull" },
  { value: "push", label: "Push…" },
  { value: "fetch", label: "Fetch" },
  { value: "newBranch", label: "New Branch…", separator: true },
  { value: "log", label: "Show in Git Log" },
  { value: "terminal", label: "Open in Terminal" },
];

/** 项目的菜单：在同步时有「从 xx 同步 / 这个项目自己的地址 / 不同步这个项目」（工作区地址不在这里，在工具栏 sync 旁边的 ▾），没在同步时有「Sync from Remote…」 */
function repoMenu(root: string): MenuItem[] {
  const r = repoOf(root);
  const items = REPO_MENU.map((x) => ({ ...x }));
  const at = items.findIndex((x) => x.value === "newBranch");
  const sync: MenuItem[] = r?.sync
    ? [
        { value: "s:sync", label: `Sync from ${r.sync.host}`, separator: true },
        { value: "s:path", label: r.sync.own ? "This Project's Address (Custom)…" : "This Project's Address…" },
        { value: "s:remove", label: "Don't Sync This Project" },
      ]
    : // 工作区地址在工具栏 sync 旁边的 ▾ 里配；这里只管这个项目：关掉过的重新同步，没有工作区地址时给它单独配地址
      [{ value: snap.syncBase ? "s:enable" : "s:path", label: snap.syncBase ? "Sync This Project" : "Sync from Remote…", separator: true }];
  items.splice(at, 0, ...sync);
  return items;
}
function pickRepoMenu(root: string, v: string): void {
  if (v.startsWith("s:")) send({ type: "syncAction", root, action: v.slice(2) as SyncAction });
  else send({ type: "repoAction", root, action: v as RepoAction });
}

function repoAct(root: string, act: string, anchor: HTMLElement): void {
  if (act === "more") new PopupMenu({ anchor, items: repoMenu(root), minWidth: 200, onPick: (v) => pickRepoMenu(root, v) }).open();
  else send({ type: "repoAction", root, action: act as RepoAction });
}

changesEl.addEventListener("click", (e) => {
  const t = e.target as HTMLElement;
  // 项目行、操作条
  const head = t.closest<HTMLElement>(".rhead");
  const block = t.closest<HTMLElement>(".repo");
  const actEl = t.closest<HTMLElement>("[data-act]");
  const syncEl = t.closest<HTMLElement>("[data-sync]");
  if (syncEl && block) {
    if (!(syncEl as HTMLButtonElement).disabled) send({ type: "syncAction", root: block.dataset.root!, action: syncEl.dataset.sync as SyncAction });
    return;
  }
  const opEl = t.closest<HTMLElement>("[data-op]");
  if (opEl && block) {
    send({ type: "opAction", root: block.dataset.root!, action: opEl.dataset.op as "resolve" | "abort" | "skip" });
    return;
  }
  if (actEl && block && !ROW_ACTS.has(actEl.dataset.act!)) {
    repoAct(block.dataset.root!, actEl.dataset.act!, actEl);
    return;
  }
  if (head) {
    const br = t.closest<HTMLElement>("[data-branch]");
    if (br) {
      branchAnchor = { root: head.dataset.root!, el: br };
      send({ type: "listBranches", root: head.dataset.root! });
      return;
    }
    clickHead(head.dataset.root!, e.metaKey || e.ctrlKey);
    return;
  }
  // 改动行
  const row = t.closest<HTMLElement>(".row");
  if (!row) return;
  if (row.classList.contains("more")) {
    // 「Show N more files」：这个分组全部画出来
    if (t.closest(".show-more")) {
      expandedGroups.add(row.dataset.key!.slice("more:".length));
      render();
    }
    return;
  }
  const n = nodeByKey(row.dataset.key!);
  if (!n) return;
  if (actEl?.dataset.act === "rollback-row") {
    send({ type: "rollback", items: n.files });
    return;
  }
  if (actEl?.dataset.act?.startsWith("c-")) {
    send({ type: "conflictAction", root: n.root!, paths: n.files.map((f) => f.path), action: actEl.dataset.act.slice(2) as ConflictAction });
    return;
  }
  if (t.closest("[data-cb]")) {
    if (n.locked) showLockHint();
    else if (n.files.length) setChecked(n.files, n.checked !== 1);
    return;
  }
  if (n.kind === "file") {
    clickFile(n, e.shiftKey ? "range" : e.metaKey || e.ctrlKey ? "toggle" : "single", true);
  } else if (n.collapsed !== undefined) {
    toggleCollapsed(n.key);
  }
});

changesEl.addEventListener("dblclick", (e) => {
  const row = (e.target as HTMLElement).closest<HTMLElement>(".row.file");
  if (!row || (e.target as HTMLElement).closest("[data-cb], [data-act]")) return;
  const n = nodeByKey(row.dataset.key!);
  if (n?.row) openRow(n);
});

/** 点了锁住的勾选框：在提示行说明为什么不能取消（几秒后恢复） */
let lockHintTimer: ReturnType<typeof setTimeout> | undefined;
function showLockHint(): void {
  const r = focusedRepos().find((x) => x.op);
  const what = r?.op ? textOf(r).what : "merge";
  info.classList.add("warn");
  info.textContent = `All changes are included: git cannot commit only part of a ${what}. To leave a file out, roll it back first.`;
  clearTimeout(lockHintTimer);
  lockHintTimer = setTimeout(() => refreshState(), 5000);
}

/** 双击 / 回车：冲突文件打开合并编辑器，其它看差异 */
function openRow(n: RowNode): void {
  if (!n.row) return;
  if (n.row.status === "U") send({ type: "conflictAction", root: n.root!, paths: [n.row.path], action: "merge" });
  else send({ type: "openDiff", item: { root: n.root!, path: n.row.path } });
}

/** 在鼠标位置弹菜单：用一个 1×1 的隐形锚点 */
function menuAt(x: number, y: number, items: MenuItem[], onPick: (v: string) => void): void {
  const anchor = el("div", "menu-anchor");
  anchor.style.cssText = `position:fixed;left:${x}px;top:${y - 4}px;width:1px;height:1px`;
  document.body.appendChild(anchor);
  new PopupMenu({ anchor, items, minWidth: 180, onPick, onClose: () => anchor.remove() }).open();
}

changesEl.addEventListener("contextmenu", (e) => {
  const head = (e.target as HTMLElement).closest<HTMLElement>(".rhead");
  if (head) {
    e.preventDefault();
    const root = head.dataset.root!;
    menuAt(e.clientX, e.clientY, repoMenu(root), (v) => pickRepoMenu(root, v));
    return;
  }
  const row = (e.target as HTMLElement).closest<HTMLElement>(".row.file");
  if (!row) return;
  e.preventDefault();
  const n = nodeByKey(row.dataset.key!);
  if (!n?.row) return;
  if (!selected.has(n.key)) selectKey(n.key, "single");
  const sel = selectedFiles();
  const single = sel.length === 1;
  const items: MenuItem[] = [];
  const repo = repoOf(n.root!);
  const t = repo ? textOf(repo) : PLAIN_TEXT;
  const allConflicts = sel.every((f) => repoOf(f.root)?.changes.find((c) => c.path === f.path)?.status === "U") && sel.every((f) => f.root === n.root);
  if (allConflicts) {
    if (single) items.push({ value: "c-merge", label: "Merge…", hint: "Enter" });
    items.push({ value: "c-ours", label: t.acceptYours }, { value: "c-theirs", label: t.acceptTheirs, separator: single });
    if (single) items.push({ value: "open", label: "Open File" });
  } else if (single) {
    if (repo?.op?.reopenable.includes(n.row.path)) items.push({ value: "c-reopen", label: "Reopen Conflict" });
    items.push({ value: "diff", label: "Show Diff", hint: "Enter" });
    if (n.row.status !== "D") items.push({ value: "open", label: "Open File" });
    items.push({ value: "history", label: "Show History" });
  }
  if (!allConflicts) items.push({ value: "check", label: sel.length > 1 ? `Check ${sel.length} Files` : "Check" });
  if (!allConflicts && !sel.every((f) => repoOf(f.root)?.changes.find((c) => c.path === f.path)?.locked)) items.push({ value: "uncheck", label: sel.length > 1 ? `Uncheck ${sel.length} Files` : "Uncheck" });
  const statuses = sel.map((f) => nodeByKey(keyOf(f.root, f.path))?.row?.status);
  const rows = sel.map((f) => nodeByKey(keyOf(f.root, f.path))?.row);
  if (rows.some((c) => c && c.status !== "U" && !c.locked)) {
    const allNew = statuses.every((s) => s === "?");
    items.push({ value: "rollback", label: `${allNew ? "Delete" : "Rollback"}${sel.length > 1 ? ` ${sel.length} Files` : ""}…` });
  }
  menuAt(e.clientX, e.clientY, items, (v) => {
    if (v.startsWith("c-")) send({ type: "conflictAction", root: n.root!, paths: sel.map((f) => f.path), action: v.slice(2) as ConflictAction });
    else if (v === "diff") send({ type: "openDiff", item: sel[0] });
    else if (v === "open") send({ type: "openFile", item: sel[0] });
    else if (v === "history") send({ type: "fileHistory", item: sel[0] });
    else if (v === "check") setChecked(sel, true);
    else if (v === "uncheck") setChecked(sel, false);
    else if (v === "rollback") send({ type: "rollback", items: sel });
  });
});

changesEl.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && isMulti() && focusRoots().length) {
    e.preventDefault();
    setFocus([]);
    return;
  }
  const files = fileNodes();
  if (!files.length) return;
  const cur = files.findIndex((n) => selected.has(n.key) && n.key === anchorKey);
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    const next = Math.min(files.length - 1, Math.max(0, (cur < 0 ? (e.key === "ArrowDown" ? -1 : files.length) : cur) + (e.key === "ArrowDown" ? 1 : -1)));
    clickFile(files[next], e.shiftKey ? "range" : "single");
    changesEl.querySelector(`.row.file.selected[data-key="${CSS.escape(files[next].key)}"]`)?.scrollIntoView({ block: "nearest" });
    if (e.shiftKey) anchorKey = anchorKey || files[next].key;
  } else if (e.key === "Enter" && selected.size) {
    e.preventDefault();
    const f = selectedFiles()[0];
    const node = f && nodeByKey(keyOf(f.root, f.path));
    if (node) openRow(node);
  } else if (e.key === " " && selected.size) {
    e.preventDefault();
    const sel = selectedFiles();
    if (sel.every((f) => repoOf(f.root)?.changes.find((c) => c.path === f.path)?.locked)) {
      showLockHint();
      return;
    }
    const allOn = sel.every((f) => repoOf(f.root)?.changes.find((c) => c.path === f.path)?.checked);
    setChecked(sel, !allOn);
  }
});

// 分隔条：拖动调整提交信息区的高度；双击恢复默认
splitter.title = "Drag to resize · double-click to reset";
splitter.addEventListener("dblclick", () => {
  persist.msgHeight = 280;
  applyLayout();
  save();
});
splitter.addEventListener("mousedown", (e) => {
  e.preventDefault();
  const startY = e.clientY;
  const startH = msgPane.getBoundingClientRect().height;
  splitter.classList.add("active");
  document.body.style.cursor = "row-resize";
  const move = (ev: MouseEvent): void => {
    persist.msgHeight = Math.round(Math.min(Math.max(minMsgHeight(), startH - (ev.clientY - startY)), Math.max(minMsgHeight(), app.clientHeight - 140)));
    applyLayout();
  };
  const up = (): void => {
    document.removeEventListener("mousemove", move);
    document.removeEventListener("mouseup", up);
    splitter.classList.remove("active");
    document.body.style.cursor = "";
    save();
  };
  document.addEventListener("mousemove", move);
  document.addEventListener("mouseup", up);
});

// ---------------------------------------------------------------- 提交信息

function commit(push: boolean): void {
  if (commitBtn.disabled) return;
  send({ type: "commit", message: msg.value, amend: amendChk.checked, push, roots: focusRoots() });
}

function saveDraft(): void {
  if (msg.value) persist.drafts[draftKey()] = msg.value;
  else delete persist.drafts[draftKey()];
  save();
}

msg.addEventListener("input", () => {
  saveDraft();
  refreshState();
});
msg.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (isMac ? e.metaKey : e.ctrlKey)) {
    e.preventDefault();
    commit(false);
  }
});
amendChk.addEventListener("change", () => {
  persist.amend = amendChk.checked;
  if (!amendChk.checked && persist.filled && msg.value === persist.filled) msg.value = "";
  persist.filled = "";
  saveDraft();
  refreshState();
  send({ type: "amendToggled", on: amendChk.checked, message: msg.value, roots: focusRoots() });
});
commitBtn.addEventListener("click", () => commit(false));
skipBtn.addEventListener("click", () => {
  const r = opRepo();
  if (r) send({ type: "opAction", root: r.root, action: "skip" });
});
info.addEventListener("click", (e) => {
  const r = focusedRepos().find((x) => x.conflicts?.length);
  if (r && (e.target as HTMLElement).closest("[data-op]")) send({ type: "opAction", root: r.root, action: "resolve" });
});
pushBtn.addEventListener("click", () => commit(true));
historyBtn.addEventListener("click", () => send({ type: "openLog" }));

function setMessage(text: string): void {
  msg.value = text;
  saveDraft();
  refreshState();
  msg.focus();
}

// ================================================================ 消息

let firstSnapshot = true;

window.addEventListener("message", (ev: MessageEvent<CommitToWebview>) => {
  const m = ev.data;
  switch (m.type) {
    case "snapshot":
      snap = m.snapshot;
      if (firstSnapshot) {
        // 第一次拿到项目列表：草稿按聚焦的项目重新对上；重开窗口时不播展开 / 收起的动画
        firstSnapshot = false;
        app.classList.add("no-anim");
        msg.value = persist.drafts[draftKey()] ?? "";
        render();
        requestAnimationFrame(() => requestAnimationFrame(() => app.classList.remove("no-anim")));
      } else render();
      break;
    case "setMessage":
      if (!msg.value.trim() && amendChk.checked) {
        setMessage(m.message);
        persist.filled = m.message;
        save();
      }
      break;
    case "committed":
      msg.value = "";
      amendChk.checked = false;
      persist.amend = false;
      persist.filled = "";
      saveDraft();
      refreshState();
      break;
    case "focus":
      msg.focus();
      break;
    case "syncProgress": {
      const r = repoOf(m.root);
      if (r?.sync) r.sync.pct = m.pct;
      const bar = changesEl.querySelector<HTMLElement>(`[data-pline="${CSS.escape(m.root)}"] > span`);
      if (bar) {
        bar.parentElement!.classList.remove("ind");
        bar.style.width = `${m.pct}%`;
      }
      const chipText = changesEl.querySelector<HTMLElement>(`[data-sync-pct="${CSS.escape(m.root)}"] > span:last-child`);
      if (chipText) chipText.textContent = `Syncing ${m.pct}%`;
      break;
    }
    case "focusRepo":
      if (isMulti() && !(focusRoots().length === 1 && focusRoots()[0] === m.root)) setFocus([m.root]);
      msg.focus();
      msg.classList.add("flash");
      setTimeout(() => msg.classList.remove("flash"), 1300);
      break;
    case "diffOpen":
      diffOpen = m.open;
      break;
    case "branches":
      openBranchMenu(m.root, m.current, m.local, m.remote);
      break;
    case "update":
      updateBtn.hidden = !m.info;
      updateBtn.replaceChildren();
      if (m.info) {
        updateBtn.append(icon("download"), el("span", "update-text", `Update v${m.info.version}`));
        updateBtn.title = `Version ${m.info.version} is available (you have ${m.info.current}). Click to update.`;
      }
      break;
    case "test":
      if (__TEST__) void runTest(m.action, m.arg);
      break;
  }
});

// ================================================================ e2e 测试钩子

function report(): unknown {
  const text = (r: HTMLElement): string => {
    const cb = r.querySelector("[data-cb]");
    const box = cb ? (cb.classList.contains("on") ? "[x] " : cb.classList.contains("mixed") ? "[-] " : "[ ] ") : "";
    const parts = [...r.querySelectorAll(".name, .count, .dim, .show-more")].map((e) => e.textContent ?? "");
    return `${box}${parts.join(" ")}`.trim();
  };
  const style = (r: Element | null, prop: string): string => (r ? getComputedStyle(r)[prop as "color"] : "");
  const firstFile = changesEl.querySelector(".repo.cur .row.file .name");
  const heads = [...changesEl.querySelectorAll<HTMLElement>(".rhead")];
  return {
    rows: [...changesEl.querySelectorAll<HTMLElement>(".repo.cur .rbody .row")].map(text),
    // 项目行：名字 分支 徽标
    heads: heads.map((h) => [h.querySelector(".pname")?.textContent, h.querySelector(".bn")?.textContent, ...[...h.querySelectorAll(".badges .pill")].map((p) => p.textContent)].join(" ")),
    headColors: Object.fromEntries(heads.map((h) => [h.querySelector(".pname")?.textContent, style(h.querySelector(".pname"), "color")])),
    focus: focusRoots(),
    mode: app.classList.contains("overview") ? "overview" : app.classList.contains("focus") ? "focus" : "single",
    target: [...target.querySelectorAll(".t")].map((t) => t.textContent),
    msgVisible: !app.classList.contains("overview") && !app.classList.contains("clean"),
    selected: [...changesEl.querySelectorAll<HTMLElement>(".row.selected")].map(text),
    group: persist.group,
    diffOpen,
    update: { visible: !updateBtn.hidden, text: updateBtn.textContent, title: updateBtn.title },
    message: msg.value,
    amend: amendChk.checked,
    info: info.textContent,
    commitDisabled: commitBtn.disabled,
    pushDisabled: pushBtn.disabled,
    commitLabel: commitBtn.textContent,
    pushLabel: pushBtn.hidden ? "" : pushBtn.textContent,
    skipLabel: skipBtn.hidden ? "" : skipBtn.textContent,
    amendVisible: !amendRow.hidden,
    banner: [...changesEl.querySelectorAll<HTMLElement>(".repo.cur .mbar")].map((b) => [...b.querySelectorAll(".t, .s")].map((x) => x.textContent).join(" / ")),
    bannerButtons: [...changesEl.querySelectorAll<HTMLElement>(".repo.cur .mbar [data-op]")].map((b) => b.textContent),
    locked: [...changesEl.querySelectorAll(".repo.cur .cb.lock")].length,
    sync: Object.fromEntries(
      snap.repos.filter((r) => r.sync).map((r) => [
        r.label,
        {
          busy: r.sync!.busy,
          card: r.sync!.card?.kind ?? null,
          cardText: changesEl.querySelector(`.repo[data-root="${CSS.escape(r.root)}"] .sc`)?.textContent ?? "",
          attn: r.sync!.attn,
          last: r.sync!.last,
        },
      ]),
    ),
    syncAllVisible: !syncGroup.classList.contains("setup"),
    syncMenu: syncMenuBtn.hidden ? null : syncSettingsItems().map((i) => i.label),
    syncMenuOpen: !!syncMenu?.isOpen,
    repoMenus: Object.fromEntries(snap.repos.map((r) => [r.label, repoMenu(r.root).filter((i) => i.value.startsWith("s:")).map((i) => i.label)])),
    // 每个项目行悬停时的按钮（看推送 / 同步按钮在不在）
    acts: Object.fromEntries([...changesEl.querySelectorAll<HTMLElement>(".rhead")].map((h) => [h.querySelector(".pname")?.textContent, [...h.querySelectorAll<HTMLElement>(".acts .act")].map((a) => a.dataset.act ?? `sync:${a.dataset.sync}`)])),
    chips: [...changesEl.querySelectorAll<HTMLElement>(".repo.cur .abar .chip")].map((c) => c.textContent),
    conflictActs: [...changesEl.querySelectorAll<HTMLElement>(".repo.cur [data-act^='c-']")].map((b) => `${b.closest<HTMLElement>(".row")?.querySelector(".name")?.textContent}:${b.dataset.act}`),
    busy: snap.busy,
    // 外观：文件名按状态着色、文件类型图标
    firstFileColor: style(firstFile, "color"),
    foreground: style(document.body, "color"),
    fileIcons: [...changesEl.querySelectorAll<HTMLElement>(".row.file .fi")].map((e) => e.dataset.icon ?? ""),
    folderIcons: [...changesEl.querySelectorAll<HTMLElement>(".row.dir .fi")].map((e) => e.dataset.icon ?? ""),
    height: { list: changesEl.clientHeight, message: msgPane.clientHeight, min: minMsgHeight(), buttonsVisible: buttons.getBoundingClientRect().bottom <= msgPane.getBoundingClientRect().bottom + 1 },
    menu: menuState(),
  };
}

async function runTest(action: string, arg: unknown): Promise<void> {
  await new Promise((r) => setTimeout(r, 30));
  switch (action) {
    case "focus":
      // arg：项目路径（或路径数组）；空数组回到总览
      setFocus(Array.isArray(arg) ? (arg as string[]) : [arg as string]);
      break;
    case "repoAct": {
      // 项目行上的按钮 / 徽标（update、push、fetch……）
      const a = arg as { root: string; act: string };
      const head = blocks.get(a.root)?.head;
      if (head) repoAct(a.root, a.act, head);
      break;
    }
    case "updateAll":
      updateAllBtn.click();
      break;
    case "clickBranch":
      blocks.get(arg as string)?.head.querySelector<HTMLElement>(".branch")?.click();
      break;
    case "pickMenu":
      clickMenuItem(arg as string);
      break;
    case "clickHead": {
      const a = arg as { root: string; toggle?: boolean };
      clickHead(a.root, !!a.toggle);
      break;
    }
    case "toggle": {
      // 勾选 / 取消某个文件或某一行（按显示文字里的文件名或分组名匹配）
      const n = nodes.find((x) => (x.kind === "file" ? x.row?.path === arg : x.label === arg));
      if (n) setChecked(n.files, n.checked !== 1);
      break;
    }
    case "click": {
      const a = arg as { path: string; mode?: "single" | "range" | "toggle" };
      const n = nodes.find((x) => x.row?.path === a.path);
      if (n) clickFile(n, a.mode ?? "single");
      break;
    }
    case "collapse": {
      const n = nodes.find((x) => x.label === arg && x.collapsed !== undefined);
      if (n) toggleCollapsed(n.key);
      break;
    }
    case "group":
      persist.group = arg as "flat" | "tree";
      save();
      render();
      break;
    case "setMessage":
      msg.value = arg as string;
      msg.dispatchEvent(new Event("input", { bubbles: true }));
      break;
    case "amend":
      amendChk.checked = arg as boolean;
      amendChk.dispatchEvent(new Event("change", { bubbles: true }));
      break;
    case "open": {
      // 双击：打开某个文件的差异
      const n = nodes.find((x) => x.row?.path === arg);
      if (n) {
        selectKey(n.key, "single");
        send({ type: "openDiff", item: { root: n.root!, path: n.row!.path } });
      }
      break;
    }
    case "openLog":
      historyBtn.click();
      break;
    case "clickUpdate":
      updateBtn.click();
      break;
    case "clickCommit":
      commitBtn.click();
      break;
    case "rollback":
      rollbackBtn.click();
      break;
    case "clickFile": {
      // 鼠标单击文件行（冲突文件会打开合并编辑器）
      const n = nodes.find((x) => x.row?.path === arg);
      if (n) clickFile(n, "single", true);
      break;
    }
    case "rowAct": {
      // 冲突文件行上的按钮：{ path, act: "c-ours" | "c-theirs" | "c-merge" | "c-reopen" }
      const a = arg as { path: string; act: string };
      const row = [...changesEl.querySelectorAll<HTMLElement>(".repo.cur .row.file")].find((r) => nodeByKey(r.dataset.key!)?.row?.path === a.path);
      row?.querySelector<HTMLElement>(`[data-act="${a.act}"]`)?.click();
      break;
    }
    case "banner":
      changesEl.querySelector<HTMLElement>(`.repo.cur .mbar [data-op="${arg as string}"]`)?.click();
      break;
    case "skip":
      skipBtn.click();
      break;
    case "syncAct": {
      // 同步相关：{ root, action }（同步按钮 / 卡片上的按钮），action = "all" 时点工具栏的 sync
      const a = arg as { root: string; action: string };
      if (a.action === "all") syncAllBtn.click();
      else if (a.action === "menu") syncMenuBtn.click();
      else if (a.action === "outside") {
        // 在菜单外面按下鼠标（点列表空白处）
        const t = changesEl;
        t.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
        t.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      } else {
        const btn = blocks.get(a.root)?.el.querySelector<HTMLElement>(`[data-sync="${a.action}"]`);
        if (btn) btn.click();
        else send({ type: "syncAction", root: a.root, action: a.action as SyncAction });
      }
      break;
    }
    case "clickCheckbox": {
      // 点某个文件 / 分组的勾选框（arg：文件路径或分组名）
      const row = [...changesEl.querySelectorAll<HTMLElement>(".repo.cur .row")].find((r) => {
        const n = nodeByKey(r.dataset.key!);
        return n && (n.row?.path === arg || (n.kind === "group" && n.label === arg));
      });
      row?.querySelector<HTMLElement>("[data-cb]")?.click();
      break;
    }
    case "showMore":
      changesEl.querySelector<HTMLElement>(".repo.cur .show-more")?.click();
      break;
    case "dragSplitter": {
      // 拖动分隔条：arg = 往上拖多少像素
      const r = splitter.getBoundingClientRect();
      const y = r.top + r.height / 2;
      splitter.dispatchEvent(new MouseEvent("mousedown", { clientY: y, bubbles: true }));
      document.dispatchEvent(new MouseEvent("mousemove", { clientY: y - (arg as number), bubbles: true }));
      document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
      break;
    }
  }
  await new Promise((r) => setTimeout(r, 120));
  send({ type: "testReport", report: report() });
}

// 「Synced · 5m ago」这类时间：每分钟刷新一次
setInterval(() => {
  if (snap.repos.some((r) => r.sync)) render();
}, 60_000);

render();
send({ type: "ready" });
