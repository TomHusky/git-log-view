// 左侧「提交」视图下半部分的 webview：修订上次提交、提交信息、提交 / 提交并推送。
// 草稿存在 webview 状态里，关掉面板、重启 VS Code 都还在。

import type { CommitToHost, CommitToWebview, CommitViewState } from "../shared/protocol";

declare function acquireVsCodeApi(): {
  postMessage(m: unknown): void;
  getState(): unknown;
  setState(s: unknown): void;
};

const vsc = acquireVsCodeApi();
const send = (m: CommitToHost): void => vsc.postMessage(m);
const isMac = navigator.platform.toLowerCase().includes("mac");

interface Draft {
  message: string;
  amend: boolean;
  /** 勾选「修订」时自动填进来的上次提交信息：取消勾选时如果没改过就清掉 */
  filled: string;
}
const draft: Draft = { message: "", amend: false, filled: "", ...((vsc.getState() as Partial<Draft> | undefined) ?? {}) };
const save = (): void => vsc.setState(draft);

let state: CommitViewState = { checked: 0, total: 0, busy: false, hasRepo: true };

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

const app = document.getElementById("app")!;
const amendRow = el("label", "amend");
const amendChk = el("input");
amendChk.type = "checkbox";
amendRow.append(amendChk, document.createTextNode("修订上次提交"));
amendRow.title = "把勾选的改动和新的提交信息合并到上一个提交里（git commit --amend）";

const msg = el("textarea", "message");
msg.placeholder = `提交信息（${isMac ? "⌘" : "Ctrl"}+Enter 提交）`;
msg.spellcheck = false;

const info = el("div", "info");
const buttons = el("div", "buttons");
const commitBtn = el("button", "primary", "提交");
const pushBtn = el("button", "secondary", "提交并推送…");
buttons.append(commitBtn, pushBtn);
app.append(amendRow, msg, info, buttons);

msg.value = draft.message;
amendChk.checked = draft.amend;

function render(): void {
  const { checked, total, busy, hasRepo } = state;
  if (!hasRepo) info.textContent = "当前工作区没有 git 仓库";
  else if (busy) info.textContent = "正在处理…";
  else if (total === 0) info.textContent = amendChk.checked ? "没有改动，修订时只改提交信息" : "没有未提交的改动";
  else info.textContent = `已勾选 ${checked} / ${total} 个文件`;
  const canCommit = hasRepo && !busy && msg.value.trim() !== "" && (checked > 0 || amendChk.checked);
  commitBtn.disabled = !canCommit;
  pushBtn.disabled = !canCommit;
  commitBtn.textContent = amendChk.checked ? "修订提交" : "提交";
  pushBtn.textContent = amendChk.checked ? "修订并推送…" : "提交并推送…";
  msg.disabled = busy;
}

function commit(push: boolean): void {
  if (commitBtn.disabled) return;
  send({ type: "commit", message: msg.value, amend: amendChk.checked, push });
}

msg.addEventListener("input", () => {
  draft.message = msg.value;
  save();
  render();
});
msg.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (isMac ? e.metaKey : e.ctrlKey)) {
    e.preventDefault();
    commit(false);
  }
});
amendChk.addEventListener("change", () => {
  draft.amend = amendChk.checked;
  if (!amendChk.checked && draft.filled && msg.value === draft.filled) {
    msg.value = "";
    draft.message = "";
  }
  draft.filled = "";
  save();
  render();
  send({ type: "amendToggled", on: amendChk.checked, message: msg.value });
});
commitBtn.addEventListener("click", () => commit(false));
pushBtn.addEventListener("click", () => commit(true));

window.addEventListener("message", (ev: MessageEvent<CommitToWebview>) => {
  const m = ev.data;
  switch (m.type) {
    case "state":
      state = m.state;
      render();
      break;
    case "setMessage":
      if (!msg.value.trim() && amendChk.checked) {
        msg.value = m.message;
        draft.message = m.message;
        draft.filled = m.message;
        save();
        render();
      }
      break;
    case "committed":
      msg.value = "";
      amendChk.checked = false;
      draft.message = "";
      draft.amend = false;
      draft.filled = "";
      save();
      render();
      break;
    case "focus":
      msg.focus();
      break;
  }
});

render();
send({ type: "ready" });
