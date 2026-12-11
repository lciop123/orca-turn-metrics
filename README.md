# 对话速率与用量 (`turn-metrics`)

![对话速率与用量插件预览](./assets/cover.png)

An [Orca](https://onorca.dev) plugin that displays live per-session token usage, prompt cache hit rate, turn count, TTFT (Time To First Token), and output generation speed (`tok/s`) directly in Orca's status bar — click to toggle the companion sidebar panel or optional **floating popover above the status bar**, complete with **Light / Dark / Auto theme support**, a **365-day activity heatmap**, **Project-level token aggregation**, and **model usage breakdown**.

在 Orca 底部状态栏和详情面板中，按会话独立实时显示当前对话的 **Token 用量、缓存命中率、回合数、TTFT（首字延迟）与生成速率（`tok/s`）**，点击状态栏可一键展开/收起右侧面板或弹出**底部上方独立悬浮窗**，全面支持 **浅色 / 深色 / 自动跟随主题**，内置 **365 天用量历史热力图、按项目聚合用量统计、连续活跃统计与模型分布分析**。

```text
📊 105.7k tokens • 63% 缓存 │ 4 回合 │ TTFT 4.7s │ 187.3 tok/s
```

## Features / 功能特性

- **Per-session independent tracking / 每会话独立计数**：切换不同工作区或同目录下的不同 Orca 会话时，自动精确切换到该会话自身的数据，互不串台；新建空会话归零显示。
- **Multi-Agent support / 全面支持 7 类主流 Agent**：
  | Agent | Local data source (read-only) | Metrics |
  | :--- | :--- | :--- |
  | **Antigravity** | `~/.gemini/antigravity-cli/brain` & Orca `agy-sessions` + `conversations/*.db` | Tokens, Cache %, Turns, TTFT, tok/s |
  | **Claude Code** | `~/.claude/projects/**/*.jsonl` | Tokens, Cache %, Turns, TTFT, tok/s |
  | **Codex** | `~/.codex/sessions` & Orca `codex-runtime-home` | Tokens, Cache %, Turns, TTFT, tok/s |
  | **OpenCode** | `~/.local/share/opencode/opencode.db` | Tokens, Cache %, Turns, TTFT, live tok/s |
  | **Gemini CLI** | `~/.gemini/tmp/*/chats/*.json` | Tokens, Cache %, Turns, tok/s |
  | **pi** | `~/.pi/agent/sessions/**/*.jsonl` | Tokens, Cache %, Turns, tok/s |
  | **Hermes Agent** | `~/.hermes/state.db` (`HERMES_HOME`, profiles & legacy `sessions/`) | Tokens, Cache %, Turns, TTFT, tok/s |
- **Light / Dark / Auto themes / 浅色与深色主题自适应**：侧边栏面板与独立浮窗均自动跟随 Orca 浅色/深色主题与 `--orca-*` 变量，也可在面板/浮窗右上角或插件设置中手动切换 `自动 / 浅色 / 深色` 并实时同步。
- **Flexible token scopes / 三种口径一键切换**：支持在面板或设置中切换 **会话累计**、**最近回合**、**当前上下文**，以及是否在状态栏显示 Agent 前缀（`[AGY]`/`[CC]`/`[CDX]`/`[OC]`/`[GEM]`/`[pi]`/`[HRM]`）。
- **Detail sidebar panel & optional floating popover / 详情面板与可选底栏上方浮窗**：点击底部状态栏可一键展开/收起右侧面板（默认跨平台标准模式）；也可在设置或面板顶部开启「底栏浮窗」开关（`clickOpenMode: popover`）或执行命令 `turn-metrics.togglePopover`，点击底栏后直接在状态栏正上方弹出独立置顶宽屏浮窗（支持失焦自动关闭 `popoverAutoClose`、Esc 关闭、临时固定、自定义默认视图 `defaultPanelTab`，以及浅色/深色/自动主题同步）。
- **365-Day Usage History, Project Aggregation & Model Analytics / 365 天用量历史、项目聚合与模型分布**：一键切换「用量历史」视图，支持 `全部 / 90天 / 30天 / 7天` 时间范围筛选，展示会话数、消息数、总 Token、活跃天数、当前/最长连续天数、缓存命中节省、估算费用、GitHub 风格 365 天活动热力图，以及 **按项目聚合统计**（自动合并同一项目的多个 worktree 与多 Agent 消耗）与各模型、各 Agent 用量占比排行。
- **Forward-compatible with focused-tab API / 向前兼容聚焦标签页 API**：已预留兼容 Orca 即将推出的 `activeAgent` / `activeSessionId` 聚焦会话上下文。
- **Zero dependencies & 100% local read-only / 零外部依赖、纯本地只读**：仅使用 Node.js 内置模块（含 `node:sqlite`），绝不修改任何会话数据库，不发起任何网络请求，不上传任何数据。

## Installation / 安装方式

### From Orca Community Plugins / 从社区插件市场安装
1. Open Orca **Settings → Plugins** (`Ctrl + ,` / `Cmd + ,`)
2. Search for **`对话速率与用量`** (`lciop123.turn-metrics`) and click **Install**

### Or via Orca CLI / 或通过命令行安装
```bash
orca plugin install https://github.com/lciop123/orca-turn-metrics.git
```

## Development & Testing / 开发与测试

```bash
npm test
orca plugin validate .
orca plugin check .
```

## License

[MIT](./LICENSE)
