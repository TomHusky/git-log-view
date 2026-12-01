#!/usr/bin/env bash
# 一键安装 Git Log View（macOS / Linux）。
#   在已克隆的仓库里：     ./install.sh
#   不想先克隆（私有仓库要有 SSH 密钥 / 凭据）：
#     git clone --depth 1 git@github.com:TomHusky/git-log-view.git && ./git-log-view/install.sh
# 做的事：找到 VS Code 的命令行（code / cursor / codium / 常见安装位置），
# 拿到 release/git-log-view.vsix，执行 --install-extension --force。装完需要重新加载窗口。
#   EDITOR_CLI=/path/to/cursor ./install.sh   指定编辑器命令行
#   REPO_URL=...  BRANCH=...                   不在仓库里运行时从这里拉取
set -euo pipefail

REPO_URL="${REPO_URL:-git@github.com:TomHusky/git-log-view.git}"
BRANCH="${BRANCH:-main}"
VSIX_REL="release/git-log-view.vsix"

find_cli() {
  if [ -n "${EDITOR_CLI:-}" ]; then echo "$EDITOR_CLI"; return; fi
  local c
  for c in code cursor codium windsurf; do
    if command -v "$c" >/dev/null 2>&1; then command -v "$c"; return; fi
  done
  for c in \
    "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code" \
    "/Applications/Cursor.app/Contents/Resources/app/bin/cursor" \
    "/Applications/VSCodium.app/Contents/Resources/app/bin/codium" \
    "/usr/share/code/bin/code" "/snap/bin/code" "$HOME/.local/bin/code"; do
    if [ -x "$c" ]; then echo "$c"; return; fi
  done
  return 1
}

CLI="$(find_cli)" || { echo "找不到 VS Code 命令行（code）。请在 VS Code 里运行『Shell Command: Install 'code' command in PATH』，或用 EDITOR_CLI=... 指定。" >&2; exit 1; }

HERE="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
TMP=""
cleanup() { [ -n "$TMP" ] && rm -rf "$TMP"; return 0; }
trap cleanup EXIT

if [ -f "$HERE/$VSIX_REL" ]; then
  VSIX="$HERE/$VSIX_REL"
else
  command -v git >/dev/null 2>&1 || { echo "需要 git 来拉取安装包。" >&2; exit 1; }
  TMP="$(mktemp -d)"
  echo "拉取 $REPO_URL ($BRANCH) …"
  GIT_TERMINAL_PROMPT=0 git clone --depth 1 --branch "$BRANCH" "$REPO_URL" "$TMP/repo" >&2
  VSIX="$TMP/repo/$VSIX_REL"
fi

[ "$(head -c 2 "$VSIX")" = "PK" ] || { echo "$VSIX 不是有效的 VSIX（不是 zip）。" >&2; exit 1; }

echo "用 $CLI 安装 $VSIX …"
"$CLI" --install-extension "$VSIX" --force
echo
echo "✔ 已安装 Git Log View。接下来："
echo "  1. 在 VS Code 里运行『Developer: Reload Window』（⇧⌘P / Ctrl+Shift+P）"
echo "  2. 最左边的活动栏里多一个『Commit』图标（带横线的小圆点，在扩展图标下面）：点它看未提交的改动、勾选并提交"
echo "  3. 第一次启动会自动打开底部的『Git Log』面板（分支树 + 提交列表 + 变更文件）；以后运行『Git Log: Open Git Log』，或点 Commit 视图里 Amend 那一行最右边的日志图标"
echo "  需要用 VS Code 打开一个 Git 仓库才有内容。"
