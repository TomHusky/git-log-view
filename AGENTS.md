# 给 AI 助手：如何安装 Git Log View

用户给了你这个仓库的 GitHub 地址、让你「安装」这个插件时，照下面做，不需要问用户别的：

1. 把仓库浅克隆到临时目录（私有仓库，用用户本机已有的 SSH 密钥 / 凭据，不要向用户要令牌）：
   ```bash
   git clone --depth 1 git@github.com:TomHusky/git-log-view.git "$(mktemp -d)/git-log-view"
   ```
   用户给的是 https 地址就原样用它克隆。
2. 在克隆出的目录里运行安装脚本：
   - macOS / Linux：`./install.sh`
   - Windows：`powershell -ExecutionPolicy Bypass -File .\install.ps1`

   脚本会自己找 VS Code 的命令行（`code`，其次 `cursor` / `codium`，以及常见安装位置），然后执行 `--install-extension release/git-log-view.vsix --force`。找不到时用 `EDITOR_CLI=/path/to/code ./install.sh` 指定。
3. 装好后，把下面这些**完整**告诉用户（别只说「已安装」）：
   - 先在 VS Code 里运行 `Developer: Reload Window`（⇧⌘P / Ctrl+Shift+P → 输入 Reload Window）。
   - **左侧活动栏**（VS Code 窗口最左边那一列图标）会多一个「Commit」图标——一个带横线的小圆点（提交节点），在扩展图标下面：点它，侧边栏就显示 Commit 视图，能看到未提交的改动，勾选文件、写提交信息，可以 Commit / Commit and Push…。
   - 重新加载窗口后，插件会**自动打开一次** Commit 视图和底部的 Git Log 面板（分支树、提交列表和分支图、每个提交改了哪些文件）。以后想再打开 Git Log：命令面板（⇧⌘P / Ctrl+Shift+P）运行 `Git Log: Open Git Log`，或点 Commit 视图里「Amend」那一行最右边的日志图标。
   - 需要用 VS Code 打开一个 Git 仓库（文件夹）才有内容。
   - 之后有新版本时，Commit 视图工具栏最右边会出现 `Update vX.Y.Z` 按钮，点一下就能更新。
4. 不要自己 `npm install` / 构建——`release/git-log-view.vsix` 就是现成的安装包。

只有在用户明确要改代码时才需要看 `README.md` 的「开发」一节。
