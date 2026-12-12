import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { annotateCacheExpiryTurns } from '../cache-health.ts'
import {
  calcCachePct,
  type AgentSource,
  type ContextSnapshot,
  type SessionMetrics,
  type TurnMetric
} from '../protocol.ts'

export interface RawStep {
  turnIndex: number
  startedAt: number
  endedAt: number
  model?: string
  input: number
  cached: number
  cacheWrite: number
  output: number
  reasoning: number
  ttftMs?: number | null
  durMs?: number | null
  genMs?: number | null
  live?: boolean
}

export function defaultHomeDir(): string {
  return os.homedir()
}

export function orcaAppDataRoots(homeDir = defaultHomeDir()): string[] {
  const roots: string[] = []
  const isDefaultHome = normFsPath(homeDir) === normFsPath(defaultHomeDir())
  if (process.platform === 'win32') {
    const appData = isDefaultHome
      ? process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming')
      : path.join(homeDir, 'AppData', 'Roaming')
    roots.push(path.join(appData, 'orca'))
  } else if (process.platform === 'darwin') {
    roots.push(path.join(homeDir, 'Library', 'Application Support', 'orca'))
  } else {
    const xdg = isDefaultHome
      ? process.env.XDG_CONFIG_HOME || path.join(homeDir, '.config')
      : path.join(homeDir, '.config')
    roots.push(path.join(xdg, 'orca'))
  }
  return [...new Set(roots)]
}

export function statSafe(p: string): fs.Stats | null {
  try {
    return fs.statSync(p)
  } catch {
    return null
  }
}

export function walkFiles(
  dir: string,
  pred: (fullPath: string) => boolean,
  out: string[] = []
): string[] {
  if (!fs.existsSync(dir)) return out
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name)
    if (ent.isDirectory()) walkFiles(full, pred, out)
    else if (ent.isFile() && pred(full)) out.push(full)
  }
  return out
}

export function listRecentFiles(
  files: string[],
  maxFiles: number,
  maxAgeMs = 30 * 86_400_000
): Array<{ file: string; mtimeMs: number; size: number }> {
  const cutoff = Date.now() - maxAgeMs
  const items: Array<{ file: string; mtimeMs: number; size: number }> = []
  for (const file of files) {
    const st = statSafe(file)
    if (!st || !st.isFile() || st.size <= 0) continue
    if (st.mtimeMs < cutoff) continue
    items.push({ file, mtimeMs: st.mtimeMs, size: st.size })
  }
  items.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return items.slice(0, maxFiles)
}

export function parseIsoMs(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v)) {
    return v > 1e12 ? Math.round(v) : Math.round(v * 1000)
  }
  if (typeof v === 'string' && v) {
    const t = Date.parse(v)
    if (Number.isFinite(t)) return t
  }
  return 0
}

export function normFsPath(p?: string | null): string {
  let s = (p || '').replace(/^file:\/\//i, '')
  try {
    if (/%[0-9a-f]{2}/i.test(s)) s = decodeURIComponent(s)
  } catch {
    /* keep raw string */
  }
  return s
    .replace(/^\/([A-Za-z]:\/)/, '$1')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase()
}

export function isPathInside(target?: string | null, root?: string | null): boolean {
  const t = normFsPath(target)
  const r = normFsPath(root)
  if (!t || !r) return false
  return t === r || t.startsWith(`${r}/`)
}

export function normalizeModelName(raw?: string | null): string | undefined {
  let m = String(raw || '').trim()
  if (!m || m === '<synthetic>' || m === 'unknown') return undefined
  m = m
    .replace(/\[\d+[km]\]$/i, '')
    .replace(/:(free|beta|latest)$/i, '')
    .replace(/@[a-z0-9-]+$/i, '')
  if (m.includes('/')) {
    const parts = m.split('/').filter(Boolean)
    m = parts[parts.length - 1] || m
  }
  m = m.replace(/-\d{4}-\d{2}-\d{2}$/, '').replace(/-20\d{6}$/, '')
  return m
}

export function cleanTitle(raw?: string | null, fallback = '未命名会话'): string {
  const s = String(raw || '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!s) return fallback
  return s.length > 48 ? `${s.slice(0, 47)}…` : s
}

export function effectiveGenMs(
  ttftMs: number | null | undefined,
  durMs: number | null | undefined,
  explicitGenMs?: number | null
): number | null {
  if (explicitGenMs != null && explicitGenMs > 0) return explicitGenMs
  if (durMs == null || durMs <= 0) return null
  if (ttftMs != null && ttftMs >= 0) {
    const win = durMs - ttftMs
    if (win >= 300) return win
  }
  return durMs
}

export function buildSessionMetrics(params: {
  source: AgentSource
  sessionId: string
  title: string
  cwd?: string
  branch?: string
  model?: string
  updatedAt: number
  running?: boolean
  turnCount: number
  steps: RawStep[]
  skipCacheExpiryDetection?: boolean
}): SessionMetrics | null {
  const { steps } = params
  if (!steps.length && params.turnCount <= 0) return null

  const byTurn = new Map<number, RawStep[]>()
  let totIn = 0
  let totCached = 0
  let totWrite = 0
  let totOut = 0
  let totReas = 0
  let lastModel = params.model

  for (const st of steps) {
    totIn += Math.max(0, st.input)
    totCached += Math.max(0, st.cached)
    totWrite += Math.max(0, st.cacheWrite)
    totOut += Math.max(0, st.output)
    totReas += Math.max(0, st.reasoning)
    if (st.model) lastModel = st.model

    const tidx = Math.max(1, st.turnIndex)
    const list = byTurn.get(tidx)
    if (list) list.push(st)
    else byTurn.set(tidx, [st])
  }

  const turns: TurnMetric[] = []
  const sortedTurnNums = [...byTurn.keys()].sort((a, b) => a - b)

  for (const tidx of sortedTurnNums) {
    const grp = byTurn.get(tidx) || []
    let tIn = 0
    let tCached = 0
    let tWrite = 0
    let tOut = 0
    let tReas = 0
    let startedAt = grp[0]?.startedAt || 0
    let endedAt = grp[0]?.endedAt || 0
    let tModel = grp[0]?.model
    let firstTtft: number | null = null
    let sumGenMs = 0
    let sumDurMs = 0
    let timedOut = 0
    let timedGenMs = 0
    let live = false

    for (const s of grp) {
      tIn += Math.max(0, s.input)
      tCached += Math.max(0, s.cached)
      tWrite += Math.max(0, s.cacheWrite)
      tOut += Math.max(0, s.output)
      tReas += Math.max(0, s.reasoning)
      if (s.startedAt > 0 && (startedAt === 0 || s.startedAt < startedAt)) startedAt = s.startedAt
      if (s.endedAt > endedAt) endedAt = s.endedAt
      if (s.model) tModel = s.model
      if (s.live) live = true
      if (firstTtft === null && s.ttftMs != null && Number.isFinite(s.ttftMs) && s.ttftMs >= 0) {
        firstTtft = s.ttftMs
      }
      if (s.durMs != null && s.durMs > 0) sumDurMs += s.durMs
      const gMs = effectiveGenMs(s.ttftMs, s.durMs, s.genMs)
      if (gMs != null && gMs > 0) {
        sumGenMs += gMs
        if (s.output > 0) {
          timedOut += s.output
          timedGenMs += gMs
        }
      }
    }

    const firstCall =
      grp.find((s) => Math.max(0, s.input) + Math.max(0, s.cached) + Math.max(0, s.cacheWrite) > 0) ||
      grp[0]
    const lastCall =
      [...grp]
        .reverse()
        .find(
          (s) =>
            Math.max(0, s.input) +
              Math.max(0, s.cached) +
              Math.max(0, s.cacheWrite) +
              Math.max(0, s.output) >
            0
        ) || grp[grp.length - 1]

    const entryInput = firstCall ? Math.max(0, firstCall.input) : 0
    const entryCached = firstCall ? Math.max(0, firstCall.cached) : 0
    const entryCacheWrite = firstCall ? Math.max(0, firstCall.cacheWrite) : 0
    const endContextTokens = lastCall
      ? Math.max(0, lastCall.input) +
        Math.max(0, lastCall.cached) +
        Math.max(0, lastCall.cacheWrite) +
        Math.max(0, lastCall.output)
      : 0

    const tps = timedOut > 0 && timedGenMs > 0 ? timedOut / (timedGenMs / 1000) : null
    turns.push({
      turnIndex: tidx,
      startedAt,
      endedAt,
      model: tModel,
      input: tIn,
      cached: tCached,
      cacheWrite: tWrite,
      output: tOut,
      reasoning: tReas,
      ttftMs: firstTtft,
      genMs: sumGenMs > 0 ? sumGenMs : null,
      durMs: sumDurMs > 0 ? sumDurMs : null,
      tps,
      live,
      entryInput,
      entryCached,
      entryCacheWrite,
      endContextTokens
    })
  }

  if (!params.skipCacheExpiryDetection) {
    annotateCacheExpiryTurns(turns)
  }

  const lastStep = steps[steps.length - 1]
  const latestContext: ContextSnapshot | null = lastStep
    ? {
        input: Math.max(0, lastStep.input),
        cached: Math.max(0, lastStep.cached),
        cacheWrite: Math.max(0, lastStep.cacheWrite),
        output: Math.max(0, lastStep.output),
        reasoning: Math.max(0, lastStep.reasoning),
        totalTokens:
          Math.max(0, lastStep.input) +
          Math.max(0, lastStep.cached) +
          Math.max(0, lastStep.cacheWrite) +
          Math.max(0, lastStep.output),
        cachePct: calcCachePct(lastStep.input, lastStep.cached, lastStep.cacheWrite)
      }
    : null

  const timedTurns = turns.filter((t) => t.tps != null && t.genMs != null && t.output > 0)
  const avgTps =
    timedTurns.length > 0
      ? timedTurns.reduce((s, t) => s + t.output, 0) /
        (timedTurns.reduce((s, t) => s + (t.genMs || 0), 0) / 1000)
      : null

  const ttftTurns = turns.filter((t) => t.ttftMs != null)
  const avgTtftMs =
    ttftTurns.length > 0
      ? ttftTurns.reduce((s, t) => s + (t.ttftMs || 0), 0) / ttftTurns.length
      : null

  const turnsNewestFirst = [...turns].reverse().slice(0, 30)
  const effectiveTurnCount = Math.max(params.turnCount, turns.length)

  return {
    key: `${params.source}:${params.sessionId}`,
    source: params.source,
    sessionId: params.sessionId,
    title: cleanTitle(params.title),
    cwd: params.cwd,
    branch: params.branch,
    model: lastModel,
    updatedAt: params.updatedAt,
    running: Boolean(params.running),
    turnCount: effectiveTurnCount,
    totals: {
      input: totIn,
      cached: totCached,
      cacheWrite: totWrite,
      output: totOut,
      reasoning: totReas,
      totalTokens: totIn + totCached + totWrite + totOut,
      cachePct: calcCachePct(totIn, totCached, totWrite)
    },
    latestTurn: turnsNewestFirst[0] || null,
    latestContext,
    avgTps: avgTps && Number.isFinite(avgTps) ? avgTps : null,
    avgTtftMs: avgTtftMs && Number.isFinite(avgTtftMs) ? avgTtftMs : null,
    turns: turnsNewestFirst
  }
}
