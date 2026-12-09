import {
  calcCachePct,
  type AgentSource,
  type AgentUsageSummary,
  type DailyHeatmapCell,
  type HistoryRange,
  type ModelUsageSummary,
  type SessionMetrics,
  type UsageHistoryPayload
} from './protocol.ts'

const DAY_MS = 86_400_000
const HEATMAP_DAYS = 365

interface ModelPricePerM {
  input: number
  cached: number
  cacheWrite: number
  output: number
}

const MODEL_PRICING: Array<{ pattern: RegExp; price: ModelPricePerM }> = [
  { pattern: /claude[-_ ]?opus[-_ ]?4/i, price: { input: 15, cached: 1.5, cacheWrite: 18.75, output: 75 } },
  { pattern: /claude[-_ ]?sonnet[-_ ]?4|claude[-_ ]?3[.-]7[-_ ]?sonnet|claude[-_ ]?3[.-]5[-_ ]?sonnet/i, price: { input: 3, cached: 0.3, cacheWrite: 3.75, output: 15 } },
  { pattern: /claude[-_ ]?haiku[-_ ]?4|claude[-_ ]?3[.-]5[-_ ]?haiku/i, price: { input: 0.8, cached: 0.08, cacheWrite: 1, output: 4 } },
  { pattern: /gpt[-_ ]?5[.-]?mini|o4[-_ ]?mini|o3[-_ ]?mini/i, price: { input: 0.25, cached: 0.025, cacheWrite: 0.25, output: 2 } },
  { pattern: /gpt[-_ ]?5|codex/i, price: { input: 1.25, cached: 0.125, cacheWrite: 1.25, output: 10 } },
  { pattern: /gpt[-_ ]?4o[-_ ]?mini/i, price: { input: 0.15, cached: 0.075, cacheWrite: 0.15, output: 0.6 } },
  { pattern: /gpt[-_ ]?4o|gpt[-_ ]?4\.1/i, price: { input: 2, cached: 0.5, cacheWrite: 2, output: 8 } },
  { pattern: /o3\b|o1\b/i, price: { input: 2, cached: 0.5, cacheWrite: 2, output: 8 } },
  { pattern: /gemini[-_ ]?(2\.5|3|4)[-_ .]*(flash|lite)/i, price: { input: 0.3, cached: 0.03, cacheWrite: 0.3, output: 2.5 } },
  { pattern: /gemini[-_ ]?(2\.5|3|4)/i, price: { input: 1.25, cached: 0.125, cacheWrite: 1.25, output: 10 } },
  { pattern: /deepseek/i, price: { input: 0.27, cached: 0.07, cacheWrite: 0.27, output: 1.1 } },
  { pattern: /qwen/i, price: { input: 0.4, cached: 0.08, cacheWrite: 0.4, output: 1.6 } }
]

export function normalizeHistoryRange(v: unknown): HistoryRange {
  if (v === '7d' || v === '30d' || v === '90d' || v === 'all') return v
  return 'all'
}

export function rangeCutoffMs(range: HistoryRange, nowMs = Date.now()): number {
  const startOfToday = startOfLocalDayMs(nowMs)
  if (range === '7d') return startOfToday - 6 * DAY_MS
  if (range === '30d') return startOfToday - 29 * DAY_MS
  if (range === '90d') return startOfToday - 89 * DAY_MS
  return startOfToday - (HEATMAP_DAYS - 1) * DAY_MS
}

export function startOfLocalDayMs(ts: number): number {
  const d = new Date(ts)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
}

export function toLocalDateKey(ts: number): string {
  const d = new Date(ts)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

export function estimateCostUsd(
  model: string | undefined,
  input: number,
  cached: number,
  cacheWrite: number,
  output: number
): number | null {
  if (!model) return null
  const matched = MODEL_PRICING.find((p) => p.pattern.test(model))
  if (!matched) return null
  const { price } = matched
  const usd =
    (Math.max(0, input) * price.input +
      Math.max(0, cached) * price.cached +
      Math.max(0, cacheWrite) * price.cacheWrite +
      Math.max(0, output) * price.output) /
    1_000_000
  return Number.isFinite(usd) ? usd : null
}

function computeStreaks(
  activeDateKeys: Set<string>,
  nowMs: number
): { currentStreakDays: number; longestStreakDays: number } {
  if (!activeDateKeys.size) return { currentStreakDays: 0, longestStreakDays: 0 }

  const todayStart = startOfLocalDayMs(nowMs)
  const todayKey = toLocalDateKey(todayStart)
  const yesterdayKey = toLocalDateKey(todayStart - DAY_MS)

  let currentStreakDays = 0
  let cursor = activeDateKeys.has(todayKey)
    ? todayStart
    : activeDateKeys.has(yesterdayKey)
      ? todayStart - DAY_MS
      : 0

  while (cursor > 0 && activeDateKeys.has(toLocalDateKey(cursor))) {
    currentStreakDays += 1
    cursor -= DAY_MS
  }

  const sortedDates = [...activeDateKeys].sort()
  let longestStreakDays = 0
  let run = 0
  let prevDayNum = -1

  for (const key of sortedDates) {
    const [y, m, d] = key.split('-').map(Number)
    const dayNum = Math.round(Date.UTC(y, m - 1, d) / DAY_MS)
    if (prevDayNum !== -1 && dayNum === prevDayNum + 1) {
      run += 1
    } else {
      run = 1
    }
    if (run > longestStreakDays) longestStreakDays = run
    prevDayNum = dayNum
  }

  return { currentStreakDays, longestStreakDays }
}

function computeHeatmapLevel(tokens: number, maxTokens: number, p25: number, p50: number, p75: number): 0 | 1 | 2 | 3 | 4 {
  if (tokens <= 0 || maxTokens <= 0) return 0
  if (tokens >= p75 && p75 > 0) return 4
  if (tokens >= p50 && p50 > 0) return 3
  if (tokens >= p25 && p25 > 0) return 2
  return 1
}

export function buildUsageHistory(
  sessions: SessionMetrics[],
  range: HistoryRange = 'all',
  nowMs = Date.now()
): UsageHistoryPayload {
  const cutoff = rangeCutoffMs(range, nowMs)
  const heatmapCutoff = rangeCutoffMs('all', nowMs)

  // Deduplicate sessions by key, keeping the freshest copy
  const uniqueMap = new Map<string, SessionMetrics>()
  for (const s of sessions) {
    const prev = uniqueMap.get(s.key)
    if (!prev || s.updatedAt >= prev.updatedAt) {
      uniqueMap.set(s.key, s)
    }
  }
  const uniqueSessions = [...uniqueMap.values()]

  const dayMap = new Map<
    string,
    { totalTokens: number; cachedTokens: number; sessionKeys: Set<string>; turns: number }
  >()
  const heatmapDayMap = new Map<
    string,
    { totalTokens: number; cachedTokens: number; sessionKeys: Set<string>; turns: number }
  >()

  const addDayBucket = (
    target: Map<string, { totalTokens: number; cachedTokens: number; sessionKeys: Set<string>; turns: number }>,
    ts: number,
    sessionKey: string,
    tokens: number,
    cached: number,
    turns: number
  ) => {
    if (!ts || ts <= 0) return
    const key = toLocalDateKey(ts)
    let bucket = target.get(key)
    if (!bucket) {
      bucket = { totalTokens: 0, cachedTokens: 0, sessionKeys: new Set(), turns: 0 }
      target.set(key, bucket)
    }
    bucket.totalTokens += Math.max(0, tokens)
    bucket.cachedTokens += Math.max(0, cached)
    bucket.sessionKeys.add(sessionKey)
    bucket.turns += Math.max(0, turns)
  }

  let sessionCount = 0
  let turnCount = 0
  let inputTokens = 0
  let cachedTokens = 0
  let cacheWriteTokens = 0
  let outputTokens = 0
  let reasoningTokens = 0
  let totalCostUsd = 0
  let hasAnyPricedCost = false

  interface ModelAcc {
    model: string
    sources: Set<AgentSource>
    sessionKeys: Set<string>
    turnCount: number
    input: number
    cached: number
    cacheWrite: number
    output: number
    reasoning: number
    ttftSum: number
    ttftCount: number
    timedOut: number
    timedGenMs: number
  }
  const modelAccMap = new Map<string, ModelAcc>()

  interface AgentAcc {
    source: AgentSource
    sessionCount: number
    turnCount: number
    input: number
    cached: number
    cacheWrite: number
    output: number
  }
  const agentAccMap = new Map<AgentSource, AgentAcc>()

  for (const s of uniqueSessions) {
    const sessTs = s.updatedAt || 0
    if (sessTs < heatmapCutoff) continue

    // Attribute per-turn tokens to exact turn dates when available, and any remainder to session.updatedAt
    let sumTurnTokens = 0
    let sumTurnCached = 0
    let sumTurnCount = 0
    for (const t of s.turns) {
      const ts = t.endedAt || t.startedAt || sessTs
      const tTok = Math.max(0, t.input) + Math.max(0, t.cached) + Math.max(0, t.cacheWrite) + Math.max(0, t.output)
      sumTurnTokens += tTok
      sumTurnCached += Math.max(0, t.cached)
      sumTurnCount += 1
      if (ts >= heatmapCutoff) {
        addDayBucket(heatmapDayMap, ts, s.key, tTok, t.cached, 1)
      }
      if (ts >= cutoff) {
        addDayBucket(dayMap, ts, s.key, tTok, t.cached, 1)
      }
    }

    const remTokens = Math.max(0, s.totals.totalTokens - sumTurnTokens)
    const remCached = Math.max(0, s.totals.cached - sumTurnCached)
    const remTurns = Math.max(0, s.turnCount - sumTurnCount)
    if (remTokens > 0 || remTurns > 0 || s.turns.length === 0) {
      if (sessTs >= heatmapCutoff) {
        addDayBucket(heatmapDayMap, sessTs, s.key, remTokens || (s.turns.length === 0 ? s.totals.totalTokens : 0), remCached, remTurns || (s.turns.length === 0 ? s.turnCount : 0))
      }
      if (sessTs >= cutoff) {
        addDayBucket(dayMap, sessTs, s.key, remTokens || (s.turns.length === 0 ? s.totals.totalTokens : 0), remCached, remTurns || (s.turns.length === 0 ? s.turnCount : 0))
      }
    }

    if (sessTs < cutoff) continue

    sessionCount += 1
    turnCount += s.turnCount
    inputTokens += s.totals.input
    cachedTokens += s.totals.cached
    cacheWriteTokens += s.totals.cacheWrite
    outputTokens += s.totals.output
    reasoningTokens += s.totals.reasoning

    const modelName = s.model || s.latestTurn?.model || '未知模型'
    let mAcc = modelAccMap.get(modelName)
    if (!mAcc) {
      mAcc = {
        model: modelName,
        sources: new Set(),
        sessionKeys: new Set(),
        turnCount: 0,
        input: 0,
        cached: 0,
        cacheWrite: 0,
        output: 0,
        reasoning: 0,
        ttftSum: 0,
        ttftCount: 0,
        timedOut: 0,
        timedGenMs: 0
      }
      modelAccMap.set(modelName, mAcc)
    }
    mAcc.sources.add(s.source)
    mAcc.sessionKeys.add(s.key)
    mAcc.turnCount += s.turnCount
    mAcc.input += s.totals.input
    mAcc.cached += s.totals.cached
    mAcc.cacheWrite += s.totals.cacheWrite
    mAcc.output += s.totals.output
    mAcc.reasoning += s.totals.reasoning

    for (const t of s.turns) {
      if (t.ttftMs != null && Number.isFinite(t.ttftMs) && t.ttftMs >= 0) {
        mAcc.ttftSum += t.ttftMs
        mAcc.ttftCount += 1
      }
      if (t.genMs != null && t.genMs > 0 && t.output > 0) {
        mAcc.timedOut += t.output
        mAcc.timedGenMs += t.genMs
      }
    }

    let aAcc = agentAccMap.get(s.source)
    if (!aAcc) {
      aAcc = {
        source: s.source,
        sessionCount: 0,
        turnCount: 0,
        input: 0,
        cached: 0,
        cacheWrite: 0,
        output: 0
      }
      agentAccMap.set(s.source, aAcc)
    }
    aAcc.sessionCount += 1
    aAcc.turnCount += s.turnCount
    aAcc.input += s.totals.input
    aAcc.cached += s.totals.cached
    aAcc.cacheWrite += s.totals.cacheWrite
    aAcc.output += s.totals.output
  }

  const totalTokens = inputTokens + cachedTokens + cacheWriteTokens + outputTokens
  const cachePct = calcCachePct(inputTokens, cachedTokens, cacheWriteTokens)

  // Active days & streaks in the selected range
  const activeRangeDates = new Set<string>()
  for (const [dateKey, b] of dayMap.entries()) {
    if (b.totalTokens > 0 || b.turns > 0) activeRangeDates.add(dateKey)
  }
  const { currentStreakDays, longestStreakDays } = computeStreaks(activeRangeDates, nowMs)

  // Build 365-day heatmap (for the selected range if <365d, highlight cells in range and dim outside; or use heatmapDayMap for 365d)
  const sourceHeatmap = range === 'all' ? heatmapDayMap : dayMap
  const nonZeroValues = [...sourceHeatmap.values()]
    .map((b) => b.totalTokens)
    .filter((v) => v > 0)
    .sort((a, b) => a - b)

  const maxTokens = nonZeroValues.length ? nonZeroValues[nonZeroValues.length - 1] : 0
  const quantile = (q: number) =>
    nonZeroValues.length ? nonZeroValues[Math.min(nonZeroValues.length - 1, Math.floor(nonZeroValues.length * q))] : 0
  const p25 = quantile(0.25)
  const p50 = quantile(0.5)
  const p75 = quantile(0.75)

  const todayStart = startOfLocalDayMs(nowMs)
  const heatmapDays: DailyHeatmapCell[] = []
  for (let i = HEATMAP_DAYS - 1; i >= 0; i--) {
    const ts = todayStart - i * DAY_MS
    const dateKey = toLocalDateKey(ts)
    const b = sourceHeatmap.get(dateKey)
    const tok = b?.totalTokens || 0
    heatmapDays.push({
      date: dateKey,
      totalTokens: tok,
      cachedTokens: b?.cachedTokens || 0,
      sessions: b?.sessionKeys.size || 0,
      turns: b?.turns || 0,
      level: computeHeatmapLevel(tok, maxTokens, p25, p50, p75)
    })
  }

  const models: ModelUsageSummary[] = [...modelAccMap.values()]
    .map((m) => {
      const mTotal = m.input + m.cached + m.cacheWrite + m.output
      const cost = estimateCostUsd(m.model, m.input, m.cached, m.cacheWrite, m.output)
      if (cost != null) {
        totalCostUsd += cost
        hasAnyPricedCost = true
      }
      return {
        model: m.model,
        sources: [...m.sources],
        sessionCount: m.sessionKeys.size,
        turnCount: m.turnCount,
        input: m.input,
        cached: m.cached,
        cacheWrite: m.cacheWrite,
        output: m.output,
        reasoning: m.reasoning,
        totalTokens: mTotal,
        cachePct: calcCachePct(m.input, m.cached, m.cacheWrite),
        avgTtftMs: m.ttftCount > 0 ? m.ttftSum / m.ttftCount : null,
        avgTps: m.timedOut > 0 && m.timedGenMs > 0 ? m.timedOut / (m.timedGenMs / 1000) : null,
        estimatedCostUsd: cost,
        sharePct: totalTokens > 0 ? Math.round((mTotal / totalTokens) * 1000) / 10 : 0
      }
    })
    .sort((a, b) => b.totalTokens - a.totalTokens)

  const agents: AgentUsageSummary[] = [...agentAccMap.values()]
    .map((a) => {
      const aTotal = a.input + a.cached + a.cacheWrite + a.output
      return {
        source: a.source,
        sessionCount: a.sessionCount,
        turnCount: a.turnCount,
        totalTokens: aTotal,
        cachedTokens: a.cached,
        cachePct: calcCachePct(a.input, a.cached, a.cacheWrite),
        sharePct: totalTokens > 0 ? Math.round((aTotal / totalTokens) * 1000) / 10 : 0
      }
    })
    .sort((a, b) => b.totalTokens - a.totalTokens)

  return {
    generatedAt: nowMs,
    range,
    sessionCount,
    turnCount,
    totalTokens,
    inputTokens,
    cachedTokens,
    cacheWriteTokens,
    outputTokens,
    reasoningTokens,
    cachePct,
    cacheSavedTokens: cachedTokens,
    activeDays: activeRangeDates.size,
    currentStreakDays,
    longestStreakDays,
    estimatedCostUsd: hasAnyPricedCost ? totalCostUsd : null,
    heatmapDays,
    models,
    agents
  }
}
