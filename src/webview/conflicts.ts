// Conflicts 标签页（对应 IDEA 合并出冲突时弹出的 Conflicts 对话框）：
// 顶上写着正在做什么（谁合并进谁、变基到第几个提交），表格列出冲突文件和两边各做了什么，
// 右边 Accept Yours / Accept Theirs / Merge…，底部按目录分组、放弃。全部解决后引导去提交。

import { opText, PLAIN_TEXT, type Seg } from "../shared/opText";
import type { ConflictFile, ConflictRepo, ConflictsToHost, ConflictsToWebview } from "../shared/protocol";
import { el, icon } from "./dom";
import { fileIconEl, folderIconEl } from "./fileIcons";

declare function acquireVsCodeApi(): { postMessage(m: unknown): void; getState(): unknown; setState(s: unknown): void };
const vsc = acquireVsCodeApi();
const send = (m: ConflictsToHost): void => vsc.postMessage(m);

const persist = { group: false, ...((vsc.getState() as { group?: boolean } | undefined) ?? {}) };
const save = (): void => vsc.setState(persist);

let repos: ConflictRepo[] = [];
let current = "";
const selected = new Set<string>();
let anchor = "";

const app = document.getElementById("app")!;
const tabs = el("div", "projects");
const headLine = el("div", "head");
const main = el("div", "main");
const table = el("div", "table");
table.tabIndex = 0;
const side = el("div", "side");
const foot = el("div", "foot");
const done = el("div", "done");
main.append(table, side);
app.append(tabs, headLine, main, foot, done);

function button(label: string, act: string, primary = false): HTMLButtonElement {
  const b = el("button", primary ? "btn primary" : "btn", label);
  b.type = "button";
  b.dataset.act = act;
  return b;
}
const acceptY = button("Accept Yours", "ours");
const acceptT = button("Accept Theirs", "theirs");
const mergeBtn = button("Merge…", "merge", true);
const hint = el("div", "hint");
side.append(acceptY, acceptT, mergeBtn, hint);

const groupLabel = el("label", "group");
const groupChk = el("input");
groupChk.type = "checkbox";
groupLabel.append(groupChk, el("span", "", "Group files by directory"));
const abortLink = el("a", "abort");
abortLink.dataset.act = "abort";
const abortText = el("span");
abortLink.append(icon("close"), abortText);
foot.append(groupLabel, el("span", "spacer"), abortLink);

const segs = (parts: Seg[]): Node[] => parts.map((p) => (typeof p === "string" ? document.createTextNode(p) : el("b", "", p.b)));
const repo = (): ConflictRepo | undefined => repos.find((r) => r.root === current) ?? repos[0];
const textOf = (r: ConflictRepo) => (r.op ? opText(r.op) : PLAIN_TEXT);
const baseName = (p: string): string => p.slice(p.lastIndexOf("/") + 1);
const dirName = (p: string): string => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");

function render(): void {
  const r = repo();
  if (!r) {
    app.className = "empty";
    return;
  }
  current = r.root;
  const t = textOf(r);
  const live = new Set(r.files.map((f) => f.path));
  for (const p of [...selected]) if (!live.has(p)) selected.delete(p);
  if (!selected.size && r.files.length) selected.add(r.files[0].path);

  // 几个项目同时有冲突：顶上可以切换
  tabs.replaceChildren(
    ...repos.map((x) => {
      const b = el("button", `proj${x.root === r.root ? " on" : ""}`);
      b.type = "button";
      b.dataset.root = x.root;
      b.append(icon("repo"), el("span", "", x.label));
      if (x.files.length) b.appendChild(el("span", "n", String(x.files.length)));
      return b;
    }),
  );
  tabs.hidden = repos.length < 2;
  const chip = el("span", "chip");
  chip.append(icon("repo"), el("span", "", r.label));
  headLine.replaceChildren(...(repos.length < 2 ? [chip] : []), el("span", "what"));
  headLine.querySelector(".what")!.append(...segs(t.head));

  app.className = r.files.length ? "" : "all-done";
  if (!r.files.length) {
    renderDone(r);
    return;
  }

  const hdr = el("div", "tr th");
  const yCol = `${t.yours} (${t.yoursDetail})`;
  const tCol = `${t.theirs} (${t.theirsDetail})`;
  hdr.append(el("div", "", "Name"), el("div", "", yCol), el("div", "", tCol));
  (hdr.children[1] as HTMLElement).title = yCol;
  (hdr.children[2] as HTMLElement).title = tCol;
  const rows: HTMLElement[] = [hdr];
  const fileRow = (f: ConflictFile, indent: boolean): HTMLElement => {
    const row = el("div", `tr file${selected.has(f.path) ? " sel" : ""}`);
    row.dataset.path = f.path;
    const name = el("div", "name");
    if (indent) name.classList.add("ind");
    name.append(fileIconEl(baseName(f.path)), el("span", "fn", baseName(f.path)));
    if (!persist.group && dirName(f.path)) name.appendChild(el("span", "pth", dirName(f.path)));
    if (f.binary) name.appendChild(el("span", "tag", "binary"));
    row.append(name, el("div", `st ${f.yours}`, f.yours), el("div", `st ${f.theirs}`, f.theirs));
    row.title = f.path;
    return row;
  };
  if (persist.group) {
    const dirs = [...new Set(r.files.map((f) => dirName(f.path)))].sort();
    for (const d of dirs) {
      const dr = el("div", "tr dir");
      const n = el("div", "name");
      n.append(folderIconEl(baseName(d) || "/", true), el("span", "", d || "(root)"));
      dr.append(n, el("div"), el("div"));
      rows.push(dr, ...r.files.filter((f) => dirName(f.path) === d).map((f) => fileRow(f, true)));
    }
  } else rows.push(...r.files.map((f) => fileRow(f, false)));
  table.replaceChildren(...rows);

  acceptY.textContent = t.acceptYours;
  acceptT.textContent = t.acceptTheirs;
  acceptY.title = `Take the whole file from ${t.yours.toLowerCase()} (${t.yoursDetail})`;
  acceptT.title = `Take the whole file from ${t.theirs.toLowerCase()} (${t.theirsDetail})`;
  const sel = r.files.filter((f) => selected.has(f.path));
  acceptY.disabled = acceptT.disabled = !sel.length;
  const one = sel.length === 1 ? sel[0] : undefined;
  const mergeable = !!one && !one.binary && one.yours !== "Deleted" && one.theirs !== "Deleted";
  mergeBtn.disabled = !mergeable;
  hint.textContent = !one
    ? sel.length > 1
      ? "Select one file to merge."
      : ""
    : one.binary
      ? `${baseName(one.path)} is a binary file: accept one side.`
      : one.yours === "Deleted" || one.theirs === "Deleted"
        ? `${baseName(one.path)} was deleted on one side: accept one side.`
        : "Double-click a file to merge it.";
  groupChk.checked = persist.group;
  abortText.textContent = r.op ? `${t.abort}…` : "";
  abortLink.title = r.op ? `Discard this ${t.what} and go back to where you were` : "";
  abortLink.hidden = !r.op;
}

function renderDone(r: ConflictRepo): void {
  const t = textOf(r);
  const big = el("div", "big");
  big.appendChild(icon("check"));
  const rebase = r.op?.kind === "rebase";
  const go = button(rebase ? "Go to Continue Rebase" : "Go to Commit", "goCommit", true);
  const close = button("Close", "close");
  const bb = el("div", "bb");
  bb.append(go, close);
  done.replaceChildren(
    big,
    el("h2", "", "All conflicts resolved"),
    el(
      "p",
      "",
      rebase
        ? "Continue the rebase in the Commit view to apply the remaining commits."
        : `Review the merged changes in the Commit view and commit to finish the ${t.what}. The commit message is already filled in.`,
    ),
    bb,
  );
}

// ================================================================ 交互

const filesInOrder = (): string[] => [...table.querySelectorAll<HTMLElement>(".tr.file")].map((r) => r.dataset.path!);

function select(path: string, mode: "single" | "toggle" | "range"): void {
  const order = filesInOrder();
  if (mode === "toggle") {
    if (selected.has(path)) selected.delete(path);
    else selected.add(path);
    anchor = path;
  } else if (mode === "range" && anchor) {
    const a = order.indexOf(anchor);
    const b = order.indexOf(path);
    selected.clear();
    for (let i = Math.min(a, b); i <= Math.max(a, b); i++) selected.add(order[i]);
  } else {
    selected.clear();
    selected.add(path);
    anchor = path;
  }
  render();
}

function act(a: string): void {
  const r = repo();
  if (!r) return;
  const paths = r.files.filter((f) => selected.has(f.path)).map((f) => f.path);
  switch (a) {
    case "ours":
    case "theirs":
      if (paths.length) {
        for (const p of paths) table.querySelector(`.tr.file[data-path="${CSS.escape(p)}"]`)?.classList.add("out");
        setTimeout(() => send({ type: "accept", root: r.root, paths, side: a }), 160);
      }
      break;
    case "merge":
      if (paths.length === 1 && !mergeBtn.disabled) send({ type: "merge", root: r.root, path: paths[0] });
      break;
    case "abort":
      send({ type: "abort", root: r.root });
      break;
    case "goCommit":
      send({ type: "goCommit", root: r.root });
      break;
    case "close":
      send({ type: "close" });
      break;
  }
}

app.addEventListener("click", (e) => {
  const t = e.target as HTMLElement;
  const proj = t.closest<HTMLElement>(".proj");
  if (proj) {
    current = proj.dataset.root!;
    selected.clear();
    render();
    return;
  }
  const a = t.closest<HTMLElement>("[data-act]");
  if (a && !(a as HTMLButtonElement).disabled) {
    act(a.dataset.act!);
    return;
  }
  const row = t.closest<HTMLElement>(".tr.file");
  if (row) select(row.dataset.path!, e.shiftKey ? "range" : e.metaKey || e.ctrlKey ? "toggle" : "single");
});
table.addEventListener("dblclick", (e) => {
  const row = (e.target as HTMLElement).closest<HTMLElement>(".tr.file");
  if (!row) return;
  select(row.dataset.path!, "single");
  act("merge");
});
table.addEventListener("keydown", (e) => {
  const order = filesInOrder();
  if (!order.length) return;
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    const i = order.indexOf(anchor || [...selected][0]);
    const n = Math.max(0, Math.min(order.length - 1, i + (e.key === "ArrowDown" ? 1 : -1)));
    select(order[n], e.shiftKey ? "range" : "single");
  } else if (e.key === "Enter") {
    e.preventDefault();
    act("merge");
  }
});
groupChk.addEventListener("change", () => {
  persist.group = groupChk.checked;
  save();
  render();
});

window.addEventListener("message", (ev: MessageEvent<ConflictsToWebview>) => {
  const m = ev.data;
  if (m.type === "state") {
    repos = m.repos;
    if (m.focus) {
      current = m.focus;
      selected.clear();
    }
    if (m.select) {
      selected.clear();
      selected.add(m.select);
      anchor = m.select;
    }
    if (!repos.some((r) => r.root === current)) current = repos.find((r) => r.files.length)?.root ?? repos[0]?.root ?? "";
    render();
  } else if (m.type === "test" && __TEST__) void runTest(m.action, m.arg);
});

// ================================================================ e2e

function report(): unknown {
  return {
    head: headLine.querySelector(".what")?.textContent,
    columns: [...table.querySelectorAll(".th > div")].map((d) => d.textContent),
    rows: [...table.querySelectorAll<HTMLElement>(".tr.file")].map((r) => [...r.children].map((c) => c.textContent).join(" | ")),
    selected: [...selected],
    buttons: { ours: acceptY.textContent, theirs: acceptT.textContent, oursDisabled: acceptY.disabled, mergeDisabled: mergeBtn.disabled, hint: hint.textContent },
    done: app.classList.contains("all-done") ? done.querySelector("h2")?.textContent : "",
    abort: abortLink.hidden ? "" : abortLink.textContent,
    projects: tabs.hidden ? [] : [...tabs.querySelectorAll(".proj")].map((b) => b.textContent),
  };
}

async function runTest(action: string, arg: unknown): Promise<void> {
  await new Promise((r) => setTimeout(r, 30));
  switch (action) {
    case "select": {
      const ps = arg as string[];
      selected.clear();
      for (const p of ps) selected.add(p);
      anchor = ps[0] ?? "";
      render();
      break;
    }
    case "ours":
    case "theirs":
    case "merge":
    case "goCommit":
      act(action);
      break;
    case "group":
      groupChk.checked = !!arg;
      groupChk.dispatchEvent(new Event("change"));
      break;
  }
  await new Promise((r) => setTimeout(r, 250));
  send({ type: "testReport", report: report() });
}

send({ type: "ready" });
