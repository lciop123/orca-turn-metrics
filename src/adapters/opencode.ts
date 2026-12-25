import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import type { SessionMetrics } from '../protocol.ts'
import { persistentSessionCache } from '../session-cache.ts'
import {
  LruCache,
  buildSessionMetrics,
  cloneSessionMetrics,
  defaultHomeDir,
  exactFsKey,
  extractCleanSessionTitle,
  extractCleanTitleFromParts,
  normalizeModelName,
  parseAdapterPriorityQuery,
  parsePositiveContextWindow,
  resolveSessionTitle,
  sqlPrefixUpperBound,
  statSafe,
  type AdapterPriorityInput,
  type RawStep,
  type TurnWallBound
} from './common.ts'

const req = createRequire(import.meta.url)

function dbSig(dbPath: string): string {
  const mainSt = statSafe(dbPath)
  if (!mainSt) return ''
  const walSt = statSafe(`${dbPath}-wal`)
  return `${mainSt.size}:${Math.round(mainSt.mtimeMs)}:${walSt?.size || 0}:${Math.round(walSt?.mtimeMs || 0)}`
}

const opencodeDbCache = new LruCache<
  string,
  { sig: string; cachedAt: number; hasRunning: boolean; sessions: SessionMetrics[] }
>(32)
const opencodeSessionCache = new LruCache<
  string,
  { sig: string; cachedAt: number; wasRunning: boolean; compacted?: boolean; session: SessionMetrics | null }
>(512)

export function defaultOpenCodeDbPath(homeDir = defaultHomeDir(), override?: string): string {
  if (override && override.trim()) return override.trim()
  const envDb = (process.env.OPENCODE_DB ?? '').trim()
  if (envDb) return envDb
  const dataHome = (process.env.XDG_DATA_HOME ?? '').trim()
  const base = dataHome || path.join(homeDir, '.local', 'share')
  return path.join(base, 'opencode', 'opencode.db')
}

function discoverOpenCodeDbPaths(homeDir: string, dbOverride?: string): string[] {
  const primary = defaultOpenCodeDbPath(homeDir, dbOverride)
  if (dbOverride && dbOverride.trim()) return [primary]
  const dir = path.dirname(primary)
  const out: string[] = []
  const seen = new Set<string>()
  const add = (p: string) => {
    const k = exactFsKey(p)
    if (!seen.has(k) && statSafe(p)?.isFile()) {
      seen.add(k)
      out.push(p)
    }
  }
  add(primary)
  try {
    if (fs.existsSync(dir)) {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (ent.isFile() && /^opencode(?:-[A-Za-z0-9_.-]+)?\.db$/i.test(ent.name)) {
          add(path.join(dir, ent.name))
        }
      }
    }
  } catch {
    /* ignore */
  }
  return out
}

interface OcSessionRow {
  id: string
  directory?: string | null
  title?: string | null
  model?: string | null
  time_updated: number
  time_busy?: number | null
  time_idle?: number | null
}

interface OcMsgRow {
  id: string
  type?: string | null
  time_created: number
  time_updated: number
  data: string
}

function extractOpenCodeUserTitle(d: Record<string, any>): string | null {
  for (const field of [d.content, d.parts, d.text, d.summary?.title]) {
    const cleaned = extractCleanTitleFromParts(field)
    if (cleaned) return cleaned
  }
  return null
}

export function clearOpenCodeCache(): void {
  opencodeDbCache.clear()
  opencodeSessionCache.clear()
}

export function scanOpenCodeSessions(
  homeDir = defaultHomeDir(),
  dbOverride?: string,
  limit = 8,
  maxAgeMs = 14 * 86_400_000,
  priorityIds: AdapterPriorityInput = [],
  opts?: { requireFullTurns?: boolean }
): SessionMetrics[] {
  const dbPaths = discoverOpenCodeDbPaths(homeDir, dbOverride)
  if (!dbPaths.length) return []
  if (dbPaths.length === 1) {
    return scanSingleOpenCodeDb(dbPaths[0], limit, maxAgeMs, priorityIds, opts)
  }
  const byKey = new Map<string, SessionMetrics>()
  for (const dbPath of dbPaths) {
    for (const s of scanSingleOpenCodeDb(dbPath, limit, maxAgeMs, priorityIds, opts)) {
      const prev = byKey.get(s.key)
      if (!prev || s.updatedAt > prev.updatedAt) byKey.set(s.key, s)
    }
  }
  return [...byKey.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, Math.max(limit, byKey.size))
}

function scanSingleOpenCodeDb(
  dbPath: string,
  limit = 8,
  maxAgeMs = 14 * 86_400_000,
  priorityIds: AdapterPriorityInput = [],
  opts?: { requireFullTurns?: boolean }
): SessionMetrics[] {
  const mainSt = statSafe(dbPath)
  if (!mainSt || !mainSt.isFile()) return []

  const query = parseAdapterPriorityQuery(priorityIds)
  const sig = dbSig(dbPath)
  const dbKey = exactFsKey(dbPath)
  const cacheKey = `${dbKey}|${limit}|${maxAgeMs}|${query.cacheKey}`
  const hit = opencodeDbCache.get(cacheKey)
  if (
    !opts?.requireFullTurns &&
    hit &&
    hit.sig === sig &&
    (!hit.hasRunning || Date.now() - hit.cachedAt < 5_000)
  ) {
    const nowMs = Date.now()
    return hit.sessions.map((s) => {
      const stillRunning = Boolean(s.running && nowMs - s.updatedAt < 120_000)
      const copy = cloneSessionMetrics(s, stillRunning)!
      if (!stillRunning) {
        copy.hasLogRunningSignal = false
        delete copy.openTurnStartedAt
        delete copy.openTurnIndex
      }
      return copy
    })
  }

  const cutoff = Date.now() - maxAgeMs
  let db: any
  try {
    const { DatabaseSync } = req('node:sqlite') as { DatabaseSync: new (p: string, o: object) => any }
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 })
  } catch {
    return []
  }

  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all() as Array<{ name: string }>
    const names = new Set(tables.map((t) => t.name))
    const sessionTable = names.has('session_v2') ? 'session_v2' : names.has('session') ? 'session' : ''
    const msgTable = names.has('session_message')
      ? 'session_message'
      : names.has('message')
        ? 'message'
        : ''
    if (!sessionTable || !msgTable) return []

    const sessions = db
      .prepare(
        `SELECT id, directory, title, model, time_updated, time_busy, time_idle
         FROM ${sessionTable}
         WHERE time_updated >= ?
         ORDER BY time_updated DESC
         LIMIT ?`
      )
      .all(cutoff, limit) as OcSessionRow[]

    if (query.allLower.length) {
      const seenExactLower = new Set(sessions.map((s) => s.id.toLowerCase()))
      // Determine missing exact IDs strictly by equality (never suppressed by a longer prefix hit).
      const missingExactRaw: string[] = []
      const missingExactLower: string[] = []
      const seenRawArg = new Set<string>()
      for (const rawId of query.allRaw) {
        const low = rawId.toLowerCase()
        if (seenExactLower.has(low)) continue
        if (!seenRawArg.has(rawId)) {
          seenRawArg.add(rawId)
          missingExactRaw.push(rawId)
        }
        if (!seenRawArg.has(low)) {
          seenRawArg.add(low)
          missingExactRaw.push(low)
        }
        if (!missingExactLower.includes(low)) missingExactLower.push(low)
      }

      if (missingExactRaw.length) {
        // Indexed primary-key exact lookup (no lower(id) table scan)
        const placeholders = missingExactRaw.map(() => '?').join(', ')
        const exactRows = db
          .prepare(
            `SELECT id, directory, title, model, time_updated, time_busy, time_idle
             FROM ${sessionTable}
             WHERE id IN (${placeholders})`
          )
          .all(...missingExactRaw) as OcSessionRow[]
        for (const row of exactRows) {
          const low = row.id.toLowerCase()
          if (!seenExactLower.has(low)) {
            seenExactLower.add(low)
            sessions.push(row)
          }
        }
      }

      // Indexed prefix range lookup ONLY for flexible IDs >= 8 chars with no exact match
      const missingFlexForPrefix = query.flexibleRaw.filter(
        (rawId) => rawId.length >= 8 && !seenExactLower.has(rawId.toLowerCase())
      )
      if (missingFlexForPrefix.length) {
        const rangeStmt = db.prepare(
          `SELECT id, directory, title, model, time_updated, time_busy, time_idle
           FROM ${sessionTable}
           WHERE id >= ? AND id < ?
           ORDER BY id ASC
           LIMIT 2`
        )
        const triedRanges = new Set<string>()
        for (const rawId of missingFlexForPrefix.slice(0, 12)) {
          for (const candidatePrefix of new Set([rawId, rawId.toLowerCase()])) {
            if (triedRanges.has(candidatePrefix)) continue
            triedRanges.add(candidatePrefix)
            const upper = sqlPrefixUpperBound(candidatePrefix)
            if (!upper) continue
            const prefRows = rangeStmt.all(candidatePrefix, upper) as OcSessionRow[]
            for (const row of prefRows) {
              const low = row.id.toLowerCase()
              if (!seenExactLower.has(low)) {
                seenExactLower.add(low)
                sessions.push(row)
              }
            }
          }
        }
      }
    }

    const msgStmt = db.prepare(
      `SELECT id, type, time_created, time_updated, data
       FROM ${msgTable}
       WHERE session_id = ?
       ORDER BY time_created ASC`
    )

    // Detect child-only inserts/updates/deletes even when session.time_updated stays unchanged
    const childSigBySession = new Map<string, string>()
    if (sessions.length > 0) {
      const ids = sessions.map((s) => s.id)
      for (let i = 0; i < ids.length; i += 400) {
        const chunk = ids.slice(i, i + 400)
        const ph = chunk.map(() => '?').join(', ')
        const aggRows = db
          .prepare(
            `SELECT session_id, COUNT(*) AS cnt, MAX(id) AS max_id, MAX(time_updated) AS max_upd, SUM(LENGTH(data)) AS total_len
             FROM ${msgTable}
             WHERE session_id IN (${ph})
             GROUP BY session_id`
          )
          .all(...chunk) as Array<{
          session_id: string
          cnt: number
          max_id: string | number | null
          max_upd: number | null
          total_len: number | null
        }>
        for (const row of aggRows) {
          childSigBySession.set(
            row.session_id,
            `${row.cnt || 0}:${row.max_id ?? ''}:${row.max_upd || 0}:${row.total_len || 0}`
          )
        }
      }
    }

    const out: SessionMetrics[] = []
    const scanNowMs = Date.now()
    for (const sess of sessions) {
      const sessCacheKey = `${dbKey}\0${sess.id}`
      const childSig = childSigBySession.get(sess.id) || '0::0:0'
      const sessAuxSig = `${sess.time_busy || 0}:${sess.time_idle || 0}:${sess.title || ''}:${sess.model || ''}:${sess.directory || ''}|m:${childSig}`
      const sessSig = `${sess.time_updated || 0}:${sessAuxSig}`
      const sessBusyUnclosed = Boolean(
        sess.time_busy && (!sess.time_idle || sess.time_busy > sess.time_idle)
      )
      const sHit = opencodeSessionCache.get(sessCacheKey)
      if (
        sHit &&
        sHit.sig === sessSig &&
        !(opts?.requireFullTurns && sHit.compacted) &&
        !sessBusyUnclosed &&
        (!sHit.wasRunning || scanNowMs - sHit.cachedAt < 5_000)
      ) {
        if (sHit.session) {
          const stillRunning = Boolean(sHit.session.running && scanNowMs - sHit.session.updatedAt < 120_000)
          const copy = cloneSessionMetrics(sHit.session, stillRunning)!
          if (!stillRunning) {
            copy.hasLogRunningSignal = false
            delete copy.openTurnStartedAt
            delete copy.openTurnIndex
          }
          out.push(copy)
        }
        continue
      }

      if (!sessBusyUnclosed && (!sHit || (opts?.requireFullTurns && sHit.compacted))) {
        const pHit = persistentSessionCache.get(
          'opencode',
          `${dbPath}#${sess.id}`,
          0,
          sess.time_updated || 0,
          sessAuxSig,
          { requireFullTurns: opts?.requireFullTurns }
        )
        if (pHit.hit) {
          opencodeSessionCache.set(sessCacheKey, {
            sig: sessSig,
            cachedAt: scanNowMs,
            wasRunning: false,
            compacted: pHit.compacted,
            session: pHit.session ? cloneSessionMetrics(pHit.session, false) : null
          })
          if (pHit.session) out.push(pHit.session)
          continue
        }
      }

      const rows = msgStmt.all(sess.id) as OcMsgRow[]
      let turnCount = 0
      let model = normalizeModelName(sess.model)
      let title = extractCleanSessionTitle(sess.title) || ''
      let contextWindowTokens: number | undefined
      let contextWindowModel: string | undefined
      let latestUpdated = sess.time_updated || 0
      const turnUserStartByNum = new Map<number, number>()
      const steps: RawStep[] = []

      for (const r of rows) {
        if (r.time_updated > latestUpdated) latestUpdated = r.time_updated
        let d: Record<string, any>
        try {
          d = JSON.parse(r.data) as Record<string, any>
        } catch {
          continue
        }
        const role = r.type || d.role || (d.tokens?.output !== undefined ? 'assistant' : 'user')
        if (role === 'user' || role === 'synthetic') {
          turnCount++
          if (r.time_created > 0) {
            turnUserStartByNum.set(turnCount, r.time_created)
          }
          if (!title && role === 'user') {
            const cleaned = extractOpenCodeUserTitle(d)
            if (cleaned) title = cleaned
          }
          continue
        }
        if (role !== 'assistant') continue

        const rawModelId = String(d.modelID || d.model?.modelID || d.model?.id || '').trim()
        const rawProviderId = String(d.providerID || d.model?.providerID || '').trim()
        const m = normalizeModelName(rawModelId, rawProviderId)
        if (m) {
          if (model && model.toLowerCase() !== m.toLowerCase()) {
            // Clear prior model's window limit on switch unless this message reports a fresh limit.
            contextWindowTokens = undefined
            contextWindowModel = undefined
          }
          model = m
        }

        const rawLimit =
          parsePositiveContextWindow(d.model?.limit?.context) ??
          parsePositiveContextWindow(d.contextLimit)
        if (rawLimit !== undefined) {
          contextWindowTokens = rawLimit
          contextWindowModel = m || model
        }

        const tokens = (d.tokens && typeof d.tokens === 'object' ? d.tokens : {}) as Record<string, any>
        const cache = (tokens.cache && typeof tokens.cache === 'object' ? tokens.cache : {}) as Record<string, any>
        const time = (d.time && typeof d.time === 'object' ? d.time : {}) as Record<string, any>

        const created = typeof time.created === 'number' ? time.created : r.time_created
        const firstTok =
          typeof time.firstToken === 'number'
            ? time.firstToken
            : typeof time.streamed === 'number'
              ? time.streamed
              : undefined
        const completed = typeof time.completed === 'number' ? time.completed : undefined

        const input = Math.max(0, Number(tokens.input || 0))
        const cached = Math.max(0, Number(cache.read || 0))
        const cacheWrite = Math.max(0, Number(cache.write || 0))
        const output = Math.max(0, Number(tokens.output || 0)) + Math.max(0, Number(tokens.reasoning || 0))
        const reasoning = Math.max(0, Number(tokens.reasoning || 0))

        const ttftMs = firstTok && firstTok >= created ? firstTok - created : null
        const endTs = completed || (typeof time.streamed === 'number' ? time.streamed : r.time_updated)
        const durMs = endTs > created ? endTs - created : null
        const genMs = firstTok && endTs > firstTok ? endTs - firstTok : durMs
        const isLive = completed === undefined && Date.now() - r.time_updated < 15_000
        // Guard against unfinished messages falling back to stale r.time_updated for completed wallMs
        const hasReliableCompletion = typeof completed === 'number' && completed > 0 && created > 0 && completed >= created

        if (input + cached + output > 0 || isLive) {
          steps.push({
            turnIndex: Math.max(1, turnCount),
            startedAt: created,
            endedAt: endTs,
            wallStartedAt: hasReliableCompletion ? created : undefined,
            wallEndedAt: hasReliableCompletion ? completed : undefined,
            unreliableWallTime: !hasReliableCompletion,
            model: m || model,
            input,
            cached,
            cacheWrite,
            output,
            reasoning,
            ttftMs,
            durMs,
            genMs,
            live: isLive
          })
        }
      }

      const turnWallBounds = new Map<number, TurnWallBound>()
      for (const [tNum, uStart] of turnUserStartByNum.entries()) {
        if (uStart > 0) turnWallBounds.set(tNum, { startedAt: uStart })
      }

      const nowMs = Date.now()
      const busyUnclosed = Boolean(
        sess.time_busy && (!sess.time_idle || sess.time_busy > sess.time_idle)
      )
      const busyFresh = busyUnclosed && nowMs - Math.max(latestUpdated, sess.time_busy || 0) < 120_000
      const liveStep = [...steps].reverse().find((s) => s.live)
      const isBusy = busyFresh || Boolean(liveStep)
      const lastStepTurnIdx = steps.length > 0 ? steps[steps.length - 1].turnIndex : 0
      const currentTurnIdx = Math.max(1, turnCount, lastStepTurnIdx)
      // Stay on the current active turn during busy tool/step gaps instead of fabricating lastStep + 1.
      const openTurnIndex = liveStep
        ? liveStep.turnIndex
        : busyFresh
          ? currentTurnIdx
          : 0
      const openTurnStartedAt = liveStep
        ? turnUserStartByNum.get(liveStep.turnIndex) || liveStep.startedAt || 0
        : busyFresh
          ? turnUserStartByNum.get(openTurnIndex) || sess.time_busy || 0
          : 0

      const boundContextWindow =
        contextWindowTokens !== undefined &&
        (!contextWindowModel || !model || contextWindowModel.toLowerCase() === model.toLowerCase())
          ? contextWindowTokens
          : undefined

      const built = buildSessionMetrics({
        source: 'opencode',
        sessionId: sess.id,
        title: resolveSessionTitle(title, sess.directory || undefined, `OpenCode ${sess.id.slice(0, 8)}`),
        cwd: sess.directory || undefined,
        model,
        contextWindowTokens: boundContextWindow,
        updatedAt: latestUpdated,
        running: isBusy,
        turnCount,
        steps,
        turnWallBounds,
        openTurnStartedAt,
        openTurnIndex,
        hasLogRunningSignal: isBusy && openTurnStartedAt > 0
      })
      opencodeSessionCache.set(sessCacheKey, {
        sig: sessSig,
        cachedAt: nowMs,
        wasRunning: Boolean(built?.running),
        compacted: false,
        session: built ? cloneSessionMetrics(built) : null
      })
      if (!isBusy && !sessBusyUnclosed && latestUpdated > 0 && nowMs - latestUpdated >= 10_000) {
        persistentSessionCache.set(
          'opencode',
          `${dbPath}#${sess.id}`,
          0,
          sess.time_updated || 0,
          sessAuxSig,
          built,
          nowMs
        )
      }
      if (built) out.push(built)
    }
    if (opts?.requireFullTurns) {
      // Evict stale whole-query snapshots that may still hold compacted 1-turn copies
      opencodeDbCache.clear()
    } else {
      opencodeDbCache.set(cacheKey, {
        sig,
        cachedAt: Date.now(),
        hasRunning: out.some((s) => s.running),
        sessions: out
      })
    }
    return out.map((s) => cloneSessionMetrics(s)!)
  } catch {
    return []
  } finally {
    try {
      db.close()
    } catch {
      /* ignore */
    }
  }
}

export function getOpenCodeWatchDir(homeDir = defaultHomeDir(), override?: string): string | null {
  const p = defaultOpenCodeDbPath(homeDir, override)
  const dir = path.dirname(p)
  return statSafe(dir)?.isDirectory() ? dir : null
}
