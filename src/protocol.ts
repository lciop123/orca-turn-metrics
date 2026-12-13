export type AgentSource =
  | 'antigravity'
  | 'claude'
  | 'codex'
  | 'opencode'
  | 'gemini'
  | 'pi'
  | 'hermes'

export type TokenScope = 'session' | 'turn' | 'context'

export type StatusBarPreset = 'minimal' | 'standard' | 'full'

export function normalizeStatusBarPreset(v: unknown): StatusBarPreset {
  if (v === 'minimal' || v === 'standard' || v === 'full') return v
  return 'full'
}

export type PanelTheme = 'auto' | 'light' | 'dark'

export type LanguagePreference = 'auto' | 'zh' | 'en'

export type ResolvedLanguage = 'zh' | 'en'

export type HistoryRange = 'all' | '90d' | '30d' | '7d'

export type ClickOpenMode = 'sidebar' | 'popover'

export type PanelTab = 'history' | 'live'

export type FollowMode =
  | 'pinned'
  | 'focused-session'
  | 'workspace-active'
  | 'workspace-recent'
  | 'empty-chat'
  | 'workspace-empty'
  | 'global-fallback'

export const ALL_SOURCES: AgentSource[] = [
  'antigravity',
  'claude',
  'codex',
  'opencode',
  'gemini',
  'pi',
  'hermes'
]

export const SOURCE_LABELS: Record<AgentSource, { name: string; tag: string; color: string }> = {
  antigravity: { name: 'Antigravity', tag: 'AGY', color: '#38bdf8' },
  claude: { name: 'Claude Code', tag: 'CC', color: '#ff8b6b' },
  codex: { name: 'Codex', tag: 'CDX', color: '#34d399' },
  opencode: { name: 'OpenCode', tag: 'OC', color: '#60a5fa' },
  gemini: { name: 'Gemini CLI', tag: 'GEM', color: '#c084fc' },
  pi: { name: 'pi', tag: 'pi', color: '#fbbf24' },
  hermes: { name: 'Hermes', tag: 'HRM', color: '#f472b6' }
}

export type CacheFreshnessStatus = 'disabled' | 'running' | 'warm' | 'expiring' | 'cold'

export interface CacheHealthInfo {
  enabled: boolean
  status: CacheFreshnessStatus
  coldResendTokens: number
  lastActivityAt: number
  idleMs: number
  ttlMs: number
  remainingMs: number
  /** Configured setting value (0 = Auto by agent, 1..1440 = explicit custom minutes). */
  cacheTtlMinutes: number
  /** Effective TTL minutes actually applied (auto-resolved by provider/model or custom). */
  effectiveTtlMinutes: number
  /** True when using automatic provider/model cache window (cacheTtlMinutes === 0). */
  isAutoTtl: boolean
  /** Detected provider/model family label used for auto TTL (undefined when custom fixed TTL is set). */
  ttlProvider?: string
  compactRecommendK: number
  coldCostUsd: number | null
  warmCostUsd: number | null
  extraCostUsd: number | null
  suggestCompact: boolean
  model?: string
}

export interface TurnMetric {
  turnIndex: number
  startedAt: number
  endedAt: number
  model?: string
  input: number
  cached: number
  cacheWrite: number
  output: number
  reasoning: number
  /** First-token latency (ms) from user/request start to first response token. */
  ttftMs: number | null
  /** Effective generation duration (ms) used for tok/s calculation. */
  genMs: number | null
  /** Total step/turn wall duration (ms). */
  durMs: number | null
  tps: number | null
  live: boolean
  /** First model call prompt tokens of this turn (used for accurate cache-miss detection). */
  entryInput?: number
  entryCached?: number
  entryCacheWrite?: number
  /** Final model call context footprint at the end of this turn. */
  endContextTokens?: number
  /** Estimated tokens recomputed uncached due to prompt cache expiry (>= 2000). */
  cacheExpiredTokens?: number
}

export interface ContextSnapshot {
  input: number
  cached: number
  cacheWrite: number
  output: number
  reasoning: number
  totalTokens: number
  cachePct: number
}

export interface SessionMetrics {
  key: string
  source: AgentSource
  sessionId: string
  title: string
  cwd?: string
  branch?: string
  model?: string
  updatedAt: number
  running: boolean
  turnCount: number
  /** Cumulative totals across all turns in this session. */
  totals: ContextSnapshot
  /** Latest turn aggregated totals (all model calls within the last user turn). */
  latestTurn: TurnMetric | null
  /** Latest single model call context footprint. */
  latestContext: ContextSnapshot | null
  /** Session-wide average speed across timed turns. */
  avgTps: number | null
  avgTtftMs: number | null
  /** Recent turns (newest first, up to 30). */
  turns: TurnMetric[]
  /** Whether this session belongs to the currently focused workspace. */
  inFocusedWorkspace?: boolean
}

export interface PluginConfig {
  clickOpenMode: ClickOpenMode
  defaultPanelTab: PanelTab
  popoverAutoClose: boolean
  tokenScope: TokenScope
  statusBarPreset: StatusBarPreset
  panelTheme: PanelTheme
  language: LanguagePreference
  showAgentPrefix: boolean
  pollIntervalSec: number
  enableCacheExpiryWarning: boolean
  cacheTtlMinutes: number
  compactRecommendK: number
  opencodeDbPath: string
  piSessionsPath: string
  hermesStatePath: string
  enabledSources: Record<AgentSource, boolean>
}

export interface MetricsStatePayload {
  updatedAt: number
  /** Monotonic state revision assigned by worker so out-of-order replies/broadcasts never overwrite newer UI state. */
  stateSeq?: number
  focusedWorkspace: {
    id?: string
    name?: string
    path?: string
    branch?: string
  } | null
  config: PluginConfig
  resolvedLanguage: ResolvedLanguage
  selectedKey: string | null
  pinnedKey: string | null
  followMode: FollowMode
  active: SessionMetrics | null
  cacheHealth: CacheHealthInfo
  sessions: SessionMetrics[]
  statusBarText: string
  statusBarTone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
}

export interface DailyHeatmapCell {
  date: string
  totalTokens: number
  cachedTokens: number
  sessions: number
  turns: number
  level: 0 | 1 | 2 | 3 | 4
}

export interface ModelUsageSummary {
  model: string
  sources: AgentSource[]
  sessionCount: number
  turnCount: number
  input: number
  cached: number
  cacheWrite: number
  output: number
  reasoning: number
  totalTokens: number
  cachePct: number
  avgTtftMs: number | null
  avgTps: number | null
  estimatedCostUsd: number | null
  sharePct: number
}

export interface AgentUsageSummary {
  source: AgentSource
  sessionCount: number
  turnCount: number
  totalTokens: number
  cachedTokens: number
  cachePct: number
  sharePct: number
}

export interface ProjectUsageSummary {
  projectKey: string
  projectName: string
  projectPath?: string
  sources: AgentSource[]
  models: string[]
  sessionCount: number
  turnCount: number
  input: number
  cached: number
  cacheWrite: number
  output: number
  reasoning: number
  totalTokens: number
  cachePct: number
  avgTtftMs: number | null
  avgTps: number | null
  estimatedCostUsd: number | null
  sharePct: number
}

export interface UsageHistoryPayload {
  generatedAt: number
  range: HistoryRange
  sessionCount: number
  turnCount: number
  totalTokens: number
  inputTokens: number
  cachedTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningTokens: number
  cachePct: number
  cacheSavedTokens: number
  activeDays: number
  currentStreakDays: number
  longestStreakDays: number
  estimatedCostUsd: number | null
  heatmapDays: DailyHeatmapCell[]
  models: ModelUsageSummary[]
  agents: AgentUsageSummary[]
  projects: ProjectUsageSummary[]
}

export function calcCachePct(input: number, cached: number, cacheWrite = 0): number {
  const denom = Math.max(0, input) + Math.max(0, cached) + Math.max(0, cacheWrite)
  if (denom <= 0) return 0
  return Math.min(100, Math.max(0, Math.round((Math.max(0, cached) / denom) * 100)))
}

/**
 * Returns logged reasoning tokens as a percentage of total output tokens (0-100).
 * All adapters normalize `output` to include `reasoning` (never double-counted),
 * and the denominator clamps to `max(output, reasoning)` so percentages never exceed 100%.
 */
export function calcReasoningPct(output: number, reasoning: number): number {
  const r = Math.max(0, Number.isFinite(reasoning) ? reasoning : 0)
  if (r <= 0) return 0
  const o = Math.max(r, Number.isFinite(output) ? output : 0)
  if (o <= 0) return 0
  return Math.min(100, Math.max(0, Math.round((r / o) * 100)))
}

export const STATUS_BAR_TEXT_MAX_LEN = 64
export const STATUS_BAR_TOOLTIP_MAX_LEN = 256

export function fmtTokens(n: number): string {
  const v = Math.max(0, Number.isFinite(n) ? n : 0)
  if (v >= 1_000_000_000) return `${(v / 1_000_000_000).toFixed(2)}B`
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(v >= 10_000_000 ? 1 : 2)}M`
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`
  return String(Math.round(v))
}

export function fmtTtft(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return 'TTFT --'
  if (ms < 1000) return `TTFT ${Math.round(ms)}ms`
  return `TTFT ${(ms / 1000).toFixed(1)}s`
}

export function fmtTps(tps: number | null | undefined, live = false): string {
  if (tps == null || !Number.isFinite(tps) || tps <= 0) return '-- tok/s'
  return `${live ? '~' : ''}${tps.toFixed(1)} tok/s`
}

export function pickScopeNumbers(
  session: SessionMetrics,
  scope: TokenScope
): { tokens: number; cachePct: number } {
  if (scope === 'context' && session.latestContext) {
    return {
      tokens: session.latestContext.totalTokens,
      cachePct: session.latestContext.cachePct
    }
  }
  if (scope === 'turn' && session.latestTurn) {
    const t = session.latestTurn
    return {
      tokens: t.input + t.cached + t.cacheWrite + t.output,
      cachePct: calcCachePct(t.input, t.cached, t.cacheWrite)
    }
  }
  return {
    tokens: session.totals.totalTokens,
    cachePct: session.totals.cachePct
  }
}

export function clampStatusBarText(raw: string, maxLen = STATUS_BAR_TEXT_MAX_LEN): string {
  const singleLine = raw.replace(/[\r\n]+/g, ' ').trim()
  if (singleLine.length <= maxLen) return singleLine
  if (maxLen <= 1) return singleLine.slice(0, Math.max(0, maxLen))
  return `${singleLine.slice(0, maxLen - 1).trimEnd()}…`
}

export function formatStatusBarText(
  session: SessionMetrics | null,
  scope: TokenScope,
  showAgentPrefix: boolean,
  lang: ResolvedLanguage = 'zh',
  cacheHealth?: CacheHealthInfo | null,
  preset: StatusBarPreset = 'full'
): string {
  const effectivePreset = normalizeStatusBarPreset(preset)
  if (!session) {
    if (effectivePreset === 'minimal') {
      return '0 tokens'
    }
    if (effectivePreset === 'standard') {
      return lang === 'en'
        ? '0 tokens • 0% cache │ TTFT -- │ -- tok/s'
        : '0 tokens • 0% 缓存 │ TTFT -- │ -- tok/s'
    }
    return lang === 'en'
      ? '0 tokens • 0% cache │ 0 turns │ TTFT -- │ -- tok/s'
      : '0 tokens • 0% 缓存 │ 0 回合 │ TTFT -- │ -- tok/s'
  }
  const { tokens, cachePct } = pickScopeNumbers(session, scope)
  const latest = session.latestTurn
  const tok = fmtTokens(tokens)
  const turns = session.turnCount
  const ttftRaw = latest ? latest.ttftMs : session.avgTtftMs
  const ttftStr = fmtTtft(ttftRaw)
  const ttftShort = ttftStr.replace(/^TTFT /, 'T ')
  const tpsRaw = latest ? latest.tps : session.avgTps
  const hasTps = tpsRaw != null && Number.isFinite(tpsRaw) && tpsRaw > 0
  const tpsStr = fmtTps(tpsRaw, Boolean(latest?.live))
  const tpsShort = tpsStr.replace(/ tok\/s$/, ' t/s')
  const tpsTight = tpsShort.replace(/ t\/s$/, 't/s')
  const prefix = showAgentPrefix ? `[${SOURCE_LABELS[session.source].tag}] ` : ''
  const isCold = cacheHealth?.status === 'cold'

  // Orca enforces a 64-character max length on statusBar.update `text`.
  // Step through progressively tighter formats so neither English nor Chinese
  // (with or without agent prefix or cold alert) is ever rejected by the host.
  let candidates: string[]
  if (effectivePreset === 'minimal') {
    if (isCold) {
      candidates =
        lang === 'en'
          ? hasTps
            ? [`${prefix}⚠Cold │ ${tpsStr}`, `${prefix}⚠Cold │ ${tpsShort}`, `${prefix}⚠Cold│${tpsTight}`]
            : [`${prefix}${tok} tok • ⚠Cold`, `${prefix}${tok}·⚠Cold`]
          : hasTps
            ? [`${prefix}⚠已过期 │ ${tpsStr}`, `${prefix}⚠已过期 │ ${tpsShort}`, `${prefix}⚠已过期│${tpsTight}`]
            : [`${prefix}${tok} tok • ⚠已过期`, `${prefix}${tok}·⚠已过期`]
    } else {
      candidates = hasTps
        ? [`${prefix}${tpsStr}`, `${prefix}${tpsShort}`, `${prefix}${tpsTight}`]
        : [`${prefix}${tok} tokens`, `${prefix}${tok} tok`, `${prefix}${tok}`]
    }
  } else if (effectivePreset === 'standard') {
    candidates = isCold
      ? lang === 'en'
        ? [
            `${prefix}${tok} • ⚠Cold │ ${ttftStr} │ ${tpsStr}`,
            `${prefix}${tok} • ⚠Cold │ ${ttftStr} │ ${tpsShort}`,
            `${prefix}${tok}·⚠Cold │ ${ttftStr} │ ${tpsShort}`,
            `${prefix}${tok}·⚠Cold│${ttftShort}│${tpsTight}`
          ]
        : [
            `${prefix}${tok} • ⚠缓存已过 │ ${ttftStr} │ ${tpsStr}`,
            `${prefix}${tok} • ⚠已过期 │ ${ttftStr} │ ${tpsStr}`,
            `${prefix}${tok} • ⚠已过期 │ ${ttftStr} │ ${tpsShort}`,
            `${prefix}${tok}·⚠已过期│${ttftShort}│${tpsTight}`
          ]
      : [
          `${prefix}${tok} • ${cachePct}% │ ${ttftStr} │ ${tpsStr}`,
          `${prefix}${tok} • ${cachePct}% │ ${ttftStr} │ ${tpsShort}`,
          `${prefix}${tok}·${cachePct}% │ ${ttftStr} │ ${tpsShort}`,
          `${prefix}${tok}·${cachePct}%│${ttftShort}│${tpsTight}`
        ]
  } else {
    candidates = isCold
      ? lang === 'en'
        ? (() => {
            const turnUnit = turns === 1 ? 'turn' : 'turns'
            return [
              `${prefix}${tok} tokens • ⚠Cold │ ${turns} ${turnUnit} │ ${ttftStr} │ ${tpsStr}`,
              `${prefix}${tok} tok • ⚠Cold │ ${turns} ${turnUnit} │ ${ttftStr} │ ${tpsStr}`,
              `${prefix}${tok} tok • ⚠Cold │ ${turns} ${turnUnit} │ ${ttftStr} │ ${tpsShort}`,
              `${prefix}${tok} tok·⚠Cold │ ${turns} ${turnUnit} │ ${ttftStr} │ ${tpsShort}`,
              `${prefix}${tok} tok·⚠Cold │ ${turns}t │ ${ttftStr} │ ${tpsShort}`,
              `${prefix}${tok}·⚠Cold│${turns}t│${ttftShort}│${tpsTight}`
            ]
          })()
        : [
            `${prefix}${tok} tokens • ⚠缓存已过 │ ${turns} 回合 │ ${ttftStr} │ ${tpsStr}`,
            `${prefix}${tok} tok • ⚠缓存已过 │ ${turns} 回合 │ ${ttftStr} │ ${tpsStr}`,
            `${prefix}${tok} tok • ⚠已过期 │ ${turns} 回合 │ ${ttftStr} │ ${tpsShort}`,
            `${prefix}${tok} tok·⚠已过期 │ ${turns}回合 │ ${ttftStr} │ ${tpsShort}`,
            `${prefix}${tok}·⚠已过期│${turns}轮│${ttftShort}│${tpsTight}`
          ]
      : lang === 'en'
        ? (() => {
            const turnUnit = turns === 1 ? 'turn' : 'turns'
            return [
              `${prefix}${tok} tokens • ${cachePct}% cache │ ${turns} ${turnUnit} │ ${ttftStr} │ ${tpsStr}`,
              `${prefix}${tok} tok • ${cachePct}% cache │ ${turns} ${turnUnit} │ ${ttftStr} │ ${tpsStr}`,
              `${prefix}${tok} tok • ${cachePct}% cache │ ${turns} ${turnUnit} │ ${ttftStr} │ ${tpsShort}`,
              `${prefix}${tok} tok·${cachePct}% cache │ ${turns} ${turnUnit} │ ${ttftStr} │ ${tpsShort}`,
              `${prefix}${tok} tok·${cachePct}% cache │ ${turns}t │ ${ttftStr} │ ${tpsShort}`,
              `${prefix}${tok} tok·${cachePct}% │ ${turns}t │ ${ttftStr} │ ${tpsShort}`,
              `${prefix}${tok}·${cachePct}%│${turns}t│${ttftShort}│${tpsTight}`
            ]
          })()
        : [
            `${prefix}${tok} tokens • ${cachePct}% 缓存 │ ${turns} 回合 │ ${ttftStr} │ ${tpsStr}`,
            `${prefix}${tok} tok • ${cachePct}% 缓存 │ ${turns} 回合 │ ${ttftStr} │ ${tpsStr}`,
            `${prefix}${tok} tok • ${cachePct}% 缓存 │ ${turns} 回合 │ ${ttftStr} │ ${tpsShort}`,
            `${prefix}${tok} tok·${cachePct}%缓存 │ ${turns}回合 │ ${ttftStr} │ ${tpsShort}`,
            `${prefix}${tok}·${cachePct}%│${turns}轮│${ttftShort}│${tpsTight}`
          ]
  }

  for (const candidate of candidates) {
    if (candidate.length <= STATUS_BAR_TEXT_MAX_LEN) return candidate
  }
  return clampStatusBarText(candidates[candidates.length - 1])
}
