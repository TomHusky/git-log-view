// Git Log 面板和左侧「提交」视图共用的 git 操作外壳：进度提示、出错提示、推送前确认。

import * as vscode from "vscode";
import { GitError, pushTarget, type PushTarget } from "./git";

export interface TaskOptions {
  title: string;
  root: string;
  fn: () => Promise<void>;
  /** 成功后状态栏上显示的话 */
  done?: string;
  /** 网络操作：在通知区显示进度 */
  progress?: boolean;
  /** 把 git 的报错翻成好懂的一句话；返回 undefined 用原文第一行 */
  explain?: (e: unknown) => string | undefined;
}

/** 出错时通知里只放第一行（或更好懂的提示），完整输出写到「输出」面板。返回是否成功。 */
export async function runGitTask(log: vscode.OutputChannel, o: TaskOptions): Promise<boolean> {
  log.appendLine(`[${o.title}] ${o.root}`);
  try {
    if (o.progress) await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `${o.title}…` }, o.fn);
    else await o.fn();
    if (o.done) vscode.window.setStatusBarMessage(`$(check) ${o.done}`, 5000);
    return true;
  } catch (e) {
    reportGitError(log, `${o.title} failed`, e, o.explain?.(e));
    return false;
  }
}

export function reportGitError(log: vscode.OutputChannel, title: string, e: unknown, explained?: string): void {
  const msg = e instanceof Error ? e.message : String(e);
  log.appendLine(`[error] ${title}\n${msg}`);
  const first = explained ?? msg.split("\n").find((l) => l.trim()) ?? msg;
  void vscode.window.showErrorMessage(`${title}: ${first}`, "Show Output").then((pick) => {
    if (pick) log.show(true);
  });
}

/** 更新（pull --ff-only / fetch 快进）失败的常见原因 */
export const explainUpdate =
  (name: string) =>
  (e: unknown): string | undefined =>
    e instanceof GitError && /fast-forward|non-fast-forward|diverg|Not possible/i.test(e.stderr)
      ? `${name} has diverged from its upstream and cannot be fast-forwarded; merge or rebase it`
      : e instanceof GitError && /would be overwritten|commit your changes or stash/i.test(e.stderr)
        ? "local changes would be overwritten; commit or roll them back first"
        : undefined;

export const explainPush =
  (amended = false) =>
  (e: unknown): string | undefined =>
    e instanceof GitError && /rejected|non-fast-forward|fetch first/i.test(e.stderr)
      ? amended
        ? "the amended commit was already pushed; force-push it (git push --force-with-lease in a terminal)"
        : "the remote has commits you don't have; update first"
      : undefined;

/**
 * 推送前确认（推送是发到别人也能看到的地方，IDEA 也会弹推送对话框）。
 * branch 不传就是当前分支；label 是确认框里显示的项目名。用户取消或推不了时返回 null。
 */
export async function confirmPush(root: string, branch?: string, label?: string): Promise<PushTarget | null> {
  const target = await pushTarget(root, branch);
  const who = label ? `${label}: ` : "";
  if (!target) {
    void vscode.window.showWarningMessage(`${who}HEAD is detached, nothing to push`);
    return null;
  }
  if (!target.remote) {
    void vscode.window.showWarningMessage(`${who}no remote configured, cannot push`);
    return null;
  }
  if (target.upstream && target.ahead === 0) {
    void vscode.window.showInformationMessage(`${who}nothing to push, ${target.branch} is up to date with ${target.upstream}`);
    return null;
  }
  const question = target.upstream
    ? `Push ${target.ahead} commit${target.ahead === 1 ? "" : "s"} to ${target.upstream}?`
    : `Branch ${target.branch} has no upstream. Push to ${target.remote}/${target.branch} and set it as upstream?`;
  const ok = await vscode.window.showInformationMessage(question, { modal: true, detail: label ? `Project: ${label}` : undefined }, "Push");
  return ok === "Push" ? target : null;
}
