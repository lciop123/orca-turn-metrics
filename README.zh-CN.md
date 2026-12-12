# 对话速率与用量 (`turn-metrics`)

[English](./README.md) | 简体中文

![对话速率与用量插件预览](./assets/cover.png)

在 [Orca](https://onorca.dev) 底部状态栏和详情面板中，按会话独立实时显示当前对话的 **Token 用量、缓存命中率、回合数、TTFT（首字延迟）与生成速率（`tok/s`）**；点击状态栏可一键展开/收起右侧边栏面板或弹出**底部上方独立悬浮窗**，全面支持 **中英双语（EN/中文）实时切换**、**浅色 / 深色 / 自动跟随主题**，内置 **365 天用量历史热力图、按项目聚合用量统计、连续活跃统计与模型分布分析**。

```text
📊 105.7k tokens • 63% 缓存 │ 4 回合 │ TTFT 4.7s │ 187.3 tok/s
```

## 功能特性

- **每会话独立计数**：切换不同工作区或同目录下的不同 Orca 会话时，自动精确切换到该会话自身的数据，互不串台；新建空会话归零显示。
- **全面支持 7 类主流 Agent**：
  | Agent | 本地只读数据源 | 统计指标 |
  | :--- | :--- | :--- |
  | **Antigravity** | `~/.gemini/antigravity-cli/brain`、Orca `agy-sessions` 与 `conversations/*.db` | Tokens、缓存率、回合数、TTFT、tok/s |
  | **Claude Code** | `~/.claude/projects/**/*.jsonl` | Tokens、缓存率、回合数、TTFT、tok/s |
  | **Codex** | `~/.codex/sessions` 与 Orca `codex-runtime-home` | Tokens、缓存率、回合数、TTFT、tok/s |
  | **OpenCode** | `~/.local/share/opencode/opencode.db` | Tokens、缓存率、回合数、TTFT、实时 tok/s |
  | **Gemini CLI** | `~/.gemini/tmp/*/chats/*.json` | Tokens、缓存率、回合数、tok/s |
  | **pi** | `~/.pi/agent/sessions/**/*.jsonl` | Tokens、缓存率、回合数、tok/s |
  | **Hermes Agent** | `~/.hermes/state.db`（支持 `HERMES_HOME`、profiles 与历史 `sessions/`） | Tokens、缓存率、回合数、TTFT、tok/s |
- **完整中英双语（i18n）支持**：自动跟随 Orca 界面语言或系统语言（`auto`），也可在面板/浮窗顶部或插件设置中一键切换 `自动 / 中文 / EN`，底部状态栏、Tooltip、侧边栏面板与独立悬浮窗实时同步生效。
- **浅色 / 深色 / 自动主题自适应**：侧边栏面板与独立浮窗均自动跟随 Orca 浅色/深色主题与 `--orca-*` 变量，也可在面板/浮窗顶部或插件设置中手动切换 `自动 / 浅色 / 深色` 并实时同步。
- **详情侧边栏与可选底栏上方浮窗**：点击底部状态栏可一键展开/收起右侧面板（默认跨平台标准模式）；也可在设置或面板顶部开启「底栏浮窗」开关（`clickOpenMode: popover`）或执行命令 `turn-metrics.togglePopover`，点击底栏后直接在状态栏正上方弹出独立置顶宽屏浮窗（支持失焦自动关闭 `popoverAutoClose`、Esc 关闭、临时固定、自定义默认视图 `defaultPanelTab`，以及浅色/深色/自动主题同步）。
- **365 天用量历史、项目聚合与模型分布**：一键切换「用量历史」视图，支持 `全部 / 90天 / 30天 / 7天` 时间范围筛选，展示会话数、消息数、总 Token、活跃天数、当前/最长连续天数、缓存命中节省、估算费用、GitHub 风格 365 天活动热力图，以及 **按项目聚合统计**（自动合并同一项目的多个 worktree 与多 Agent 消耗）与各模型、各 Agent 用量占比排行。
- **三种口径一键切换与 Agent 前缀**：支持在面板或设置中切换 **会话累计**、**最近回合**、**当前上下文**，以及是否在状态栏显示 Agent 前缀（`[AGY]`/`[CC]`/`[CDX]`/`[OC]`/`[GEM]`/`[pi]`/`[HRM]`）。
- **缓存保鲜预警与过期重算提示（可选开关 + 面板内自定义阈值）**：长时间离开后回到旧会话时，在发送下一条消息前即可直观看到提示词缓存状态（**缓存有效 / 缓存快过期了 / 缓存可能已过期**）与 1 秒平滑倒计时（默认按模型/厂家自动窗口：DeepSeek `60m`、Google Gemini `10m`、Claude / OpenAI / Qwen / GLM / Kimi / Grok / 豆包 / MiniMax / Mistral / Nova / Llama `5m`，未知模型按 Agent 兜底）、续聊预计重算 Token 数及命中 vs 重算估算费用对比；超出提醒阈值（默认 `120k`）时自动提示 `/compact` 压缩或新开会话，并在底部状态栏与 Tooltip 醒目提示 `⚠缓存已过`，同时在「回合明细」中标记实际发生缓存失效重算的回合（自动排除 `/compact` 缩容与多工具调用误报）。支持点击卡片右上角 `⚙` 直接在面板内修改提醒阈值与保鲜窗口，或通过 `缓存预警: 开/关` / `enableCacheExpiryWarning` 一键开关。
- **丝滑流式渲染与动态指标**：基于 Key 的增量 DOM 局部更新（实时刷新不闪烁，完整保留滚动位置、悬停与焦点），配合 `requestAnimationFrame` 等宽数字平滑插值、骨架屏加载占位、生成中实时脉冲/流光状态提示、自适应深浅主题的细滚动条与热力图滚轮/拖拽浏览，并完整遵循 `prefers-reduced-motion` 无障碍设置。
- **零外部依赖、纯本地只读**：仅使用 Node.js 内置模块（含 `node:sqlite`），绝不修改任何会话数据库，不发起任何外部网络请求，不上传任何数据。

## 安装方式

### 从 Orca 社区插件市场安装
1. 打开 Orca **设置 → 插件（Settings → Plugins）**（`Ctrl + ,` / `Cmd + ,`）
2. 搜索 **`Turn Metrics`** 或 **`对话速率与用量`**（`lciop123.turn-metrics`），点击 **安装**

### 或通过 Orca CLI 安装
```bash
orca plugin install https://github.com/lciop123/orca-turn-metrics.git
```

## 主要设置项

| 设置项 | 可选值 / 默认值 | 说明 |
| :--- | :--- | :--- |
| `language` | `auto`（默认）、`zh`、`en` | 界面与状态栏语言（`auto` 自动跟随 Orca/系统语言） |
| `panelTheme` | `auto`（默认）、`light`、`dark` | 侧边栏面板与悬浮窗配色主题 |
| `clickOpenMode` | `sidebar`（默认）、`popover` | 点击底部状态栏时打开官方右侧边栏或独立悬浮窗 |
| `defaultPanelTab` | `history`（默认）、`live` | 打开面板或浮窗时默认展示的视图 |
| `tokenScope` | `session`（默认）、`turn`、`context` | 状态栏显示的 Token 与缓存率口径 |
| `showAgentPrefix` | `false`（默认）、`true` | 是否在状态栏指标前显示 Agent 简短标签 |
| `popoverAutoClose` | `true`（默认）、`false` | 独立悬浮窗失去焦点时是否自动关闭 |
| `pollIntervalSec` | `3`（范围 `2`–`60`） | 后台定时扫描活跃会话的间隔（秒） |
| `enableCacheExpiryWarning` | `true`（默认）、`false` | 是否开启缓存过期预警卡片、状态栏过期提示与回合缓存失效标记（也可在当前会话内一键切换 `缓存预警: 开/关`） |
| `cacheTtlMinutes` | `0`（默认自动）、`1`–`1440` | 提示词缓存保鲜窗口（分钟；`0` = 按模型/厂家自动：DeepSeek `60m`、Gemini `10m`、Claude/OpenAI/Qwen/GLM/Kimi/Grok/豆包/MiniMax/Mistral/Nova/Llama `5m`，未知模型按 Agent 兜底；可在卡片右上角 `⚙` 直接修改） |
| `compactRecommendK` | `120`（默认 `120k`，`0`–`2000`） | 缓存快过期/已过期时建议执行 `/compact` 的提醒阈值（单位 `k`，`0` 关闭建议条；可在卡片右上角 `⚙` 直接修改） |

## 开发与测试

```bash
npm test
node --check panel/i18n.js
node --check panel/app.js
orca plugin validate .
orca plugin check .
```

## 开源协议

[MIT](./LICENSE)
