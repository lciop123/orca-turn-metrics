import { estimateColdVsWarmCost, estimateCostUsd, lookupModelPrice } from './pricing.ts'
import type {
  AgentSource,
  CacheFreshnessStatus,
  CacheHealthInfo,
  ResolvedLanguage,
  SessionMetrics,
  TurnMetric
} from './protocol.ts'

export { estimateColdVsWarmCost, estimateCostUsd, lookupModelPrice }
export type { CacheFreshnessStatus, CacheHealthInfo }

export const DEFAULT_CACHE_TTL_MINUTES = 0
export const DEFAULT_COMPACT_RECOMMEND_K = 120

export function defaultAutoCacheTtlMinutes(source?: AgentSource | null): number {
  if (source === 'antigravity' || source === 'gemini') return 10
  return 5
}

export function resolveEffectiveCacheTtl(
  configuredMinutes: number,
  source?: AgentSource | null
): { effectiveTtlMinutes: number; isAutoTtl: boolean } {
  const safe = Number.isFinite(configuredMinutes) ? Math.max(0, configuredMinutes) : 0
  if (safe === 0) {
    return {
      effectiveTtlMinutes: defaultAutoCacheTtlMinutes(source),
      isAutoTtl: true
    }
  }
  return {
    effectiveTtlMinutes: safe,
    isAutoTtl: false
  }
}

export interface ComputeCacheHealthOptions {
  nowMs?: number
  enableCacheExpiryWarning?: boolean
  cacheTtlMinutes: number
  compactRecommendK: number
}

export const CACHE_EXPIRY_MIN_PREV_CONTEXT = 4000
export const CACHE_EXPIRY_MIN_ENTRY_RATIO = 0.85
export const CACHE_EXPIRY_MAX_CACHED_RATIO = 0.5
export const CACHE_EXPIRY_MIN_EXPIRED_TOKENS = 2000

/**
 * Estimates prompt footprint carried into the next turn from latestContext
 * (input + cached + cacheWrite + output, excluding reasoning).
 */
export function computeColdResendTokens(session: SessionMetrics | null | undefined): number {
  if (!session) return 0
  const ctx = session.latestContext
  if (ctx) {
    return (
      Math.max(0, ctx.input || 0) +
      Math.max(0, ctx.cached || 0) +
      Math.max(0, ctx.cacheWrite || 0) +
      Math.max(0, ctx.output || 0)
    )
  }
  const latest = session.latestTurn
  if (!latest) return 0
  if (typeof latest.endContextTokens === 'number' && Number.isFinite(latest.endContextTokens)) {
    return Math.max(0, latest.endContextTokens)
  }
  return (
    Math.max(0, latest.input || 0) +
    Math.max(0, latest.cached || 0) +
    Math.max(0, latest.cacheWrite || 0) +
    Math.max(0, latest.output || 0)
  )
}

export function computeCacheHealth(
  session: SessionMetrics | null | undefined,
  opts: ComputeCacheHealthOptions
): CacheHealthInfo {
  const nowMs = typeof opts.nowMs === 'number' && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now()
  const cacheTtlMinutes =
    typeof opts.cacheTtlMinutes === 'number' && Number.isFinite(opts.cacheTtlMinutes)
      ? Math.max(0, opts.cacheTtlMinutes)
      : DEFAULT_CACHE_TTL_MINUTES
  const compactRecommendK =
    typeof opts.compactRecommendK === 'number' && Number.isFinite(opts.compactRecommendK)
      ? Math.max(0, opts.compactRecommendK)
      : DEFAULT_COMPACT_RECOMMEND_K

  const featureEnabled = opts.enableCacheExpiryWarning !== false
  const { effectiveTtlMinutes, isAutoTtl } = resolveEffectiveCacheTtl(
    cacheTtlMinutes,
    session?.source
  )
  const ttlMs = Math.round(effectiveTtlMinutes * 60_000)
  const enabled = featureEnabled && ttlMs > 0
  const coldResendTokens = computeColdResendTokens(session)
  const lastActivityAt = session
    ? session.latestTurn?.endedAt || session.latestTurn?.startedAt || session.updatedAt || 0
    : 0
  const idleMs = lastActivityAt > 0 ? Math.max(0, nowMs - lastActivityAt) : 0
  const isRunning = Boolean(session?.running || session?.latestTurn?.live)

  let status: CacheFreshnessStatus
  if (!enabled || coldResendTokens <= 0 || lastActivityAt <= 0) {
    status = 'disabled'
  } else if (idleMs >= ttlMs) {
    status = 'cold'
  } else if (isRunning) {
    status = 'running'
  } else if (ttlMs - idleMs > 0 && ttlMs - idleMs <= Math.min(60_000, ttlMs * 0.25)) {
    status = 'expiring'
  } else {
    status = 'warm'
  }

  const remainingMs =
    enabled && lastActivityAt > 0
      ? status === 'running'
        ? ttlMs
        : Math.max(0, ttlMs - idleMs)
      : 0

  const model = session?.model || session?.latestTurn?.model
  const costEst =
    coldResendTokens > 0 ? estimateColdVsWarmCost(model, coldResendTokens) : null

  const suggestCompact =
    compactRecommendK > 0 &&
    (status === 'cold' || status === 'expiring') &&
    coldResendTokens >= compactRecommendK * 1000

  return {
    enabled,
    status,
    coldResendTokens,
    lastActivityAt,
    idleMs,
    ttlMs,
    remainingMs,
    cacheTtlMinutes,
    effectiveTtlMinutes,
    isAutoTtl,
    compactRecommendK,
    coldCostUsd: costEst ? costEst.coldCostUsd : null,
    warmCostUsd: costEst ? costEst.warmCostUsd : null,
    extraCostUsd: costEst ? costEst.extraCostUsd : null,
    suggestCompact,
    model
  }
}

/**
 * Annotates chronological turns with `cacheExpiredTokens` when an actual post-hoc
 * prompt cache miss / expiry recompute occurred between consecutive turns.
 *
 * Uses per-turn entry prompt fields (`entryInput`, `entryCached`, `entryCacheWrite`)
 * and previous turn exit context (`endContextTokens`) to avoid false positives on
 * multi-call tool turns and `/compact` context drops.
 */
export function annotateCacheExpiryTurns(turnsChronological: TurnMetric[]): TurnMetric[] {
  if (!Array.isArray(turnsChronological) || turnsChronological.length < 2) {
    return turnsChronological
  }

  for (let i = 1; i < turnsChronological.length; i++) {
    const prev = turnsChronological[i - 1]
    const cur = turnsChronological[i]

    const prevContext =
      typeof prev.endContextTokens === 'number' && Number.isFinite(prev.endContextTokens)
        ? Math.max(0, prev.endContextTokens)
        : Math.max(0, prev.input) +
          Math.max(0, prev.cached) +
          Math.max(0, prev.cacheWrite) +
          Math.max(0, prev.output)

    if (prevContext < CACHE_EXPIRY_MIN_PREV_CONTEXT) {
      delete cur.cacheExpiredTokens
      continue
    }

    const entryInput = Math.max(
      0,
      typeof cur.entryInput === 'number' && Number.isFinite(cur.entryInput) ? cur.entryInput : cur.input
    )
    const entryCached = Math.max(
      0,
      typeof cur.entryCached === 'number' && Number.isFinite(cur.entryCached) ? cur.entryCached : cur.cached
    )
    const entryCacheWrite = Math.max(
      0,
      typeof cur.entryCacheWrite === 'number' && Number.isFinite(cur.entryCacheWrite)
        ? cur.entryCacheWrite
        : cur.cacheWrite
    )
    const entryPrompt = entryInput + entryCached + entryCacheWrite

    // Ignore /compact or context resets where prompt shrinks significantly
    if (entryPrompt < prevContext * CACHE_EXPIRY_MIN_ENTRY_RATIO) {
      delete cur.cacheExpiredTokens
      continue
    }

    if (entryCached < prevContext * CACHE_EXPIRY_MAX_CACHED_RATIO) {
      const expired = Math.max(0, Math.min(prevContext, entryPrompt) - entryCached)
      if (expired >= CACHE_EXPIRY_MIN_EXPIRED_TOKENS) {
        cur.cacheExpiredTokens = Math.round(expired)
        continue
      }
    }

    delete cur.cacheExpiredTokens
  }

  return turnsChronological
}

export function formatDurationShort(
  ms: number,
  opts?: { includeSecondsUnderTenMin?: boolean; roundUp?: boolean; lang?: ResolvedLanguage }
): string {
  const safeMs = Math.max(0, Number.isFinite(ms) ? ms : 0)
  const totalSec = opts?.roundUp ? Math.ceil(safeMs / 1000) : Math.floor(safeMs / 1000)
  if (totalSec < 60) return `${totalSec}s`
  const totalMin = Math.floor(totalSec / 60)
  if (totalMin < 60) {
    const sec = totalSec % 60
    if (opts?.includeSecondsUnderTenMin && totalMin < 10 && sec > 0) {
      return `${totalMin}m ${sec}s`
    }
    return `${totalMin}m`
  }
  const totalHours = Math.floor(totalMin / 60)
  if (totalHours < 24) {
    const remMin = totalMin % 60
    return remMin > 0 ? `${totalHours}h ${remMin}m` : `${totalHours}h`
  }
  const days = Math.floor(totalHours / 24)
  return opts?.lang === 'zh' ? `${days}天` : `${days}d`
}

export function formatUsdCompact(usd: number | null | undefined): string | null {
  if (usd == null || !Number.isFinite(usd) || usd <= 0) return null
  if (usd < 0.01) return '<$0.01'
  if (usd < 10) return `$${usd.toFixed(2)}`
  return `$${usd.toFixed(1)}`
}
