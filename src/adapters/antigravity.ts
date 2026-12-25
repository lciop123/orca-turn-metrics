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
  normalizeModelName,
  orcaAppDataRoots,
  parseAdapterPriorityQuery,
  parseIsoMs,
  parseItemsCooperatively,
  resolveEffectiveUpdatedAt,
  resolveSessionTitle,
  rootsCacheKey,
  selectPriorityFiles,
  statBigIntSafe,
  statSafe,
  type AdapterPriorityInput,
  type DiscoveredFileItem,
  type RawStep,
  type TurnWallBound
} from './common.ts'

export type StepTiming = { startMs?: number; firstMs?: number; endMs?: number; ttftMs?: number; genMs?: number; durMs?: number }
export type AgyDbInfo = { cwd?: string; timings: Map<number, StepTiming> }

function readVarint(buf: Uint8Array, pos: number): [number, number] {
  let res = 0n
  let shift = 0n
  while (pos < buf.length) {
    const b = buf[pos++]
    res |= BigInt(b & 0x7f) << shift
    if ((b & 0x80) === 0) return [Number(res), pos]
    shift += 7n
  }
  return [Number(res), pos]
}

function asTimestampMs(buf: Uint8Array): number | undefined {
  let pos = 0
  let sec = 0
  let nanos = 0
  while (pos < buf.length) {
    const [tag, p1] = readVarint(buf, pos)
    pos = p1
    const fn = tag >>> 3
    const wt = tag & 7
    if (wt === 0) {
      const [v, p2] = readVarint(buf, pos)
      pos = p2
      if (fn === 1) sec = v
      else if (fn === 2) nanos = v
    } else break
  }
  return sec > 1e9 && sec < 3e9 ? Math.round(sec * 1000 + nanos / 1e6) : undefined
}

function parseStepMetadata(buf: Uint8Array): StepTiming {
  let pos = 0
  const tsMap = new Map<number, number>()
  while (pos < buf.length) {
    const [tag, p1] = readVarint(buf, pos)
    pos = p1
    const fn = tag >>> 3
    const wt = tag & 7
    if (wt === 0) [, pos] = readVarint(buf, pos)
    else if (wt === 2) {
      const [len, p2] = readVarint(buf, pos)
      pos = p2
      const sub = buf.subarray(pos, pos + len)
      pos += len
      if (fn === 1 || fn === 6 || fn === 7 || fn === 8) {
        const ms = asTimestampMs(sub)
        if (ms) tsMap.set(fn, ms)
      }
    } else if (wt === 1) pos += 8
    else if (wt === 5) pos += 4
    else break
  }
  const startMs = tsMap.get(1)
  const firstMs = tsMap.get(6)
  const endMs = tsMap.get(7) || tsMap.get(8)
  const ttftMs = startMs && firstMs && firstMs >= startMs ? firstMs - startMs : undefined
  const durMs = startMs && endMs && endMs >= startMs ? endMs - startMs : undefined
  const genMs = firstMs && endMs && endMs > firstMs ? endMs - firstMs : undefined
  return { startMs, firstMs, endMs, ttftMs, genMs, durMs }
}

const dbMemo = new LruCache<string, { sig: string; info: AgyDbInfo }>(512)
const req = createRequire(import.meta.url)

function isOrcaScratchPath(p: string): boolean {
  const low = p.replace(/\\/g, '/').toLowerCase()
  return low.includes('/orca/chat-scratch/') || low.includes('/orca/acp-tool-free/')
}

function readAntigravityDb(transcriptPath: string, convId: string): AgyDbInfo {
  const timings = new Map<number, StepTiming>()
  const dbPath = path.resolve(path.dirname(transcriptPath), '../../../../conversations', `${convId}.db`)
  if (!fs.existsSync(dbPath)) return { timings }
  try {
    const dbStat = fs.statSync(dbPath)
    const walPath = `${dbPath}-wal`
    const walStat = statSafe(walPath)
    const sig = `${dbStat.size}:${Math.round(dbStat.mtimeMs)}:${walStat?.size || 0}:${Math.round(walStat?.mtimeMs || 0)}`
    const hit = dbMemo.get(dbPath)
    if (hit && hit.sig === sig) return hit.info

    const { DatabaseSync } = req('node:sqlite') as { DatabaseSync: new (p: string, o: object) => any }
    const db = new DatabaseSync(dbPath, { open: true, readOnly: true })
    let cwd: string | undefined
    try {
      const meta = db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id='main'").get() as
        | { data?: Uint8Array }
        | undefined
      if (meta?.data) {
        const str = Buffer.from(meta.data).toString('utf8')
        const matches = [...str.matchAll(/file:\/\/(\/(?:[A-Za-z]:)?[^\x00-\x1f"<>|]+)/g)]
        let fallbackCwd: string | undefined
        for (const m of matches) {
          if (!m[1]) continue
          let decoded = m[1].replace(/^\/([A-Za-z]:)/, '$1').trim()
          // Trim trailing protobuf delimiters if two file:// URIs appeared back-to-back
          const colonFileIdx = decoded.indexOf(':Xfile://')
          if (colonFileIdx > 0) decoded = decoded.slice(0, colonFileIdx)
          try {
            if (/%[0-9a-f]{2}/i.test(decoded)) decoded = decodeURIComponent(decoded)
          } catch {
            /* ignore */
          }
          if (!decoded) continue
          if (!fallbackCwd) fallbackCwd = decoded
          if (!isOrcaScratchPath(decoded)) {
            cwd = decoded
            break
          }
        }
        if (!cwd && fallbackCwd) cwd = fallbackCwd
      }
      const rows = db.prepare('SELECT idx, metadata FROM steps').all() as {
        idx: number
        metadata?: Uint8Array
      }[]
      for (const r of rows) {
        if (r.metadata) timings.set(Number(r.idx), parseStepMetadata(r.metadata))
      }
    } finally {
      db.close()
    }
    const info: AgyDbInfo = { cwd, timings }
    dbMemo.set(dbPath, { sig, info })
    return info
  } catch {
    return { timings }
  }
}

function extractWorkspaceFromText(text: string): string | undefined {
  const mCmd = text.match(/Command Working Directory:\s*([^\r\n"<]+)/)
  if (mCmd?.[1]?.trim() && !isOrcaScratchPath(mCmd[1].trim())) return mCmd[1].trim()

  const wsBlock = text.match(/Active Workspaces:\s*\n((?:\s*-\s*[^\r\n"<]+\n?)+)/)
  if (wsBlock?.[1]) {
    const entries = wsBlock[1]
      .split('\n')
      .map((l) => l.replace(/^\s*-\s*/, '').trim())
      .filter(Boolean)
    const primary = entries.find((e) => !isOrcaScratchPath(e))
    if (primary) return primary
    if (entries[0]) return entries[0]
  }
  return mCmd?.[1]?.trim()
}

const INTERNAL_ORCA_HELPER_PROMPT_RES = [
  /^Generate a short git branch name that summarizes the coding task described below\.\r?\nOutput ONLY the branch name on a single line, nothing else\.(?:\r?\n|$)/i,
  /^Name this chat from the user's first request\.(?:\r?\n|$)/i,
  /^Clean up text someone dictated by voice\.(?:\r?\n|$)/i
]

function isInternalOrcaHelperPrompt(raw: string): boolean {
  const cleaned = raw.replace(/^\uFEFF/, '').trim()
  if (!cleaned) return false
  return INTERNAL_ORCA_HELPER_PROMPT_RES.some((re) => re.test(cleaned))
}

function extractRawUserRequestText(row: Record<string, unknown>, rawLine: string): string {
  for (const field of ['content', 'text', 'message', 'prompt', 'user_input']) {
    const val = row[field]
    if (typeof val === 'string' && val.trim()) {
      const m = val.match(/<USER_REQUEST\b[^>]*>\s*([\s\S]*?)(?:<\/USER_REQUEST>|$)/i)
      return (m?.[1] ?? val).trim()
    }
  }
  const unescaped = rawLine.replace(/\\r/g, '').replace(/\\n/g, '\n').replace(/\\"/g, '"')
  const m = unescaped.match(/<USER_REQUEST\b[^>]*>\s*([\s\S]*?)(?:<\/USER_REQUEST>|$)/i)
  return m?.[1]?.trim() || ''
}

function extractRequestTitle(row: Record<string, unknown>, rawLine: string): string | null {
  for (const field of ['content', 'text', 'message', 'prompt', 'user_input']) {
    const val = row[field]
    if (typeof val === 'string' && val.trim()) {
      const cleaned = extractCleanSessionTitle(val)
      if (cleaned) return cleaned
    }
  }
  const unescaped = rawLine.replace(/\\r/g, '').replace(/\\n/g, '\n').replace(/\\"/g, '"')
  const m = unescaped.match(/<USER_REQUEST\b[^>]*>\s*([\s\S]*?)(?:<\/USER_REQUEST>|$)/i)
  if (m?.[1]) {
    return extractCleanSessionTitle(m[1])
  }
  return null
}

interface BrainDirCacheEntry {
  dir: string
  mtimeNs: bigint
  rev: number
  items: DiscoveredFileItem[]
  /** Recent conversation dirs without a transcript_full.jsonl yet (e.g., brand-new chat). */
  pendingConvDirs: Array<{ convDir: string; hasShort: boolean }>
}

const AGY_FULL_RESTAT_MS = 10_000
const brainRootsCache = new LruCache<
  string,
  { agySessionsSig: string; cliBrainExists: boolean; brainDirs: string[]; pendingBrainDirs: string[] }
>(16)
const brainDirEntries = new LruCache<string, BrainDirCacheEntry>(256)
const agySortedSnapshotCache = new LruCache<
  string,
  { dirSig: string; lastFullRestatAt: number; allFiles: string[]; sortedItems: DiscoveredFileItem[] }
>(16)

function probeConvTranscript(convDir: string): { item: DiscoveredFileItem | null; isFull: boolean } {
  const logsDir = path.join(convDir, '.system_generated', 'logs')
  const fullPath = path.join(logsDir, 'transcript_full.jsonl')
  const fullSt = statSafe(fullPath)
  if (fullSt && fullSt.isFile() && fullSt.size > 0) {
    return { item: { file: fullPath, mtimeMs: fullSt.mtimeMs, size: fullSt.size }, isFull: true }
  }
  const shortPath = path.join(logsDir, 'transcript.jsonl')
  const shortSt = statSafe(shortPath)
  if (shortSt && shortSt.isFile() && shortSt.size > 0) {
    return { item: { file: shortPath, mtimeMs: shortSt.mtimeMs, size: shortSt.size }, isFull: false }
  }
  return { item: null, isFull: false }
}

function discoverBrainDirs(homeDir: string): string[] {
  const cliBrain = path.join(homeDir, '.gemini', 'antigravity-cli', 'brain')
  const cliSt = statBigIntSafe(cliBrain)
  const cliBrainExists = Boolean(cliSt?.isDirectory())

  const appRoots = orcaAppDataRoots(homeDir)
  const agySessionDirs: Array<{ dir: string; mtimeNs: bigint }> = []
  for (const appRoot of appRoots) {
    const agySessions = path.join(appRoot, 'agy-sessions')
    const st = statBigIntSafe(agySessions)
    if (st?.isDirectory()) {
      agySessionDirs.push({ dir: agySessions, mtimeNs: st.mtimeNs })
    }
  }
  const agySessionsSig = agySessionDirs.map((d) => `${d.dir}:${d.mtimeNs}`).join('|')
  const homeKey = exactFsKey(homeDir)
  const cached = brainRootsCache.get(homeKey)
  if (cached && cached.agySessionsSig === agySessionsSig && cached.cliBrainExists === cliBrainExists) {
    if (cached.pendingBrainDirs.length > 0) {
      const remaining: string[] = []
      for (const b of cached.pendingBrainDirs) {
        if (statSafe(b)?.isDirectory()) cached.brainDirs.push(b)
        else remaining.push(b)
      }
      cached.pendingBrainDirs = remaining
    }
    return cached.brainDirs
  }

  const dirs: string[] = []
  const pendingBrainDirs: string[] = []
  if (cliBrainExists) dirs.push(cliBrain)
  for (const { dir: agySessions } of agySessionDirs) {
    try {
      for (const ent of fs.readdirSync(agySessions, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue
        const b = path.join(agySessions, ent.name, 'brain')
        if (statSafe(b)?.isDirectory()) dirs.push(b)
        else pendingBrainDirs.push(b)
      }
    } catch {
      /* ignore */
    }
  }
  brainRootsCache.set(homeKey, {
    agySessionsSig,
    cliBrainExists,
    brainDirs: dirs,
    pendingBrainDirs
  })
  return dirs
}

function scanBrainDir2Level(brainDir: string, nowMs: number): BrainDirCacheEntry | null {
  const bSt = statBigIntSafe(brainDir)
  if (!bSt || !bSt.isDirectory()) return null
  const key = exactFsKey(brainDir)
  const hit = brainDirEntries.get(key)
  if (hit && hit.mtimeNs === bSt.mtimeNs) {
    // Re-probe only recent pending conversation dirs (brand-new chats waiting for first transcript write)
    if (hit.pendingConvDirs.length > 0) {
      const stillPending: Array<{ convDir: string; hasShort: boolean }> = []
      for (const p of hit.pendingConvDirs) {
        const probed = probeConvTranscript(p.convDir)
        if (probed.item) {
          const existingIdx = hit.items.findIndex(
            (x) => exactFsKey(path.dirname(x.file)) === exactFsKey(path.dirname(probed.item!.file))
          )
          if (existingIdx >= 0) {
            if (hit.items[existingIdx].file !== probed.item.file) hit.rev++
            hit.items[existingIdx] = probed.item
          } else {
            hit.items.push(probed.item)
            hit.rev++
          }
          if (!probed.isFull) stillPending.push({ convDir: p.convDir, hasShort: true })
        } else {
          const cSt = statSafe(p.convDir)
          if (cSt && nowMs - cSt.mtimeMs < 600_000) {
            stillPending.push(p)
          }
        }
      }
      hit.pendingConvDirs = stillPending
    }
    return hit
  }

  const items: DiscoveredFileItem[] = []
  const pendingConvDirs: Array<{ convDir: string; hasShort: boolean }> = []
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(brainDir, { withFileTypes: true })
  } catch {
    return null
  }
  for (const ent of entries) {
    if (!ent.isDirectory()) continue
    const convDir = path.join(brainDir, ent.name)
    const probed = probeConvTranscript(convDir)
    if (probed.item) {
      items.push(probed.item)
      if (!probed.isFull && nowMs - probed.item.mtimeMs < 600_000) {
        pendingConvDirs.push({ convDir, hasShort: true })
      }
    } else {
      const cSt = statSafe(convDir)
      if (cSt && nowMs - cSt.mtimeMs < 600_000) {
        pendingConvDirs.push({ convDir, hasShort: false })
      }
    }
  }
  const entry: BrainDirCacheEntry = {
    dir: brainDir,
    mtimeNs: bSt.mtimeNs,
    rev: 0,
    items,
    pendingConvDirs: pendingConvDirs.slice(0, 16)
  }
  brainDirEntries.set(key, entry)
  return entry
}

const sessionCache = new LruCache<
  string,
  {
    sig: string
    openTurnActivityMs: number
    openTurnStartMs: number
    openTurnIndex: number
    compacted?: boolean
    session: SessionMetrics | null
  }
>(512)

export function clearAntigravityCache(): void {
  sessionCache.clear()
  dbMemo.clear()
  brainRootsCache.clear()
  brainDirEntries.clear()
  agySortedSnapshotCache.clear()
}

function isAntigravitySessionRunning(
  updatedAt: number,
  openTurnActivityMs: number,
  nowMs = Date.now()
): boolean {
  if (openTurnActivityMs > 0 && nowMs - openTurnActivityMs < 120_000) return true
  return updatedAt > 0 && nowMs - updatedAt < 8000
}

export function parseAntigravityFile(
  filePath: string,
  mtimeMs: number,
  opts?: { requireFullTurns?: boolean }
): SessionMetrics | null {
  const normPath = filePath.replace(/\\/g, '/')
  const convMatch = normPath.match(/\/brain\/([^/]+)\/\.system_generated\//)
  const convId = convMatch?.[1] || path.basename(path.dirname(filePath))
  const dbPath = path.resolve(path.dirname(filePath), '../../../../conversations', `${convId}.db`)
  const dbSt = statSafe(dbPath)
  const walSt = statSafe(`${dbPath}-wal`)
  const st = statSafe(filePath)
  if (!st) return null

  const auxSig = `${dbSt?.size || 0}:${Math.round(dbSt?.mtimeMs || 0)}:${walSt?.size || 0}:${Math.round(walSt?.mtimeMs || 0)}`
  const sig = `${st.size}:${Math.round(st.mtimeMs)}:${auxSig}`
  const cached = sessionCache.get(filePath)
  if (cached && cached.sig === sig && !(opts?.requireFullTurns && cached.compacted)) {
    const nowMs = Date.now()
    const logOpen = Boolean(
      cached.openTurnActivityMs > 0 &&
        cached.openTurnStartMs > 0 &&
        nowMs - cached.openTurnActivityMs < 120_000
    )
    const copy = cloneSessionMetrics(
      cached.session,
      cached.session
        ? isAntigravitySessionRunning(cached.session.updatedAt, cached.openTurnActivityMs, nowMs)
        : undefined
    )
    if (copy) {
      copy.hasLogRunningSignal = logOpen
      if (logOpen) {
        copy.openTurnStartedAt = cached.openTurnStartMs
        copy.openTurnIndex = cached.openTurnIndex
      } else {
        delete copy.openTurnStartedAt
        delete copy.openTurnIndex
      }
    }
    return copy
  }

  // Persistent session summary cache check (zero SQLite open, zero transcript read on restart)
  if (!cached || (opts?.requireFullTurns && cached.compacted)) {
    const pHit = persistentSessionCache.get('antigravity', filePath, st.size, st.mtimeMs, auxSig, {
      requireFullTurns: opts?.requireFullTurns
    })
    if (pHit.hit) {
      const nowMs = Date.now()
      const running = pHit.session ? nowMs - pHit.session.updatedAt < 8000 : false
      const session = pHit.session ? cloneSessionMetrics(pHit.session, running) : null
      sessionCache.set(filePath, {
        sig,
        openTurnActivityMs: 0,
        openTurnStartMs: 0,
        openTurnIndex: 0,
        compacted: pHit.compacted,
        session: pHit.session ? cloneSessionMetrics(pHit.session, false) : null
      })
      return session
    }
  }

  const dbInfo = readAntigravityDb(filePath, convId)
  let cwd = dbInfo.cwd
  let title = ''
  let firstRawUserRequest = ''
  let turnCount = 0
  let model: string | undefined
  let prevStepTs = 0
  let prevStepTurnIndex = 0
  let lastEventTs = 0
  let lastUsageTurnIdx = 0
  let lastPlannerStepIdx = -1
  let lastToolStepIdx = -1
  let lastToolStepTurnIdx = 0
  let lastToolStepTs = 0
  const turnStartByNum = new Map<number, number>()
  const steps: RawStep[] = []

  let latestCompletedEndMs = 0
  let latestCompletedIdx = -1
  let liveStepStartMs = 0
  let liveStepIdx = -1
  for (const [idx, timing] of dbInfo.timings.entries()) {
    const dbTs = Math.max(timing.endMs || 0, timing.firstMs || 0, timing.startMs || 0)
    if (dbTs > lastEventTs) lastEventTs = dbTs
    if (timing.endMs) {
      if (timing.endMs > latestCompletedEndMs) latestCompletedEndMs = timing.endMs
      if (idx > latestCompletedIdx) latestCompletedIdx = idx
    }
    if (timing.startMs && !timing.endMs) {
      if (
        timing.startMs > liveStepStartMs ||
        (timing.startMs === liveStepStartMs && idx > liveStepIdx)
      ) {
        liveStepStartMs = timing.startMs
        liveStepIdx = idx
      }
    }
  }
  if (
    liveStepStartMs > 0 &&
    (latestCompletedEndMs >= liveStepStartMs || latestCompletedIdx > liveStepIdx)
  ) {
    liveStepStartMs = 0
  }

  let raw = ''
  try {
    raw = fs.readFileSync(filePath, 'utf8')
  } catch {
    return cloneSessionMetrics(cached?.session ?? null)
  }

  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    if (!cwd && trimmed.includes('Workspaces')) {
      const ws = extractWorkspaceFromText(trimmed.replace(/\\n/g, '\n'))
      if (ws) cwd = ws
    }
    let row: Record<string, unknown>
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
      row = parsed as Record<string, unknown>
    } catch {
      continue
    }

    const stepIdx = Number(row.step_index ?? -1)
    const createdMs = parseIsoMs(row.created_at)
    const dbt = stepIdx >= 0 ? dbInfo.timings.get(stepIdx) : undefined
    const rowEventTs = Math.max(dbt?.endMs || 0, dbt?.firstMs || 0, dbt?.startMs || 0, createdMs || 0)
    if (rowEventTs > lastEventTs) lastEventTs = rowEventTs
    const ts = dbt?.startMs || createdMs || prevStepTs

    if (row.type === 'USER_INPUT') {
      turnCount++
      if (!firstRawUserRequest) {
        firstRawUserRequest = extractRawUserRequestText(row, trimmed)
      }
      if (!title) {
        const t = extractRequestTitle(row, trimmed)
        if (t) title = t
      }
      const genuineUserTs = dbt?.startMs || createdMs || 0
      if (genuineUserTs > 0) {
        turnStartByNum.set(turnCount, genuineUserTs)
      }
      if (ts) {
        prevStepTs = ts
        prevStepTurnIndex = turnCount
      }
      continue
    }

    const hasUsage = Boolean(row.model && (row.input_tokens || row.output_tokens || row.cache_read_tokens))
    if (!hasUsage) {
      const tIdx = Math.max(1, turnCount)
      const rowType = String(row.type || '').toUpperCase()
      if (rowType && rowType !== 'PLANNER_RESPONSE' && rowType !== 'CORTEX_STEP_TYPE_PLANNER_RESPONSE') {
        if (stepIdx >= lastToolStepIdx) {
          lastToolStepIdx = stepIdx >= 0 ? stepIdx : lastToolStepIdx + 1
          lastToolStepTurnIdx = tIdx
          lastToolStepTs = Math.max(lastToolStepTs, rowEventTs || ts || 0)
        }
      }
      if (ts) {
        prevStepTs = ts
        prevStepTurnIndex = tIdx
      }
      continue
    }

    const rowModel = normalizeModelName(String(row.model || ''))
    if (rowModel) model = rowModel
    const turnIdx = Math.max(1, turnCount)
    lastUsageTurnIdx = Math.max(lastUsageTurnIdx, turnIdx)
    if (stepIdx >= 0 && stepIdx > lastPlannerStepIdx) {
      lastPlannerStepIdx = stepIdx
    }
    const hasExplicitStartWithoutEnd = Boolean(dbt?.startMs && !dbt?.endMs && !dbt?.durMs)
    const fallbackDur =
      !dbt?.durMs &&
      !hasExplicitStartWithoutEnd &&
      prevStepTs &&
      ts > prevStepTs &&
      ts - prevStepTs < 300_000
        ? ts - prevStepTs
        : undefined
    const durMs = dbt?.durMs ?? fallbackDur
    const stepStartTs = dbt?.startMs || (fallbackDur != null ? prevStepTs : ts)
    const endTs = dbt?.endMs || (dbt?.durMs && ts ? ts + dbt.durMs : ts)
    if (endTs > lastEventTs) lastEventTs = endTs
    if (liveStepStartMs > 0 && stepIdx > liveStepIdx && endTs > liveStepStartMs) {
      liveStepStartMs = 0
    }

    // Wall timing honesty: guard against unfinished steps (startMs without endMs) and stale prevStepTs fallbacks.
    let wallStartedAt: number | undefined
    let wallEndedAt: number | undefined
    let unreliableWallTime = false
    if (hasExplicitStartWithoutEnd) {
      unreliableWallTime = true
    } else if (dbt?.startMs && dbt?.endMs && dbt.endMs >= dbt.startMs) {
      wallStartedAt = dbt.startMs
      wallEndedAt = dbt.endMs
    } else if (dbt?.startMs && dbt?.durMs && dbt.durMs > 0) {
      wallStartedAt = dbt.startMs
      wallEndedAt = dbt.startMs + dbt.durMs
    } else if (
      createdMs > 0 &&
      prevStepTs > 0 &&
      prevStepTurnIndex === turnIdx &&
      createdMs > prevStepTs
    ) {
      wallStartedAt = prevStepTs
      wallEndedAt = createdMs
    } else {
      unreliableWallTime = true
    }

    steps.push({
      turnIndex: turnIdx,
      startedAt: stepStartTs,
      endedAt: endTs,
      wallStartedAt,
      wallEndedAt,
      unreliableWallTime,
      model: rowModel,
      input: Math.max(0, Number(row.input_tokens || 0)),
      cached: Math.max(0, Number(row.cache_read_tokens || 0)),
      cacheWrite: 0,
      output: Math.max(0, Number(row.output_tokens || 0)),
      reasoning: 0,
      ttftMs: dbt?.ttftMs ?? null,
      durMs: durMs ?? null,
      genMs: dbt?.genMs ?? null
    })
    if (endTs) {
      prevStepTs = endTs
      prevStepTurnIndex = turnIdx
    }
  }

  // Exclude Orca's single-turn internal background utility prompts (auto branch naming,
  // auto chat titling, voice cleanup) so they never pollute Live Session or Recent Sessions.
  if (turnCount <= 1 && firstRawUserRequest && isInternalOrcaHelperPrompt(firstRawUserRequest)) {
    sessionCache.set(filePath, {
      sig,
      openTurnActivityMs: 0,
      openTurnStartMs: 0,
      openTurnIndex: 0,
      compacted: false,
      session: null
    })
    persistentSessionCache.set('antigravity', filePath, st.size, st.mtimeMs, auxSig, null)
    return null
  }

  const turnWallBounds = new Map<number, TurnWallBound>()
  for (const [tNum, start] of turnStartByNum.entries()) {
    if (start > 0) turnWallBounds.set(tNum, { startedAt: start })
  }

  const nowMs = Date.now()
  const activeTurnIdx = Math.max(1, turnCount)
  const latestUserTs = turnStartByNum.get(activeTurnIdx) || 0
  const hasPendingUserTurn = turnCount > lastUsageTurnIdx && latestUserTs > 0
  const hasTrailingToolStep =
    turnCount > 0 &&
    lastToolStepTurnIdx === turnCount &&
    lastToolStepIdx > lastPlannerStepIdx &&
    lastToolStepTs > 0
  const openTurnActivityMs =
    liveStepStartMs > 0
      ? Math.max(liveStepStartMs, lastEventTs)
      : hasTrailingToolStep
        ? Math.max(lastToolStepTs, lastEventTs)
        : hasPendingUserTurn
          ? Math.max(latestUserTs, lastEventTs)
          : 0
  const logOpen = Boolean(openTurnActivityMs > 0 && nowMs - openTurnActivityMs < 120_000)
  const openTurnIndex = logOpen ? activeTurnIdx : 0
  const openTurnStartMs = logOpen ? latestUserTs || liveStepStartMs || lastToolStepTs : 0
  const transcriptMtimeMs = Math.max(mtimeMs, st.mtimeMs)
  const effectiveUpdatedAt = resolveEffectiveUpdatedAt(steps, transcriptMtimeMs, lastEventTs)
  const session = buildSessionMetrics({
    source: 'antigravity',
    sessionId: convId,
    title: resolveSessionTitle(title, cwd, `Antigravity ${convId.slice(0, 8)}`),
    cwd,
    model,
    updatedAt: effectiveUpdatedAt,
    running: isAntigravitySessionRunning(effectiveUpdatedAt, openTurnActivityMs, nowMs),
    turnCount,
    steps,
    turnWallBounds,
    openTurnStartedAt: openTurnStartMs,
    openTurnIndex,
    hasLogRunningSignal: logOpen
  })

  sessionCache.set(filePath, {
    sig,
    openTurnActivityMs,
    openTurnStartMs,
    openTurnIndex,
    compacted: false,
    session
  })
  const latestFileMtime = Math.max(st.mtimeMs, dbSt?.mtimeMs || 0, walSt?.mtimeMs || 0)
  if (nowMs - latestFileMtime >= 10_000) {
    persistentSessionCache.set('antigravity', filePath, st.size, st.mtimeMs, auxSig, session, nowMs)
  }
  return cloneSessionMetrics(session)
}

function extractAgyConvId(filePath: string): string[] {
  const normFile = filePath.replace(/\\/g, '/')
  const m = normFile.match(/\/brain\/([^/]+)\/\.system_generated\//i)
  const convId = (m?.[1] || path.basename(path.dirname(filePath))).toLowerCase()
  return convId ? [convId] : []
}

function collectAntigravityTargets(
  homeDir: string,
  limit: number,
  priorityIds: AdapterPriorityInput,
  maxAgeMs: number
): DiscoveredFileItem[] {
  const brainDirs = discoverBrainDirs(homeDir)
  if (!brainDirs.length) return []

  const nowMs = Date.now()
  const cutoff = nowMs - maxAgeMs
  const dirEntries: BrainDirCacheEntry[] = []
  for (const bd of brainDirs) {
    const entry = scanBrainDir2Level(bd, nowMs)
    if (entry) dirEntries.push(entry)
  }
  if (!dirEntries.length) return []

  const cacheKey = rootsCacheKey('agy', brainDirs)
  const dirSig = dirEntries.map((e) => `${e.dir}:${e.mtimeNs}:${e.rev}:${e.items.length}`).join('|')
  let snap = agySortedSnapshotCache.get(cacheKey)
  let recent: DiscoveredFileItem[]

  if (snap && snap.dirSig === dirSig) {
    const needFullRestat = nowMs - snap.lastFullRestatAt >= AGY_FULL_RESTAT_MS || limit > 24
    if (needFullRestat) {
      // Flat-stat all known transcript paths (no recursive dir walk) and re-sort in place so
      // resumed rank-25+ conversations surface promptly in both Live and History.
      const refreshed: DiscoveredFileItem[] = []
      for (const item of snap.sortedItems) {
        let filePath = item.file
        let st = statSafe(filePath)
        if (path.basename(filePath) === 'transcript.jsonl') {
          const fullSibling = path.join(path.dirname(filePath), 'transcript_full.jsonl')
          const fullSt = statSafe(fullSibling)
          if (fullSt && fullSt.isFile() && fullSt.size > 0) {
            filePath = fullSibling
            st = fullSt
          }
        }
        if (!st || !st.isFile() || st.size <= 0) continue
        refreshed.push({ file: filePath, mtimeMs: st.mtimeMs, size: st.size })
      }
      refreshed.sort((a, b) => b.mtimeMs - a.mtimeMs)
      snap.sortedItems = refreshed
      snap.allFiles = refreshed.map((x) => x.file)
      snap.lastFullRestatAt = nowMs
      recent = refreshed.filter((item) => item.mtimeMs >= cutoff).slice(0, limit)
    } else {
      // Re-stat ONLY the bounded hot slice (top max(limit, 24)) on warm <10s ticks
      const hotCap = Math.min(snap.sortedItems.length, Math.max(limit, 24))
      recent = []
      for (let i = 0; i < hotCap; i++) {
        if (recent.length >= limit) break
        const item = snap.sortedItems[i]
        const st = statSafe(item.file)
        if (!st || !st.isFile() || st.size <= 0) continue
        item.mtimeMs = st.mtimeMs
        item.size = st.size
        if (st.mtimeMs < cutoff) continue
        recent.push({ file: item.file, mtimeMs: st.mtimeMs, size: st.size })
      }
      recent.sort((a, b) => b.mtimeMs - a.mtimeMs)
    }
  } else {
    const sortedItems: DiscoveredFileItem[] = []
    for (const entry of dirEntries) {
      for (const item of entry.items) {
        sortedItems.push({ file: item.file, mtimeMs: item.mtimeMs, size: item.size })
      }
    }
    sortedItems.sort((a, b) => b.mtimeMs - a.mtimeMs)
    const allFiles = sortedItems.map((x) => x.file)
    snap = { dirSig, lastFullRestatAt: nowMs, allFiles, sortedItems }
    agySortedSnapshotCache.set(cacheKey, snap)
    recent = sortedItems.filter((item) => item.mtimeMs >= cutoff).slice(0, limit)
  }

  const seenFiles = new Set(recent.map((r) => r.file))
  const query = parseAdapterPriorityQuery(priorityIds)
  if (query.allLower.length) {
    const extra = selectPriorityFiles({
      allFiles: snap.allFiles,
      seenFiles,
      query,
      fileIdExtractor: extractAgyConvId
    })
    recent.push(...extra)
  }
  return recent
}

export function scanAntigravitySessions(
  homeDir = defaultHomeDir(),
  limit = 24,
  priorityIds: AdapterPriorityInput = [],
  maxAgeMs = 30 * 86_400_000
): SessionMetrics[] {
  const recent = collectAntigravityTargets(homeDir, limit, priorityIds, maxAgeMs)
  const out: SessionMetrics[] = []
  for (const item of recent) {
    const s = parseAntigravityFile(item.file, item.mtimeMs)
    if (s) out.push(s)
  }
  return out
}

export async function scanAntigravitySessionsAsync(
  homeDir = defaultHomeDir(),
  limit = 24,
  priorityIds: AdapterPriorityInput = [],
  maxAgeMs = 30 * 86_400_000,
  opts?: { isCancelled?: () => boolean; yieldEveryMs?: number }
): Promise<SessionMetrics[]> {
  if (opts?.isCancelled?.()) return []
  const recent = collectAntigravityTargets(homeDir, limit, priorityIds, maxAgeMs)
  return parseItemsCooperatively(recent, (item) => parseAntigravityFile(item.file, item.mtimeMs), opts)
}
