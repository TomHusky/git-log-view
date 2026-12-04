// 「从远程机器同步」的宿主端：远程地址、上次同步的记录、同步时的状态（检查中 / 同步中 / 进度 / 需要你处理的卡片），
// 以及配置的输入框。
// 地址按工作区配一次（工作区地址 = 工作区目录在远程机器上的位置，存在本机的 workspaceState，不进代码仓库），
// 工作区里的项目默认用它：<工作区地址>/<项目相对工作区的路径>（工作区就是这个项目时就是工作区地址本身）；
// 项目自己设了地址就用项目自己的（存在本机 globalState），不想同步的项目可以单独关掉。
// 原则：没风险就直接同步，有风险才停下来——会覆盖你在本机改过的文件时问一句，本机有远程没有的提交时不让同步。

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import type { RepoSync, SyncCard } from "./shared/protocol";
import { checkSync, DEFAULT_EXCLUDE, hostName, parseSrc, projectSrc, pullCommand, runSync, type Check, type SyncConfig, type SyncRecord } from "./sync";

/** 每个项目单独的设置：src 项目自己的地址；off 这个项目不同步（工作区地址对它不生效） */
const CONFIG_KEY = "sync.configs";
/** 工作区地址（workspaceState） */
const WS_KEY = "sync.workspaceRemote";

interface Override {
  src?: string;
  exclude?: string[];
  off?: boolean;
}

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
  private readonly disposables: vscode.Disposable[] = [];
  /** 推送本机提交（「不能同步」卡片上的 Push 按钮）：由「提交」视图接上 */
  push: (root: string) => Promise<boolean> = async () => false;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly log: vscode.OutputChannel,
    /** 同步完：刷新改动列表、分支 */
    private readonly refresh: () => Promise<void>,
    /** 现在打开的所有项目（统一地址对它们都生效） */
    private readonly roots: () => string[] = () => [],
  ) {
    this.disposables.push(
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration("gitLogView.sync")) this._onDidChange.fire();
      }),
    );
  }

  // ------------------------------------------------------------ 配置 / 记录

  private get settings(): vscode.WorkspaceConfiguration {
    return vscode.workspace.getConfiguration("gitLogView.sync");
  }
  /** 工作区地址：工作区目录在远程机器上的位置，如 user@host:~/work；没配为 "" */
  get base(): string {
    return (this.context.workspaceState.get<string>(WS_KEY) ?? "").trim();
  }
  async setBase(v: string | undefined): Promise<void> {
    await this.context.workspaceState.update(WS_KEY, v?.trim() ? v.trim().replace(/\/+$/, "") : undefined);
    this._onDidChange.fire();
  }

  /** 工作区目录：单个文件夹就是它；多个文件夹是 .code-workspace 所在目录，没保存过就取它们的共同上级 */
  workspaceRoot(): string | undefined {
    const wf = vscode.workspace.workspaceFile;
    if (wf?.scheme === "file") return path.dirname(wf.fsPath);
    const dirs = (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === "file").map((f) => f.uri.fsPath);
    if (!dirs.length) return undefined;
    let common = dirs[0];
    for (const d of dirs.slice(1)) while (common !== path.dirname(common) && path.relative(common, d).startsWith("..")) common = path.dirname(common);
    return common;
  }

  /** 按工作区地址，这个项目在远程的位置；项目不在工作区目录下时用 <工作区地址>/<文件夹名> */
  private defaultSrc(root: string): string | undefined {
    if (!this.base || !parseSrc(this.base)) return undefined;
    const ws = this.workspaceRoot();
    const rel = ws ? path.relative(ws, root) : "";
    return projectSrc(this.base, ws && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : path.basename(root));
  }

  get excludeList(): string[] {
    return this.exclude;
  }
  private get exclude(): string[] {
    return this.settings.get<string[]>("exclude") ?? DEFAULT_EXCLUDE;
  }

  private get overrides(): Record<string, Override> {
    return this.context.globalState.get<Record<string, Override>>(CONFIG_KEY, {});
  }

  /** 这个项目实际从哪同步：单独设的路径，或者统一地址 + 文件夹名；不同步返回 undefined */
  config(root: string): SyncConfig | undefined {
    const o = this.overrides[root];
    if (o?.off) return undefined;
    const src = o?.src ?? this.defaultSrc(root);
    return src ? { src, exclude: o?.exclude ?? this.exclude } : undefined;
  }

  /** 这个项目单独设了路径 */
  private own(root: string): boolean {
    return !!this.overrides[root]?.src;
  }

  get configuredRoots(): string[] {
    const roots = new Set([...this.roots(), ...Object.keys(this.overrides)]);
    return [...roots].filter((r) => fs.existsSync(r) && this.config(r));
  }

  private async setOverride(root: string, o: Override | undefined): Promise<void> {
    const all = { ...this.overrides };
    if (o && (o.src || o.exclude || o.off)) all[root] = o;
    else delete all[root];
    await this.context.globalState.update(CONFIG_KEY, all);
  }

  private recordFile(root: string): string {
    const id = crypto.createHash("sha1").update(root).digest("hex").slice(0, 16);
    return path.join(this.context.globalStorageUri.fsPath, "sync", `${id}.json`);
  }

  /** 上次同步的记录；地址换过了（记录里的 src 对不上）就当没同步过 */
  private readRecord(root: string, src = this.config(root)?.src): SyncRecord | null {
    try {
      const rec = JSON.parse(fs.readFileSync(this.recordFile(root), "utf8")) as SyncRecord;
      return rec.src && src && rec.src !== src ? null : rec;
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
    return { src: cfg.src, own: this.own(root), host: hostName(cfg.src), last: this.readRecord(root, cfg.src)?.at ?? null, busy: s.busy, pct: s.pct, card: s.card, attn: s.attn };
  }

  isSyncing(root: string): boolean {
    return !!this.states.get(root)?.busy;
  }

  // ------------------------------------------------------------ 配置

  /** 工作区地址的输入框（这个工作区里的项目共用）；返回填好的地址，取消返回 undefined */
  private async askBase(root: string, label: string): Promise<string | undefined> {
    const ws = this.workspaceRoot();
    const rel = ws ? path.relative(ws, root).replace(/\\/g, "/") : "";
    const inside = ws && !rel.startsWith("..");
    const v = await vscode.window.showInputBox({
      title: "Remote address for this workspace",
      prompt: inside
        ? `Where this workspace (${ws}) is on the remote machine, over SSH (key or ssh-agent). Projects use it by default${rel ? `, e.g. ${label} syncs from <address>/${rel}` : ""}; a project can still have its own address.`
        : `The remote folder over SSH (key or ssh-agent). ${label} syncs from <address>/${path.basename(root)}.`,
      placeHolder: `user@host:~/path/to/${ws ? path.basename(ws) : label}`,
      value: this.base,
      ignoreFocusOut: true,
      validateInput: (x) => (!x.trim() || parseSrc(x) ? null : "Use user@host:path, e.g. luowj@luowj-mac:~/work"),
    });
    if (!v?.trim() || !parseSrc(v)) return undefined;
    await this.setBase(v);
    return this.base;
  }

  /** 工具栏 sync 旁边的 ▾ → Workspace Remote Address…（还没配时直接点 sync 也是这里）。root：从哪个项目的卡片点进来的，改完同步它 */
  async editWorkspace(label: (root: string) => string, root?: string): Promise<void> {
    const before = this.base;
    const example = root ?? this.roots()[0];
    const base = await this.askBase(example, example ? label(example) : "project");
    if (!base || base === before) return;
    for (const r of this.configuredRoots) if (!this.own(r)) this.state(r).card = null;
    this._onDidChange.fire();
    if (root && this.config(root)) {
      await this.sync(root);
      return;
    }
    const n = this.configuredRoots.length;
    const pick = await vscode.window.showInformationMessage(`${n} project${n === 1 ? "" : "s"} in this workspace now sync from ${base}/<project>.`, "Sync All");
    if (pick === "Sync All") await this.syncAll(label);
  }

  /** 去掉工作区地址：没有自己地址的项目都不同步了（自己配了地址的不受影响） */
  async clearWorkspace(): Promise<void> {
    await this.setBase(undefined);
    for (const r of [...this.states.keys()]) if (!this.config(r)) this.states.delete(r);
    this._onDidChange.fire();
    vscode.window.setStatusBarMessage("$(check) Workspace remote address removed (files here are untouched)", 4000);
  }

  /** 项目 ⋯ → Sync This Project：关掉过的项目重新同步；没有工作区地址时先填这个项目自己的地址 */
  async enable(root: string, label: string): Promise<void> {
    const o = this.overrides[root];
    if (o?.off) await this.setOverride(root, { ...o, off: undefined });
    if (!this.config(root)) {
      await this.editPath(root, label);
      return;
    }
    this.state(root).card = null;
    this._onDidChange.fire();
    await this.sync(root);
  }

  /** 项目自己的地址（和工作区地址对不上时用）；清空 = 用工作区地址 */
  async editPath(root: string, label: string): Promise<void> {
    const o = this.overrides[root] ?? {};
    const def = this.defaultSrc(root) ?? "";
    const v = await vscode.window.showInputBox({
      title: `Remote address for ${label}`,
      prompt: def ? `Only for this project. Leave empty to use the workspace address (${def}).` : "user@host:path of this project on the remote machine. Only for this project — to use one address for the whole workspace, use ▾ next to sync in the toolbar.",
      placeHolder: def || `user@host:~/work/${label}`,
      value: o.src ?? def,
      ignoreFocusOut: true,
      validateInput: (x) => (!x.trim() || parseSrc(x) ? null : `Use user@host:path, e.g. luowj@luowj-mac:~/work/${label}`),
    });
    if (v === undefined) return;
    const src = v.trim().replace(/\/+$/, "");
    if (src && !parseSrc(src)) return;
    await this.setOverride(root, { ...o, src: src && src !== def ? src : undefined, off: undefined });
    this.state(root).card = null;
    this._onDidChange.fire();
    if (this.config(root)) await this.sync(root);
  }

  /** 直接设置项目自己的地址（不弹输入框；e2e 用）；undefined = 用工作区地址 */
  async useConfig(root: string, cfg: SyncConfig | undefined): Promise<void> {
    await this.setOverride(root, cfg ? { src: cfg.src, exclude: cfg.exclude } : undefined);
    if (!cfg) this.writeRecord(root, null);
    this.states.delete(root);
    this._onDidChange.fire();
  }

  /** 这个项目不同步了（有工作区地址时记下「不同步」，不影响别的项目） */
  async remove(root: string): Promise<void> {
    await this.setOverride(root, this.base ? { off: true } : undefined);
    this.writeRecord(root, null);
    this.states.delete(root);
    this._onDidChange.fire();
    vscode.window.setStatusBarMessage("$(check) This project won't be synced (files here are untouched)", 4000);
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
      check = await checkSync(root, cfg, this.readRecord(root, cfg.src));
    } catch (e) {
      check = { kind: "error", message: e instanceof Error ? e.message : String(e) };
    }
    this.log.appendLine(`[sync] check ${root} ← ${cfg.src}: ${check.kind}${check.kind === "error" ? ` ${check.message}` : ""}`);
    if (check.kind === "error" || check.kind === "blocked" || (check.kind === "dirty" && !opts.overwrite)) {
      s.busy = null;
      s.card =
        check.kind === "error"
          ? { kind: "error", message: check.message, hint: check.hint, cmd: check.cmd, missing: check.missing }
          : check.kind === "blocked"
            ? { kind: "blocked", commits: check.commits, total: check.total }
            : { kind: "dirty", files: (check as { files: string[] }).files };
      if (opts.quiet) {
        // 全部同步时：卡片留着（展开项目就看到原因），项目行上再标个点
        s.attn = check.kind === "error" ? (check.missing ? `not on ${host}` : "can't connect") : check.kind === "blocked" ? `${check.total} commit${check.total === 1 ? "" : "s"} here not on ${host}` : `${(check as { files: string[] }).files.length} file${(check as { files: string[] }).files.length === 1 ? "" : "s"} you changed here`;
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
      this.writeRecord(root, { ...res.record, src: cfg.src });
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

  /** 工具栏 sync：没风险的挨个直接同步；要你处理的跳过，最后一条通知汇总。远程没有的项目单独列出来（不算出错） */
  async syncAll(label: (root: string) => string): Promise<void> {
    const done: string[] = [];
    const skipped: string[] = [];
    const absent: string[] = [];
    for (const root of this.configuredRoots) {
      const r = await this.sync(root, { quiet: true });
      const c = this.state(root).card;
      if (r === "done") done.push(label(root));
      else if (c?.kind === "error" && c.missing) absent.push(label(root));
      else if (r !== "none" && r !== "busy") skipped.push(`${label(root)} (${this.state(root).attn ?? r})`);
    }
    const host = this.base ? hostName(this.base) : "the remote machine";
    const parts = [
      done.length ? `Synced ${done.join(", ")}` : skipped.length || absent.length ? "Nothing synced" : "",
      skipped.length ? `${skipped.length} need you: ${skipped.join("; ")} — click the project to see why` : "",
      absent.length ? `Not on ${host}: ${absent.join(", ")} (set the path or stop syncing it from the project's ⋯ menu)` : "",
    ].filter(Boolean);
    if (skipped.length) void vscode.window.showWarningMessage(parts.join(". "));
    else if (parts.length) void vscode.window.showInformationMessage(parts.join(". "));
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
    for (const d of this.disposables) d.dispose();
    this._onDidChange.dispose();
    this._onProgress.dispose();
  }
}
