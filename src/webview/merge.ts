// 三栏合并编辑器（仿 IDEA 的 Merge Revisions 窗口）：左边你的、中间结果（可以编辑）、右边他们的。
// 改动按块显示：» / « 把这一块放进结果，× 忽略；冲突块两边都放 = 两边都保留（简单冲突会智能合并，否则先左后右追加）。
// 结果栏处理过的块左边有 ↶ 可以撤回；↑ ↓ / F7 在没处理的改动之间跳；魔法棒解决「两边改的是不同行」的冲突。
// 三栏用 CodeMirror 6：左右只读、中间是真正的编辑器（撤销、查找、多光标、语法高亮）。

import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { css } from "@codemirror/lang-css";
import { go } from "@codemirror/lang-go";
import { html } from "@codemirror/lang-html";
import { java } from "@codemirror/lang-java";
import { javascript } from "@codemirror/lang-javascript";
import { json } from "@codemirror/lang-json";
import { markdown } from "@codemirror/lang-markdown";
import { python } from "@codemirror/lang-python";
import { sql } from "@codemirror/lang-sql";
import { vue } from "@codemirror/lang-vue";
import { xml } from "@codemirror/lang-xml";
import { yaml } from "@codemirror/lang-yaml";
import { StreamLanguage, syntaxHighlighting, type StreamParser } from "@codemirror/language";
import { c, cpp, csharp, dart, kotlin, scala } from "@codemirror/legacy-modes/mode/clike";
import { dockerFile } from "@codemirror/legacy-modes/mode/dockerfile";
import { groovy } from "@codemirror/legacy-modes/mode/groovy";
import { lua } from "@codemirror/legacy-modes/mode/lua";
import { properties } from "@codemirror/legacy-modes/mode/properties";
import { ruby } from "@codemirror/legacy-modes/mode/ruby";
import { rust } from "@codemirror/legacy-modes/mode/rust";
import { shell } from "@codemirror/legacy-modes/mode/shell";
import { swift } from "@codemirror/legacy-modes/mode/swift";
import { toml } from "@codemirror/legacy-modes/mode/toml";
import { search, searchKeymap } from "@codemirror/search";
import { EditorState, RangeSet, StateEffect, StateField, Transaction, type Extension } from "@codemirror/state";
import { Decoration, EditorView, GutterMarker, gutter, gutterLineClass, keymap, lineNumbers, type DecorationSet } from "@codemirror/view";
import { classHighlighter } from "@lezer/highlight";
import { merge3, splitLines, type Chunk, type Whitespace } from "../shared/merge3";
import type { MergeInit, MergeToHost, MergeToWebview } from "../shared/protocol";
import { el, icon, svgIcon } from "./dom";

declare function acquireVsCodeApi(): { postMessage(m: unknown): void };
const vsc = acquireVsCodeApi();
const send = (m: MergeToHost): void => vsc.postMessage(m);
const isMac = navigator.platform.toLowerCase().includes("mac");
const nonce = document.querySelector<HTMLMetaElement>('meta[name="csp-nonce"]')?.content ?? "";

// ================================================================ 语言（打包进来，按扩展名选）

function languageFor(file: string): Extension {
  const name = file.slice(file.lastIndexOf("/") + 1).toLowerCase();
  const ext = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1) : name;
  const legacy = <T>(p: StreamParser<T>): Extension => StreamLanguage.define(p);
  switch (ext) {
    case "java": return java();
    case "js": case "mjs": case "cjs": case "jsx": return javascript({ jsx: true });
    case "ts": case "mts": case "cts": case "tsx": return javascript({ typescript: true, jsx: ext === "tsx" });
    case "json": case "jsonc": return json();
    case "xml": case "pom": case "xsd": case "svg": case "plist": case "xaml": case "csproj": return xml();
    case "html": case "htm": case "ftl": case "jsp": return html();
    case "vue": return vue();
    case "css": case "scss": case "less": return css();
    case "yaml": case "yml": return yaml();
    case "py": return python();
    case "md": case "markdown": return markdown();
    case "sql": return sql();
    case "go": return go();
    case "properties": case "ini": case "env": return legacy(properties);
    case "sh": case "bash": case "zsh": return legacy(shell);
    case "toml": return legacy(toml);
    case "kt": case "kts": return legacy(kotlin);
    case "c": case "h": return legacy(c);
    case "cpp": case "cc": case "hpp": case "cxx": return legacy(cpp);
    case "cs": return legacy(csharp);
    case "scala": return legacy(scala);
    case "dart": return legacy(dart);
    case "groovy": case "gradle": return legacy(groovy);
    case "swift": return legacy(swift);
    case "rb": return legacy(ruby);
    case "rs": return legacy(rust);
    case "lua": return legacy(lua);
    case "dockerfile": return legacy(dockerFile);
  }
  return name === "dockerfile" ? legacy(dockerFile) : [];
}

// ================================================================ 状态

interface ChunkState {
  c: Chunk;
  /** 非冲突块：已放进结果 / 忽略了 */
  applied: boolean;
  ign: boolean;
  /** 冲突块：左边 / 右边已放进结果（都放 = 两边都保留；first 记先放的哪边），或者忽略了这一边 */
  ours: boolean;
  theirs: boolean;
  oursIgn: boolean;
  theirsIgn: boolean;
  first: "ours" | "theirs" | null;
}
const FRESH = { applied: false, ign: false, ours: false, theirs: false, oursIgn: false, theirsIgn: false, first: null };

let baseLines: string[] = [];
let oursLines: string[] = [];
let theirsLines: string[] = [];
let chunks: ChunkState[] = [];
let ws: Whitespace = "none";
let hlWords = true;
/** 当前块（导航用） */
let cur = -1;
/** 中间改过（包括手动编辑） */
let edited = false;

const isConflict = (s: ChunkState): boolean => s.c.kind === "C";
/** 冲突块：有一边放进去了，或者两边都忽略了，就算处理完（另一边还能追加） */
const resolved = (s: ChunkState): boolean => (isConflict(s) ? s.ours || s.theirs || (s.oursIgn && s.theirsIgn) : s.applied || s.ign);
/** 只是忽略、结果里还是原样 */
const onlyIgnored = (s: ChunkState): boolean => (isConflict(s) ? !s.ours && !s.theirs && s.oursIgn && s.theirsIgn : s.ign);
const touched = (s: ChunkState): boolean => s.applied || s.ign || s.ours || s.theirs || s.oursIgn || s.theirsIgn;
/** 这一边是否还有要处理的（显示箭头 / 连线） */
function sidePending(s: ChunkState, side: "L" | "R"): boolean {
  const k = s.c.kind;
  if (k === "L" && side === "R") return false;
  if (k === "R" && side === "L") return false;
  if (k === "C") return side === "L" ? !s.ours && !s.oursIgn : !s.theirs && !s.theirsIgn;
  return !resolved(s);
}
/** 块在结果里该是什么内容 */
function resultFor(s: ChunkState): string[] {
  const c = s.c;
  const base = baseLines.slice(c.base[0], c.base[1]);
  const ours = oursLines.slice(c.ours[0], c.ours[1]);
  const theirs = theirsLines.slice(c.theirs[0], c.theirs[1]);
  if (c.kind === "C") {
    if (s.ours && s.theirs) return c.combined ?? (s.first === "theirs" ? [...theirs, ...ours] : [...ours, ...theirs]);
    if (s.ours) return ours;
    if (s.theirs) return theirs;
    return base;
  }
  if (!s.applied) return base;
  return c.kind === "R" ? theirs : ours;
}
const toText = (lines: string[]): string => lines.map((l) => `${l}\n`).join("");

function counts(): { changes: number; conflicts: number } {
  let changes = 0;
  let conflicts = 0;
  for (const s of chunks) if (!resolved(s)) isConflict(s) ? conflicts++ : changes++;
  return { changes, conflicts };
}

// ================================================================ CodeMirror：中间结果栏的块位置

interface Range {
  from: number;
  to: number;
}
const setRanges = StateEffect.define<Range[]>();
const setRange = StateEffect.define<{ i: number; r: Range }>();
/** 块状态变了：重新算装饰 */
const bump = StateEffect.define<null>();

const rangesField = StateField.define<Range[]>({
  create: () => [],
  update(v, tr) {
    let out = v;
    if (tr.docChanged) {
      out = v.map((r) =>
        r.from === r.to
          ? { from: tr.changes.mapPos(r.from, -1), to: tr.changes.mapPos(r.to, 1) }
          : { from: tr.changes.mapPos(r.from, -1), to: tr.changes.mapPos(r.to, -1) },
      );
    }
    for (const e of tr.effects) {
      if (e.is(setRanges)) out = e.value;
      else if (e.is(setRange)) {
        out = out.slice();
        out[e.value.i] = e.value.r;
      }
    }
    return out;
  },
});

/** 中间栏某块覆盖的行（从 0 开始）[起, 止) */
function centerLines(state: EditorState, r: Range): [number, number] {
  const start = state.doc.lineAt(r.from).number - 1;
  const n = state.doc.sliceString(r.from, r.to).split("\n").length - 1;
  return [start, start + n];
}

// ================================================================ 装饰：底色、改动词、按钮

class ClassMarker extends GutterMarker {
  constructor(readonly elementClass: string) {
    super();
  }
  eq(o: ClassMarker): boolean {
    return o.elementClass === this.elementClass;
  }
}

class ActMarker extends GutterMarker {
  constructor(
    readonly i: number,
    readonly side: "L" | "R" | "U",
    readonly title: string,
  ) {
    super();
  }
  eq(o: ActMarker): boolean {
    return o.i === this.i && o.side === this.side && o.title === this.title;
  }
  toDOM(): Node {
    const wrap = el("span", "acts");
    const mk = (cls: string, path: string[], act: string, title: string): HTMLElement => {
      const b = el("span", `arr ${cls}`);
      b.dataset.i = String(this.i);
      b.dataset.act = act;
      b.dataset.side = this.side;
      b.title = title;
      b.appendChild(svgIcon(path, "", "0 0 16 16"));
      return b;
    };
    const ap = this.side === "L" ? ["M3 3.5L7.5 8 3 12.5", "M8.5 3.5L13 8l-4.5 4.5"] : ["M13 3.5L8.5 8l4.5 4.5", "M7.5 3.5L3 8l4.5 4.5"];
    const x = ["M4.5 4.5l7 7", "M11.5 4.5l-7 7"];
    if (this.side === "U") wrap.appendChild(mk("u", ["M5.5 3L2.5 6l3 3", "M2.5 6h7a4 4 0 0 1 0 8H7"], "undo", "Undo this change"));
    else if (this.side === "L") wrap.append(mk("x", x, "ignore", "Ignore"), mk("go", ap, "apply", this.title));
    else wrap.append(mk("go", ap, "apply", this.title), mk("x", x, "ignore", "Ignore"));
    return wrap;
  }
}
const spacer = new (class extends GutterMarker {
  toDOM(): Node {
    return el("span", "acts spacer");
  }
})();
const undoSpacer = new (class extends GutterMarker {
  toDOM(): Node {
    return el("span", "acts spacer u");
  }
})();

/** 一行相对共同祖先改了哪几个字（扩到整词）；祖先里没有对应行就是整行 */
function wordRange(line: string, base: string | undefined): [number, number] | null {
  if (base === undefined) {
    const st = line.search(/\S/);
    return st < 0 ? null : [st, line.length];
  }
  if (line === base) return null;
  let p = 0;
  while (p < line.length && p < base.length && line[p] === base[p]) p++;
  let q = 0;
  while (q < line.length - p && q < base.length - p && line[line.length - 1 - q] === base[base.length - 1 - q]) q++;
  let a = p;
  let b = line.length - q;
  // 只在把一个词从中间切开时才扩到整个词（"/order" → "/order/list" 只高亮 "/list"）
  while (a > 0 && a < line.length && /\w/.test(line[a - 1]) && /\w/.test(line[a])) a--;
  while (b > 0 && b < line.length && /\w/.test(line[b]) && /\w/.test(line[b - 1])) b++;
  return a < b ? [a, b] : null;
}

type Side = "L" | "C" | "R";

/** 某块在左 / 右栏里的底色 */
function sideClass(s: ChunkState, side: "L" | "R"): string {
  const k = s.c.kind;
  if ((k === "L" && side === "R") || (k === "R" && side === "L")) return "";
  if (!sidePending(s, side)) return "m-done";
  if (k === "C") return "m-cf";
  return s.c.base[1] > s.c.base[0] ? "m-mod" : "m-ins";
}

function buildSide(state: EditorState, side: "L" | "R"): { deco: DecorationSet; lines: RangeSet<GutterMarker>; acts: RangeSet<GutterMarker> } {
  const decos = [];
  const lineMarks = [];
  const acts = [];
  const doc = state.doc;
  for (let i = 0; i < chunks.length; i++) {
    const s = chunks[i];
    const cls = sideClass(s, side);
    if (!cls) continue;
    const [a, b] = side === "L" ? s.c.ours : s.c.theirs;
    const lines = side === "L" ? oursLines : theirsLines;
    const full = `${cls}${i === cur && !resolved(s) ? " m-cur" : ""}`;
    for (let n = a; n < b; n++) {
      const line = doc.line(n + 1);
      const edge = (n === a ? " m-first" : "") + (n === b - 1 ? " m-last" : "");
      decos.push(Decoration.line({ class: full + edge }).range(line.from));
      lineMarks.push(new ClassMarker(full).range(line.from));
      if (hlWords && (cls === "m-mod" || cls === "m-cf")) {
        const j = n - a;
        const base = j < s.c.base[1] - s.c.base[0] ? baseLines[s.c.base[0] + j] : undefined;
        const w = wordRange(lines[n], base);
        if (w && w[1] > w[0]) decos.push(Decoration.mark({ class: "m-wd" }).range(line.from + w[0], line.from + w[1]));
      }
    }
    if (sidePending(s, side) && b > a) {
      const other = side === "L" ? s.theirs : s.ours;
      acts.push(new ActMarker(i, side, isConflict(s) && other ? "Append to the result" : "Apply to the result").range(doc.line(a + 1).from));
    }
  }
  return { deco: Decoration.set(decos, true), lines: RangeSet.of(lineMarks, true), acts: RangeSet.of(acts, true) };
}

function buildCenter(state: EditorState): { deco: DecorationSet; lines: RangeSet<GutterMarker>; acts: RangeSet<GutterMarker> } {
  const decos = [];
  const lineMarks = [];
  const acts = [];
  const ranges = state.field(rangesField);
  for (let i = 0; i < chunks.length; i++) {
    const s = chunks[i];
    const r = ranges[i];
    if (!r) continue;
    // 冲突 = 红；处理过 = 淡灰；还没放进去的修改（结果里还是原来那几行）= 蓝，和 IDEA 一样
    const cls = isConflict(s) && !resolved(s) ? "m-cf" : resolved(s) ? (onlyIgnored(s) ? "" : "m-done") : s.c.base[1] > s.c.base[0] ? "m-mod" : "";
    const [a, b] = centerLines(state, r);
    if (cls) {
      const full = `${cls}${i === cur && !resolved(s) ? " m-cur" : ""}`;
      for (let n = a; n < b; n++) {
        const line = state.doc.line(n + 1);
        const edge = (n === a ? " m-first" : "") + (n === b - 1 ? " m-last" : "");
        decos.push(Decoration.line({ class: full + edge }).range(line.from));
        lineMarks.push(new ClassMarker(full).range(line.from));
      }
    }
    if (touched(s)) acts.push(new ActMarker(i, "U", "").range(state.doc.line(Math.min(a + 1, state.doc.lines)).from));
  }
  return { deco: Decoration.set(decos, true), lines: RangeSet.of(lineMarks, true), acts: RangeSet.of(acts, true) };
}

/** 每栏的装饰：块状态变了（bump）或中间文本变了就重算 */
function decoField(side: Side) {
  const build = (st: EditorState) => (side === "C" ? buildCenter(st) : buildSide(st, side));
  return StateField.define<ReturnType<typeof build>>({
    create: (st) => build(st),
    update: (v, tr) => (tr.docChanged || tr.effects.some((e) => e.is(bump) || e.is(setRanges) || e.is(setRange)) ? build(tr.state) : v),
    provide: (f) => [EditorView.decorations.from(f, (v) => v.deco), gutterLineClass.from(f, (v) => v.lines)],
  });
}

// ================================================================ 界面

const app = document.getElementById("app")!;
const bar = el("div", "bar");
const notice = el("div", "notice");
notice.hidden = true;
const heads = el("div", "heads");
const panes = el("div", "panes");
const foot = el("div", "foot");
app.append(bar, notice, heads, panes, foot);

const paneEls: Record<Side, HTMLElement> = { L: el("div", "pane left"), C: el("div", "pane center"), R: el("div", "pane right") };
const gutL = el("div", "rib");
const gutR = el("div", "rib");
const svgL = document.createElementNS("http://www.w3.org/2000/svg", "svg");
const svgR = document.createElementNS("http://www.w3.org/2000/svg", "svg");
gutL.appendChild(svgL);
gutR.appendChild(svgR);
const ruler = el("div", "ruler");
ruler.title = "Unresolved changes — click to jump";
panes.append(paneEls.L, gutL, paneEls.C, gutR, paneEls.R, ruler);

const views: Partial<Record<Side, EditorView>> = {};

function toolBtn(cls: string, title: string, content: Node | string, act: string): HTMLButtonElement {
  const b = el("button", cls);
  b.type = "button";
  b.title = title;
  b.dataset.act = act;
  b.append(content);
  return b;
}
const prevBtn = toolBtn("tool", "Previous Change (Shift+F7)", icon("arrowUp"), "prev");
const nextBtn = toolBtn("tool", "Next Change (F7)", icon("arrowDown"), "next");
const allL = toolBtn("lk", "Apply all non-conflicting changes from the left", "» Left", "allL");
const allA = toolBtn("lk", "Apply all non-conflicting changes", "» All", "allA");
const allR = toolBtn("lk", "Apply all non-conflicting changes from the right", "« Right", "allR");
const wandBtn = toolBtn("tool", "Resolve simple conflicts (the two sides changed different lines)", icon("wand"), "wand");
const wsSel = el("select", "sel");
wsSel.title = "Whitespace";
for (const [v, t] of [["none", "Do not ignore"], ["trim", "Trim whitespaces"], ["all", "Ignore whitespaces"]]) {
  const o = el("option", "", t);
  o.value = v;
  wsSel.appendChild(o);
}
const hlSel = el("select", "sel");
hlSel.title = "Highlighting";
for (const [v, t] of [["words", "Highlight words"], ["lines", "Highlight lines"]]) {
  const o = el("option", "", t);
  o.value = v;
  hlSel.appendChild(o);
}
const counter = el("span", "cnt");
bar.append(prevBtn, nextBtn, el("span", "sep"), el("span", "lab", "Apply non-conflicting changes:"), allL, allA, allR, el("span", "sep"), wandBtn, el("span", "sep"), wsSel, hlSel, counter);

const acceptL = toolBtn("btn", "", "Accept Left", "acceptL");
const acceptR = toolBtn("btn", "", "Accept Right", "acceptR");
const cancelBtn = toolBtn("btn", "Esc", "Cancel", "cancel");
const applyBtn = toolBtn("btn primary", `${isMac ? "⌘" : "Ctrl"}+Enter`, "Apply", "apply");
foot.append(acceptL, acceptR, el("span", "spacer"), el("span", "kb", `Esc · ${isMac ? "⌘↵" : "Ctrl+Enter"}`), cancelBtn, applyBtn);

const lockIcon = (): SVGElement => svgIcon(["M3.5 7h9v7h-9z", "M5.5 7V5a2.5 2.5 0 0 1 5 0v2"], "lock", "0 0 16 16");

// ================================================================ 建编辑器

const decoL = decoField("L");
const decoC = decoField("C");
const decoR = decoField("R");

function actsGutter(field: typeof decoL, cls: string, sp: GutterMarker): Extension {
  return gutter({ class: cls, markers: (v) => v.state.field(field).acts, initialSpacer: () => sp });
}

async function setup(d: MergeInit): Promise<void> {
  baseLines = splitLines(d.base).lines;
  oursLines = splitLines(d.ours).lines;
  theirsLines = splitLines(d.theirs).lines;
  const lang = languageFor(d.path);
  const common: Extension[] = [
    EditorView.cspNonce.of(nonce),
    lineNumbers(),
    syntaxHighlighting(classHighlighter),
    EditorState.tabSize.of(4),
    lang,
  ];
  const side = (s: "L" | "R", lines: string[], field: typeof decoL): EditorView =>
    new EditorView({
      parent: paneEls[s],
      state: EditorState.create({ doc: toText(lines), extensions: [...common, EditorState.readOnly.of(true), field, actsGutter(field, "m-acts", spacer)] }),
    });
  views.L = side("L", oursLines, decoL);
  views.R = side("R", theirsLines, decoR);
  views.C = new EditorView({
    parent: paneEls.C,
    state: EditorState.create({
      doc: toText(baseLines),
      extensions: [
        actsGutter(decoC, "m-undo", undoSpacer),
        ...common,
        history(),
        search({ top: true }),
        keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap, indentWithTab]),
        rangesField,
        decoC,
        EditorView.updateListener.of((u) => {
          if (u.docChanged && u.transactions.some((t) => t.isUserEvent("input") || t.isUserEvent("delete") || t.isUserEvent("undo") || t.isUserEvent("redo") || t.isUserEvent("move"))) edited = true;
          if (u.docChanged || u.geometryChanged) scheduleRibbons();
        }),
      ],
    }),
  });
  heads.replaceChildren(
    head("left", lockIcon(), `Changes from ${d.yoursDetail}`, d.yours),
    el("span"),
    head("center", null, "Result", d.path),
    el("span"),
    head("right", lockIcon(), `Changes from ${d.theirsDetail}`, d.theirs_),
  );
  acceptL.title = `${d.acceptYours}: take the whole file from the left and finish`;
  acceptR.title = `${d.acceptTheirs}: take the whole file from the right and finish`;
  for (const s of ["L", "C", "R"] as Side[]) {
    const v = views[s]!;
    v.scrollDOM.addEventListener("scroll", () => onScroll(s));
  }
  recompute();
  // 第一块改动滚到眼前
  next(1, true);
}

function head(cls: string, ic: SVGElement | null, title: string, sub: string): HTMLElement {
  const h = el("div", `head ${cls}`);
  if (ic) h.appendChild(ic);
  h.append(el("b", "", title));
  if (cls === "center") h.append(el("span", "sub", sub));
  h.title = cls === "center" ? sub : `${sub} (read-only)`;
  return h;
}

/** 重新比较（打开时、换空白处理方式时）：结果回到共同祖先 */
function recompute(): void {
  const cs = merge3(baseLines, oursLines, theirsLines, ws);
  chunks = cs.map((c) => ({ c, ...FRESH }));
  cur = -1;
  edited = false;
  const c = views.C!;
  const text = toText(baseLines);
  // 每块在结果里的起止位置（行首）
  const starts: number[] = [0];
  for (const l of baseLines) starts.push(starts[starts.length - 1] + l.length + 1);
  const ranges = chunks.map((s) => ({ from: starts[s.c.base[0]], to: starts[s.c.base[1]] }));
  c.dispatch({
    changes: { from: 0, to: c.state.doc.length, insert: text },
    effects: setRanges.of(ranges),
    annotations: Transaction.addToHistory.of(false),
  });
  refresh();
}

/** 把一块的内容写进结果（不进撤销历史：撤回用 ↶） */
function writeChunk(i: number): void {
  const c = views.C!;
  const r = c.state.field(rangesField)[i];
  const insert = toText(resultFor(chunks[i]));
  c.dispatch({
    changes: { from: r.from, to: r.to, insert },
    effects: [setRange.of({ i, r: { from: r.from, to: r.from + insert.length } }), bump.of(null)],
    annotations: Transaction.addToHistory.of(false),
  });
  edited = true;
}

function refresh(): void {
  for (const s of ["L", "C", "R"] as Side[]) views[s]?.dispatch({ effects: bump.of(null) });
  const { changes, conflicts } = counts();
  const total = changes + conflicts;
  counter.textContent = total ? `${total} change${total === 1 ? "" : "s"}. ${conflicts} conflict${conflicts === 1 ? "" : "s"}.` : "All changes have been processed.";
  prevBtn.disabled = nextBtn.disabled = total === 0;
  const pendingNC = (side: "L" | "R" | "A"): boolean => chunks.some((s) => !isConflict(s) && !resolved(s) && (side === "A" || s.c.kind === "B" || s.c.kind === side));
  allL.disabled = !pendingNC("L");
  allR.disabled = !pendingNC("R");
  allA.disabled = !pendingNC("A");
  wandBtn.disabled = !chunks.some((s) => isConflict(s) && s.c.simple && !resolved(s));
  applyBtn.classList.toggle("go", total === 0);
  if (!notice.classList.contains("warn")) {
    notice.hidden = total !== 0 || !chunks.length;
    if (!notice.hidden) {
      notice.replaceChildren(svgIcon(["M8 2a6 6 0 1 0 0 12A6 6 0 0 0 8 2z", "M5.3 8.2l1.9 1.9 3.6-3.8"], "ok"), el("span", "", "All changes have been processed."));
      const a = el("a", "", "Save changes and finish merging");
      a.dataset.act = "apply";
      notice.appendChild(a);
    }
  }
  scheduleRibbons();
}

// ================================================================ 操作

function apply(i: number, side: "L" | "R"): void {
  const s = chunks[i];
  if (!s) return;
  if (isConflict(s)) {
    const k = side === "L" ? "ours" : "theirs";
    if (!s.ours && !s.theirs) s.first = k;
    s[k] = true;
  } else s.applied = true;
  writeChunk(i);
  refresh();
}

/** 忽略：非冲突块整块忽略；冲突块只忽略这一边 */
function ignore(i: number, side: "L" | "R"): void {
  const s = chunks[i];
  if (!s) return;
  if (isConflict(s)) s[side === "L" ? "oursIgn" : "theirsIgn"] = true;
  else s.ign = true;
  refresh();
}

function undo(i: number): void {
  const s = chunks[i];
  if (!s) return;
  Object.assign(s, FRESH);
  writeChunk(i);
  refresh();
}

function applyAll(side: "L" | "R" | "A"): void {
  chunks.forEach((s, i) => {
    if (isConflict(s) || resolved(s)) return;
    if (side === "A" || s.c.kind === "B" || s.c.kind === side) {
      s.applied = true;
      writeChunk(i);
    }
  });
  refresh();
}

function wand(): void {
  chunks.forEach((s, i) => {
    if (isConflict(s) && s.c.simple && !resolved(s)) {
      s.ours = s.theirs = true;
      s.first = "ours";
      writeChunk(i);
    }
  });
  refresh();
}

/** 在没处理的改动之间跳 */
function next(dir: 1 | -1, quiet = false): void {
  const list = chunks.map((s, i) => (resolved(s) ? -1 : i)).filter((i) => i >= 0);
  if (!list.length) return;
  cur = dir > 0 ? (list.find((i) => i > cur) ?? list[0]) : ([...list].reverse().find((i) => i < cur) ?? list[list.length - 1]);
  const c = views.C!;
  const r = c.state.field(rangesField)[cur];
  c.dispatch({ effects: EditorView.scrollIntoView(r.from, { y: "start", yMargin: 60 }) });
  if (quiet) cur = -1;
  refresh();
}

/** 点标记条上的色块：跳到那一块 */
function jump(i: number): void {
  if (!chunks[i]) return;
  cur = i;
  const c = views.C!;
  c.dispatch({ effects: EditorView.scrollIntoView(c.state.field(rangesField)[i].from, { y: "start", yMargin: 60 }) });
  refresh();
}

function dirty(): boolean {
  return edited || chunks.some(touched);
}

function finish(): void {
  send({ type: "apply", text: views.C!.state.doc.toString(), unresolved: counts() });
}

function cancel(): void {
  send({ type: "cancel", dirty: dirty() });
}

app.addEventListener("click", (e) => {
  const t = (e.target as HTMLElement).closest<HTMLElement>("[data-act]");
  if (!t || (t as HTMLButtonElement).disabled) return;
  const i = Number(t.dataset.i);
  const side = t.dataset.side as "L" | "R";
  switch (t.dataset.act) {
    case "apply":
      if (t.closest(".m-acts")) apply(i, side);
      else finish();
      break;
    case "ignore":
      ignore(i, side);
      break;
    case "undo":
      undo(i);
      break;
    case "jump":
      jump(i);
      break;
    case "prev":
      next(-1);
      break;
    case "next":
      next(1);
      break;
    case "allL":
      applyAll("L");
      break;
    case "allR":
      applyAll("R");
      break;
    case "allA":
      applyAll("A");
      break;
    case "wand":
      wand();
      break;
    case "acceptL":
      send({ type: "acceptSide", side: "ours" });
      break;
    case "acceptR":
      send({ type: "acceptSide", side: "theirs" });
      break;
    case "cancel":
      cancel();
      break;
    case "resetWs":
      notice.classList.remove("warn");
      ws = wsSel.value as Whitespace;
      recompute();
      break;
    case "keepWs":
      notice.classList.remove("warn");
      wsSel.value = ws;
      refresh();
      break;
  }
});
// 按钮在 CodeMirror 的行号栏里：不让它把点击当成选中这一行
app.addEventListener("mousedown", (e) => {
  if ((e.target as HTMLElement).closest(".arr")) e.preventDefault();
});

wsSel.addEventListener("change", () => {
  if (!dirty()) {
    ws = wsSel.value as Whitespace;
    recompute();
    return;
  }
  notice.hidden = false;
  notice.classList.add("warn");
  const reset = el("a", "", "Reset");
  reset.dataset.act = "resetWs";
  const keep = el("a", "", "Keep");
  keep.dataset.act = "keepWs";
  notice.replaceChildren(icon("warning"), el("span", "", "Comparing differently resets the result and loses what you applied."), reset, keep);
});
hlSel.addEventListener("change", () => {
  hlWords = hlSel.value === "words";
  refresh();
});

document.addEventListener("keydown", (e) => {
  if (e.key === "F7") {
    e.preventDefault();
    next(e.shiftKey ? -1 : 1);
  } else if (e.key === "Enter" && (isMac ? e.metaKey : e.ctrlKey)) {
    e.preventDefault();
    finish();
  } else if (e.key === "Escape" && !document.querySelector(".cm-search")) {
    e.preventDefault();
    cancel();
  }
});

// ================================================================ 同步滚动 + 连线

/** 两栏之间对应的行：每块的起止各一对（单调递增），中间按比例插值 */
function anchors(a: Side, b: Side): [number, number][] {
  const st = views.C!.state;
  const ranges = st.field(rangesField);
  const lineOf = (s: Side, i: number, end: boolean): number => {
    const c = chunks[i].c;
    if (s === "L") return c.ours[end ? 1 : 0];
    if (s === "R") return c.theirs[end ? 1 : 0];
    return centerLines(st, ranges[i])[end ? 1 : 0];
  };
  const total = (s: Side): number => (s === "L" ? oursLines.length : s === "R" ? theirsLines.length : st.doc.lines - 1);
  const out: [number, number][] = [[0, 0]];
  for (let i = 0; i < chunks.length; i++) {
    out.push([lineOf(a, i, false), lineOf(b, i, false)], [lineOf(a, i, true), lineOf(b, i, true)]);
  }
  out.push([total(a), total(b)]);
  return out;
}

function mapLine(x: number, pairs: [number, number][]): number {
  for (let k = pairs.length - 1; k >= 0; k--) {
    const [s0, d0] = pairs[k];
    if (x < s0) continue;
    const nxt = pairs[k + 1];
    if (!nxt || nxt[0] === s0) return d0 + (x - s0);
    return d0 + ((x - s0) * (nxt[1] - d0)) / (nxt[0] - s0);
  }
  return x;
}

/** 文档里第 line 行（从 0 开始，可以是小数）的高度位置 */
function heightAt(v: EditorView, line: number): number {
  const doc = v.state.doc;
  const n = Math.max(0, Math.min(doc.lines - 1, Math.floor(line)));
  const b = v.lineBlockAt(doc.line(n + 1).from);
  return b.top + (line - n) * b.height;
}
function lineAtHeight(v: EditorView, h: number): number {
  const b = v.lineBlockAtHeight(h);
  const n = v.state.doc.lineAt(b.from).number - 1;
  return n + (b.height ? (h - b.top) / b.height : 0);
}

const expected = new Map<Side, number>();
function onScroll(s: Side): void {
  const v = views[s]!;
  const exp = expected.get(s);
  if (exp !== undefined) {
    expected.delete(s);
    if (Math.abs(v.scrollDOM.scrollTop - exp) < 2) {
      scheduleRibbons();
      return;
    }
  }
  const top = lineAtHeight(v, v.scrollDOM.scrollTop);
  const toCenter = s === "C" ? top : mapLine(top, anchors(s, "C"));
  for (const o of ["L", "C", "R"] as Side[]) {
    if (o === s) continue;
    const w = views[o]!;
    const line = o === "C" ? toCenter : mapLine(toCenter, anchors("C", o));
    const target = Math.round(heightAt(w, line));
    if (Math.abs(w.scrollDOM.scrollTop - target) >= 1) {
      expected.set(o, target);
      w.scrollDOM.scrollTop = target;
    }
    if (w.scrollDOM.scrollLeft !== v.scrollDOM.scrollLeft) w.scrollDOM.scrollLeft = v.scrollDOM.scrollLeft;
  }
  scheduleRibbons();
}

let ribbonFrame = 0;
function scheduleRibbons(): void {
  if (ribbonFrame) return;
  ribbonFrame = requestAnimationFrame(() => {
    ribbonFrame = 0;
    drawRibbons();
  });
}

const COLORS: Record<string, string> = { "m-cf": "cf", "m-mod": "mod", "m-ins": "ins" };

function drawRibbons(): void {
  const L = views.L;
  const C = views.C;
  const R = views.R;
  if (!L || !C || !R) return;
  const st = C.state;
  const ranges = st.field(rangesField);
  const draw = (svg: SVGSVGElement, side: "L" | "R"): void => {
    const box = svg.getBoundingClientRect();
    const W = box.width;
    const sv = side === "L" ? L : R;
    const yOf = (v: EditorView, line: number): number => v.documentTop + heightAt(v, line) - box.top;
    let d = "";
    const paths: string[] = [];
    for (let i = 0; i < chunks.length; i++) {
      const s = chunks[i];
      if (!sidePending(s, side) || !ranges[i]) continue;
      const cls = sideClass(s, side);
      const [sa, sb] = side === "L" ? s.c.ours : s.c.theirs;
      const [ca, cb] = centerLines(st, ranges[i]);
      const s1 = yOf(sv, sa);
      const s2 = yOf(sv, sb);
      const c1 = yOf(C, ca);
      const c2 = yOf(C, cb);
      if (Math.max(s2, c2) < -20 || Math.min(s1, c1) > box.height + 20) continue;
      // 左边：从左栏（x=0）连到结果（x=W）；右边：从结果（x=0）连到右栏（x=W）
      const [y1a, y1b, y2a, y2b] = side === "L" ? [s1, s2, c1, c2] : [c1, c2, s1, s2];
      d = `M0 ${y1a}C${W / 2} ${y1a},${W / 2} ${y2a},${W} ${y2a}L${W} ${y2b}C${W / 2} ${y2b},${W / 2} ${y1b},0 ${y1b}Z`;
      paths.push(`<path class="r-${COLORS[cls] ?? "mod"}${i === cur ? " cur" : ""}" d="${d}"/>`);
    }
    svg.innerHTML = paths.join("");
  };
  draw(svgL, "L");
  draw(svgR, "R");
  drawRuler();
}

/** 标记条：整个结果文件按比例缩到标记条高度，只画还没处理的改动 */
function drawRuler(): void {
  const C = views.C;
  if (!C) return;
  const st = C.state;
  const ranges = st.field(rangesField);
  const H = ruler.clientHeight;
  const total = Math.max(C.contentHeight, 1);
  const lh = C.defaultLineHeight;
  const out: string[] = [];
  for (let i = 0; i < chunks.length; i++) {
    const s = chunks[i];
    if (resolved(s) || !ranges[i]) continue;
    const [a, b] = centerLines(st, ranges[i]);
    const lines = Math.max(b - a, s.c.ours[1] - s.c.ours[0], s.c.theirs[1] - s.c.theirs[0], 1);
    const kind = isConflict(s) ? "cf" : s.c.base[1] > s.c.base[0] ? "mod" : "ins";
    const what = isConflict(s) ? "Conflict" : kind === "mod" ? "Change" : "Insertion";
    out.push(`<span class="mk ${kind}${i === cur ? " cur" : ""}" data-act="jump" data-i="${i}" title="${what} — click to jump" style="top:${(heightAt(C, a) / total) * H}px;height:${Math.max(6, ((lines * lh) / total) * H)}px"></span>`);
  }
  const sc = C.scrollDOM;
  if (sc.scrollHeight > sc.clientHeight + 1) out.push(`<span class="thumb" style="top:${(sc.scrollTop / sc.scrollHeight) * H}px;height:${(sc.clientHeight / sc.scrollHeight) * H}px"></span>`);
  ruler.innerHTML = out.join("");
}
ruler.addEventListener("mousedown", (e) => {
  if ((e.target as HTMLElement).closest(".mk")) return;
  const C = views.C;
  if (!C) return;
  const r = ruler.getBoundingClientRect();
  C.scrollDOM.scrollTop = ((e.clientY - r.top) / r.height) * C.scrollDOM.scrollHeight - C.scrollDOM.clientHeight / 2;
});
new ResizeObserver(() => scheduleRibbons()).observe(panes);

// ================================================================ 消息 + e2e

window.addEventListener("message", (ev: MessageEvent<MergeToWebview>) => {
  const m = ev.data;
  if (m.type === "init") void setup(m.data);
  else if (m.type === "test" && __TEST__) void runTest(m.action, m.arg);
});

function report(): unknown {
  const cls = (s: Side): string[] => [...paneEls[s].querySelectorAll<HTMLElement>(".cm-line")].map((l) => [...l.classList].filter((c) => c.startsWith("m-") && !["m-first", "m-last"].includes(c)).join(" ")).filter(Boolean);
  return {
    counter: counter.textContent,
    kinds: chunks.map((s) => s.c.kind + (s.c.simple ? "*" : "")),
    states: chunks.map((s) => (resolved(s) ? (onlyIgnored(s) ? "ignored" : "done") : "pending")),
    result: views.C?.state.doc.toString(),
    notice: notice.hidden ? "" : notice.textContent,
    arrows: { L: paneEls.L.querySelectorAll(".arr.go").length, R: paneEls.R.querySelectorAll(".arr.go").length, undo: paneEls.C.querySelectorAll(".arr.u").length },
    lineClasses: { L: cls("L"), C: cls("C"), R: cls("R") },
    words: [...app.querySelectorAll(".m-wd")].map((e) => e.textContent),
    ribbons: { L: svgL.querySelectorAll("path").length, R: svgR.querySelectorAll("path").length },
    markers: [...ruler.querySelectorAll<HTMLElement>(".mk")].map((m) => m.classList[1]),
    heads: [...heads.querySelectorAll(".head")].map((h) => h.textContent),
    scroll: { L: views.L?.scrollDOM.scrollTop, C: views.C?.scrollDOM.scrollTop, R: views.R?.scrollDOM.scrollTop },
    disabled: { wand: wandBtn.disabled, allA: allA.disabled },
  };
}

async function runTest(action: string, arg: unknown): Promise<void> {
  await new Promise((r) => setTimeout(r, 30));
  // 这几个会关掉标签页：先回报，再点
  const closing: Record<string, HTMLButtonElement> = { "apply-all-and-finish": applyBtn, acceptL, cancel: cancelBtn };
  if (closing[action]) {
    send({ type: "testReport", report: report() });
    closing[action].click();
    return;
  }
  const a = (arg ?? {}) as { i?: number; side?: "L" | "R"; text?: string; px?: number };
  const clickAct = (sel: string): void => (app.querySelector<HTMLElement>(sel) ?? undefined)?.click();
  switch (action) {
    case "apply":
      clickAct(`.pane.${a.side === "L" ? "left" : "right"} .arr.go[data-i="${a.i}"]`);
      break;
    case "ignore":
      clickAct(`.pane.${a.side === "L" ? "left" : "right"} .arr.x[data-i="${a.i}"]`);
      break;
    case "undo":
      clickAct(`.pane.center .arr.u[data-i="${a.i}"]`);
      break;
    case "allA":
      allA.click();
      break;
    case "wand":
      wandBtn.click();
      break;
    case "next":
      nextBtn.click();
      break;
    case "jump":
      ruler.querySelector<HTMLElement>(`.mk[data-i="${a.i}"]`)?.click();
      break;
    case "hl":
      hlSel.value = String(arg);
      hlSel.dispatchEvent(new Event("change"));
      break;
    case "type": {
      // 在结果最前面打字（模拟手动编辑）
      const c = views.C!;
      c.dispatch({ changes: { from: 0, insert: a.text ?? "" }, userEvent: "input.type" });
      break;
    }
    case "scroll":
      views.L!.scrollDOM.scrollTop = a.px ?? 0;
      break;
  }
  await new Promise((r) => setTimeout(r, 150));
  send({ type: "testReport", report: report() });
}

send({ type: "ready" });
