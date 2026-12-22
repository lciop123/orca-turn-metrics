# Turn Metrics (`turn-metrics`)

English | [简体中文](./README.zh-CN.md)

![Turn Metrics plugin preview](./assets/cover.png)

An [Orca](https://onorca.dev) plugin that displays live per-session **token usage, prompt cache hit rate, turn count, TTFT (Time To First Token), and output generation speed (`tok/s`)** directly in Orca's status bar — click to toggle the companion right sidebar panel or an optional **floating popover above the status bar**, complete with **English & Chinese (EN/中文) i18n**, **Light / Dark / Auto themes**, a **365-day activity heatmap**, **Project-level token aggregation**, and **model & agent analytics**.

```text
📊 105.7k tokens • 63% cache │ 4 turns │ TTFT 4.7s │ 187.3 tok/s
```

## Features

- **Strict per-session & per-agent isolation across all 47 Orca CLIs**: Automatically tracks the exact active session and focused agent as you switch workspaces, terminals, or parallel sessions sharing the same repository — zero cross-session or cross-agent hijacking (never falls back to Antigravity or another CLI when switching to DeepSeek Harness or a CLI without local token logs), filters out Orca's internal single-turn background helper prompts (branch-naming, chat-titling, voice-cleanup), and looks up focused or pinned sessions beyond the top-24 recent list directly across all 20 local-metrics adapters.
- **Clean, denoised session titles**: Automatically strips raw Orca/agent wrapper prefixes (`<USER_REQUEST>`, `[Orca: ...]`, `[Your SOUL.md ...]`, `[Image #1]`), metadata blocks, and pure-symbol delimiter noise (`>>>`, `<<<`, `---`), falling back cleanly to the next real human prompt or workspace name.
- **20 Coding Agents with Local Token-Log Adapters (+ Honest Handling for All Other Orca CLIs)**:
  | Agent | Tag | Local Data Source (Read-Only) | Metrics |
  | :--- | :--- | :--- | :--- |
  | **DeepSeek Harness (`dsh`)** | `DSH` | `~/.dsh/sessions/**/{session.v*.jsonl.zstd,*.jsonl}` | Tokens, Cache %, Context Window, Turns, TTFT, tok/s |
  | **Antigravity** | `AGY` | `~/.gemini/antigravity-cli/brain`, Orca `agy-sessions` & `conversations/*.db` | Tokens, Cache %, Turns, TTFT, tok/s |
  | **Claude Code** (+ Agent Teams) | `CC` | `~/.claude/projects/**/*.jsonl` | Tokens, Cache %, Turns, TTFT, tok/s |
  | **Codex** | `CDX` | `~/.codex/sessions` & Orca `codex-runtime-home` | Tokens, Cache %, Context Window, Turns, TTFT, tok/s |
  | **OpenCode** (+ OpenCode 2) | `OC` | `~/.local/share/opencode/opencode*.db` | Tokens, Cache %, Context Window, Turns, TTFT, live tok/s |
  | **ZCode** | `ZCD` | `~/.zcode/cli/db/db.sqlite` | Tokens, Cache %, Reasoning %, Turns, TTFT, tok/s |
  | **GitHub Copilot CLI** | `CPL` | `~/.copilot/session-state/*/{events.jsonl,workspace.yaml}` | Tokens, Cache %, Reasoning %, Turns (incl. live checkpoints & Gemini models) |
  | **Gemini CLI** | `GEM` | `~/.gemini/tmp/*/chats/*.{json,jsonl}` | Tokens, Cache %, Reasoning %, Turns, tok/s |
  | **pi** | `pi` | `~/.pi/agent/sessions/**/*.jsonl` | Tokens, Cache %, Reasoning %, Turns, TTFT, tok/s |
  | **OMP** | `OMP` | `~/.omp/agent/sessions/**/*.jsonl` | Tokens, Cache %, Reasoning %, Turns, TTFT, tok/s |
  | **Prime Agent** | `PRM` | `~/.prime/agent/sessions/**/*.jsonl` | Tokens, Cache %, Reasoning %, Turns, TTFT, tok/s |
  | **OpenClaw** | `OCW` | `~/.openclaw/agents/*/sessions/*.jsonl` | Tokens, Cache %, Reasoning %, Turns, TTFT, tok/s |
  | **Qoder CLI** (+ Qoder CN) | `QDR` | `~/.qoder/projects/**/*.jsonl` & `~/.qoder-cn/projects` | Tokens, Cache %, Turns, TTFT, tok/s |
  | **Kimi Code** | `KMI` | `~/.kimi-code/sessions/**/state.json` + `wire.jsonl` | Tokens, Cache %, Turns, tok/s |
  | **Muse** | `MUS` | `~/.local/share/muse/sessions/**/session.jsonl` | Tokens, Cache %, Turns, tok/s |
  | **Devin CLI** | `DVN` | `$DEVIN_HOME/{transcripts,agent_logs}/*.json` | Tokens, Cache %, Turns, tok/s |
  | **Jcode** | `JCD` | `~/.jcode/sessions/session_*.json` | Tokens, Cache %, Turns, tok/s |
  | **Factory Droid** | `DRD` | `~/.factory/{sessions,projects}/**/*.jsonl` + `.settings.json` | Session Totals, Cache %, Turns |
  | **Qwen Code** | `QWN` | `~/.qwen/{tmp,projects}/**/chats/*.{json,jsonl}` | Tokens, Cache %, Reasoning %, Turns, tok/s |
  | **Hermes Agent** | `HRM` | `~/.hermes/state.db` (`HERMES_HOME`, profiles & legacy `sessions/`) | Tokens, Cache %, Turns, TTFT, tok/s |
  - Other Orca-supported CLIs that do **not** persist local token usage logs (such as Cursor, CodeBuddy, Cline, Grok, Kiro, Rovo Dev, Continue, Aider, Goose, Amp, Trae, etc.) are recognized cleanly and show an honest `No Local Logs` state rather than fabricating numbers or hijacking the display with another agent.
- **Full English & Chinese (i18n) support**: Automatically detects Orca's UI locale (`auto` mode) or switches instantly between **Auto / EN / 中文** via the header language switcher or plugin settings (`language`), synchronizing the status bar, tooltips, sidebar panel, and floating popover in real time.
- **Light / Dark / Auto themes**: Automatically follows Orca's theme and `--orca-*` tokens in both the sidebar and floating popover, with a quick header toggle (`Auto / Light / Dark`) synced with `panelTheme` settings.
- **Sidebar panel & optional floating popover**: Click the status bar item to toggle Orca's official right sidebar panel (default, cross-platform), or enable **Popover mode** (`clickOpenMode: popover`) / run `Turn Metrics: Toggle Floating Popover` to open a compact always-on-top popover right above the status bar (supports blur-to-close `popoverAutoClose`, `Esc`, temporary pin, and customizable `defaultPanelTab`).
- **365-day Usage History, Per-Agent Filtering, Project Aggregation, Offline Rate Overrides & Selectable CSV Export**: Filter across `365d / 90d / 30d / 7d` and by active CLI agent (compact pills shown only for agents with sessions in Usage History and Recent Sessions — never 20 empty buttons) to inspect sessions, turns, total & output tokens, active days, current/longest streaks, cache savings, a GitHub-style 365-day heatmap with daily per-model share bar, **Project-level aggregation** (merging multiple worktrees and agents per project), and per-model / per-agent breakdowns. Every turn is aggregated by its real local call date and real model *before* the 30-turn live display cap, while unattributable dateless or session-only residuals are tracked separately so narrow windows are never inflated. Toggle **Est. API Value** vs **Tokens Only** (persisted via `storage:own` across sidebar, popover, and live cache freshness estimates), inspect transparent **official vendor API list rates** and **pricing coverage** (models without published official API rates show `— No official API rate` rather than `$0.00`), optionally override or price custom/new models offline via `customModelRates` (clearly labeled `Custom rate` with zero network requests), and use **Export CSV** to choose **All Sections**, **Overview**, **Daily Breakdown**, **Projects**, or **Models** (reflecting the active agent filter, time range, cost mode, and unit rates) as a 100% reconciled UTF-8 BOM Excel/Sheets-safe CSV (via Orca `files.saveAs` in the sidebar and Blob download in the floating popover).
- **In-panel visual Custom Model Rates editor + thinking-effort matching + built-in Gemini Helium pricing**: Open **Custom Rates** right inside **Usage History → Models** (or click the inline **Set rate** shortcut in **Live Session** whenever an active model shows `— No official API rate`) to configure offline USD/1M token rates visually with zero JSON editing — includes one-click quick-fill pills for detected unpriced models, **Thinking Effort** matching (`All efforts` automatically covers `-minimal`, `-low`, `-medium`, `-high`, `-xhigh`, `-max`, with specific-tier overrides taking precedence), live validation & preview, and one-click edit/delete synced directly to `customModelRates` (zero network requests). Also adds built-in official **Gemini Helium** API pricing (`$1.50 / $0.075 / $7.50` per 1M) alongside `google.` dot-prefix normalization.
- **Session & per-turn runtime timer + smooth 1-second live ticking**: Unified monotonic live stopwatch shared across **This turn** (`00:30`), the active row in **Turn Breakdown** (`30s`), cumulative **session active runtime** (`Active 1h 02m 15s`, aggregated across all completed turns *before* the 30-turn display cap with overlapping intervals merged and idle gaps strictly excluded), the hero bar, and Orca's native bottom status bar (via a zero-I/O 1-second live ticker while running, auto-stopped when idle, with tabular numerals and phase-aligned updates). Toggle **`Runtime`** (`duration`) ON/OFF anytime in **Status Bar & Scope** (respects `Session` / `Last Turn` / `Context` scope within Orca's 64-char status bar budget, and is always included in the status bar hover tooltip even when hidden).
- **Flexible status bar presets, custom sections, token scopes & agent prefix**: Switch between **Minimal** (`126.8 tok/s`), **Standard** (`12.3k • 92% │ TTFT 1.2s │ 126.8 tok/s`), **Full** (default), or **Custom** (`statusBarPreset` + `statusBarSections`) to toggle any combination of the 7 sections (`tokens`, `cache`, `reasoning`, `turns`, `ttft`, `speed`, `duration`) right from the Live Session panel. Choose **Session**, **Last Turn**, or **Context** token scopes, and optionally show an agent prefix (`[DSH]`, `[AGY]`, `[CC]`, `[CDX]`, `[OC]`, `[ZCD]`, `[CPL]`, `[GEM]`, `[pi]`, `[HRM]`, etc.). Tooltips always show the full breakdown (including session active runtime & current/latest turn duration) even in Minimal mode.
- **Reasoning token ratio & accurate speed/TTFT**: Surfaces logged reasoning tokens and their percentage of total output in the status bar (`Reas xx%` when logged, or `Reas --` when explicitly pinned in Custom mode), Live Session summary (showing a muted "Reasoning tokens not logged" hint when the active agent does not report reasoning separately), per-turn breakdown, and status bar tooltip. Separates Codex first-activity latency from first visible assistant text for accurate TTFT and guards against micro-turn `tok/s` outliers on coarse timestamps.
- **Fast startup, low-overhead polling, non-blocking history & instant clean shutdown (`v1.13.0`)**: Direct 2-level Antigravity transcript discovery (skipping thousands of nested step/scratch folders), versioned persistent session summary caching in `storage:own` (zero new permissions, with on-demand full-turn hydration when focusing older sessions), two-stage focused-workspace cold start with parallel host RPCs, 512-entry LRU caches with bounded hot-state pools, Codex O(1)-head pre-filtering and fast boundary-fingerprint incremental reads, per-session SQLite caching for OpenCode/ZCode, cooperative event-loop yielding for 365-day history scans, instant idle popover/worker shutdown, parallel panel init, hidden-pane render gating, and deduplicated worker broadcasts.
- **Incremental JSONL parsing & bounded LRU caching**: Appended JSONL session logs (Codex, Claude Code, pi, Hermes) are read incrementally from the last newline byte offset with safe partial-line and truncation fallback, backed by bounded LRU caches across all adapters.
- **Per-turn net context delta & logged-only context window indicator**: Highlights meaningful adjacent-turn context changes right in Recent Turns (`+10k` subtle growth, `+30k` warning bloat spike, `-10k` cool compact drop such as `/compact`) without extra clutter. When an agent's log explicitly reports a model context window limit (e.g. Codex `model_context_window`), renders a clean inline usage bar (`used / limit (%)`) — never guessed from model names.
- **Lightweight collapsible Live Session sections**: Click any header bar in Live Session (Status Bar & Scope, Cache Freshness, Turn Breakdown, Recent Sessions) to collapse or expand it cleanly; collapsed state is persisted via `storage:own` and synced across restarts, sidebar, and floating popover.
- **Cache freshness & tiered cold-start recompute warning (optional toggle + in-panel tuning)**: When returning to an idle conversation, see before sending your next message whether the prompt cache is **Warm**, **Expiring**, **Likely Expired** (recently expired within 6 hours — shows compact `⚠Cold` alert on status bar & red card), or **Calm Dormant** (idle >= 6 hours past expiry — suppresses the noisy red status bar alarm and shifts the card to a calm neutral style while still showing recompute tokens/cost & `/compact` hint if resumed). Includes a live 1-second countdown (auto model/provider window: `60m` for DeepSeek, `10m` for Google Gemini, `5m` for Claude / OpenAI / Qwen / GLM / Kimi / Grok / Doubao / MiniMax / Mistral / Nova / Llama, with agent fallback), estimated recompute tokens & Hit vs. Expired API cost comparison, an objective threshold-based `/compact` or new-chat recommendation (default `120k` tokens), and honest post-hoc **Likely miss** badges on affected recent turns (filtering out `/compact` drops, mid-session model switches, and multi-call tool turns). Customize threshold & cache window inline via the `⚙` button on the card or toggle on/off anytime with `Cache Alert: On/Off` / `enableCacheExpiryWarning`.
- **Smooth streaming UI & animated metrics**: Keyed incremental DOM patching (preserving scroll position, hover states, and focus across live updates), `requestAnimationFrame` tabular-numeral tweening, instant skeleton shimmers, live streaming pulse/shimmer cues while turns run, custom thin theme-aware scrollbars with wheel/drag-to-scroll heatmap navigation, and full `prefers-reduced-motion` accessibility support.
- **Zero dependencies & 100% local read-only**: Built strictly on Node.js built-in modules (including `node:sqlite`). Never mutates session databases, makes zero external network requests, and uploads no data.

## Installation

### From Orca Community Plugins
1. Open Orca **Settings → Plugins** (`Ctrl + ,` / `Cmd + ,`)
2. Search for **`Turn Metrics`** (`lciop123.turn-metrics`) and click **Install**

### Or via Orca CLI
```bash
orca plugin install https://github.com/lciop123/orca-turn-metrics.git
```

## Key Settings

| Setting | Options / Default | Description |
| :--- | :--- | :--- |
| `language` | `auto` (default), `en`, `zh` | UI & status bar language (`auto` follows Orca / OS locale) |
| `panelTheme` | `auto` (default), `light`, `dark` | Color theme for sidebar panel and floating popover |
| `clickOpenMode` | `sidebar` (default), `popover` | What opens when clicking the status bar metrics item |
| `defaultPanelTab` | `history` (default), `live` | Default view when opening the panel or popover |
| `tokenScope` | `session` (default), `turn`, `context` | Token & cache percentage scope shown in the status bar |
| `statusBarPreset` | `full` (default), `standard`, `minimal`, `custom` | Status bar display density (`minimal` = speed/tokens only, `standard` = omits turns, reasoning & runtime, `full` = all fields including runtime, `custom` = uses `statusBarSections`; rich tooltip always shown) |
| `statusBarSections` | `tokens,cache,reasoning,turns,ttft,speed,duration` (default) | Comma-separated sections shown when `statusBarPreset` is `custom` (also toggleable via pills in Live Session) |
| `showAgentPrefix` | `false` (default), `true` | Prefix status bar metrics with short agent tags |
| `popoverAutoClose` | `true` (default), `false` | Automatically close floating popover on focus blur |
| `pollIntervalSec` | `3` (min `2`, max `60`) | Background session polling interval in seconds |
| `enableCacheExpiryWarning` | `true` (default), `false` | Master toggle for cache freshness card, status bar cold alert & turn cache-miss badges (also toggleable via `Cache Alert` pill in Live Session) |
| `cacheTtlMinutes` | `0` (default = Auto), `1`–`1440` | Prompt cache window in minutes (`0` = Auto by model/provider: DeepSeek `60m`, Gemini `10m`, Claude/OpenAI/Qwen/GLM/Kimi/Grok/Doubao/MiniMax/Mistral/Nova/Llama `5m`, with agent fallback; `1`–`1440` = custom; editable inline via `⚙`) |
| `compactRecommendK` | `120` (default = `120k`, `0`–`2000`) | Alert threshold in `k` tokens to suggest `/compact` or a new chat when expiring/expired (`0` disables banner; editable inline via `⚙`) |
| `customModelRates` | `""` (default = built-in only) | Optional offline per-1M USD rate overrides (zero network). Supports JSON (`{"gpt-6.5":{"input":2.5,"cacheRead":0.25,"output":15}}`) or shorthand lines/semicolons (`my-model=2.5,0.25,15` or `my-model=2.5,0.25,3.125,15`) |

## Development & Testing

```bash
npm test
node --check panel/i18n.js
node --check panel/app.js
orca plugin validate .
orca plugin check .
```

## License

[MIT](./LICENSE)
