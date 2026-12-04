// 后台自动 fetch：别人推了代码，项目行上的 ↓N（落后远程几个提交）和 Git Log 里的远程分支能自己更新，
// 不用手动点 Fetch。VS Code 自带的 Git 默认不自动 fetch（git.autofetch 默认关），以前就有「别人提交了看不到」的问题。
//   - 启动后 15 秒先 fetch 一次，之后每 N 分钟一次（gitLogView.autoFetch.intervalMinutes，默认 10）；
//   - VS Code 窗口不在前台时不 fetch；切回来时距离上次超过 1 分钟就马上 fetch 一次；
//   - 静默：不弹密码框（GIT_TERMINAL_PROMPT=0、ssh BatchMode、Windows 凭据管理器不弹窗），失败只写日志，
//     并且这个项目下次间隔加倍（最长 1 小时），断网 / 没权限时不会一直刷；
//   - fetch 完 .git/refs 变了，RepoManager 的监听会让「提交」视图和 Git Log 面板自己刷新。

import * as vscode from "vscode";
import { git, gitOrNull } from "./git";
import type { RepoManager } from "./repos";

const FIRST_DELAY = 15_000;
/** 切回窗口时，距离上次 fetch 至少这么久才再 fetch */
const FOCUS_MIN_GAP = 60_000;
const MAX_BACKOFF = 60 * 60_000;
const PARALLEL = 4;

/** 联网的 git 操作不能卡住：不弹交互、ssh 不问密码、最多等 60 秒 */
const QUIET = {
  env: {
    GIT_TERMINAL_PROMPT: "0",
    GCM_INTERACTIVE: "never",
    GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes -o ConnectTimeout=15",
  },
  timeoutMs: 60_000,
};

export interface FetchRound {
  fetched: string[];
  failed: string[];
  skipped: string[];
}

export class AutoFetcher implements vscode.Disposable {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private lastRound = 0;
  private running: Promise<FetchRound> | undefined;
  /** 失败过的项目：下次什么时候再试、连续失败几次 */
  private readonly backoff = new Map<string, { until: number; fails: number }>();
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly repos: RepoManager,
    private readonly log: vscode.OutputChannel,
    /** 一轮 fetch 完：刷新改动列表（↓N） */
    private readonly fetched: () => void,
    /** 这个项目正在从远程机器同步：先不 fetch，免得两边同时写 .git */
    private readonly busy: (root: string) => boolean = () => false,
  ) {
    this.disposables.push(
      vscode.window.onDidChangeWindowState((s) => {
        if (s.focused && this.enabled && Date.now() - this.lastRound >= FOCUS_MIN_GAP) void this.round();
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration("gitLogView.autoFetch")) this.schedule(this.interval);
      }),
    );
  }

  private get config(): vscode.WorkspaceConfiguration {
    return vscode.workspace.getConfiguration("gitLogView.autoFetch");
  }
  get enabled(): boolean {
    return this.config.get<boolean>("enabled", true);
  }
  get interval(): number {
    return Math.max(1, this.config.get<number>("intervalMinutes", 10)) * 60_000;
  }

  start(): void {
    this.schedule(FIRST_DELAY);
  }

  private schedule(delay: number): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(async () => {
      // 窗口不在前台：这轮跳过，切回来时（onDidChangeWindowState）再 fetch
      if (this.enabled && vscode.window.state.focused) await this.round();
      this.schedule(this.interval);
    }, delay);
  }

  /** fetch 所有有远程的项目（同时最多 4 个）。force：不管失败退避（测试 / 手动用） */
  round(force = false): Promise<FetchRound> {
    if (this.running) return this.running;
    this.running = this.doRound(force).finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async doRound(force: boolean): Promise<FetchRound> {
    this.lastRound = Date.now();
    await this.repos.ready();
    const res: FetchRound = { fetched: [], failed: [], skipped: [] };
    const queue = this.repos.list().map((r) => r.root);
    const now = Date.now();
    const worker = async (): Promise<void> => {
      for (let root = queue.shift(); root; root = queue.shift()) {
        const b = this.backoff.get(root);
        if (this.busy(root) || (!force && b && now < b.until)) {
          res.skipped.push(root);
          continue;
        }
        // 没有远程的仓库不用 fetch
        if (!(await gitOrNull(root, ["remote"]))?.trim()) {
          res.skipped.push(root);
          continue;
        }
        try {
          await git(root, ["fetch", "--all", "--prune", "--quiet"], QUIET);
          this.backoff.delete(root);
          res.fetched.push(root);
        } catch (e) {
          const fails = (b?.fails ?? 0) + 1;
          const wait = Math.min(this.interval * 2 ** fails, MAX_BACKOFF);
          this.backoff.set(root, { until: Date.now() + wait, fails });
          res.failed.push(root);
          const msg = (e instanceof Error ? e.message : String(e)).split("\n").find((l) => l.trim()) ?? "";
          this.log.appendLine(`[auto fetch] ${root} failed (next try in ${Math.round(wait / 60_000)} min): ${msg}`);
        }
      }
    };
    await Promise.all(Array.from({ length: PARALLEL }, worker));
    if (res.fetched.length) this.fetched();
    return res;
  }

  dispose(): void {
    clearTimeout(this.timer);
    for (const d of this.disposables) d.dispose();
  }
}
