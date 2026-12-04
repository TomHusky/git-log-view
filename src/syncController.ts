// 「从远程机器同步」的宿主端：每个项目的配置（存在本机，不进代码仓库）、上次同步的记录、
// 同步时的状态（检查中 / 同步中 / 进度 / 需要你处理的卡片），以及第一次配置的输入框。
// 原则：没风险就直接同步，有风险才停下来——会覆盖你在本机改过的文件时问一句，本机有远程没有的提交时不让同步。

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import type { RepoSync, SyncCard } from "./shared/protocol";
import { checkSync, DEFAULT_EXCLUDE, hostName, parseSrc, pullCommand, runSync, type Check, type SyncConfig, type SyncRecord } from "./sync";

const CONFIG_KEY = "sync.configs";

interface State {
  busy: "checking" | "running" | null;
  pct: number;
  card: SyncCard | null;
  /** 全部同步时被跳过的原因（项目行上标个点） */
  attn: string | null;
}

export type SyncOutcome = "done" | "dirty" | "blocked" | "error" | "busy" | "none";

export class SyncController implements vscode.Disposable {
  private readonly _onDidChange = new vscode.EventEmitter<void>();
  /** 配置、状态、卡片变了（重画项目行） */
  readonly onDidChange = this._onDidChange.event;
  private readonly _onProgress = new vscode.EventEmitter<{ root: string; pct: number }>();
  /** 同步进度（只更新进度条，不重画） */
  readonly onProgress = this._onProgress.event;
  private readonly states = new Map<string, State>();
  /** 推送本机提交（「不能同步」卡片上的 Push 按钮）：由「提交」视图接上 */
  push: (root: string) => Promise<boolean> = async () => false;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly log: vscode.OutputChannel,
    /** 同步完：刷新改动列表、分支 */
    private readonly refresh: () => Promise<void>,
  ) {}

  // ------------------------------------------------------------ 配置 / 记录

  private get configs(): Record<string, SyncConfig> {
    return this.context.globalState.get<Record<string, SyncConfig>>(CONFIG_KEY, {});
  }

  config(root: string): SyncConfig | undefined {
    return this.configs[root];
  }

  get configuredRoots(): string[] {
    return Object.keys(this.configs);
  }

  private async setConfig(root: string, cfg: SyncConfig | undefined): Promise<void> {
    const all = { ...this.configs };
    if (cfg) all[root] = cfg;
    else delete all[root];
    await this.context.globalState.update(CONFIG_KEY, all);
  }

  private recordFile(root: string): string {
    const id = crypto.createHash("sha1").update(root).digest("hex").slice(0, 16);
    return path.join(this.context.globalStorageUri.fsPath, "sync", `${id}.json`);
  }

  private readRecord(root: string): SyncRecord | null {
    try {
      return JSON.parse(fs.readFileSync(this.recordFile(root), "utf8")) as SyncRecord;
    } catch {
      return null;
    }
  }

  private writeRecord(root: string, rec: SyncRecord | null): void {
    const f = this.recordFile(root);
    if (!rec) {
      fs.rmSync(f, { force: true });
      return;
    }
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, JSON.stringify(rec));
  }

  private state(root: string): State {
    let s = this.states.get(root);
    if (!s) {
      s = { busy: null, pct: 0, card: null, attn: null };
      this.states.set(root, s);
    }
    return s;
  }

  /** 给「提交」视图的快照 */
  view(root: string): RepoSync | undefined {
    const cfg = this.config(root);
    if (!cfg) return undefined;
    const s = this.state(root);
    return { src: cfg.src, host: hostName(cfg.src), last: this.readRecord(root)?.at ?? null, busy: s.busy, pct: s.pct, card: s.card, attn: s.attn };
  }

  isSyncing(root: string): boolean {
    return !!this.states.get(root)?.busy;
  }

  // ------------------------------------------------------------ 配置

  /** 第一次配置 / 改配置：先填远程地址，再勾不同步的目录；保存后马上同步一次 */
  async configure(root: string, label: string): Promise<void> {
    const cur = this.config(root);
    const src = await vscode.window.showInputBox({
      title: `Sync ${label} from a remote machine (1/2)`,
      prompt: "The remote copy of this project, reached over SSH (key or ssh-agent). The whole folder including .git is mirrored here.",
      placeHolder: `user@host:~/path/to/${label}`,
      value: cur?.src ?? "",
      ignoreFocusOut: true,
      validateInput: (v) => (!v.trim() ? null : parseSrc(v) ? null : "Use user@host:path, e.g. luowj@luowj-mac:~/work/" + label),
    });
    if (!src?.trim() || !parseSrc(src)) return;
    const known: [string, string][] = [
      ["node_modules", "dependencies"],
      ["dist", "build output"],
      ["out", "build output"],
      ["target", "Maven / Gradle output"],
      ["build", "build output"],
      [".idea", "IDE settings"],
      [".vscode", "IDE settings"],
    ];
    const chosen = cur?.exclude ?? DEFAULT_EXCLUDE;
    const items = [...known, ...chosen.filter((c) => !known.some(([k]) => k === c)).map((c): [string, string] => [c, ""])].map(([label, description]) => ({ label, description, picked: chosen.includes(label) }));
    const picked = await vscode.window.showQuickPick(items, {
      title: "Folders not to sync (2/2) — they stay as they are here",
      canPickMany: true,
      ignoreFocusOut: true,
    });
    if (!picked) return;
    const changedSrc = cur?.src !== src.trim();
    await this.setConfig(root, { src: src.trim(), exclude: picked.map((p) => p.label) });
    // 换了远程：上次的记录不作数了
    if (changedSrc) this.writeRecord(root, null);
    this.state(root).card = null;
    this._onDidChange.fire();
    await this.sync(root);
  }

  /** 直接设置配置（不弹输入框；e2e 用） */
  async useConfig(root: string, cfg: SyncConfig | undefined): Promise<void> {
    await this.setConfig(root, cfg);
    if (!cfg) this.writeRecord(root, null);
    this.states.delete(root);
    this._onDidChange.fire();
  }

  async remove(root: string): Promise<void> {
    await this.setConfig(root, undefined);
    this.writeRecord(root, null);
    this.states.delete(root);
    this._onDidChange.fire();
    vscode.window.setStatusBarMessage("$(check) Sync removed (files here are untouched)", 4000);
  }

  // ------------------------------------------------------------ 同步

  /** 同步一个项目：先查；没风险直接同步；有风险停下来显示卡片。overwrite：已经确认覆盖本机改过的文件 */
  async sync(root: string, opts: { overwrite?: boolean; quiet?: boolean } = {}): Promise<SyncOutcome> {
    const cfg = this.config(root);
    if (!cfg) return "none";
    const s = this.state(root);
    if (s.busy) return "busy";
    s.busy = "checking";
    s.card = null;
    s.attn = null;
    s.pct = 0;
    this._onDidChange.fire();
    const host = hostName(cfg.src);
    let check: Check;
    try {
      check = await checkSync(root, cfg, this.readRecord(root));
    } catch (e) {
      check = { kind: "error", message: e instanceof Error ? e.message : String(e) };
    }
    this.log.appendLine(`[sync] check ${root} ← ${cfg.src}: ${check.kind}${check.kind === "error" ? ` ${check.message}` : ""}`);
    if (check.kind === "error" || check.kind === "blocked" || (check.kind === "dirty" && !opts.overwrite)) {
      s.busy = null;
      s.card =
        check.kind === "error"
          ? { kind: "error", message: check.message, hint: check.hint, cmd: check.cmd }
          : check.kind === "blocked"
            ? { kind: "blocked", commits: check.commits, total: check.total }
            : { kind: "dirty", files: (check as { files: string[] }).files };
      if (opts.quiet) {
        // 全部同步时：卡片留着（展开项目就看到原因），项目行上再标个点
        s.attn = check.kind === "error" ? "can't connect" : check.kind === "blocked" ? `${check.total} commit${check.total === 1 ? "" : "s"} here not on ${host}` : `${(check as { files: string[] }).files.length} file${(check as { files: string[] }).files.length === 1 ? "" : "s"} you changed here`;
      }
      this._onDidChange.fire();
      return check.kind === "dirty" ? "dirty" : check.kind;
    }
    // 真正同步
    s.busy = "running";
    this._onDidChange.fire();
    const t0 = Date.now();
    let last = 0;
    try {
      const res = await runSync(root, cfg, check.plan.total, (pct) => {
        s.pct = pct;
        const now = Date.now();
        if (now - last > 100 || pct >= 100) {
          last = now;
          this._onProgress.fire({ root, pct });
        }
      });
      this.writeRecord(root, res.record);
      const changed = res.updated + res.added + res.deleted;
      this.log.appendLine(`[sync] done ${root}: ${res.updated} updated, ${res.added} added, ${res.deleted} deleted (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
      if (!opts.quiet) {
        void vscode.window.showInformationMessage(`Synced ${path.basename(root)} from ${host} · ${changed ? `${changed} file${changed === 1 ? "" : "s"} changed` : "already up to date"}`);
      }
      return "done";
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.log.appendLine(`[sync] failed ${root}: ${msg}`);
      s.card = { kind: "error", message: msg };
      if (opts.quiet) s.attn = "sync failed";
      return "error";
    } finally {
      s.busy = null;
      s.pct = 0;
      await this.refresh();
      this._onDidChange.fire();
    }
  }

  /** 工具栏 sync：没风险的挨个直接同步；要你处理的跳过，最后一条通知汇总 */
  async syncAll(label: (root: string) => string): Promise<void> {
    const roots = this.configuredRoots;
    const done: string[] = [];
    const skipped: string[] = [];
    for (const root of roots) {
      const r = await this.sync(root, { quiet: true });
      if (r === "done") done.push(label(root));
      else if (r !== "none" && r !== "busy") skipped.push(`${label(root)} (${this.state(root).attn ?? r})`);
    }
    const parts = [done.length ? `Synced ${done.join(", ")}` : "", skipped.length ? `${skipped.length} need you: ${skipped.join("; ")} — click the project to see why` : ""].filter(Boolean);
    if (skipped.length) void vscode.window.showWarningMessage(parts.join(". "));
    else if (done.length) void vscode.window.showInformationMessage(parts.join(". "));
  }

  cancel(root: string): void {
    const s = this.state(root);
    s.card = null;
    s.attn = null;
    this._onDidChange.fire();
  }

  /** 「不能同步」卡片：推送本机提交 */
  async pushCommits(root: string): Promise<void> {
    const ok = await this.push(root);
    const c = this.state(root).card;
    if (ok && c?.kind === "blocked") {
      c.pushed = true;
      this._onDidChange.fire();
    }
  }

  /** 「不能同步」卡片：复制在远程机器上 git pull 的命令 */
  async copyPull(root: string): Promise<void> {
    const cfg = this.config(root);
    if (!cfg) return;
    await vscode.env.clipboard.writeText(pullCommand(cfg));
    vscode.window.setStatusBarMessage(`$(copy) Copied: ${pullCommand(cfg)}`, 4000);
    const c = this.state(root).card;
    if (c?.kind === "blocked") {
      c.copied = true;
      this._onDidChange.fire();
    }
  }

  dispose(): void {
    this._onDidChange.dispose();
    this._onProgress.dispose();
  }
}
