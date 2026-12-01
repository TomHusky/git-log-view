// 文件 / 目录图标：按文件名、扩展名、目录名挑 material-icon-theme 里对应的图标（数据见 fileIconData.ts，由脚本生成）。
// Git Log 面板的变更文件树和左侧「提交」视图共用。

import {
  FILE_ICON_DEFAULT,
  FOLDER_ICON_DEFAULT,
  FOLDER_ICON_OPEN,
  ICON_BY_EXT,
  ICON_BY_FOLDER,
  ICON_BY_NAME,
  ICON_SVG,
} from "./fileIconData";

/** 文件名 -> 图标名：先按整个文件名，再从最长的组合扩展名（d.ts、test.ts）往短了试 */
export function fileIconName(fileName: string): string {
  const lower = fileName.toLowerCase();
  const byName = ICON_BY_NAME[lower];
  if (byName) return byName;
  for (let i = lower.indexOf("."); i >= 0; i = lower.indexOf(".", i + 1)) {
    const hit = ICON_BY_EXT[lower.slice(i + 1)];
    if (hit) return hit;
  }
  return FILE_ICON_DEFAULT;
}

export function folderIconName(folderName: string, open: boolean): string {
  const lower = folderName.toLowerCase();
  if (open) return ICON_BY_FOLDER[`${lower}:open`] ?? ICON_BY_FOLDER[lower] ?? FOLDER_ICON_OPEN;
  return ICON_BY_FOLDER[lower] ?? FOLDER_ICON_DEFAULT;
}

function iconEl(name: string, cls: string): HTMLElement {
  const span = document.createElement("span");
  span.className = `fi ${cls}`;
  span.dataset.icon = name;
  // 图标是我们自己打包的 SVG 源码，不含用户内容
  span.innerHTML = ICON_SVG[name] ?? ICON_SVG[FILE_ICON_DEFAULT] ?? "";
  return span;
}

export const fileIconEl = (fileName: string): HTMLElement => iconEl(fileIconName(fileName), "file-icon");

export const folderIconEl = (folderName: string, open: boolean): HTMLElement => iconEl(folderIconName(folderName, open), "folder-icon");

/** IDEA 里 Java 类的图标：蓝色圆圈里一个 C（Git Log 的变更文件树里 IDEA 就是这么显示的） */
const JAVA_CLASS_SVG =
  '<svg viewBox="0 0 16 16" fill="none" stroke="#548af7" stroke-width="1.3" stroke-linecap="round"><circle cx="8" cy="8" r="6"/><path d="M10.4 6.3a2.9 2.9 0 1 0 0 3.4"/></svg>';

/** 变更文件树用的文件图标：Java 用类图标，其余用 Material 图标 */
export function treeFileIconEl(fileName: string): HTMLElement {
  if (!fileName.toLowerCase().endsWith(".java")) return fileIconEl(fileName);
  const span = document.createElement("span");
  span.className = "fi file-icon";
  span.dataset.icon = "java-class";
  span.innerHTML = JAVA_CLASS_SVG;
  return span;
}
