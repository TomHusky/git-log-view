// 三个 webview 页面（Git Log、提交视图、弹出菜单）共用的 DOM 小工具和线框图标。

const SVG_NS = "http://www.w3.org/2000/svg";

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

export function svgEl<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>): SVGElementTagNameMap[K] {
  const e = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
  return e;
}

/** 由若干条 path 组成的线框 svg（描边颜色、粗细由 CSS 决定） */
export function svgIcon(paths: string[], cls: string, viewBox = "0 0 16 16"): SVGSVGElement {
  const s = svgEl("svg", { viewBox, class: cls });
  for (const d of paths) s.appendChild(svgEl("path", { d }));
  return s;
}

export type IconName =
  | "chevron"
  | "folder"
  | "file"
  | "search"
  | "sidebar"
  | "tag"
  | "repo"
  | "refresh"
  | "rollback"
  | "tree"
  | "list"
  | "expand"
  | "collapse"
  | "log"
  | "close"
  | "download"
  | "upload"
  | "branch"
  | "fetch"
  | "more"
  | "caret"
  | "arrowUp"
  | "arrowDown"
  | "wand"
  | "warning"
  | "merge"
  | "yours"
  | "theirs"
  | "check"
  | "sync";

/** 一个圆（用 path 画，这样图标就只有 path 一种元素） */
const circle = (cx: number, cy: number, r: number): string => `M${cx - r} ${cy}a${r} ${r} 0 1 0 ${2 * r} 0 ${r} ${r} 0 1 0-${2 * r} 0`;

const ICONS: Record<IconName, string[]> = {
  chevron: ["M6 4l4 4-4 4"],
  folder: ["M1.5 3.5h4.2l1.5 1.5h7.3v7.5h-13z"],
  file: ["M3.5 1.5h5.5l3.5 3.5v9.5h-9z", "M9 1.5V5h3.5"],
  search: [circle(7, 7, 4.5), "M10.4 10.4L14 14"],
  sidebar: ["M2.5 2.5h11a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1z", "M6 2.5v11"],
  tag: ["M1.8 2.5v4.6l6.6 6.6 5.3-5.3-6.6-6.6H2.5z", circle(4.8, 5.3, 0.9)],
  repo: ["M3.5 2h8.5a1 1 0 0 1 1 1v8.5H4.5a1 1 0 0 0-1 1z", "M3.5 12.5a1 1 0 0 0 1 1H13"],
  refresh: ["M13 8a5 5 0 1 1-1.6-3.7", "M13 2.5v3h-3"],
  rollback: ["M3.5 6.5h5.8a3.2 3.2 0 0 1 0 6.4H6", "M6 3.8L3.3 6.5 6 9.2"],
  tree: ["M2.5 3.5h11", "M5.5 8h8", "M5.5 12.5h8", "M3 3.5v9", "M3 8h2.5", "M3 12.5h2.5"],
  list: ["M2.5 3.5h11", "M2.5 8h11", "M2.5 12.5h11"],
  expand: ["M4.5 6.2L8 3l3.5 3.2", "M4.5 9.8L8 13l3.5-3.2"],
  collapse: ["M4.5 3.2L8 6.4l3.5-3.2", "M4.5 12.8L8 9.6l3.5 3.2"],
  // 提交图：两个节点连成一条线，旁边分出去一个
  close: ["M4.5 4.5l7 7", "M11.5 4.5l-7 7"],
  download: ["M8 2.5v7.5", "M4.8 7.2L8 10.4l3.2-3.2", "M3 13h10"],
  upload: ["M8 13.5V6", "M4.8 8.8L8 5.6l3.2 3.2", "M3 3h10"],
  // 分支：和「提交图」同一个形状，单独起名是为了用处一目了然
  branch: [circle(5.1, 3, 1.3), circle(5.1, 13, 1.3), circle(11.1, 6, 1.3), "M5.1 4.3v7.4", "M11.1 7.3c0 2.6-6 1.8-6 4.4"],
  // fetch：上下两个半圈箭头
  fetch: ["M2.8 7A5.3 5.3 0 0 1 12.3 4.4", "M12.8 1.8v2.9H9.9", "M13.2 9A5.3 5.3 0 0 1 3.7 11.6", "M3.2 14.2v-2.9h2.9"],
  more: [circle(3.5, 8, 0.6), circle(8, 8, 0.6), circle(12.5, 8, 0.6)],
  caret: ["M4.5 6.5L8 10l3.5-3.5"],
  arrowUp: ["M8 13V3", "M4 7l4-4 4 4"],
  arrowDown: ["M8 3v10", "M4 9l4 4 4-4"],
  wand: ["M2.5 13.5l8-8", "M9 4l1.5-1.5L12 4l-1.5 1.5", "M13 1.5v1.6", "M14.5 3h-1.6", "M13 7v1.4", "M7 1.5v1.4"],
  warning: ["M8 1.8l6.6 12H1.4z", "M8 6.3v3.6", "M8 11.6v.2"],
  merge: [circle(4.5, 3.5, 1.5), circle(4.5, 12.5, 1.5), circle(11.5, 10.5, 1.5), "M4.5 5v6", "M5.6 4.7c1.3 3 3.7 4.6 4.6 5"],
  // 取你的 / 取他们的：箭头指向竖线
  yours: ["M2.5 3v10", "M13.5 8h-9", "M8 4.5L4.5 8 8 11.5"],
  theirs: ["M13.5 3v10", "M2.5 8h9", "M8 4.5l3.5 3.5L8 11.5"],
  check: ["M3 8.5l3.2 3.2L13 4.8"],
  // 从远程机器同步：一台显示器，箭头往下进到这台电脑（不用像「刷新」的弧形箭头）
  sync: ["M2 3h12v8H2z", "M6 14h4", "M8 11v3", "M8 4.6v4.2", "M6.2 7.2L8 9l1.8-1.8"],
  log: [circle(5.1, 3, 1.3), circle(5.1, 13, 1.3), circle(11.1, 6, 1.3), "M5.1 4.3v7.4", "M11.1 7.3c0 2.6-6 1.8-6 4.4"],
};

/** 小图标（16×16 线框），颜色跟随 currentColor 或 CSS */
export function icon(name: IconName, cls = ""): SVGSVGElement {
  return svgIcon(ICONS[name], `icon ${cls}`.trim());
}
