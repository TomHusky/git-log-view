// 找出工作区里的 git 仓库，并在仓库状态变化（提交、切分支、fetch…）时发通知。
// 仓库列表来自内置 Git 扩展的 API 加上自己扫描工作区；变化通知来自两处：
//   1. Git 扩展的 repository.state.onDidChange —— 但它要等 VS Code 窗口拿到焦点才刷新，
//      在外部终端提交、VS Code 在另一块屏幕上时面板就不动了；
//   2. 自己监听 .git 里的 HEAD / refs —— 不依赖焦点，Git 扩展被禁用时也能用。
// 两路都只是「可能变了」的信号，LogView 会比对 HEAD 和引用，真的变了才重载。

import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { gitDirs, repoRoot, setGitPath } from "./git";
import type { RepoInfo } from "./shared/protocol";

// 内置 vscode.git 扩展 API 里用到的最小子集。
interface GitRepository {
  rootUri: vscode.Uri;
  state: { onDidChange: vscode.Event<void> };
}
interface GitAPI {
  git: { path: string };
  repositories: GitRepository[];
  onDidOpenRepository: vscode.Event<GitRepository>;
  onDidCloseRepository: vscode.Event<GitRepository>;
}
interface GitExtension {
  enabled: boolean;
  getAPI(version: 1): GitAPI;
}

function normalizePath(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

export class RepoManager implements vscode.Disposable {
  private readonly _onDidChangeRepos = new vscode.EventEmitter<void>();
  readonly onDidChangeRepos = this._onDidChangeRepos.event;
  private readonly _onDidChangeState = new vscode.EventEmitter<string>();
  /** 参数是发生变化的仓库根目录（已 realpath） */
  readonly onDidChangeState = this._onDidChangeState.event;

  private api: GitAPI | undefined;
  /**
   * 仓库列表 = Git 扩展报告的 ∪ 自己扫描工作区文件夹找到的。
   * Git 扩展是逐个异步发现仓库的，只信它的话，中途列表不全会让面板误以为当前仓库没了而切走。
   */
  private apiRoots: string[] = [];
  private scanRoots: string[] = [];
  private roots: string[] = [];
  /** 工作区之外、因为「显示文件历史」临时加入的仓库 */
  private extraRoots: string[] = [];
  private readonly repoSubs = new Map<string, vscode.Disposable>();
  private readonly watchers = new Map<string, vscode.Disposable>();
  private readonly disposables: vscode.Disposable[] = [];
  private readonly debounce = new Map<string, ReturnType<typeof setTimeout>>();
  private readyPromise: Promise<void> | undefined;

  ready(): Promise<void> {
    this.readyPromise ??= this.init();
    return this.readyPromise;
  }

  private async init(): Promise<void> {
    try {
      const ext = vscode.extensions.getExtension<GitExtension>("vscode.git");
      const exports = ext ? (ext.isActive ? ext.exports : await ext.activate()) : undefined;
      if (exports?.enabled) {
        this.api = exports.getAPI(1);
        setGitPath(this.api.git.path);
        this.disposables.push(
          this.api.onDidOpenRepository(() => this.syncFromApi()),
          this.api.onDidCloseRepository(() => this.syncFromApi()),
        );
        this.syncFromApi();
      }
    } catch {
      // 内置 Git 扩展被禁用或激活失败：仓库列表只靠扫描工作区，变化靠 .git 监听
    }
    await this.scanWorkspace();
    this.disposables.push(vscode.workspace.onDidChangeWorkspaceFolders(() => void this.scanWorkspace()));
  }

  private syncFromApi(): void {
    if (!this.api) return;
    const live = new Set<string>();
    for (const repo of this.api.repositories) {
      const root = normalizePath(repo.rootUri.fsPath);
      live.add(root);
      if (!this.repoSubs.has(root)) {
        this.repoSubs.set(root, repo.state.onDidChange(() => this.fireState(root)));
      }
    }
    for (const [root, sub] of this.repoSubs) {
      if (!live.has(root)) {
        sub.dispose();
        this.repoSubs.delete(root);
      }
    }
    this.apiRoots = [...live];
    this.setRoots();
  }

  private async scanWorkspace(): Promise<void> {
    const found = new Set<string>();
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      if (folder.uri.scheme !== "file") continue;
      const root = await repoRoot(folder.uri.fsPath);
      if (root) found.add(normalizePath(root));
    }
    this.scanRoots = [...found];
    this.setRoots();
  }

  private setRoots(): void {
    const roots = [...new Set([...this.apiRoots, ...this.scanRoots])].sort();
    if (roots.join("\n") === this.roots.join("\n")) return;
    this.roots = roots;
    this.syncWatchers();
    this._onDidChangeRepos.fire();
  }

  private syncWatchers(): void {
    const wanted = new Set([...this.roots, ...this.extraRoots]);
    for (const [root, w] of this.watchers) {
      if (!wanted.has(root)) {
        w.dispose();
        this.watchers.delete(root);
      }
    }
    for (const root of wanted) {
      if (this.watchers.has(root)) continue;
      // 先占位，避免异步期间重复创建
      const subs: vscode.Disposable[] = [];
      let disposed = false;
      this.watchers.set(root, {
        dispose: () => {
          disposed = true;
          subs.forEach((s) => s.dispose());
        },
      });
      void gitDirs(root).then((dirs) => {
        if (!dirs || disposed) return;
        // index：暂存 / 取消暂存；MERGE_HEAD 等：开始 / 结束合并、拣选、还原、变基（左侧改动列表和冲突提示要刷新）
        const patterns = [
          new vscode.RelativePattern(vscode.Uri.file(dirs.gitDir), "{HEAD,index,MERGE_HEAD,CHERRY_PICK_HEAD,REVERT_HEAD,REBASE_HEAD}"),
          new vscode.RelativePattern(vscode.Uri.file(dirs.gitDir), "{rebase-merge,rebase-apply}"),
        ];
        // refs 下是松散引用，packed-refs 是打包后的引用，reftable 是新版 git 的可选存储格式
        patterns.push(new vscode.RelativePattern(vscode.Uri.file(dirs.commonDir), "{packed-refs,refs/**,reftable/**}"));
        for (const p of patterns) {
          const w = vscode.workspace.createFileSystemWatcher(p);
          const fire = (): void => this.fireState(root);
          subs.push(w, w.onDidCreate(fire), w.onDidChange(fire), w.onDidDelete(fire));
        }
      });
    }
  }

  private fireState(root: string): void {
    // Git 扩展编辑文件时也会触发 onDidChange，合并一下，交给 LogView 自己比对引用有没有真的变。
    clearTimeout(this.debounce.get(root));
    this.debounce.set(
      root,
      setTimeout(() => {
        this.debounce.delete(root);
        this._onDidChangeState.fire(root);
      }, 400),
    );
  }

  list(): RepoInfo[] {
    const all = [...this.roots, ...this.extraRoots.filter((r) => !this.roots.includes(r))];
    const names = all.map((r) => path.basename(r));
    return all.map((root, i) => ({
      root,
      // 同名仓库加上父目录区分
      label: names.filter((n) => n === names[i]).length > 1 ? `${names[i]} (${path.dirname(root)})` : names[i],
    }));
  }

  /** 找到包含该文件的仓库根目录；不在已知仓库里时临时加入列表。 */
  async rootFor(fsPath: string): Promise<{ root: string; rel: string } | null> {
    const real = normalizePath(fsPath);
    let dir = real;
    try {
      if (!fs.statSync(real).isDirectory()) dir = path.dirname(real);
    } catch {
      dir = path.dirname(real);
    }
    const top = await repoRoot(dir);
    if (!top) return null;
    const root = normalizePath(top);
    if (!this.roots.includes(root) && !this.extraRoots.includes(root)) {
      this.extraRoots.push(root);
      this.syncWatchers();
      this._onDidChangeRepos.fire();
    }
    const rel = path.relative(root, real).split(path.sep).join("/");
    return { root, rel: rel === "" ? "" : rel };
  }

  dispose(): void {
    for (const t of this.debounce.values()) clearTimeout(t);
    for (const s of this.repoSubs.values()) s.dispose();
    for (const w of this.watchers.values()) w.dispose();
    for (const d of this.disposables) d.dispose();
    this._onDidChangeRepos.dispose();
    this._onDidChangeState.dispose();
  }
}
