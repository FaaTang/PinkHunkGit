# Pink Hunk Git

[English](README.md)

仿 IntelliJ IDEA 的 VS Code / Cursor **Commit** 面板：文件列表勾选暂存、Diff、Commit / Push、回滚等。

## 安装（从 GitHub Release 手动安装）

1. 打开 [Releases](https://github.com/FaaTang/PinkHunkGit/releases) 下载最新的 `.vsix`
2. VS Code / Cursor 命令面板运行：`Extensions: Install from VSIX...`
3. 选择下载的 `.vsix` 安装，必要时重载窗口

## 发布（维护者）

推送符合 `v*` 的 tag 会触发 GitHub Actions：打包 `.vsix` 并创建 Release。

```bash
# 确保代码已推到 main
git push origin main

# 打 tag 并推送（示例）
git tag v2.0.20
git push origin v2.0.20
```

可选：仓库 Settings → Variables → Actions 设置 `RELEASE_BRANCH`（默认 `main`）。仅当 tag 指向的提交在该分支历史上时才会发布。

## 本地开发

```bash
npm install
npm run compile
# F5 启动 Extension Development Host
```

本地打包：

```bash
npm run package
# 生成 pink-hunk-git-x.y.z.vsix
```

## 功能

- 左侧独立 Commit 面板（Activity Bar）
- Changes / Unversioned Files 分组（仿 IDEA）；默认按仓库收起（分组展开）；Unversioned / Ignored 在仓库无文件时不显示该仓库；仅列出落在当前工作区文件夹内的仓库（隐藏 Cursor Agent 等挂在工作区外的 linked worktree）；全部展开 / 全部收起作用于当前选中的分组、仓库或文件夹，未选中时二次确认后作用于全部
- 勾选纳入提交；右键 Diff / 回滚（支持多选勾选确认弹窗）/ 打开文件 / 定位资源管理器 / Show History / Copy Path / Copy Relative Path / Ignore File；支持 `Amend` 勾选框自动回填上一次提交信息
- Commit / Commit and Push；多仓库切换
- 仓库行仅显示三维信息：仓库名 + 颜色图标、已勾选/总文件数、分支（仿 IDEA）
- Push 弹窗（`Ctrl+Shift+K`）：默认勾选仍有未 push commit 的仓库；Commit and Push 之后仍只勾选对应仓库；提供手动 **Pull** 按钮，可在推送前先拉取所选仓库；支持 `Push tags`（`All` / `Current`）与 `--force-with-lease`（二次确认）；被拒后点一次 Merge，在无冲突且无需手动处理时自动合并当前及后续仓库并直接 Push（Rebase 仍先预览）
- Fast Push（Commit and Push ▾ 下拉）：可选 AI 生成说明 → 提交 → 可选自动 `v*` tag 递增 → 可选自动拉取并推送（自动合并）
- AI 生成提交信息：支持可选 **OpenAI 兼容 API**（设置 `copyIdeaGitUi.ai.baseUrl` / `apiKey` / `model`，账号级 Settings Sync 自动同步，静默生成零跳转），未配置时自动回退到 `vscode.lm` 或宿主命令。按系统/提示词强制**简体中文**标题与 bullet；可配置可选前缀与强制生成提示词（Workspace / Global，支持 Clear Global）。勾选 Force generation prompt 后，提示词会注入生成流程，并在生成后由代码强制落实；`yyyyMMdd` / `YYYYMMDD` 按本机当天展开（如 `vyyyyMMdd#000` → `v20260812#000`）。会拒绝空泛的「更新 N 个文件」类标题，回退时按 staged diffs 概括具体改动
- 软独占 Git（默认开）：在工作区关闭内置 `git.autofetch` / `git.autorefresh`，降低 `index.lock` 冲突，同时保持 `vscode.git` 启用以供本插件 API。可在设置 **Pink Hunk Git: Soft Exclusive Git** 或命令 **Toggle Soft Exclusive Git** 开关。Commit 面板可见时，除文件监视外还会约每 1.5 秒刷新当前仓库状态，避免本地改动延迟出现。另外会在软件启动后立即静默 fetch 一次 upstream，随后约每 3 分钟静默 fetch 各仓库的 upstream（与 VS Code 默认 `git.autofetchPeriod` 相同），以保持远程跟踪最新。还会监视 `.git/HEAD`、`index` 与 `refs`，因此 IDEA 等外部客户端提交后会自动跟上，无需手动刷新
- 默认左右并排 Diff（默认开）：安装后首次启用自动将全局 `diffEditor.renderSideBySide` 设为 `true`，与 IDEA 一样左旧右新并排对比（可在设置 **Pink Hunk Git: Force Side By Side Diff** 开关）
- Clone Repository 对话框（仿 IDEA）：粘贴 HTTPS/SSH URL、选择目录后执行 `git clone`
- Branches 分支管理（仿 IDEA，`` Ctrl+Shift+` `` / 右下角状态栏）：多级 QuickPick 键盘流（Recent / Local / Remote），支持多仓库同步切分支（Synchronous Branch Control）、Smart Checkout（自动 Stash & Pop）、新建 / 切换 / 切换并变基 / 与当前分支对比 Diff / Merge / Rebase / 重命名 / 删除 / Fetch All
- Conflicts 冲突弹窗（仿 IDEA）：自动检测多仓库 Merge / Rebase / Cherry-Pick / Revert 冲突，支持 `Accept Yours` / `Accept Theirs` / `Merge...`（打开仿 IDEA 的**左 Yours / 中 Result 可编辑 / 右 Theirs** 三栏手动合并窗口，支持逐块 `Accept »` / `« Accept` / `Both`、全文编辑模式与 `Apply & Mark Resolved`）/ 可选 `External Tool...`（`git config merge.tool`）与 `Continue` / `Abort`，并提供状态栏告警与 Commit 面板标题栏快捷入口
- 底部三栏 Git Log 面板（`Alt+9` / `Cmd+9`，仿 IDEA）：可拖拽列宽的左栏 Branches 树 + 中栏彩色 SVG DAG 提交图（支持全文/正则、作者、日期、路径过滤与分页加载）+ 右栏变更文件列表（双击或 `Ctrl+D` 看 Diff）与 Commit 详情；右键支持 Cherry-Pick / Revert（冲突自动拉起 Conflicts 面板）/ Reset（Soft/Mixed/Hard）/ New Branch / New Tag / Compare with Local / Copy Hash
- 一次拉取并更新当前工作区内的所有 Git 仓库
- 快捷键安装按钮（写入用户 `keybindings.json`）

### Clone Repository

命令面板运行 **Pink Hunk Git: Clone Repository**，或点击 Commit 面板标题栏的克隆图标。

1. 输入仓库 URL（HTTPS 或 SSH，界面会自动识别协议）
2. 确认目标 Directory（会按仓库名自动建议；可用 **…** 浏览文件夹）
3. 点击 **Clone**。成功后可选择 **Open** 或 **Open in New Window**

最近使用的 URL 会记住。认证沿用本机 Git / SSH 凭据助手。

### Fast Push

**Fast Push** 位于 **Commit and Push** 下拉菜单（▾）。按 ⚙ 设置中启用的步骤执行：

1. **Auto-generate commit**（默认开）— 需要 Cursor 生成提交命令，或 GitHub Copilot / VS Code Language Model
2. **Auto new tag**（默认关）— 将远程最新 `v*` tag 末尾数字 +1（如 `v1.0.3` → `v1.0.4`）；无法递增时打开 Push + New Tag
3. **Auto push**（默认开）— 推送前自动拉取所选仓库（有新建 tag 时带 tags 推送）；被拒则自动 merge，合并不了走手动冲突界面

每项均有 **Workspace** / **Global** 勾选框；当前文件夹以 Workspace 为准。

快捷键：`Ctrl+Alt+K`（macOS：`Cmd+Alt+K`）。请先勾选要纳入提交的文件。

### 更新所有仓库

运行 **Pink Hunk Git: Update All Git Repositories**（`Ctrl+T` / `Cmd+T`，或 Commit 面板标题栏同步按钮）可选择要拉取的 Git 仓库：

1. 第一次按下弹出仓库列表（默认全选；勾选状态、Merge/Rebase 更新策略与 Auto-stash 选项按工作区记住）
2. 再按一次 `Ctrl+T` / `Cmd+T`，或点击 **Pull**，即可拉取当前勾选的仓库

更新过程中会显示当前仓库和总体进度。某个仓库更新失败时，插件会继续更新其余仓库，
最后汇总成功数量以及失败原因。仓库需要已配置上游分支；本地改动、合并冲突、认证失败等
情况仍按 Git 的规则处理，不会自动丢弃或覆盖本地修改。

### 快捷键（安装后）
 
| 快捷键 | 作用 |
|--------|------|
| `Ctrl+K` | 打开 / 聚焦 Commit 面板 |
| `Ctrl+Shift+K` | Push 弹窗 |
| `` Ctrl+Shift+` `` | Branches 分支管理弹窗（支持多仓同步） |
| `Alt+9` | 打开底部三栏 Git Log 面板 |
| `Ctrl+Enter` | Commit（Commit 面板聚焦时） |
| `Ctrl+Shift+Enter` | Commit and Push（Commit 面板聚焦时） |
| `Ctrl+Alt+K` | Fast Push |
| `Ctrl+T` | 拉取并更新工作区内的所有 Git 仓库 |
| `Ctrl+D` | Show Diff（需选中文件） |
| `F4` | 打开选中文件 |
| `F6` | Diff：上一个修改点 / 上一个文件 |
| `F7` | Diff：下一个修改点 / 下一个文件 |
| `Ctrl+Alt+Z` | 回滚选中文件 |
| `Ctrl+Alt+A` | Add to Git（Unversioned 勾选，Commit 面板） |

面板顶部 **⌨** 可一键安装上述快捷键（会提示可能覆盖现有绑定）。
`Ctrl+T` / `Cmd+T` 与编辑器原有快捷键可能冲突；如需保留原绑定，可在 Keyboard
Shortcuts 中删除或修改 **Pink Hunk Git: Update All Git Repositories** 的快捷键，手动入口仍可使用。

### Diff 导航（F6 / F7）

当焦点位于 Diff 编辑器时：

- `F6` 跳到当前文件中的上一个修改点
- 如果当前已经在本文件的第一个修改点，再按一次 `F6` 会跳到上一个文件的最后一个修改点
- `F7` 跳到当前文件中的下一个修改点
- 如果当前已经在本文件的最后一个修改点，再按一次 `F7` 会跳到下一个文件的第一个修改点
- 该导航会把 `changes` 和 `unversioned` 视为一个连续文件列表

## 要求

- VS Code / Cursor 1.85+
- 内置 **Git** 扩展已启用（`vscode.git`）
