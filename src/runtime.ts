import type { LiveRuntimeInfo, LiveRuntimeSource, SessionMetrics } from './protocol.ts'

/** Maximum plausible single-turn wall duration (6 hours); guards against corrupt/multi-day timestamps. */
export const MAX_TURN_WALL_MS = 6 * 3_600_000

/**
 * Merges overlapping `[start, end]` epoch-ms intervals and returns total covered ms.
 * Idle gaps between intervals are strictly excluded, and overlapping steps are never double-counted.
 */
export function mergeTimeIntervalsMs(intervals: ReadonlyArray<readonly [number, number]>): number {
  const valid: Array<[number, number]> = []
  for (const [s, e] of intervals) {
    if (!Number.isFinite(s) || !Number.isFinite(e) || s <= 0 || e <= s) continue
    valid.push([s, e])
  }
  if (!valid.length) return 0
  valid.sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]))
  let total = 0
  let curStart = valid[0][0]
  let curEnd = valid[0][1]
  for (let i = 1; i < valid.length; i++) {
    const [s, e] = valid[i]
    if (s <= curEnd) {
      if (e > curEnd) curEnd = e
    } else {
      total += curEnd - curStart
      curStart = s
      curEnd = e
    }
  }
  total += curEnd - curStart
  return Math.max(0, Math.round(total))
}

interface ObservedRunAnchor {
  turnIndex: number
  startedAt: number
}

/**
 * Tracks active turn start anchors per session with strict honesty:
 * - Prefers verified log start (`source: 'log'`) belonging to THIS in-progress turn.
 * - Falls back to first-observed host `working` time (`source: 'observed'`) ONLY when the host
 *   explicitly reports working (never from post-completion recent-file-activity tails).
 * - Isolates strictly by `session.key` across session switches.
 * - Stops immediately on completion/cancel and clears observation so the next turn starts fresh.
 * - Never double-counts an active turn whose partial step already appeared in `session.turns`.
 */
export class ActiveRuntimeTracker {
  private readonly observedBySession = new Map<string, ObservedRunAnchor>()

  clear(): void {
    this.observedBySession.clear()
  }

  /** Clears stale observed anchors for sessions that are no longer reported working. */
  pruneInactive(activeKeys: ReadonlySet<string>): void {
    for (const key of this.observedBySession.keys()) {
      if (!activeKeys.has(key)) {
        this.observedBySession.delete(key)
      }
    }
  }

  resolve(
    session: SessionMetrics | null | undefined,
    opts: { hostWorking: boolean; nowMs?: number }
  ): LiveRuntimeInfo {
    const nowMs =
      typeof opts.nowMs === 'number' && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now()
    if (!session) {
      return {
        active: false,
        activeTurnElapsedMs: null,
        latestTurnWallMs: null,
        completedRuntimeMs: null,
        sessionActiveRuntimeMs: null,
        timedTurnCount: 0,
        totalTurnCount: 0
      }
    }

    const totalCompletedTurns = Math.max(0, session.runtimeTurnCount ?? session.turnCount ?? 0)
    const timedTurnCount = Math.max(0, session.timedTurnCount ?? 0)
    const baseCompletedMs =
      typeof session.activeRuntimeMs === 'number' &&
      Number.isFinite(session.activeRuntimeMs) &&
      session.activeRuntimeMs >= 0
        ? session.activeRuntimeMs
        : null
    const latestTurn = session.latestTurn
    const latestTurnWall =
      latestTurn && typeof latestTurn.wallMs === 'number' && Number.isFinite(latestTurn.wallMs) && latestTurn.wallMs >= 0
        ? latestTurn.wallMs
        : null

    const hasLogOpenTurn = Boolean(
      session.hasLogRunningSignal &&
        typeof session.openTurnStartedAt === 'number' &&
        Number.isFinite(session.openTurnStartedAt) &&
        session.openTurnStartedAt > 0 &&
        session.openTurnStartedAt <= nowMs + 5_000 &&
        nowMs - session.openTurnStartedAt < MAX_TURN_WALL_MS
    )
    const isGenuinelyActive = hasLogOpenTurn || Boolean(opts.hostWorking)

    if (!isGenuinelyActive) {
      this.observedBySession.delete(session.key)
      return {
        active: false,
        sessionKey: session.key,
        activeTurnElapsedMs: null,
        latestTurnWallMs: latestTurnWall,
        completedRuntimeMs: baseCompletedMs,
        sessionActiveRuntimeMs: baseCompletedMs,
        timedTurnCount,
        totalTurnCount: totalCompletedTurns
      }
    }

    let turnIndex: number
    let startedAt: number
    let source: LiveRuntimeSource

    if (hasLogOpenTurn) {
      turnIndex =
        typeof session.openTurnIndex === 'number' && session.openTurnIndex > 0
          ? Math.round(session.openTurnIndex)
          : Math.max(1, session.turnCount)
      startedAt = Math.min(nowMs, Math.round(session.openTurnStartedAt!))
      source = 'log'
      this.observedBySession.delete(session.key)
    } else if (
      latestTurn?.live &&
      typeof latestTurn.startedAt === 'number' &&
      latestTurn.startedAt > 0 &&
      latestTurn.startedAt <= nowMs + 5_000 &&
      nowMs - latestTurn.startedAt < MAX_TURN_WALL_MS
    ) {
      turnIndex = latestTurn.turnIndex
      startedAt = Math.min(nowMs, Math.round(latestTurn.startedAt))
      source = 'log'
      this.observedBySession.delete(session.key)
    } else {
      const completedMaxTurn = latestTurn ? latestTurn.turnIndex : 0
      const existingObs = this.observedBySession.get(session.key)
      if (
        existingObs &&
        (existingObs.turnIndex === completedMaxTurn ||
          existingObs.turnIndex === Math.max(session.turnCount, completedMaxTurn + 1))
      ) {
        // Stay anchored on the same in-progress turn even if an intermediate tool step flushed to `turns`.
        turnIndex = existingObs.turnIndex
        startedAt = existingObs.startedAt
        source = 'observed'
      } else {
        // Never inherit a previous completed turn's startedAt when a new turn hasn't flushed yet.
        turnIndex = Math.max(session.turnCount, completedMaxTurn + 1)
        startedAt = nowMs
        source = 'observed'
        this.observedBySession.set(session.key, { turnIndex, startedAt })
      }
    }

    const activeTurnElapsedMs = Math.max(0, Math.round(nowMs - startedAt))

    // Prevent double-counting whenever the active turn's partial wall interval was already
    // aggregated into `session.activeRuntimeMs` (regardless of whether `latestTurn.live` was set post-aggregation).
    const activeTurnAlreadyCounted = Boolean(
      latestTurn &&
        latestTurn.turnIndex === turnIndex &&
        latestTurnWall != null &&
        latestTurnWall > 0
    )
    const completedRuntimeMs = activeTurnAlreadyCounted
      ? typeof session.priorActiveRuntimeMs === 'number' &&
        Number.isFinite(session.priorActiveRuntimeMs) &&
        session.priorActiveRuntimeMs >= 0
        ? session.priorActiveRuntimeMs
        : null
      : baseCompletedMs

    const effectiveTimedTurns = activeTurnAlreadyCounted
      ? Math.max(0, timedTurnCount - 1)
      : timedTurnCount
    const sessionActiveRuntimeMs = (completedRuntimeMs ?? 0) + activeTurnElapsedMs

    return {
      active: true,
      sessionKey: session.key,
      turnIndex,
      startedAt,
      source,
      activeTurnElapsedMs,
      latestTurnWallMs: activeTurnElapsedMs,
      completedRuntimeMs,
      sessionActiveRuntimeMs,
      timedTurnCount: effectiveTimedTurns,
      totalTurnCount: Math.max(totalCompletedTurns, turnIndex)
    }
  }
}
