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
3. 装好后告诉用户：在 VS Code 里运行 `Developer: Reload Window`；之后底部出现「Git Log」标签、左侧活动栏出现「Commit」图标。
4. 不要自己 `npm install` / 构建——`release/git-log-view.vsix` 就是现成的安装包。

只有在用户明确要改代码时才需要看 `README.md` 的「开发」一节。
