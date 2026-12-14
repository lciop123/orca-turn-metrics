import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import type { SessionMetrics } from '../protocol.ts'
import {
  LruCache,
  buildSessionMetrics,
  cloneSessionMetrics,
  defaultHomeDir,
  extractCleanSessionTitle,
  matchesPriorityId,
  normFsPath,
  normalizeModelName,
  normalizePriorityIds,
  resolveSessionTitle,
  statSafe,
  type RawStep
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

export function defaultOpenCodeDbPath(homeDir = defaultHomeDir(), override?: string): string {
  if (override && override.trim()) return override.trim()
  const dataHome = (process.env.XDG_DATA_HOME ?? '').trim()
  const base = dataHome || path.join(homeDir, '.local', 'share')
  return path.join(base, 'opencode', 'opencode.db')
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

function escapeSqlLike(val: string): string {
  return val.replace(/[\\%_]/g, (ch) => `\\${ch}`)
}

function extractOpenCodeUserText(d: Record<string, any>): string {
  if (typeof d.content === 'string' && d.content.trim()) return d.content.trim()
  if (typeof d.text === 'string' && d.text.trim()) return d.text.trim()
  if (typeof d.summary?.title === 'string' && d.summary.title.trim()) return d.summary.title.trim()
  const parts = Array.isArray(d.parts) ? d.parts : Array.isArray(d.content) ? d.content : []
  for (const part of parts) {
    if (typeof part === 'string' && part.trim()) return part.trim()
    if (part && typeof part === 'object' && typeof part.text === 'string' && part.text.trim()) {
      return part.text.trim()
    }
  }
  return ''
}

export function scanOpenCodeSessions(
  homeDir = defaultHomeDir(),
  dbOverride?: string,
  limit = 8,
  maxAgeMs = 14 * 86_400_000,
  priorityIds: string[] = []
): SessionMetrics[] {
  const dbPath = defaultOpenCodeDbPath(homeDir, dbOverride)
  const mainSt = statSafe(dbPath)
  if (!mainSt || !mainSt.isFile()) return []

  const normPrio = normalizePriorityIds(priorityIds)
  const prioKey = normPrio.length ? [...normPrio].sort().join(',') : ''
  const sig = dbSig(dbPath)
  const cacheKey = `${normFsPath(dbPath)}|${limit}|${maxAgeMs}|${prioKey}`
  const hit = opencodeDbCache.get(cacheKey)
  if (hit && hit.sig === sig && (!hit.hasRunning || Date.now() - hit.cachedAt < 5_000)) {
    const nowMs = Date.now()
    return hit.sessions.map((s) =>
      cloneSessionMetrics(s, s.running && nowMs - s.updatedAt < 120_000)!
    )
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

    if (normPrio.length) {
      const seenIds = new Set(sessions.map((s) => s.id.toLowerCase()))
      const missingPrio = normPrio.filter((pid) => !sessions.some((s) => matchesPriorityId(s.id, [pid])))
      if (missingPrio.length) {
        const placeholders = missingPrio.map(() => '?').join(', ')
        const exactRows = db
          .prepare(
            `SELECT id, directory, title, model, time_updated, time_busy, time_idle
             FROM ${sessionTable}
             WHERE lower(id) IN (${placeholders})`
          )
          .all(...missingPrio) as OcSessionRow[]
        for (const row of exactRows) {
          const low = row.id.toLowerCase()
          if (!seenIds.has(low)) {
            seenIds.add(low)
            sessions.push(row)
          }
        }
        const stillMissing = missingPrio.filter(
          (pid) => pid.length >= 8 && !sessions.some((s) => matchesPriorityId(s.id, [pid]))
        )
        if (stillMissing.length) {
          const prefixStmt = db.prepare(
            `SELECT id, directory, title, model, time_updated, time_busy, time_idle
             FROM ${sessionTable}
             WHERE lower(id) LIKE ? ESCAPE '\\'
             ORDER BY time_updated DESC
             LIMIT 4`
          )
          for (const pid of stillMissing.slice(0, 12)) {
            const prefRows = prefixStmt.all(`${escapeSqlLike(pid)}%`) as OcSessionRow[]
            for (const row of prefRows) {
              const low = row.id.toLowerCase()
              if (!seenIds.has(low)) {
                seenIds.add(low)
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

    const out: SessionMetrics[] = []
    for (const sess of sessions) {
      const rows = msgStmt.all(sess.id) as OcMsgRow[]
      let turnCount = 0
      let model = normalizeModelName(sess.model)
      let title = extractCleanSessionTitle(sess.title) || ''
      let contextWindowTokens: number | undefined
      let latestUpdated = sess.time_updated || 0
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
          if (!title && role === 'user') {
            const cleaned = extractCleanSessionTitle(extractOpenCodeUserText(d))
            if (cleaned) title = cleaned
          }
          continue
        }
        if (role !== 'assistant') continue

        const rawLimit = Number(d.model?.limit?.context || d.contextLimit || 0)
        if (Number.isFinite(rawLimit) && rawLimit >= 1024) {
          contextWindowTokens = Math.round(rawLimit)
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
        const m = normalizeModelName(d.modelID || d.model?.modelID || d.model?.id)
        if (m) model = m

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

        if (input + cached + output > 0 || isLive) {
          steps.push({
            turnIndex: Math.max(1, turnCount),
            startedAt: created,
            endedAt: endTs,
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

      const nowMs = Date.now()
      const busyUnclosed = Boolean(
        sess.time_busy && (!sess.time_idle || sess.time_busy > sess.time_idle)
      )
      const busyFresh = busyUnclosed && nowMs - Math.max(latestUpdated, sess.time_busy || 0) < 120_000
      const isBusy = busyFresh || steps.some((s) => s.live)

      const built = buildSessionMetrics({
        source: 'opencode',
        sessionId: sess.id,
        title: resolveSessionTitle(title, sess.directory || undefined, `OpenCode ${sess.id.slice(0, 8)}`),
        cwd: sess.directory || undefined,
        model,
        contextWindowTokens,
        updatedAt: latestUpdated,
        running: isBusy,
        turnCount,
        steps
      })
      if (built) out.push(built)
    }
    opencodeDbCache.set(cacheKey, {
      sig,
      cachedAt: Date.now(),
      hasRunning: out.some((s) => s.running),
      sessions: out
    })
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
