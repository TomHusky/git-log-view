// 左侧「提交」视图的界面（参考 IDEA 的 Commit 工具窗口）：
//   工具栏：刷新 / 回滚 / 分组方式 / 展开 / 折叠
//   改动列表：每个文件一个勾选框 + 文件类型图标 + 按状态着色的文件名 + 灰色的所在目录；分组「更改」「未跟踪的文件」「冲突」
//   下面：修订上次提交、历史信息、提交信息框、提交 / 提交并推送
// 草稿、分组方式、折叠状态、分隔条位置都存在 webview 状态里，重启 VS Code 后还在。

import type { ChangeRow, CommitSnapshot, CommitToHost, CommitToWebview, FileRef, RepoSnapshot } from "../shared/protocol";
import { el, icon, svgIcon, type IconName } from "./dom";
import { fileIconEl, folderIconEl } from "./fileIcons";
import { PopupMenu, type MenuItem } from "./menu";

declare function acquireVsCodeApi(): {
  postMessage(m: unknown): void;
  getState(): unknown;
  setState(s: unknown): void;
};

const vsc = acquireVsCodeApi();
const send = (m: CommitToHost): void => vsc.postMessage(m);
const isMac = navigator.platform.toLowerCase().includes("mac");

interface Persist {
  message: string;
  amend: boolean;
  /** 勾选「修订」时自动填进来的上次提交信息：取消勾选时如果没改过就清掉 */
  filled: string;
  /** flat：平铺（文件名 + 灰色目录，IDEA 的默认）；tree：按目录分组 */
  group: "flat" | "tree";
  collapsed: string[];
  /** 提交信息区的高度（px） */
  msgHeight: number;
}
const persist: Persist = { message: "", amend: false, filled: "", group: "flat", collapsed: [], msgHeight: 190, ...((vsc.getState() as Partial<Persist> | undefined) ?? {}) };
const save = (): void => vsc.setState(persist);

let snap: CommitSnapshot = { repos: [], busy: false };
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
const refreshBtn = toolBtn("refresh", "Refresh", () => send({ type: "refresh" }));
const rollbackBtn = toolBtn("rollback", "Rollback (selected files, or checked files when nothing is selected)", () => rollback());
const groupBtn = toolBtn("tree", "Group by Directory", () => {
  persist.group = persist.group === "flat" ? "tree" : "flat";
  save();
  render();
});
const expandBtn = toolBtn("expand", "Expand All", () => setAllCollapsed(false));
const collapseBtn = toolBtn("collapse", "Collapse All", () => setAllCollapsed(true));
const sep = el("span", "tool-sep");
// 有新版本时才出现，在工具栏最右边（逻辑和 claude-chat 的更新提示一样：点一下重新检查，确认后下载安装）
const updateBtn = el("button", "update-btn");
updateBtn.type = "button";
updateBtn.hidden = true;
updateBtn.addEventListener("click", () => send({ type: "installUpdate" }));
toolbar.append(refreshBtn, rollbackBtn, sep, groupBtn, expandBtn, collapseBtn, el("span", "tool-spacer"), updateBtn);

const changesEl = el("div", "changes");
changesEl.tabIndex = 0;

const splitter = el("div", "splitter");

const msgPane = el("div", "msg-pane");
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
msg.placeholder = "Commit Message";
msg.spellcheck = false;

const info = el("div", "info");
const buttons = el("div", "buttons");
const commitBtn = el("button", "primary", "Commit");
const pushBtn = el("button", "secondary", "Commit and Push…");
commitBtn.title = `${isMac ? "⌘" : "Ctrl"}+Enter`;
buttons.append(commitBtn, pushBtn);
msgPane.append(amendRow, msg, info, buttons);

app.append(toolbar, changesEl, splitter, msgPane);

msg.value = persist.message;
amendChk.checked = persist.amend;

function applyLayout(): void {
  const max = Math.max(150, app.clientHeight - 140);
  msgPane.style.height = `${Math.min(persist.msgHeight, max)}px`;
}
applyLayout();
new ResizeObserver(applyLayout).observe(app);

// ================================================================ 数据 → 行

interface RowNode {
  kind: "repo" | "group" | "dir" | "file";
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
}

const GROUPS: { id: string; label: string; test: (c: ChangeRow) => boolean }[] = [
  { id: "conflicts", label: "Merge Conflicts", test: (c) => c.status === "U" },
  { id: "changes", label: "Changes", test: (c) => c.status !== "U" && c.status !== "?" },
  { id: "untracked", label: "Unversioned Files", test: (c) => c.status === "?" },
];
/** 一个分组最多画这么多行（node_modules 没忽略时未跟踪文件可能有几万个） */
const GROUP_CAP = 1500;

const triState = (rows: { checked: boolean }[]): 0 | 1 | 2 => {
  const n = rows.filter((r) => r.checked).length;
  return n === 0 ? 0 : n === rows.length ? 1 : 2;
};

let nodes: RowNode[] = [];

function buildNodes(): RowNode[] {
  const out: RowNode[] = [];
  const collapsed = new Set(persist.collapsed);
  const multi = snap.repos.length > 1;
  for (const repo of snap.repos) {
    if (multi && !repo.changes.length && !repo.error) continue;
    let depth = 0;
    const repoKey = `repo:${repo.root}`;
    if (multi) {
      out.push({
        kind: "repo",
        key: repoKey,
        depth: 0,
        label: repo.label,
        dim: repo.error ? `Error: ${repo.error}` : (repo.branch ?? "detached HEAD"),
        files: repo.changes.map((c) => ({ root: repo.root, path: c.path })),
        checked: triState(repo.changes),
        collapsed: collapsed.has(repoKey),
      });
      if (collapsed.has(repoKey)) continue;
      depth = 1;
    }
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
      });
      if (isCollapsed) continue;
      if (persist.group === "flat") pushFlat(out, repo, list, depth + 1);
      else pushTree(out, repo, list, depth + 1, collapsed, gKey);
    }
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
  };
}

function pushFlat(out: RowNode[], repo: RepoSnapshot, list: ChangeRow[], depth: number): void {
  const sorted = [...list].sort((a, b) => baseName(a.path).toLowerCase().localeCompare(baseName(b.path).toLowerCase()) || (a.path < b.path ? -1 : 1));
  for (const c of sorted.slice(0, GROUP_CAP)) out.push(fileNode(repo, c, depth, true));
  if (sorted.length > GROUP_CAP) out.push({ kind: "file", key: `more:${repo.root}:${depth}:${list.length}`, depth, label: "", files: [], checked: 0, more: sorted.length - GROUP_CAP });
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
      });
      if (!isCollapsed) walk(dir, depth + 1);
    }
    for (const c of [...d.files].sort((a, b) => baseName(a.path).toLowerCase().localeCompare(baseName(b.path).toLowerCase()))) {
      out.push(fileNode(repo, c, depth, false));
    }
  };
  walk(root, depth);
}

// ================================================================ 渲染

function render(): void {
  const keepScroll = changesEl.scrollTop;
  nodes = buildNodes();
  // 选中项里已经不存在的去掉
  const live = new Set(nodes.filter((n) => n.kind === "file" && n.row).map((n) => n.key));
  for (const k of [...selected]) if (!live.has(k)) selected.delete(k);

  changesEl.textContent = "";
  const total = snap.repos.reduce((n, r) => n + r.changes.length, 0);
  if (snap.repos.length === 0) changesEl.appendChild(el("div", "empty", "No git repository in this workspace"));
  else if (total === 0) changesEl.appendChild(el("div", "empty", "No uncommitted changes"));
  for (const n of nodes) changesEl.appendChild(buildRow(n));
  changesEl.scrollTop = keepScroll;

  groupBtn.replaceChildren(icon(persist.group === "flat" ? "tree" : "list"));
  groupBtn.title = persist.group === "flat" ? "Group by Directory" : "Flat List";
  groupBtn.classList.toggle("on", persist.group === "tree");
  expandBtn.disabled = collapseBtn.disabled = !nodes.some((n) => n.collapsed !== undefined);
  rollbackBtn.disabled = total === 0 || snap.busy;
  refreshState();
}

function buildRow(n: RowNode): HTMLElement {
  const r = el("div", `row ${n.kind}`);
  r.dataset.key = n.key;
  r.style.paddingLeft = `${4 + n.depth * 16}px`;
  if (n.more) {
    r.classList.add("more");
    r.appendChild(el("span", "dim", `…${n.more} more files not shown (checking the group includes them)`));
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
  if (n.files.length) r.appendChild(checkbox(n.checked));
  if (n.kind === "repo") r.appendChild(icon("repo", "node-icon"));
  if (n.kind === "dir") r.appendChild(folderIconEl(n.label.split("/").pop() ?? n.label, !n.collapsed));
  if (n.kind === "file") {
    r.appendChild(fileIconEl(n.label));
    r.classList.add(`s-${n.row!.status === "?" ? "U2" : n.row!.status}`);
    if (selected.has(n.key)) r.classList.add("selected");
  }
  const name = el("span", "name", n.label);
  r.appendChild(name);
  if (n.count !== undefined) r.appendChild(el("span", "count", `${n.count} file${n.count === 1 ? "" : "s"}`));
  if (n.dim) {
    const d = el("span", "dim", n.dim);
    d.title = n.dim;
    r.appendChild(d);
  }
  if (n.kind === "file") {
    const st = n.row!.status;
    r.title = `${{ A: "Added", M: "Modified", D: "Deleted", R: "Renamed", T: "Type changed", U: "Conflict", "?": "Unversioned" }[st]}: ${n.row!.oldPath ? `${n.row!.oldPath} → ` : ""}${n.row!.path}\nDouble-click to show the diff`;
  }
  return r;
}

function checkedCount(): { checked: number; total: number } {
  let checked = 0;
  let total = 0;
  for (const r of snap.repos) {
    total += r.changes.length;
    checked += r.changes.filter((c) => c.checked).length;
  }
  return { checked, total };
}

/** 提交按钮、提示行的状态 */
function refreshState(): void {
  const { checked, total } = checkedCount();
  const hasRepo = snap.repos.length > 0;
  if (!hasRepo) info.textContent = "";
  else if (snap.busy) info.textContent = "Working…";
  else if (total === 0) info.textContent = amendChk.checked ? "No changes: amend will only edit the message" : "";
  else info.textContent = `${checked} of ${total} file${total === 1 ? "" : "s"} checked`;
  const canCommit = hasRepo && !snap.busy && msg.value.trim() !== "" && (checked > 0 || amendChk.checked);
  commitBtn.disabled = !canCommit;
  pushBtn.disabled = !canCommit;
  commitBtn.textContent = amendChk.checked ? "Amend Commit" : "Commit";
  pushBtn.textContent = amendChk.checked ? "Amend and Push…" : "Commit and Push…";
  msg.disabled = snap.busy;
}

// ================================================================ 交互

function setAllCollapsed(on: boolean): void {
  // 平铺时可折叠的是分组；按目录分组时折叠目录，分组保持展开才看得到东西
  persist.collapsed = on ? nodes.filter((n) => (persist.group === "flat" ? n.kind === "group" : n.kind === "dir")).map((n) => n.key) : [];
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

function rollback(): void {
  let items = selectedFiles();
  if (!items.length) {
    items = snap.repos.flatMap((r) => r.changes.filter((c) => c.checked).map((c) => ({ root: r.root, path: c.path })));
  }
  if (!items.length) return;
  send({ type: "rollback", items });
}

/** 单击文件：选中；差异已经开着时（且是普通单击，不是多选）顺便把差异切到这个文件 */
function clickFile(n: RowNode, mode: "single" | "range" | "toggle"): void {
  selectKey(n.key, mode);
  if (diffOpen && mode === "single" && n.row) send({ type: "openDiff", item: { root: n.root!, path: n.row.path } });
}

changesEl.addEventListener("click", (e) => {
  const t = e.target as HTMLElement;
  const row = t.closest<HTMLElement>(".row");
  if (!row || row.classList.contains("more")) return;
  const n = nodeByKey(row.dataset.key!);
  if (!n) return;
  if (t.closest("[data-cb]")) {
    if (n.files.length) setChecked(n.files, n.checked !== 1);
    return;
  }
  if (n.kind === "file") {
    clickFile(n, e.shiftKey ? "range" : e.metaKey || e.ctrlKey ? "toggle" : "single");
  } else if (n.collapsed !== undefined) {
    toggleCollapsed(n.key);
  }
});

changesEl.addEventListener("dblclick", (e) => {
  const row = (e.target as HTMLElement).closest<HTMLElement>(".row.file");
  if (!row || (e.target as HTMLElement).closest("[data-cb]")) return;
  const n = nodeByKey(row.dataset.key!);
  if (n?.row) send({ type: "openDiff", item: { root: n.root!, path: n.row.path } });
});

/** 在鼠标位置弹菜单：用一个 1×1 的隐形锚点 */
function menuAt(x: number, y: number, items: MenuItem[], onPick: (v: string) => void): void {
  const anchor = el("div", "menu-anchor");
  anchor.style.cssText = `position:fixed;left:${x}px;top:${y - 4}px;width:1px;height:1px`;
  document.body.appendChild(anchor);
  new PopupMenu({ anchor, items, minWidth: 180, onPick, onClose: () => anchor.remove() }).open();
}

changesEl.addEventListener("contextmenu", (e) => {
  const row = (e.target as HTMLElement).closest<HTMLElement>(".row.file");
  if (!row) return;
  e.preventDefault();
  const n = nodeByKey(row.dataset.key!);
  if (!n?.row) return;
  if (!selected.has(n.key)) selectKey(n.key, "single");
  const sel = selectedFiles();
  const single = sel.length === 1;
  const items: MenuItem[] = [];
  if (single) {
    items.push({ value: "diff", label: "Show Diff", hint: "Enter" });
    if (n.row.status !== "D") items.push({ value: "open", label: "Open File" });
    items.push({ value: "history", label: "Show History" });
  }
  items.push({ value: "check", label: sel.length > 1 ? `Check ${sel.length} Files` : "Check" });
  items.push({ value: "uncheck", label: sel.length > 1 ? `Uncheck ${sel.length} Files` : "Uncheck" });
  if (sel.some((f) => nodeByKey(keyOf(f.root, f.path))?.row?.status !== "?" && nodeByKey(keyOf(f.root, f.path))?.row?.status !== "U")) {
    items.push({ value: "rollback", label: sel.length > 1 ? `Rollback ${sel.length} Files…` : "Rollback…" });
  }
  menuAt(e.clientX, e.clientY, items, (v) => {
    if (v === "diff") send({ type: "openDiff", item: sel[0] });
    else if (v === "open") send({ type: "openFile", item: sel[0] });
    else if (v === "history") send({ type: "fileHistory", item: sel[0] });
    else if (v === "check") setChecked(sel, true);
    else if (v === "uncheck") setChecked(sel, false);
    else if (v === "rollback") send({ type: "rollback", items: sel });
  });
});

changesEl.addEventListener("keydown", (e) => {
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
    if (f) send({ type: "openDiff", item: f });
  } else if (e.key === " " && selected.size) {
    e.preventDefault();
    const sel = selectedFiles();
    const allOn = sel.every((f) => snap.repos.find((r) => r.root === f.root)?.changes.find((c) => c.path === f.path)?.checked);
    setChecked(sel, !allOn);
  }
});

// 分隔条：拖动调整提交信息区的高度
splitter.addEventListener("mousedown", (e) => {
  e.preventDefault();
  const startY = e.clientY;
  const startH = msgPane.getBoundingClientRect().height;
  splitter.classList.add("active");
  document.body.style.cursor = "row-resize";
  const move = (ev: MouseEvent): void => {
    persist.msgHeight = Math.round(Math.min(Math.max(110, startH - (ev.clientY - startY)), Math.max(150, app.clientHeight - 140)));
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
  send({ type: "commit", message: msg.value, amend: amendChk.checked, push });
}

msg.addEventListener("input", () => {
  persist.message = msg.value;
  save();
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
  if (!amendChk.checked && persist.filled && msg.value === persist.filled) {
    msg.value = "";
    persist.message = "";
  }
  persist.filled = "";
  save();
  refreshState();
  send({ type: "amendToggled", on: amendChk.checked, message: msg.value });
});
commitBtn.addEventListener("click", () => commit(false));
pushBtn.addEventListener("click", () => commit(true));
historyBtn.addEventListener("click", () => send({ type: "openLog" }));

function setMessage(text: string): void {
  msg.value = text;
  persist.message = text;
  save();
  refreshState();
  msg.focus();
}

// ================================================================ 消息

window.addEventListener("message", (ev: MessageEvent<CommitToWebview>) => {
  const m = ev.data;
  switch (m.type) {
    case "snapshot":
      snap = m.snapshot;
      render();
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
      persist.message = "";
      persist.amend = false;
      persist.filled = "";
      save();
      refreshState();
      break;
    case "focus":
      msg.focus();
      break;
    case "diffOpen":
      diffOpen = m.open;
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
    const parts = [...r.querySelectorAll(".name, .count, .dim")].map((e) => e.textContent ?? "");
    return `${box}${parts.join(" ")}`.trim();
  };
  const style = (r: Element | null, prop: string): string => (r ? getComputedStyle(r)[prop as "color"] : "");
  const firstFile = changesEl.querySelector(".row.file .name");
  return {
    rows: [...changesEl.querySelectorAll<HTMLElement>(".row")].map(text),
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
    busy: snap.busy,
    // 外观：文件名按状态着色、文件类型图标
    firstFileColor: style(firstFile, "color"),
    foreground: style(document.body, "color"),
    fileIcons: [...changesEl.querySelectorAll<HTMLElement>(".row.file .fi")].map((e) => e.dataset.icon ?? ""),
    folderIcons: [...changesEl.querySelectorAll<HTMLElement>(".row.dir .fi")].map((e) => e.dataset.icon ?? ""),
    height: { list: changesEl.clientHeight, message: msgPane.clientHeight },
  };
}

async function runTest(action: string, arg: unknown): Promise<void> {
  await new Promise((r) => setTimeout(r, 30));
  switch (action) {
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
  }
  await new Promise((r) => setTimeout(r, 120));
  send({ type: "testReport", report: report() });
}

render();
send({ type: "ready" });
