# Git Log View

IDEA 风格的 Git，分两块：

- **底部面板「Git Log」**：左边分支树，中间提交列表 + 分支图，右边变更文件和提交信息（和 IDEA 的 Git → Log 一样）。
- **左侧活动栏「提交」**：未提交的改动，勾选要提交的文件，下面写提交信息，提交 / 提交并推送（和 IDEA 的 Commit 工具窗口一样）；工作区里有多个项目时先是项目总览，能直接拉取 / 推送 / 切分支，点一个项目再提交。
- **解决冲突**：合并 / 变基 / 拣选出现冲突时，Conflicts 标签页列出冲突文件（和 IDEA 的 Conflicts 对话框一样），整文件取一边或打开**仿 IDEA 的三栏合并编辑器**逐块合并。

```
┌ 分支树 │ 过滤栏：文本或哈希 │ 分支 ▾ │ 作者 │ 日期 ▾ │ 路径                          仓库 ▾ ┐
├────────┼─────────────────────────────────────────────┬──────────────────────────────┤
│所有分支│ 提交（分支图 + 标题 + 引用标签）  作者  日期 │ 变更文件树（双击看 diff）    │
│HEAD    │ ● feat: xxx              [main]  Alice 今天  │ ▾ src/webview  2             │
│▾ 本地  │ ●─╮ Merge branch 'feature'  [v1] Alice 昨天  │     M main.ts                │
│ ★ main↗1│ │ ● fix: yyy        [feature]  Bob  12/01  │ ──────────────────────────── │
│▸ 远程  │ ●─╯ ...                                     │ 提交信息 / 哈希 / 作者 / 父提交│
└────────┴─────────────────────────────────────────────┴──────────────────────────────┘
```

> **界面文字是英文**，用词照 IDEA 英文版：Changes / Unversioned Files / Amend / Commit and Push… / Checkout / New Branch from… / Merge into Current / Fetch All Remotes 等。下面的说明为了好读写的是中文，括号里对应的英文就是界面上的字。

## 功能

### 左侧「提交」视图

界面和 IDEA 的 Commit 窗口一样：上面是工具栏和改动列表，下面是提交信息区。VS Code 一个窗口常开好几个项目，所以多了一层「项目」：

- **项目总览**（工作区里有多个项目时）：每个项目一行，有没有改动都在——项目名、分支、改动数、**↓落后**（琥珀色）/ **↑领先**（绿色）远程的提交数。有改动没提交的项目名字和图标变色（蓝 = 有修改，粉 = 只有新文件，红 = 有冲突）。
  - 点 ↓N 拉取（`git pull --ff-only`），点 ↑N 推送（先确认），点分支名弹出分支菜单（本地 / 远程分支，可搜索，新建分支），悬停整行时出现 拉取 / 推送（只在有要推的提交时） / 同步（只在配过远程机器时） / ⋯（Fetch、新建分支、在 Git Log 里看、在终端打开）按钮，落后 / 领先的数字直接写在拉取 / 推送按钮上，改动数、冲突数一直显示。还没推过的新分支（没有上游）也显示 ↑N——还没推到远程的提交数，点了推送并设好上游。
  - **后台自动 Fetch**：别人推了代码，不用手动点 Fetch，↓N 和 Git Log 里的远程分支自己更新——启动后 15 秒先 fetch 一次，之后每 10 分钟一次（`gitLogView.autoFetch.intervalMinutes`），切回 VS Code 时距离上次超过 1 分钟也会马上 fetch；窗口不在前台时不 fetch。全程静默：不弹密码框，失败只写到「输出」面板的 Git Log 频道，并且这个项目下次间隔加倍（最长 1 小时）。不想要可以关 `gitLogView.autoFetch.enabled`。（VS Code 自带的 Git 默认不自动 fetch，所以以前「别人提交了看不到可以拉取」。）
  - 工具栏「全部更新」一次拉取所有项目，最后汇总哪些拉到了几个提交、哪些失败（比如分叉了不能快进、本地改动会被覆盖）；「全部 Fetch」更新所有项目的领先 / 落后数。
  - 总览时没有提交框，底部只提示「选一个项目开始提交」——不会出现「不知道提交到哪」。
- **点项目聚焦**：其它项目收起，它展开改动和 Update / Push / Log 按钮，底部升起提交框，提交框上写着「COMMIT TO」分支和文件数。⌘ / Ctrl + 点可以同时聚焦几个项目（比如同一个需求改了两个项目），按钮下面写「one commit in each project」，每个项目用同一条信息各提交一次。点「‹ All projects」、再点一次项目行或按 Esc 回到总览。只有一个项目时一直是聚焦状态。
- **改动列表**：暂存区和工作区合并显示（不用管暂存不暂存），分「冲突」「更改」「未跟踪的文件」三组，每组一个三态勾选框（全选 / 部分 / 无）。一组超过 2000 个文件时先列前 2000 个（几万个未跟踪文件也不卡），最后一行「Show N more files」点了全部显示；勾选分组始终包含全部文件。活动栏图标上显示改动数。
- **IDEA 的配色**：文件名按状态着色——修改蓝色、新增绿色、未跟踪橙褐、删除灰色加删除线、冲突红色；文件名后面是灰色的所在目录，重命名显示 `← 原路径`；文件和目录有按类型着色的图标（Java、JS / TS、CSS、HTML、Markdown、JSON、XML、SQL、Shell、Python、Dockerfile、package.json、pom.xml、测试文件…共 250 个，目录按 src / test / config / node_modules 等名字区分）。
- **工具栏**：全部更新、全部 Fetch、刷新、回滚、平铺 / 按目录分组切换、全部展开、全部折叠。分组方式、折叠状态、聚焦的项目都会记住。
- **选中和勾选是两回事**：单击选中（Shift / Cmd 多选），双击或回车看差异（HEAD ↔ 工作区，右边可以直接编辑）；**差异开着的时候，单击（或用方向键切到）别的文件就直接切换差异，不用再双击**，把差异标签关掉后恢复成只选中；空格切换勾选；右键：查看差异、打开文件、文件历史、勾选 / 取消勾选、回滚。
- **勾选要提交的文件**：已跟踪的改动默认勾选，未跟踪的默认不勾；勾选状态在刷新之间保留。提交的是勾选文件在工作区里的内容，没勾选的文件原样留着——即使已经暂存了也不会被带进这次提交（`git commit --only`）。
- **修订上次提交**：勾上后自动填入上次的提交信息；不勾文件时只改信息。旁边的按钮（提交图图标）一点就打开底部的 Git Log 面板，方便边看历史边写提交信息。
- **提交并推送**：提交后弹窗确认推送目标（`推送 N 个提交到 origin/xxx？`）；分支还没有上游时推到 origin 同名分支并设为上游。被拒绝时提示原因（需要先拉取 / 修订过已推送的提交需要强制推送）。
- **合并 / 变基进行中**：项目行变红、显示冲突数；项目下面一条横幅写着在做什么（「Merging develop into feature-x」「Rebasing … onto … · 2 of 5」），带 Resolve… / Skip Commit（变基）/ Abort。冲突文件在最上面的 Merge Conflicts 分组，**单击就打开它的合并编辑器**（已经开着就切过去，焦点留在列表里，接着点下一个就切换；二进制 / 一边删了的文件会切到 Conflicts 列表并选中它），悬停有 取你的 / 取他们的 / 合并 三个按钮；横幅上的 **× Abort Merge** 放弃这次合并（先确认）；已解决的文件可以 Reopen Conflict（`git checkout -m`，选错了能重来）。提交信息自动填 git 准备好的合并信息，按钮变成 Commit Merge（变基时是 Continue Rebase，拣选时是 Commit Cherry-pick），还有冲突时不能点；已跟踪的改动勾选框锁成全选（git 不允许合并时只提交一部分；分组标题写着「all included」，点锁住的勾选框会在提示行说明原因，想去掉某个文件要先回滚它），Amend 隐藏。
- **回滚**：悬停文件行（或分组行）右边有回滚按钮，右键也有；工具栏的回滚对选中的文件（没选中时对勾选的，只在聚焦的项目里）。都先弹窗确认，列出项目和文件。已跟踪的改动恢复成 HEAD 的版本，新增的文件只取消跟踪、文件留在磁盘上；未跟踪的新文件移到废纸篓（按钮写的是 Delete）。
- 提交信息草稿每个项目各记一份，切走再切回来还在；⌘/Ctrl+Enter 提交；提交区上沿有拖动把手，拖动调整高度（双击恢复默认），内容多时（COMMIT TO、冲突提示）自动撑高，按钮不会被挤出去；钩子或推送的完整输出在「输出」面板的 Git Log 频道里。

### 从远程机器同步

代码只在远程机器上改、本机只是一份镜像时用：用 `rsync -az --delete` 把远程目录**连同 .git** 整个同步过来，分支、HEAD、暂存区、未提交的改动、新增和删除的文件都和远程一样。

- **配置（按工作区配一次）**：工具栏最右边的 **sync ▾**——还没配时点 sync 或 ▾ → Set Workspace Remote Address…，填**远程机器上放这些项目的目录**，如 `user@host:~/work`（默认走 SSH 密钥 / ssh-agent；也可以用登录密码，见下面「登录密码」；输入时下面实时显示每个项目会对应到哪里）。工作区里的项目默认都用它：`<工作区地址>/<项目文件夹名>`，不用一个个配。工作区地址存在本机的工作区状态里，不进代码仓库，每个工作区各配各的。
- **全局设置都在 sync 旁边的 ▾**：Workspace Remote Address…（改工作区地址）、Folders Not Synced…（打开设置）、Login Password…（远程机器的登录密码）、Remove Workspace Address。每个项目的 ⋯ 里只有项目自己的：**This Project's Address…**（设了就优先用它，清空回到工作区地址）、**Don't Sync This Project**（只关这一个，关掉后 ⋯ 里 Sync This Project 重新打开）。没有工作区地址时，项目 ⋯ → Sync from Remote… 只给这个项目配地址。远程没有的项目同步时会说明「xx isn't on host」并给 Set Address… / Don't Sync，工具栏全部同步时单独列出来、不算出错。
- **登录密码**：没配 SSH 密钥的机器可以用登录密码。用户名就是地址里的 `user@`；密码在 sync ▾ → Login Password…，或者登录被拒时卡片上的 **Use Password…** 填。密码按 `user@host` 存在 VS Code 的 SecretStorage（macOS 钥匙串 / Windows 凭据管理器 / Linux 密钥环），不写进 settings.json、不进仓库，所有工作区共用；再打开 Login Password… 留空回车就删掉。同步时经 `SSH_ASKPASS` 交给 ssh（密码只在 ssh 子进程的环境变量里，不进命令行；askpass 只回答问密码的提示，确认主机指纹、密钥口令一律不答），每次连接只试一次；密码不对时卡片说明并给 **Change Password…**，全部同步时同一台机器上的其它项目不再用错密码去试（免得账号被锁）。配了密钥的机器照样先用密钥。
- 不同步的目录在设置 `gitLogView.sync.exclude`（默认 `node_modules`、`dist`、`out`、`target`，本机这些目录原样保留，不会被删）。
- **同步**：配过的项目悬停整行有同步按钮（一台显示器 + 向下的箭头），展开后操作条上有「Sync · 5m ago」；工具栏最右边的 **sync** 把所有配过的项目挨个同步。分支名后面的小显示器表示这个项目配过同步（刚同步完绿色，需要你处理时琥珀色加个点）。
- **没风险就直接同步，有风险才停下来**：
  - 平时：直接同步，项目行底部一条细进度线，同步按钮上写进度，完成后一句通知；
  - 上次同步之后你在本机改过、这次会被覆盖的文件：问一句（列出文件），Overwrite and Sync / Cancel——同步过来的远程未提交改动不算「你改的」（同步时记下每个文件的大小和修改时间，之后比对），两边内容其实一样、只是修改时间不同的也不算（比较内容哈希）；
  - 本机有远程没有的提交：**不能同步**（会丢），给出 Push / Copy git pull（在远程机器上 `git pull` 的命令）/ Check Again；
  - 连不上 / 目录不对：一句原因 + Retry / Edit Address…；登录被拒时多一个 Use Password…（用登录密码），也给出配 SSH 密钥的命令（`ssh-copy-id`）；
  - 工具栏 sync：没风险的直接同步，要你处理的跳过并在项目行上标出来，最后一条通知汇总。
- 远程那边提交、推送之后，本机点同步就跟上了；在本机提交的话，要先推送、再在远程 `git pull`。同步时会暂停这个项目的后台自动 Fetch，避免两边同时写 .git。
- macOS / Linux 自带 rsync；Windows 需要先装 rsync（比如通过 WSL / MSYS2）。

### 解决冲突

- **什么时候出现**：在 Git Log 里 Merge into Current 出现冲突时，自动打开 **Conflicts** 标签页（IDEA 是自动弹对话框；VS Code 插件做不了独立窗口，标签页可以拖出去变成独立窗口）。在终端或 AI 里 `git merge / rebase / cherry-pick / revert` 产生的冲突也能认出来（看 `.git` 里的 `MERGE_HEAD`、`rebase-merge/`、`CHERRY_PICK_HEAD` 等），但只在 Commit 视图亮横幅，不主动打扰；随时可以点横幅的 Resolve… 或命令面板 `Git Log: Resolve Conflicts…` 打开。
- **Conflicts 标签页**：顶上写着正在做什么；表格三列 Name / Yours (分支) / Theirs (分支)，写明每一边是 Modified、Added 还是 Deleted；右边 **Accept Yours / Accept Theirs**（整文件取一边，`git checkout --ours/--theirs` + `git add`，一边删了就 `git rm`）和 **Merge…**；支持多选、按目录分组、Abort。二进制文件和「一边改一边删」只能二选一。全部解决后显示「All conflicts resolved」，Go to Commit 直接把光标放进提交框。几个项目同时有冲突时顶上可以切换。
- **变基时名字不叫 Yours / Theirs**：git 在变基时 ours 是上游、theirs 是你自己的提交，和直觉相反，所以界面上写 Upstream / Your Commit 和具体的分支、提交。
- **三栏合并编辑器**（仿 IDEA）：左边你的、中间结果、右边他们的，左右只读、中间是真正的编辑器（CodeMirror 6：撤销、查找、多光标、Java / JS / TS / Vue / JSON / XML / YAML / SQL / Python / Go / Kotlin / Shell 等语法高亮，字体和颜色跟 VS Code）。
  - 改动按块显示，颜色照 IDEA（冲突暗棕、修改灰蓝、新增墨绿，不透明，连线和区域同色）；结果栏里还没放进去的修改也标出来；块里真正改了的词再加深一档（可以切成只高亮整行）；左栏行号在右边、靠近中间，和 IDEA 一样；块之间有色带连到结果栏，三栏同步滚动（上下按块对齐、左右一起动）。
  - 每块在自己那一栏里有 **»** / **«**（放进结果）和 **×**（忽略）两个按钮，一样大、隔开，不容易误点；冲突块两边都放 = 两边都保留（两边改的是不同的行时智能合并，否则先放的在前）。结果栏里处理过的块旁边有 **↶** 撤回。
  - 最右边一条**改动标记条**（IDEA 滚动条上那种）：每处还没处理的改动一个色块（红 = 冲突、蓝 = 修改、绿 = 新增），处理完就消失，一眼看出还剩多少；点色块跳过去，灰块是当前看到的范围。
  - 顶部：↑ ↓（F7 / ⇧F7）在没处理的改动之间跳；Apply non-conflicting changes: Left / All / Right；魔法棒一键解决「两边改的是不同行」的简单冲突；空白处理（不忽略 / 忽略首尾 / 忽略全部）；剩几处改动、几个冲突。全部处理完出现绿色提示条。
  - 底部 Accept Left / Accept Right（整个文件取一边并结束）、Cancel（有改动先问）、Apply（⌘↵，还有没处理的先问，保存后自动 `git add`，回到 Conflicts 列表）。换行符（CRLF）和文件末尾换行按原文件保留。
  - 关掉标签页没法拦截（VS Code 不允许），没点 Apply 的改动不会写进文件，文件仍是冲突状态。

### 底部「Git Log」面板

- **分支树**：所有分支、HEAD（当前分支）、本地、远程、标签，按 `/` 分文件夹；远程默认分支对应的本地分支加星，当前分支高亮；有上游的分支显示领先 ↗ / 落后 ↙ 的提交数。点哪个分支就只看哪个分支，可以搜索；远程和标签默认收起，「分支树」按钮可以隐藏整栏。
- **分支右键菜单**（和 IDEA 一样）：
  - 本地分支：签出、从它新建分支…、合并到当前分支、更新（从上游快进拉取；不是当前分支也能更新，不用切过去）、推送…、重命名…、删除…、复制分支名
  - 远程分支：签出（新建同名本地分支并跟踪，已有就直接签出）、从它新建分支…、合并到当前分支、删除远程分支…、复制分支名、获取所有远程
  - 标签：签出（游离 HEAD）、从它新建分支…、合并到当前分支、删除标签…（只删本地）、复制标签名
  - 「远程」分组：获取所有远程（`git fetch --all --prune`）
  - 当前分支不出现签出 / 合并 / 删除；推送、删除前弹窗确认；没合并完的分支删除时再问一次是否强制删；合并有冲突时提示到左侧「提交」视图里解决；分叉了不能快进时说明原因；完整输出在「输出」面板的 Git Log 频道
- **提交列表 + 分支图**：按 `git log --date-order` 排列，合并、分叉用曲线连接，HEAD 节点加圈；虚拟滚动，滚到底自动加载下一页（每页 400 条），上万条提交也不卡。
- **引用标签**：本地分支、远程分支、标签分色显示；当前分支加粗；同一提交上的 `main` 和 `origin/main` 合并成 `origin & main`（和 IDEA 一样）；`origin/HEAD` 不显示。
- **仓库切换在最左边**（只有一个仓库时隐藏）；分支、日期、仓库、合并提交的「对比父提交」都是自绘的下拉菜单：分组标题、当前项打勾、分支多时带搜索框，↑ ↓ 回车 Esc 都能用，下面放不下会向上展开；作者框输入时弹出候选（「我」排在说明里）。
- **过滤**：
  - 文本：按提交信息过滤（不区分大小写、按字面匹配）；输入哈希前缀可直接定位到该提交
  - 分支：所有分支 / 当前分支 / 任一本地分支、远程分支、标签
  - 作者（带候选，第一项固定是「我」= 当前 git 用户，也可以直接输入 `me` 或「我」）、日期（24 小时 / 7 天 / 30 天 / 一年）
  - 每个设了值的过滤项（含搜索框）后面有一个 ×，只清这一项；「清除过滤」一次全清
  - 路径：只看改动了某文件或目录的提交；单个文件可勾选「跟踪重命名」（`--follow`）
  - 按作者、文本、日期过滤或跟踪重命名时，git 会跳过中间的提交，图画出来是错的，所以这几种情况下不画分支图（状态栏会说明原因）；按路径过滤时 git 会改写父提交，图照常显示。
- **多选提交**：Shift 点选连续一段，Cmd/Ctrl 点选单个加选或取消，Shift + 方向键 / PageUp / PageDown / Home / End 扩选。右侧显示所有选中提交合起来的改动：同一个文件改了多次只列一次，新增后又删除的不出现，改名的跟到新名字；双击看「选区里最早改动之前 ↔ 最后一次改动之后」的差异。右下角列出所选提交的清单，状态栏显示选中个数（一次最多合并 500 个）。
- **提交详情**：变更文件按目录树显示（单子目录链压成一行，可折叠），状态 A / M / D / R 分色，重命名显示原路径；合并提交可切换和哪个父提交比较；提交信息、完整哈希（点击复制）、作者、提交者（不同时才显示）、父提交（点击跳转）、引用。
- **文件图标和颜色**：变更文件树和左侧提交视图用同一套图标、同一套配色——修改蓝色、新增绿色、删除灰色加删除线。
- **原生 diff**：双击文件（或选中后回车）用 VS Code 自带的对比编辑器打开「父提交版本 ↔ 本提交版本」；新增 / 删除的文件另一侧为空。**差异开着的时候，单击（或用方向键切到）别的文件就直接切换差异**，不用再双击，把标签关掉后恢复成只选中；左侧提交视图同样。
- **文件历史**：资源管理器、编辑器标签、编辑器右键、源代码管理视图里右键 →「显示文件历史 (Git Log)」，面板切到该文件、当前分支、跟踪重命名。对目录也能用（不跟踪重命名）。
- **自动刷新**：提交、切分支、fetch、打标签之后列表自动更新，保留当前选中的提交。
- **多仓库**：工作区里有多个仓库时右上角出现仓库下拉。
- 键盘：列表里 ↑ ↓ PageUp PageDown Home End（加 Shift 连选）；文件树里 ↑ ↓ 回车。
- **两种排布**：把 Git Log 拖到侧栏里时上下排布，作者 / 日期 / 路径过滤收进「筛选」按钮（已设值的过滤项始终显示），列表去掉作者列、日期用短格式；视图变宽后自动换成左右排布。
- 颜色全部取 VS Code 主题变量，深色 / 浅色主题自动适配；分隔条可拖动，尺寸会记住。

## 自动检测新版本

逻辑参考 claude-chat 的更新检查：

- **自动检查**：VS Code 启动后 4 秒查一次，之后每 3 小时一次，静默——只有发现新版本时才在左侧「提交」视图工具栏最右边出现 `Update vX.Y.Z` 按钮，不弹窗；查不到（没网、没权限）只写到「输出」面板的 Git Log 频道。
- **更新**：点按钮（或命令面板 `Git Log: Check for Updates`）会重新检查一次，有新版本弹一个确认框「Download and Install」，下载到临时目录，用 VS Code 自带命令安装，最后提示 Reload Window。装好但还没重新加载窗口之前不会再重复提示或重复下载。
- **版本从哪来**：发布仓库（默认 `TomHusky/git-log-view` 的 `main`）上的 `package.json` 版本和 `release/git-log-view.vsix`。按顺序试三条路，谁先成功用谁：① GitHub contents API（和 claude-chat 一样，能立刻看到最新提交；但匿名每个出口 IP 每小时只有 60 次，公司里共用出口 IP 时容易被限流成 HTTP 403）；② `raw.githubusercontent.com`（不占 API 次数，CDN 最多晚几分钟）；③ 本机 `git` 浅取一个提交——GitHub 仓库先用 https 地址（公开仓库不需要密钥，也不会因为没连过 github.com 卡在 SSH 主机指纹上），不行再用设置里的地址（私有仓库用你已经配好的 SSH 密钥 / 凭据，插件自己不接触任何令牌）。
- **发版要点**：每次改完 `npm run package`，把新的 `release/git-log-view.vsix` 和 `package.json` 里的版本号一起提交推送，别人才能检测到。
- **设置**（机器级，工作区不能覆盖）：`gitLogView.update.enabled`（默认开）、`gitLogView.update.repository`、`gitLogView.update.branch`。

## 安装

### 让 AI 一键安装（只要给它 GitHub 地址）

对 Claude Code / Cursor 等 AI 助手说：

> 帮我安装这个 VS Code 插件：https://github.com/TomHusky/git-log-view

AI 会读仓库根目录的 `AGENTS.md`（里面写好了步骤）：浅克隆仓库 → 运行 `install.sh`（Windows 是 `install.ps1`）→ 提示你重新加载窗口。仓库是公开的，用 https 克隆，不需要任何密钥或令牌。

### 自己装

```bash
git clone --depth 1 https://github.com/TomHusky/git-log-view.git && ./git-log-view/install.sh
# 或者已经有安装包：
code --install-extension release/git-log-view.vsix
```

装好后重新加载窗口：最左边的活动栏里多一个「Commit」图标（带横线的小圆点，在扩展图标下面），点它打开 Commit 视图；**装好后第一次启动会自动把 Commit 视图和底部的 Git Log 面板各打开一次**（只一次，之后你关了就不再弹；设置 `gitLogView.welcome.autoOpen` 可关掉）。以后要打开 Git Log：运行命令 `Git Log: Open Git Log`，或点 Commit 视图里 Amend 那一行最右边的日志图标。

`install.sh` 会自动找 `code` / `cursor` / `codium`（含 macOS 应用包里的命令行），找不到时用 `EDITOR_CLI=/path/to/code ./install.sh` 指定。

## 使用


装好后底部面板里多一个「Git Log」标签，左侧活动栏多一个「提交」图标。命令面板运行「Git Log: 打开 Git Log」也能打开。

## 开发

```bash
npm install
npm run watch          # 增量构建 extension + webview
npm run check-types    # tsc 类型检查
npm run test:unit      # 单元测试：分支图算法 + 在真实临时仓库上跑 git 解析 / 过滤
npm run test:e2e       # 起真 VS Code，驱动面板跑端到端测试（默认用本机 /Applications 下的 VS Code）
SHOT_DIR=/tmp/shots npm run test:e2e   # 顺便截深色 / 浅色主题的窗口截图
npm run package        # 打包到 release/git-log-view.vsix
npm run gen:icons      # 重新生成文件图标数据（改了 scripts/gen-file-icons.js 里的类型列表之后）
```

在 VS Code 里按 F5（Run Extension）也可以直接调试。

### 结构

| 文件 | 作用 |
|---|---|
| `src/extension.ts` | 注册面板、命令、只读文件系统 |
| `src/welcome.ts` | 装好后第一次启动自动打开 Commit 视图和 Git Log 面板（只一次） |
| `src/changes.ts` | 未提交的改动：git status、勾选状态、文件监听刷新、HEAD ↔ 工作区 diff |
| `src/commitView.ts` | 左侧提交视图的宿主端：改动快照、勾选、回滚、提交 / 修订 / 推送确认与错误提示，项目行上的拉取 / 推送 / fetch / 切分支、全部更新 |
| `src/sync.ts` | 从远程机器同步：同步前检查（连不上 / 登录被拒 / 本机有远程没有的提交 / 会覆盖本机改过的文件）、密码登录（SSH_ASKPASS）、rsync 预演和执行、上次同步的记录 |
| `src/syncController.ts` | 同步的宿主端：工作区地址 + 项目自己的地址 / 不同步、远程机器的登录密码（SecretStorage）、状态和进度、配置输入框、全部同步 |
| `src/autoFetch.ts` | 后台自动 fetch：定时 + 切回窗口时，静默、失败退避 |
| `src/gitTask.ts` | Git Log 面板和提交视图共用：git 操作的进度和出错提示、推送前确认、常见报错翻成人话 |
| `src/webview/commit.ts` | 提交视图界面：改动列表、勾选、分组、右键菜单、提交信息区、合并 / 变基横幅 |
| `src/conflicts.ts` | 冲突相关的 git 操作：认出合并 / 变基 / 拣选 / 还原、列冲突文件、取一边、重新打开冲突、放弃、继续 / 跳过变基 |
| `src/conflictsPanel.ts` | Conflicts 标签页的宿主端，也负责打开合并编辑器、Abort / Skip / Continue Rebase |
| `src/mergeEditor.ts` | 三栏合并编辑器的宿主端：读三个版本、保存结果并 git add、整文件取一边 |
| `src/webview/conflicts.ts` | Conflicts 标签页界面 |
| `src/webview/merge.ts` | 三栏合并编辑器界面（CodeMirror 6）：按块应用 / 忽略 / 撤回、色带、同步滚动、改动词高亮、魔法棒 |
| `src/shared/merge3.ts` | 三方比较（Myers 按行比较 + 和 git 一样的冲突划分、简单冲突的智能合并），宿主、界面、单元测试共用 |
| `src/shared/opText.ts` | 合并 / 变基 / 拣选 / 还原时界面上的文字（两边叫什么、按钮叫什么） |
| `src/webview/menu.ts` | 自绘的下拉 / 弹出菜单（Git Log 面板和提交视图共用） |
| `src/webview/dom.ts` | 三个页面共用的 DOM 小工具和线框图标 |
| `src/webview/fileIcons.ts` | 按文件名 / 扩展名 / 目录名挑图标；数据 `fileIconData.ts` 由 `scripts/gen-file-icons.js` 生成 |
| `src/logView.ts` | 面板 webview 的宿主端：收发消息、调 git、打开 diff、判断仓库是否真的变了 |
| `src/git.ts` | 调 git 命令行并解析输出（不依赖 vscode，单元测试直接用） |
| `src/repos.ts` | 发现仓库（内置 Git 扩展 API ∪ 扫描工作区）+ 变化通知 |
| `src/revisionFs.ts` | `gitlog-rev:` 只读文件系统，把「某提交里的某文件」映射成 URI 给 diff 编辑器用 |
| `src/shared/graph.ts` | 分支图泳道布局（增量，分页追加时保留状态） |
| `src/shared/protocol.ts` | 宿主 ↔ webview 的消息类型 |
| `src/webview/main.ts` | 界面：过滤栏、虚拟滚动列表、分支图 SVG、文件树、提交信息 |

### 几个实现上的取舍

- **自动刷新不只靠内置 Git 扩展**：它的 `repository.state.onDidChange` 要等 VS Code 窗口拿到焦点才会刷新（在外部终端提交、VS Code 开在另一块屏幕上时面板不动），所以另外监听了 `.git` 里的 `HEAD` / `refs/**` / `packed-refs`。两路信号都只是「可能变了」，宿主会比对 HEAD 和全部引用，真的变了才让列表重载；编辑文件不会触发重载。
- **diff 用自己的只读文件系统**而不是 Git 扩展的 `git:` URI：不依赖 Git 扩展的内部 URI 格式，二进制文件也能读，某版本不存在的文件返回空内容。
- **测试钩子不进安装包**：端到端测试要驱动 webview（`runTest` / `report` 等），这些代码用 `__TEST__` 开关包起来，开发 / 测试构建里有，`npm run build` / `npm run package` 的生产构建会把它们整段去掉。
- **分支图**：每条泳道记着「下一个会落在这条道上的提交」，泳道只在节点处变化，所以每行独立画一个小 SVG，行与行在边界上自然对齐；单元测试里用随机 DAG 验证了相邻行边界始终连续。

## 后续（第二期）

- 分支树右键：变基、和当前分支比较
- 提交右键菜单：cherry-pick、revert、reset 到这里、从这里新建分支 / 标签、复制信息
- 两个分支 / 提交对比；和工作区当前版本对比
- 行级 blame 注释
- 「包含此提交的分支」

## 第三方

文件图标取自 [Material Icon Theme](https://github.com/material-extensions/vscode-material-icon-theme)（MIT），合并编辑器用的是 [CodeMirror 6](https://codemirror.net/)（MIT），许可见 `THIRD_PARTY_NOTICES.md`。
图标数据由 `npm run gen:icons` 从 `node_modules/material-icon-theme` 里挑常用的类型生成到 `src/webview/fileIconData.ts`（整包 1256 个 SVG / 5MB，不能全塞进 webview）；想加新类型就改 `scripts/gen-file-icons.js` 里的扩展名 / 文件名 / 目录名列表再运行。
