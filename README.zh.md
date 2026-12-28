# 会话工具栏（BetterToolbar）

> **v0.2.8 · DSH 0.4.0-rc.1 适配（2026-12-28）：** 支持范围改为 `engines.dsh: ^0.4.0-rc.1`；DSH 0.4 客户端仍提供本插件使用的 Windows 标题栏与会话内容 DOM 锚点。

[English](README.md) | 中文

包名：`dsh-session-bettertoolbar`。

在 DSH Desktop 的 Windows 标题栏里、系统最小化按钮左侧，加三个 Windows 风格的按钮：**查找**、**刷新**、**重启**。

- **查找**：点放大镜按钮（或按 `Ctrl+F`）在窗口内打开一条「在对话中查找」浮条，实时高亮当前对话里的命中文本，可以逐处跳转。
- **刷新**：客户端快速白闪一下（类似资源管理器刷新），随后整页重载，顶部弹出「已刷新」提示。效果等同于按 `Ctrl+R`，但有明确的视觉反馈。
- **重启**：显示「正在重启…」遮罩，客户端自动退出并重新启动；新窗口加载后弹出「已重启」提示。不用再去关窗口、找快捷方式。
- **有对话正在运行时**：点刷新或重启会先弹确认框，说明这会中断正在生成的回答、未完成的内容可能丢失；点确定后才执行，取消则什么都不做。

## 查找

### 入口与快捷键

| 操作 | 行为 |
|---|---|
| 标题栏放大镜按钮 | 打开查找条并聚焦输入框（已打开时重新聚焦） |
| `Ctrl+F` | 打开查找条并聚焦输入框；已打开时重新聚焦并全选查询内容 |
| `Enter` / `Shift+Enter` | 下一处 / 上一处（在命中里循环） |
| `Esc` | 关闭查找条、清除全部高亮，并把焦点还给打开查找前的输入框 |
| 浮条上的 `↑` / `↓` / `×` | 鼠标操作：上一处 / 下一处 / 关闭 |

`Ctrl+F` 没有被 DSH 自身占用：DSH 的快捷键注册表里没有 `Ctrl+F` 绑定（唯一用到 `F` 的是「分叉会话」，Windows Desktop 上是 `Ctrl+Alt+F`，Web 端是 `Ctrl+Shift+F`），Electron 主进程里也没有 `Ctrl+F`、`findInPage` 或 Find 菜单加速键。因此本插件直接用 `Ctrl+F`，不需要退到 `Ctrl+Shift+F`。如果以后你把 `Ctrl+F` 手动绑给 DSH 的某条命令，本插件是页面级键盘监听，会先处理这个组合键；想避免冲突，在「快捷键」设置里改掉那条绑定即可。

查找功能只在 Windows 标题栏（`data-windows-titlebar`）出现时启用；`dsh web` 或普通浏览器里不接管 `Ctrl+F`，浏览器自带的页内查找照常可用。

### 搜索范围

**会搜索**当前主对话里已经渲染出来的文字：

- 你发送的消息正文、助手回复的正文与 Markdown；
- 代码块（含行内代码）；
- 工具调用与工具结果里的文字；
- 上下文注入行、系统提示行等对话内渲染的文本；
- 附件名等随消息渲染出来的文字。

**不会搜索**（避免噪音）：

- 聊天输入框、草稿、输入框里的引用/附件 chip；
- 按钮、图标按钮、菜单项等交互控件；
- 标题栏（本插件的三个按钮、窗口按钮）、左侧会话栏、右侧面板；
- 折叠/隐藏（`hidden`、`aria-hidden`）起来的内容；
- 终端（xterm）、内嵌网页 `iframe`、KaTeX 的隐藏 MathML 副本；
- 查找浮条自身。

补充规则：

- 只搜**当前主对话**；右侧栏里内嵌的其它会话不参与。
- 大小写不敏感；查询按纯文本子串匹配（`.`、`*` 等正则字符按字面处理）。
- 只搜**已渲染**的内容：还没加载出来的历史消息不在 DOM 里，自然搜不到；把折叠内容展开后会自动重新纳入搜索。
- 搜索覆盖整个对话 DOM 而不只是当前视口，跳转时会把命中滚动到可视区。

### 计数、高亮与跳转

- 输入即搜；空查询不显示命中，状态区提示「输入内容开始查找」；无命中提示「没有找到」。
- 命中时状态区显示「第 n / 共 m 处」。
- 所有命中用黄色高亮，当前一处用橙色，二者有明显区分；跳转时额外画一个约 0.9 秒的橙色强调框，并把命中滚到可视区居中。
- 高亮优先用浏览器原生的 **CSS Custom Highlight API**（`CSS.highlights` + `::highlight(dsh-find)` / `::highlight(dsh-find-current)`）：不插入、不改写对话 DOM，不会和页面框架（React）抢节点。浏览器不支持该 API 时自动降级为给命中文本包 `<mark data-dsrr-find>`；关闭查找或更换查询时会把 `<mark>` 全部还原成文本节点并合并（`normalize`），页面内容与原先完全一致。

### 消息追加后自动重算

查找条打开期间，插件用 `MutationObserver` 观察消息流（`[data-chat-flow]`）的节点与文本变化，新消息、流式输出的增量都会在 600ms 节流后触发重新搜索；不需要手动点「重新搜索」。观察范围只有消息流，不监听整页，因此输入框打字、按钮状态变化不会触发重扫。切换会话、打开/关闭设置面板这类整体替换由 1.2 秒一次的轻量检查兜底重新定位。

### 长对话降级

- 命中数上限 **500** 处，超过时状态区追加「仅显示前 500 处」；`Enter` / `Shift+Enter` 只在这 500 处里循环。
- 扫描上限：2 万个文本节点、200 万字符、单次重建 60ms。超过时停止扫描并提示「对话过长，仅搜索了部分内容」，保证上千条消息的对话里 `Ctrl+F` 不会卡死页面。

### 焦点与共存

- 打开查找条会把焦点放进查询框（否则无法继续输入查询词）；查找条是**非模态**浮条，随时可以点回聊天输入框继续聊天，插件不会再次抢焦点。
- `Esc` 或 `×` 关闭后，焦点回到打开查找前的位置（通常是聊天输入框）。
- 有审批弹窗、终端或内嵌网页获得焦点时，`Esc` 让给这些区域，不会误关查找条之外的东西。

## 刷新与重启分别做了什么

刷新就是 `location.reload()`，不经过宿主。

重启没有改 DSH 本体：DSH Desktop 没有向页面暴露重启 IPC，关窗口也只会最小化到托盘。插件在重启时：

1. 宿主写一个 `restart-pending.json` 标记；
2. 通过 WMI `Win32_Process.Create` 拉起 `relaunch.ps1`（这个 worker 不在 DSH 的进程树里，不会被客户端退出连带杀掉）；
3. worker 先写 `restart-armed.json`，宿主确认后才告诉页面「重启已开始」；
4. 约 1.5 秒后 worker 结束客户端进程，等待退出，重新启动 `DeepSeek Harness.exe`，并写 `restart-launched.json`；
5. 新客户端加载后，插件看到 `pending + launched` 两个标记，弹出「已重启」并清掉标记。

**代价**：这是强制重启，不是优雅退出。正在输出、尚未落盘的一小段内容可能丢失（会话事件本身是持续持久化的）。重启期间不要执行关键操作。

## 要求

- DSH Desktop 0.2.2-rc.1 ～ 0.3.x，Windows 10/11（`engines.dsh: >=0.2.2-rc.1 <0.4.0-0`）；已在 0.3.0-rc.4 复核。
- 按钮和查找条只出现在 Windows 标题栏（`data-windows-titlebar`）；`dsh web` 或普通浏览器里不显示。
- 查找的 CSS 高亮需要 Chromium 105+（DSH Desktop 自带的 Electron 44 / Chromium 152 满足）；更老的浏览器自动走 `<mark>` 降级。
- 查找条文案跟随界面语言（中文 / English）。

DSH 0.3.0-rc.4 只调整了 Bash 工具（执行时允许省略 `description`）及其终端卡片显示。本插件读取的是 Windows 标题栏与对话区 DOM，不依赖 Bash 参数结构，无需改代码或迁移配置。

## 数据与日志

`<profile>/data/dsh-session-bettertoolbar/`（目录名取自宿主代码里的插件名）：

- `boot.log`：宿主启动、路由注册、重启请求；
- `restart-pending.json` / `restart-armed.json` / `restart-launched.json`：重启标记；
- `relaunch.log`：worker 的完整日志（杀进程、启动结果、失败原因）。

如果点了重启但客户端没有自动回来，看 `relaunch.log`，手动打开 `DeepSeek Harness.exe` 即可；标记会在 5 分钟后过期，不会误报「已重启」。

## 安装

作为 bundle 安装到 profile（和 `dsh-approval-brief` 一样用 `link:` 依赖 + `dsh.profile.bundles`）：

1. 在 profile 的 `package.json` 依赖里加入本仓库目录，包名用 `dsh-session-bettertoolbar`：

   ```json
   {
     "dependencies": {
       "dsh-session-bettertoolbar": "link:<本仓库目录的绝对路径>"
     }
   }
   ```

2. 把 `dsh-session-bettertoolbar` 加进 `dsh.profile.bundles` 数组；
3. 重启一次 DSH 让它加载；之后改代码刷新页面即可生效。

## 卸载

从 profile 的 `package.json` 依赖和 `dsh.profile.bundles` 里删掉本包（`dsh-session-bettertoolbar`），删除 `node_modules/dsh-session-bettertoolbar`，重启 DSH。
