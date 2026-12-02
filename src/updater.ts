// 自动检测新版本并一键更新。流程照搬 claude-chat 的 checkForUpdate：
//   - 启动后 4 秒查一次，之后每 3 小时一次，静默：有新版本才在「提交」视图工具栏亮出更新按钮，不弹窗；
//   - 点按钮 / 命令「Check for Updates」：重新查一次，有新版本弹一个确认框 -> 下载到临时目录 -> 用 VS Code 自带命令安装 -> 提示重新加载窗口；
//   - 装过但还没重新加载窗口时（installedPending）不重复提示、不重复下载，也不再亮按钮，避免「更新死循环」。
// 检测和下载的细节（GitHub API / 本地 git 两条路）在 update.ts。

import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { downloadVsix, fetchRemoteVersion, isNewer, type RemoteOptions } from "./update";

export interface UpdateInfo {
  version: string;
  current: string;
}

const DEFAULT_REPO = "https://github.com/TomHusky/git-log-view.git";
const FIRST_CHECK_DELAY = 4_000;
const CHECK_INTERVAL = 3 * 60 * 60 * 1000;

export class Updater implements vscode.Disposable {
  private readonly _onDidChange = new vscode.EventEmitter<UpdateInfo | null>();
  readonly onDidChange = this._onDidChange.event;
  private info: UpdateInfo | null = null;
  /** 这次会话里已经装上、只差重新加载窗口的版本 */
  private installedPending: string | undefined;
  private timers: ReturnType<typeof setTimeout>[] = [];
  private busy = false;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly log: vscode.OutputChannel,
  ) {}

  get current(): string {
    return String(this.context.extension.packageJSON.version || "0.0.0");
  }

  /** 检测到的新版本（没有或已经装上时为 null） */
  get available(): UpdateInfo | null {
    return this.info;
  }

  /** 启动定时检查：启动后 4 秒一次，之后每 3 小时一次（窗口开着好几天也能发现新版本） */
  start(): void {
    this.timers.push(setTimeout(() => void this.check(true), FIRST_CHECK_DELAY));
    this.timers.push(setInterval(() => void this.check(true), CHECK_INTERVAL) as unknown as ReturnType<typeof setTimeout>);
  }

  private remote(): RemoteOptions & { enabled: boolean } {
    const c = vscode.workspace.getConfiguration("gitLogView.update");
    return {
      enabled: c.get<boolean>("enabled", true),
      url: c.get<string>("repository", DEFAULT_REPO).trim() || DEFAULT_REPO,
      branch: c.get<string>("branch", "main").trim() || "main",
      cacheDir: path.join(this.context.globalStorageUri.fsPath, "update-cache"),
    };
  }

  /**
   * 查一次。silent（自动检查）：只更新按钮状态，不弹任何提示，出错也只写日志；
   * 非 silent（点按钮 / 命令）：出错、已是最新、已装待重载、有新版本都会给出提示，有新版本时一个确认框直接下载安装。
   */
  async check(silent: boolean): Promise<void> {
    const o = this.remote();
    if (silent && !o.enabled) return;
    if (this.busy) return;
    this.busy = true;
    try {
      await this.doCheck(silent, o);
    } finally {
      this.busy = false;
    }
  }

  private async doCheck(silent: boolean, o: RemoteOptions): Promise<void> {
    const local = this.current;
    let remote: string;
    try {
      remote = await fetchRemoteVersion(o);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.log.appendLine(`[update] check failed: ${msg}`);
      if (!silent) void vscode.window.showErrorMessage(`Update check failed: ${msg.split("\n")[0]}`, "Show Output").then((p) => p && this.log.show(true));
      return;
    }
    this.log.appendLine(`[update] remote ${remote}, local ${local}`);

    if (!isNewer(remote, local)) {
      this.installedPending = undefined; // 正在运行的版本已经追上了，清掉待重载标记
      this.set(null);
      if (!silent) void vscode.window.showInformationMessage(`Git Log View is up to date (v${local}).`);
      return;
    }
    // 已经装过这个（或更新的）版本，只差重新加载窗口：不再下载、不再提示，也不再亮按钮
    if (this.installedPending && !isNewer(remote, this.installedPending)) {
      this.set(null);
      if (!silent) await this.offerReload(`v${remote} is already installed. Reload the window for it to take effect.`);
      return;
    }

    this.set({ version: remote, current: local });
    if (silent) return; // 自动检查：只亮按钮
    const pick = await vscode.window.showInformationMessage(`Git Log View v${remote} is available (you have v${local}).`, "Download and Install", "Cancel");
    if (pick !== "Download and Install") return;
    await this.install(remote, o);
  }

  private async install(remote: string, o: RemoteOptions): Promise<void> {
    try {
      const dest = path.join(os.tmpdir(), `git-log-view-${remote}.vsix`);
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Downloading and installing v${remote}…` }, async () => {
        await downloadVsix(o, dest);
        this.log.appendLine(`[update] installing ${dest}`);
        await vscode.commands.executeCommand("workbench.extensions.installExtension", vscode.Uri.file(dest));
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.log.appendLine(`[update] install failed: ${msg}`);
      void vscode.window.showErrorMessage(`Update failed: ${msg.split("\n")[0]}`, "Show Output").then((p) => p && this.log.show(true));
      return;
    }
    this.installedPending = remote; // 装好了，记下来：重新加载窗口之前不要再提示
    this.set(null);
    await this.offerReload(`Installed v${remote}. Reload the window for it to take effect (until then the old version is still shown, which is expected).`);
  }

  private async offerReload(message: string): Promise<void> {
    const pick = await vscode.window.showInformationMessage(message, "Reload Window");
    if (pick === "Reload Window") await vscode.commands.executeCommand("workbench.action.reloadWindow");
  }

  /** 把远程最新的安装包下载到 dest，不安装（e2e 用） */
  async downloadLatest(dest: string): Promise<void> {
    await downloadVsix(this.remote(), dest);
  }

  private set(info: UpdateInfo | null): void {
    if (info?.version === this.info?.version) return;
    this.info = info;
    this._onDidChange.fire(info);
  }

  dispose(): void {
    for (const t of this.timers) {
      clearTimeout(t);
      clearInterval(t);
    }
    this._onDidChange.dispose();
  }
}
