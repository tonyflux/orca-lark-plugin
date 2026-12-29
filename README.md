# Lark Tasks for Orca

**简体中文** · [English](README.en.md) · [Orca 插件市场](https://orca.dev/plugins/tonyflux/orca-lark-plugin) · [版本发布](https://github.com/tonyflux/orca-lark-plugin/releases)

在 [Orca](https://orca.dev/) 侧边栏管理 Lark / 飞书任务，把任务交给 AI Agent。可以从任务新建 Git 工作树，也可以在指定的已有工作区启动 Agent。

这是由 [tonyflux](https://github.com/tonyflux) 维护的免费社区插件，不代表 Orca、Lark 或飞书官方。

![中英文任务列表，使用示例数据](assets/tasks.png)

## 安装

需要 Orca 1.4.248 或更高版本，并已启用插件。通过 GitHub 安装最新发布版：

```bash
orca plugin install tonyflux/orca-lark-plugin
```

插件使用 `trusted-worker`，会以你的本机权限运行代码。先核对来源、版本和权限；确认信任后，执行 Orca 返回的带 `--approve` 指纹的完整命令。在右侧边栏打开「Lark Tasks」（`tonyflux.lark-tasks`）。

面板默认跟随 Orca 的界面语言：中文环境显示简体中文，其他语言环境显示英文。也可以在面板齿轮菜单或 Orca 插件设置的「Language / 语言」中手动切换。语言选择不改变账号区域，也不翻译任务原文。

## 连接 Lark / 飞书

1. 在面板的连接设置中选择 Lark 国际版或飞书中国区，确保与账号和应用一致。
2. 选择一种连接方式：
   - **Lark CLI**：按 [官方指南](https://github.com/larksuite/cli/blob/main/README.zh.md) 安装并配置 `lark-cli`，然后点击「一键登录 Lark」，在浏览器完成授权。若找不到命令，重启 Orca 或在插件设置里填写 `lark-cli` 的完整路径。Windows 支持 `.exe` 和 npm 安装的 `.cmd`，后者需要在 PATH 中找到 Node.js。
   - **OpenAPI**：在面板中填写个人 User Access Token 并保存。令牌优先于 CLI；留空保存可切回 CLI。令牌到期后需更新。
3. 刷新列表。读取和修改任务需要对应的应用权限及用户授权。未连接时可使用本地任务；本地保存不代表已同步到 Lark。

## 从任务开始工作

![新建 Git 工作树与在已有工作区启动 Agent，使用示例数据](assets/launch.png)

- 搜索任务、筛选完成状态，或粘贴任务链接导入。打开详情可修改任务、添加子任务和评论。
- 选择「新建 Git 工作树并启动 Agent」，核对目标 Git 项目和分支名；或选择「在现有工作区启动新 Agent」，核对目标工作区。创建工作树失败时，不会自动改到其他工作区执行。
- 选择本机已配置的 Agent（Codex、Claude Code、OMP、Pi、Grok 或 OpenCode），按需填写附加说明后再启动。

## 权限与隐私

插件通过 `lark-cli` 或对应区域的开放平台访问任务，并调用 Orca CLI 和宿主接口读取工作区及 Agent 状态、创建工作树、打开工作区、启动 Agent 和显示通知。手动填写的令牌由 Orca Secrets 保存；任务内容、账号状态和工作区关联会在本机缓存。

启动 Agent 会把任务标题、描述、链接等上下文和附加说明传给所选 Agent，可能交由其模型服务处理。请先检查任务内容与项目权限，不要提交凭证或不允许外发的信息。反馈问题时请对日志和截图脱敏。

## 开发

清单位于 `orca-plugin.json`，加载的面板是 `panel/index.html`，后台入口是 `src/worker.ts`。在仓库根目录运行：

```bash
orca plugin types . --json
tsc --noEmit
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
```

[GitHub Actions](https://github.com/tonyflux/orca-lark-plugin/actions) 会检查 PR 和推送到 `main` 的提交。发布时先更新清单版本并推送到 `main`，等验证通过后，给该提交推送同版本的 `vX.Y.Z` 标签。标签工作流会再次校验并自动创建 GitHub Release。Orca 直接索引版本标签，不等待 Release；已发布的标签不要移动，修订请使用新版本。

## 许可

[MIT](LICENSE)。面板内的 SVG 图标另见 [Lucide / Feather 许可声明](THIRD-PARTY-NOTICES)。
