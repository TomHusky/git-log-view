# 一键安装 Git Log View（Windows PowerShell）。
#   已克隆仓库：   .\install.ps1
#   $env:EDITOR_CLI 可指定 code / cursor 的路径；不在仓库里运行时从 $env:REPO_URL 拉取。
$ErrorActionPreference = "Stop"
$repo = if ($env:REPO_URL) { $env:REPO_URL } else { "https://github.com/TomHusky/git-log-view.git" }
$branch = if ($env:BRANCH) { $env:BRANCH } else { "main" }
$rel = "release/git-log-view.vsix"

$cli = $env:EDITOR_CLI
if (-not $cli) {
  foreach ($n in "code", "cursor", "codium") {
    $c = Get-Command $n -ErrorAction SilentlyContinue
    if ($c) { $cli = $c.Source; break }
  }
}
if (-not $cli) {
  foreach ($p in "$env:LOCALAPPDATA\Programs\Microsoft VS Code\bin\code.cmd", "$env:ProgramFiles\Microsoft VS Code\bin\code.cmd") {
    if (Test-Path $p) { $cli = $p; break }
  }
}
if (-not $cli) { throw "找不到 VS Code 命令行（code）。可设置 `$env:EDITOR_CLI 指定。" }

$tmp = $null
$vsix = Join-Path $PSScriptRoot $rel
if (-not (Test-Path $vsix)) {
  $tmp = Join-Path ([IO.Path]::GetTempPath()) ("glv-" + [guid]::NewGuid())
  $env:GIT_TERMINAL_PROMPT = "0"
  git clone --depth 1 --branch $branch $repo "$tmp\repo"
  if ($LASTEXITCODE -ne 0) { throw "git clone 失败" }
  $vsix = Join-Path $tmp "repo\$rel"
}
try {
  & $cli --install-extension $vsix --force
  if ($LASTEXITCODE -ne 0) { throw "安装失败" }
  Write-Host "已安装 Git Log View。接下来："
  Write-Host "  1. 在 VS Code 里运行 Developer: Reload Window（Ctrl+Shift+P）"
  Write-Host "  2. 最左边的活动栏里多一个 Commit 图标（带横线的小圆点，在扩展图标下面）：点它看未提交的改动、勾选并提交"
  Write-Host "  3. 第一次启动会自动打开底部的 Git Log 面板（分支树 + 提交列表 + 变更文件）；以后运行 Git Log: Open Git Log，或点 Commit 视图里 Amend 那一行最右边的日志图标"
  Write-Host "  需要用 VS Code 打开一个 Git 仓库才有内容。"
} finally {
  if ($tmp) { Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue }
}
