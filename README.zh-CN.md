# 对话速率与用量 (`turn-metrics`)

[English](./README.md) | 简体中文

![对话速率与用量插件预览](./assets/cover.png)

在 [Orca](https://onorca.dev) 底部状态栏和详情面板中，按会话独立实时显示当前对话的 **Token 用量、缓存命中率、回合数、TTFT（首字延迟）与生成速率（`tok/s`）**；点击状态栏可一键展开/收起右侧边栏面板或弹出**底部上方独立悬浮窗**，全面支持 **中英双语（EN/中文）实时切换**、**浅色 / 深色 / 自动跟随主题**，内置 **365 天用量历史热力图、按项目聚合用量统计、连续活跃统计与模型分布分析**。

```text
📊 105.7k tokens • 63% 缓存 │ 4 回合 │ TTFT 4.7s │ 187.3 tok/s
```

## 功能特性

- **全 47 类 Orca CLI 严格防串台与定向查找**：切换不同工作区、终端或同目录下的不同 Agent 会话时，严格锁定当前聚焦的 Agent 与会话，彻底杜绝跨 Agent 串台（切换至 DeepSeek Harness 或无本地 Token 日志的 CLI 时绝不再错误回退显示 Antigravity）；自动过滤 Orca 后台单轮辅助提示（自动生成分支名、会话命名、语音清理），且 20 类本地日志 Agent 均支持对第 24 条以外的聚焦/固定历史会话按 ID 定向读取。
- **会话标题自动去噪**：自动剥离 `<USER_REQUEST>`、`[Orca: ...]`、`[Your SOUL.md ...]`、`[Image #1]` 等系统包装与 `>>>` / `<<<` / `---` 纯符号噪音，优先提取真实人类提问，纯系统会话优雅回退为工作区名。
- **全面支持 20 类本地 Token 日志 CLI（并诚实识别全部其余 Orca Agent）**：
  | Agent | 标签 | 本地只读数据源 | 统计指标 |
  | :--- | :--- | :--- | :--- |
  | **DeepSeek Harness (`dsh`)** | `DSH` | `~/.dsh/sessions/**/{session.v*.jsonl.zstd,*.jsonl}` | Tokens、缓存率、上下文窗口、回合数、TTFT、tok/s |
  | **Antigravity** | `AGY` | `~/.gemini/antigravity-cli/brain`、Orca `agy-sessions` 与 `conversations/*.db` | Tokens、缓存率、回合数、TTFT、tok/s |
  | **Claude Code**（含 Agent Teams） | `CC` | `~/.claude/projects/**/*.jsonl` | Tokens、缓存率、回合数、TTFT、tok/s |
  | **Codex** | `CDX` | `~/.codex/sessions` 与 Orca `codex-runtime-home` | Tokens、缓存率、上下文窗口、回合数、TTFT、tok/s |
  | **OpenCode**（含 OpenCode 2） | `OC` | `~/.local/share/opencode/opencode*.db` | Tokens、缓存率、上下文窗口、回合数、TTFT、实时 tok/s |
  | **ZCode** | `ZCD` | `~/.zcode/cli/db/db.sqlite` | Tokens、缓存率、思考占比、回合数、TTFT、tok/s |
  | **GitHub Copilot CLI** | `CPL` | `~/.copilot/session-state/*/{events.jsonl,workspace.yaml}` | Tokens、缓存率、思考占比、回合数（支持实时 checkpoint 与 Gemini 模型） |
  | **Gemini CLI** | `GEM` | `~/.gemini/tmp/*/chats/*.{json,jsonl}` | Tokens、缓存率、思考占比、回合数、tok/s |
  | **pi** | `pi` | `~/.pi/agent/sessions/**/*.jsonl` | Tokens、缓存率、思考占比、回合数、TTFT、tok/s |
  | **OMP** | `OMP` | `~/.omp/agent/sessions/**/*.jsonl` | Tokens、缓存率、思考占比、回合数、TTFT、tok/s |
  | **Prime Agent** | `PRM` | `~/.prime/agent/sessions/**/*.jsonl` | Tokens、缓存率、思考占比、回合数、TTFT、tok/s |
  | **OpenClaw** | `OCW` | `~/.openclaw/agents/*/sessions/*.jsonl` | Tokens、缓存率、思考占比、回合数、TTFT、tok/s |
  | **Qoder CLI**（含 Qoder CN） | `QDR` | `~/.qoder/projects/**/*.jsonl` 与 `~/.qoder-cn/projects` | Tokens、缓存率、回合数、TTFT、tok/s |
  | **Kimi Code** | `KMI` | `~/.kimi-code/sessions/**/state.json` + `wire.jsonl` | Tokens、缓存率、回合数、tok/s |
  | **Muse** | `MUS` | `~/.local/share/muse/sessions/**/session.jsonl` | Tokens、缓存率、回合数、tok/s |
  | **Devin CLI** | `DVN` | `$DEVIN_HOME/{transcripts,agent_logs}/*.json` | Tokens、缓存率、回合数、tok/s |
  | **Jcode** | `JCD` | `~/.jcode/sessions/session_*.json` | Tokens、缓存率、回合数、tok/s |
  | **Factory Droid** | `DRD` | `~/.factory/{sessions,projects}/**/*.jsonl` + `.settings.json` | 会话总 Token、缓存率、回合数 |
  | **Qwen Code** | `QWN` | `~/.qwen/{tmp,projects}/**/chats/*.{json,jsonl}` | Tokens、缓存率、思考占比、回合数、tok/s |
  | **Hermes Agent** | `HRM` | `~/.hermes/state.db`（支持 `HERMES_HOME`、profiles 与历史 `sessions/`） | Tokens、缓存率、回合数、TTFT、tok/s |
  - 其余 Orca 支持但**不会向本地写入 Token 用量日志**的 CLI（如 Cursor、CodeBuddy、Cline、Grok、Kiro、Rovo Dev、Continue、Aider、Goose、Amp、Trae 等）均会被准确识别并诚实展示「无本地日志」状态，绝不伪造数据或串台显示其他 Agent。
- **完整中英双语（i18n）支持**：自动跟随 Orca 界面语言或系统语言（`auto`），也可在面板/浮窗顶部或插件设置中一键切换 `自动 / 中文 / EN`，底部状态栏、Tooltip、侧边栏面板与独立悬浮窗实时同步生效。
- **浅色 / 深色 / 自动主题自适应**：侧边栏面板与独立浮窗均自动跟随 Orca 浅色/深色主题与 `--orca-*` 变量，也可在面板/浮窗顶部或插件设置中手动切换 `自动 / 浅色 / 深色` 并实时同步。
- **详情侧边栏与可选底栏上方浮窗**：点击底部状态栏可一键展开/收起右侧面板（默认跨平台标准模式）；也可在设置或面板顶部开启「底栏浮窗」开关（`clickOpenMode: popover`）或执行命令 `turn-metrics.togglePopover`，点击底栏后直接在状态栏正上方弹出独立置顶宽屏浮窗（支持失焦自动关闭 `popoverAutoClose`、Esc 关闭、临时固定、自定义默认视图 `defaultPanelTab`，以及浅色/深色/自动主题同步）。
- **365 天用量历史、按 Agent 快捷筛选、离线自定义单价与可选维度 CSV 导出**：一键切换「用量历史」视图，支持 `近 365 天 / 90天 / 30天 / 7天` 与按 CLI Agent 筛选（用量历史与近期会话均仅展示实际有记录的 Agent 胶囊，绝不堆叠 20 个空按钮），联动刷新核心 KPI、365 天热力图与每日模型占比条、**按项目聚合统计**（自动合并同一项目的多个 worktree 与多 Agent 消耗）、模型/Agent 分布以及 5 维度 CSV 导出。所有回合均在 30 轮实时列表截断*之前*按真实调用日期与真实模型分桶汇总，缺少时间戳或仅含会话级汇总的残差会单独披露，绝不污染 7 天/30 天窗口；支持一键切换 **API 估值 / 仅看 Token**（通过 `storage:own` 在侧边栏、浮窗与实时缓存卡片间同步，适合订阅/额度用户）、透明展示各模型采用的 **原始官方 API 刊例单价** 与 **单价覆盖率**（无官方单价模型显示 `— 无官方 API 单价`，绝不误报 `$0.00`），并支持通过 `customModelRates` 可选离线自定义新模型或私有别名单价（零联网，界面与 CSV 明确标注「自定义单价」）；通过 **导出 CSV** 菜单自由选择导出 **全部汇总 / 概览汇总 / 每日明细 / 项目分布 / 模型分布** 的 100% 同口径 UTF-8 BOM 安全表格（侧边栏走 Orca `files.saveAs`，浮窗自动降级浏览器下载）。
- **面板内可视化自定义模型单价编辑器 + 思考强度匹配 + 内置 Gemini Helium 官方单价**：在「用量历史 → 模型」标题栏点击 **自定义单价**（或在「当前会话」无官方单价模型旁点击 **去配置** 快捷入口）即可可视化配置离线每百万 Token 单价，无需手写 JSON；自动列出未计价模型一键快速填充，支持 **思考强度** 档位（默认「全部档位」自动匹配 `-minimal/-low/-medium/-high/-xhigh/-max`，单独档位优先覆盖）、实时校验预览与一键编辑/删除，直写 `customModelRates` 零联网立即生效。同步内置官方 **Gemini Helium** 刊例价（`$1.50 / $0.075 / $7.50` / 1M）并支持 `google.` 前缀规范化。
- **会话与每回合实时计时 + 三处同步丝滑读秒**：统一单调时钟驱动「当前会话」右上角 **本轮耗时**（`本轮 00:30`）、「回合明细」当前行耗时（`30s`）、**会话累计运行时间**（`累计 1h 02m 15s`，在 30 轮明细截断*之前*跨全部已完成回合合并重叠区间汇总并剔除空闲间隔）、顶部状态栏预览以及 Orca 原生底部状态栏（运行中采用零磁盘 I/O 的 1 秒轻量计时器平滑刷秒，空闲立即停止，全程等宽数字防抖动且所有位置严格对齐至同一秒）。支持在「状态栏与口径」中一键开关 **`时长`**（`duration`）胶囊（自动随 `会话累计` / `最近回合` / `当前上下文` 口径切换，严守 64 字符底栏上限；即便关闭胶囊，悬停 Tooltip 依然保留完整运行时间明细）。
- **状态栏档位、自由组合显示项、三种口径与 Agent 前缀**：支持在面板或设置中一键切换 **极简**（`126.8 tok/s`）、**日常**（`12.3k • 92% │ TTFT 1.2s │ 126.8 tok/s`）、**完整**（默认）与 **自定义**（`statusBarPreset` + `statusBarSections`），并可在面板中自由勾选任意组合的 7 个状态栏指标（`Tokens` / `缓存` / `推理占比` / `回合` / `TTFT` / `速率` / `时长`）；支持 **会话累计 / 最近回合 / 当前上下文** 口径与 Agent 前缀（`[DSH]`/`[AGY]`/`[CC]`/`[CDX]`/`[OC]`/`[ZCD]`/`[CPL]`/`[GEM]`/`[pi]`/`[HRM]` 等），即使极简模式下悬停 Tooltip 依然保留完整明细（含会话累计与本轮/最近回合运行时间）。
- **推理 Token 占比与更精准的 TTFT / 速率统计**：当 Agent 日志记录了思考（Reasoning/Thinking）Token 时，在底部状态栏（`推理 xx%`，自定义模式显式开启且无数据时显示 `推理 --`）、「当前会话」摘要、回合明细与 Tooltip 中展示真实数量及占输出比例（当会话未单独上报思考 Token 时，摘要区诚实提示「该会话未单独上报思考 Token」，不编造估算值）；区分 Codex 首次内部活动与首个可见文本响应以提升 TTFT 准确度，并过滤极短回合因日志时间粒度导致的 `tok/s` 异常尖峰。
- **极速冷启动、超低轮询开销、非阻塞历史扫描与瞬时退出（`v1.13.0`）**：Antigravity 改为定向两级路径探测（跳过数千个深层步骤与临时子目录）；复用插件自有存储 `storage:own`（零新增权限）持久化版本化会话摘要缓存（聚焦/固定历史旧会话时自动按需补全完整 30 轮明细）；支持聚焦工作区两阶段冷启动与并行宿主 RPC、512 容量 LRU 与有界热状态池、Codex O(1) 行头预过滤与边界指纹增量读取、OpenCode/ZCode 按会话增量 SQLite 缓存、365 天历史协作式让出事件循环、无残留瞬时退出、面板并行初始化、隐藏页签渲染节流以及 Worker 广播去重。
- **增量 JSONL 读取与 LRU 缓存**：对持续追加写入的 JSONL 会话日志（Codex、Claude Code、pi、Hermes）按字节偏移量增量读取，安全处理半行写入与截断回退，并在全部适配器中采用有界 LRU 缓存。
- **相邻回合上下文净增减与日志实报窗口进度条**：在「回合明细」中按时间顺序简洁标注本轮相对上一轮的上下文净变化（`+10k` 浅色增长、`+30k` 醒目预警暴涨、`-10k` 压缩回落如 `/compact`）；当日志明确上报模型上下文上限（如 Codex `model_context_window`）时，自动展示简洁占用条（`已用 / 上限 (%)`），绝不靠模型名猜测。
- **当前会话区块一键折叠**：点击「状态栏与口径」「缓存保鲜预警」「回合明细」「全部 Agent 近期会话」标题栏即可折叠/展开（缓存卡片可折叠为单行状态条），折叠状态通过插件自有存储持久保存并在重启、侧边栏与浮窗间实时同步。
- **分级缓存保鲜预警与久未活跃静默态（可选开关 + 面板内自定义阈值）**：回到旧会话时，在发送下一条消息前直观展示缓存状态：**缓存有效**（绿色）、**缓存快过期了**（琥珀色）、**缓存可能已过期**（刚过期 6 小时内，底部状态栏与卡片保持醒目 `⚠缓存已过` 预警）、以及 **缓存已失效静默态**（过期超 6 小时，自动隐藏底部刺眼红字预警并将卡片切换为柔和中性灰，同时保留续聊重算 Token/费用与 `/compact` 建议，查阅历史对话不再被打扰）。内置 1 秒平滑倒计时（默认按模型/厂家自动窗口：DeepSeek `60m`、Google Gemini `10m`、Claude / OpenAI / Qwen / GLM / Kimi / Grok / 豆包 / MiniMax / Mistral / Nova / Llama `5m`，未知模型按 Agent 兜底）、续聊预计重算 Token 数及命中 vs 重算估算费用对比，以及「回合明细」中克制的 **疑似未命中** 标记（自动排除 `/compact` 缩容、会话内切换模型与多工具调用误报）。支持点击卡片右上角 `⚙` 直接在面板内修改提醒阈值与保鲜窗口，或通过 `缓存预警: 开/关` / `enableCacheExpiryWarning` 一键开关。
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
| `statusBarPreset` | `full`（默认）、`standard`、`minimal`、`custom` | 状态栏显示档位（`minimal` 仅速率或用量、`standard` 日常档位、`full` 完整字段含运行时长、`custom` 按 `statusBarSections` 自由组合；悬停 Tooltip 始终展示完整明细） |
| `statusBarSections` | `tokens,cache,reasoning,turns,ttft,speed,duration`（默认） | `statusBarPreset` 为 `custom` 时展示的状态栏指标（逗号分隔，也可在面板内点击胶囊自由勾选） |
| `showAgentPrefix` | `false`（默认）、`true` | 是否在状态栏指标前显示 Agent 简短标签 |
| `popoverAutoClose` | `true`（默认）、`false` | 独立悬浮窗失去焦点时是否自动关闭 |
| `pollIntervalSec` | `3`（范围 `2`–`60`） | 后台定时扫描活跃会话的间隔（秒） |
| `enableCacheExpiryWarning` | `true`（默认）、`false` | 是否开启缓存过期预警卡片、状态栏过期提示与回合缓存失效标记（也可在当前会话内一键切换 `缓存预警: 开/关`） |
| `cacheTtlMinutes` | `0`（默认自动）、`1`–`1440` | 提示词缓存保鲜窗口（分钟；`0` = 按模型/厂家自动：DeepSeek `60m`、Gemini `10m`、Claude/OpenAI/Qwen/GLM/Kimi/Grok/豆包/MiniMax/Mistral/Nova/Llama `5m`，未知模型按 Agent 兜底；可在卡片右上角 `⚙` 直接修改） |
| `compactRecommendK` | `120`（默认 `120k`，`0`–`2000`） | 缓存快过期/已过期时建议执行 `/compact` 的提醒阈值（单位 `k`，`0` 关闭建议条；可在卡片右上角 `⚙` 直接修改） |
| `customModelRates` | `""`（默认仅内置官方价） | 可选离线自定义模型每百万 Token 单价（美元，零联网）。支持 JSON（`{"gpt-6.5":{"input":2.5,"cacheRead":0.25,"output":15}}`）或分号/换行简写（`my-model=2.5,0.25,15` 或 `my-model=2.5,0.25,3.125,15`） |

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
