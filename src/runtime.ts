import type { LiveRuntimeInfo, LiveRuntimeSource, SessionMetrics } from './protocol.ts'

/** Maximum plausible single-turn wall duration (6 hours); guards against corrupt/multi-day timestamps. */
export const MAX_TURN_WALL_MS = 6 * 3_600_000

/**
 * Maximum forward offset (ms) allowed to snap an already-running `observed` display anchor onto a
 * newly arrived log start timestamp. Small offsets (normal poll delay <= 3s) align cleanly; larger
 * offsets or backward offsets keep the live display monotonic and let completion settle to exact wallMs.
 */
const MAX_GENTLE_LOG_SNAP_MS = 3_000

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

interface ActiveRunAnchor {
  turnIndex: number
  /** Stable display anchor epoch ms kept monotonic on this turn across observed <-> log & tool gaps. */
  displayStartedAt: number
  /** High-water elapsed ms reported for this active turn so display never rewinds mid-turn. */
  maxElapsedMs: number
  /** Latest evidence source ('log' | 'observed'), tracked independently from the display anchor. */
  source: LiveRuntimeSource
  /** Last epoch ms when log or host confirmed this turn was active. */
  lastActiveAt: number
  /** Consecutive transient misses without explicit hostDone (max 1 poll grace when enabled). */
  missedPolls: number
}

/**
 * Tracks one stable display anchor per active `(session.key, turnIndex)` with strict honesty:
 * - Prefers verified log start (`source: 'log'`) when a turn starts with a log signal.
 * - Falls back to first-observed host `working` time (`source: 'observed'`) ONLY when the host
 *   explicitly reports working (never from post-completion recent-file-activity tails or attached tabs).
 * - Preserves the active turn's display anchor across multi-step tool gaps so intermediate step
 *   completions never synthesize a fake `latest + 1` turn at `0s`.
 * - Tracks `evidenceSource` separately from the running display anchor so large `-10s` / `+12s`
 *   log offsets arriving mid-turn never jump or rewind the live stopwatch (final completed turn
 *   duration `wallMs` always settles cleanly to exact logged timestamps).
 * - Isolates strictly by `session.key`, stops immediately on explicit completion/cancel, and
 *   never double-counts an active turn whose partial step already appeared in `session.turns`.
 */
export class ActiveRuntimeTracker {
  private readonly activeBySession = new Map<string, ActiveRunAnchor>()

  clear(): void {
    this.activeBySession.clear()
  }

  /**
   * Clears anchors for sessions no longer reported active.
   * Sessions in `explicitDoneKeys` are cleared immediately; sessions merely absent from `activeKeys`
   * can survive a brief transient missed host sample when `graceMs > 0`.
   */
  pruneInactive(
    activeKeys: ReadonlySet<string>,
    opts?: { explicitDoneKeys?: ReadonlySet<string>; nowMs?: number; graceMs?: number }
  ): void {
    const explicitDone = opts?.explicitDoneKeys
    const graceMs = Math.max(0, opts?.graceMs ?? 0)
    const nowMs =
      typeof opts?.nowMs === 'number' && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now()
    for (const [key, anchor] of this.activeBySession.entries()) {
      if (explicitDone?.has(key)) {
        this.activeBySession.delete(key)
        continue
      }
      if (!activeKeys.has(key)) {
        if (graceMs <= 0 || nowMs - anchor.lastActiveAt > graceMs || anchor.missedPolls >= 1) {
          this.activeBySession.delete(key)
        }
      }
    }
  }

  resolve(
    session: SessionMetrics | null | undefined,
    opts: {
      hostWorking: boolean
      hostDone?: boolean
      transientGraceMs?: number
      nowMs?: number
    }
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
    const hasLiveTurnRow = Boolean(
      latestTurn?.live &&
        typeof latestTurn.startedAt === 'number' &&
        latestTurn.startedAt > 0 &&
        latestTurn.startedAt <= nowMs + 5_000 &&
        nowMs - latestTurn.startedAt < MAX_TURN_WALL_MS
    )
    const existing = this.activeBySession.get(session.key)
    const transientGraceMs = Math.max(0, opts.transientGraceMs ?? 0)
    const canKeepTransientGrace = Boolean(
      !opts.hostDone &&
        !opts.hostWorking &&
        !hasLogOpenTurn &&
        existing &&
        transientGraceMs > 0 &&
        existing.missedPolls < 1 &&
        nowMs - existing.lastActiveAt <= transientGraceMs &&
        session.turnCount <= existing.turnIndex
    )
    const isGenuinelyActive = opts.hostDone
      ? false
      : hasLogOpenTurn || Boolean(opts.hostWorking) || canKeepTransientGrace

    if (!isGenuinelyActive) {
      this.activeBySession.delete(session.key)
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
    let displayStartedAt: number
    let source: LiveRuntimeSource
    let maxElapsedMs = 0

    const applyLogEvidenceOnExisting = (
      anchor: ActiveRunAnchor,
      logStartedAt: number
    ): { displayStartedAt: number; maxElapsedMs: number; source: LiveRuntimeSource } => {
      const curElapsed = Math.max(anchor.maxElapsedMs, Math.round(nowMs - anchor.displayStartedAt))
      const logElapsed = Math.max(0, Math.round(nowMs - logStartedAt))
      const delta = logElapsed - curElapsed
      // Gentle reconciliation only for small forward poll-delay offsets (<= 3s).
      // Backward offsets or large forward jumps keep the live display smooth & monotonic;
      // final completed wallMs always settles to exact logged timestamps when done.
      if (delta >= 0 && delta <= MAX_GENTLE_LOG_SNAP_MS) {
        return {
          displayStartedAt: logStartedAt,
          maxElapsedMs: Math.max(curElapsed, logElapsed),
          source: 'log'
        }
      }
      return {
        displayStartedAt: anchor.displayStartedAt,
        maxElapsedMs: curElapsed,
        source: 'log'
      }
    }

    if (canKeepTransientGrace && existing) {
      turnIndex = existing.turnIndex
      displayStartedAt = existing.displayStartedAt
      source = existing.source
      maxElapsedMs = Math.max(existing.maxElapsedMs, Math.round(nowMs - displayStartedAt))
      existing.maxElapsedMs = maxElapsedMs
      existing.missedPolls += 1
    } else if (hasLogOpenTurn) {
      const logTurnIndex =
        typeof session.openTurnIndex === 'number' && session.openTurnIndex > 0
          ? Math.round(session.openTurnIndex)
          : Math.max(1, session.turnCount)
      const logStartedAt = Math.min(nowMs, Math.round(session.openTurnStartedAt!))
      if (existing && existing.turnIndex === logTurnIndex) {
        const next = applyLogEvidenceOnExisting(existing, logStartedAt)
        turnIndex = logTurnIndex
        displayStartedAt = next.displayStartedAt
        maxElapsedMs = next.maxElapsedMs
        source = next.source
      } else {
        turnIndex = logTurnIndex
        displayStartedAt = logStartedAt
        maxElapsedMs = Math.max(0, Math.round(nowMs - displayStartedAt))
        source = 'log'
      }
      this.activeBySession.set(session.key, {
        turnIndex,
        displayStartedAt,
        maxElapsedMs,
        source,
        lastActiveAt: nowMs,
        missedPolls: 0
      })
    } else if (hasLiveTurnRow && latestTurn) {
      const logTurnIndex = latestTurn.turnIndex
      const logStartedAt = Math.min(nowMs, Math.round(latestTurn.startedAt))
      if (existing && existing.turnIndex === logTurnIndex) {
        const next = applyLogEvidenceOnExisting(existing, logStartedAt)
        turnIndex = logTurnIndex
        displayStartedAt = next.displayStartedAt
        maxElapsedMs = next.maxElapsedMs
        source = next.source
      } else {
        turnIndex = logTurnIndex
        displayStartedAt = logStartedAt
        maxElapsedMs = Math.max(0, Math.round(nowMs - displayStartedAt))
        source = 'log'
      }
      this.activeBySession.set(session.key, {
        turnIndex,
        displayStartedAt,
        maxElapsedMs,
        source,
        lastActiveAt: nowMs,
        missedPolls: 0
      })
    } else {
      // Host explicitly reports working while logs have no open step (either before first flush
      // of a new turn, OR during an intermediate tool/thinking gap inside an already-active turn).
      const completedMaxTurn = latestTurn ? latestTurn.turnIndex : 0
      if (existing && session.turnCount <= existing.turnIndex) {
        // Stay anchored on the same in-progress turn across tool/step gaps — NEVER synthesize
        // `latest + 1` and reset to 0s when an intermediate step finishes!
        turnIndex = existing.turnIndex
        displayStartedAt = existing.displayStartedAt
        source = existing.source
        maxElapsedMs = Math.max(existing.maxElapsedMs, Math.round(nowMs - displayStartedAt))
        this.activeBySession.set(session.key, {
          turnIndex,
          displayStartedAt,
          maxElapsedMs,
          source,
          lastActiveAt: nowMs,
          missedPolls: 0
        })
      } else {
        // Brand-new turn with no log start yet: anchor to first observation time (never inherit
        // a previous completed turn's startedAt).
        turnIndex = Math.max(session.turnCount, completedMaxTurn + 1)
        displayStartedAt = nowMs
        maxElapsedMs = 0
        source = 'observed'
        this.activeBySession.set(session.key, {
          turnIndex,
          displayStartedAt,
          maxElapsedMs,
          source,
          lastActiveAt: nowMs,
          missedPolls: 0
        })
      }
    }

    const activeTurnElapsedMs = Math.max(maxElapsedMs, Math.max(0, Math.round(nowMs - displayStartedAt)))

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
      startedAt: displayStartedAt,
      source,
      activeTurnElapsedMs,
      latestTurnWallMs: activeTurnElapsedMs,
      completedRuntimeMs,
      sessionActiveRuntimeMs,
      timedTurnCount: effectiveTimedTurns,
      totalTurnCount: Math.max(totalCompletedTurns, turnIndex)
    }
  }

  /**
   * Read-only projection for non-poll paths (`getState`, config/UI updates, `pinSession`).
   * Extrapolates active elapsed time without mutating tracker state, consuming transient poll
   * grace, or clearing an active anchor.
   */
  project(
    session: SessionMetrics | null | undefined,
    opts: {
      hostWorking: boolean
      hostDone?: boolean
      fallbackLive?: LiveRuntimeInfo | null
      nowMs?: number
    }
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
      latestTurn &&
      typeof latestTurn.wallMs === 'number' &&
      Number.isFinite(latestTurn.wallMs) &&
      latestTurn.wallMs >= 0
        ? latestTurn.wallMs
        : null

    if (opts.hostDone) {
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

    const existing = this.activeBySession.get(session.key)
    const fb =
      opts.fallbackLive &&
      opts.fallbackLive.active &&
      (!opts.fallbackLive.sessionKey || opts.fallbackLive.sessionKey === session.key) &&
      typeof opts.fallbackLive.startedAt === 'number' &&
      Number.isFinite(opts.fallbackLive.startedAt) &&
      opts.fallbackLive.startedAt > 0
        ? opts.fallbackLive
        : null

    const hasLogOpenTurn = Boolean(
      session.hasLogRunningSignal &&
        typeof session.openTurnStartedAt === 'number' &&
        Number.isFinite(session.openTurnStartedAt) &&
        session.openTurnStartedAt > 0 &&
        session.openTurnStartedAt <= nowMs + 5_000 &&
        nowMs - session.openTurnStartedAt < MAX_TURN_WALL_MS
    )

    let turnIndex: number
    let displayStartedAt: number
    let source: LiveRuntimeSource
    let floorElapsedMs = 0

    if (existing) {
      turnIndex = existing.turnIndex
      displayStartedAt = existing.displayStartedAt
      source = existing.source
      floorElapsedMs = existing.maxElapsedMs
    } else if (fb) {
      turnIndex = fb.turnIndex ?? Math.max(1, session.turnCount)
      displayStartedAt = fb.startedAt!
      source = fb.source ?? 'observed'
      floorElapsedMs = Math.max(0, fb.activeTurnElapsedMs ?? 0)
    } else if (hasLogOpenTurn) {
      turnIndex =
        typeof session.openTurnIndex === 'number' && session.openTurnIndex > 0
          ? Math.round(session.openTurnIndex)
          : Math.max(1, session.turnCount)
      displayStartedAt = Math.min(nowMs, Math.round(session.openTurnStartedAt!))
      source = 'log'
    } else {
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

    const activeTurnElapsedMs = Math.max(
      floorElapsedMs,
      Math.max(0, Math.round(nowMs - displayStartedAt))
    )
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
      startedAt: displayStartedAt,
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
