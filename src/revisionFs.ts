// 只读文件系统：把「某个提交里的某个文件」映射成 URI，给 VS Code 原生 diff 编辑器用。
// URI 的 path 就是文件的真实路径（这样语言模式、图标都按扩展名正常识别），
// 版本信息放在 query 里。文件在该版本不存在（新增 / 删除的另一侧）时读出来是空的。

import * as path from "node:path";
import * as vscode from "vscode";
import { readBlob } from "./git";

export const REV_SCHEME = "gitlog-rev";

interface RevQuery {
  root: string;
  rel: string;
  ref: string;
}

export function revUri(root: string, rel: string, ref: string): vscode.Uri {
  const q: RevQuery = { root, rel, ref };
  return vscode.Uri.file(path.join(root, rel)).with({ scheme: REV_SCHEME, query: JSON.stringify(q) });
}

/** Git Log 打开的历史差异现在还有没有开着的标签：两边都是 gitlog-rev（左边「提交」视图的差异右边是工作区文件，不算） */
export function historyDiffOpen(): boolean {
  return vscode.window.tabGroups.all.some((g) =>
    g.tabs.some((t) => t.input instanceof vscode.TabInputTextDiff && t.input.original.scheme === REV_SCHEME && t.input.modified.scheme === REV_SCHEME),
  );
}

export class RevisionFs implements vscode.FileSystemProvider {
  private readonly emitter = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this.emitter.event;
  /** stat 和 readFile 会连着调，缓存最近读过的内容，免得同一个文件跑两次 git。 */
  private readonly cache = new Map<string, Promise<Uint8Array>>();

  private read(uri: vscode.Uri): Promise<Uint8Array> {
    const key = uri.query;
    let p = this.cache.get(key);
    if (!p) {
      let q: RevQuery;
      try {
        q = JSON.parse(uri.query) as RevQuery;
      } catch {
        throw vscode.FileSystemError.FileNotFound(uri);
      }
      p = readBlob(q.root, q.ref, q.rel);
      this.cache.set(key, p);
      if (this.cache.size > 50) this.cache.delete(this.cache.keys().next().value as string);
    }
    return p;
  }

  async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
    const data = await this.read(uri);
    return {
      type: vscode.FileType.File,
      ctime: 0,
      mtime: 0,
      size: data.byteLength,
      permissions: vscode.FilePermission.Readonly,
    };
  }

  readFile(uri: vscode.Uri): Promise<Uint8Array> {
    return this.read(uri);
  }

  watch(): vscode.Disposable {
    return new vscode.Disposable(() => undefined);
  }

  readDirectory(): [string, vscode.FileType][] {
    return [];
  }

  createDirectory(uri: vscode.Uri): void {
    throw vscode.FileSystemError.NoPermissions(uri);
  }

  writeFile(uri: vscode.Uri): void {
    throw vscode.FileSystemError.NoPermissions(uri);
  }

  delete(uri: vscode.Uri): void {
    throw vscode.FileSystemError.NoPermissions(uri);
  }

  rename(uri: vscode.Uri): void {
    throw vscode.FileSystemError.NoPermissions(uri);
  }
}
