import fs from 'node:fs'
import path from 'node:path'
import type { SessionMetrics } from '../protocol.ts'
import { persistentSessionCache } from '../session-cache.ts'
import {
  DirectoryDiscoveryCache,
  FILE_UUID_RE,
  InternalFileIdIndex,
  LruCache,
  buildSessionMetrics,
  cloneSessionMetrics,
  decompressConcatenatedZstd,
  defaultHomeDir,
  extractCleanSessionTitle,
  extractCleanTitleFromParts,
  normalizeModelName,
  parseAdapterPriorityQuery,
  parseIsoMs,
  parseItemsCooperatively,
  parsePositiveContextWindow,
  resolveEffectiveUpdatedAt,
  resolveSessionTitle,
  rootsCacheKey,
  selectPriorityFiles,
  statSafe,
  type AdapterPriorityInput,
  type DiscoveredFileItem,
  type RawStep,
  type TurnWallBound
} from './common.ts'

const DSH_SESSION_FILE_RE = /^session(?:\.v(\d+))?\.jsonl(\.zstd)?$/i

function parseDshFileMeta(filePath: string): { version: number; compressed: boolean } | null {
  const m = DSH_SESSION_FILE_RE.exec(path.basename(filePath))
  if (!m) return null
  const version = m[1] === undefined ? 0 : Number.parseInt(m[1], 10)
  if (!Number.isSafeInteger(version) || version < 0) return null
  return { version, compressed: m[2] !== undefined }
}

export function defaultDshSessionsRoots(homeDir = defaultHomeDir(), override?: string): string[] {
  if (override && override.trim()) return [override.trim()]
  const roots: string[] = []
  const envSessions = (process.env.DSH_SESSIONS_DIR ?? '').trim()
  if (envSessions) roots.push(envSessions)
  const envHome = (process.env.DSH_HOME ?? '').trim()
  if (envHome) roots.push(path.join(envHome, 'sessions'))
  roots.push(path.join(homeDir, '.dsh', 'sessions'))
  return [...new Set(roots)]
}

function dedupeDshFiles(files: string[]): string[] {
  const bestByDir = new Map<
    string,
    { file: string; version: number; compressed: boolean; mtimeMs: number }
  >()
  for (const file of files) {
    const meta = parseDshFileMeta(file)
    if (!meta) continue
    const st = statSafe(file)
    if (!st || !st.isFile() || st.size <= 0) continue
    const dirKey = path.dirname(file).toLowerCase()
    const prev = bestByDir.get(dirKey)
    if (
      !prev ||
      meta.version > prev.version ||
      (meta.version === prev.version &&
        (st.mtimeMs > prev.mtimeMs ||
          (st.mtimeMs === prev.mtimeMs && meta.compressed && !prev.compressed)))
    ) {
      bestByDir.set(dirKey, {
        file,
        version: meta.version,
        compressed: meta.compressed,
        mtimeMs: st.mtimeMs
      })
    }
  }
  return [...bestByDir.values()].map((x) => x.file)
}

function extractDshFileIds(filePath: string): string[] {
  const dirName = path.basename(path.dirname(filePath)).trim().toLowerCase()
  if (!dirName) return []
  const out = [dirName]
  const uuidMatch = dirName.match(FILE_UUID_RE)
  if (uuidMatch?.[1] && uuidMatch[1] !== dirName) out.push(uuidMatch[1])
  if (dirName.startsWith('session-')) {
    const stripped = dirName.slice('session-'.length)
    if (stripped && !out.includes(stripped)) out.push(stripped)
  }
  return out
}

function extractStreamTimings(
  stream: unknown,
  fallbackEndMs: number
): { firstMs: number; lastMs: number; usage?: Record<string, unknown> } {
  let firstMs = 0
  let lastMs = 0
  let usage: Record<string, unknown> | undefined
  if (!Array.isArray(stream)) {
    return { firstMs, lastMs: fallbackEndMs, usage }
  }
  for (const item of stream) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const itemType = String(rec.type || '')
    const t =
      typeof rec.time === 'number' && Number.isFinite(rec.time)
        ? rec.time
        : typeof rec.time0 === 'number' && Number.isFinite(rec.time0)
          ? rec.time0
          : 0
    let endT = t
    if (itemType === 'text-chunks' && Array.isArray(rec.dt) && t > 0) {
      let sum = 0
      for (const d of rec.dt) {
        if (typeof d === 'number' && Number.isFinite(d) && d > 0) sum += d
      }
      endT = t + sum
    }
    if (t > 0) {
      if (!firstMs || t < firstMs) firstMs = t
      if (endT > lastMs) lastMs = endT
    }
    if (itemType === 'chunk' && rec.chunk && typeof rec.chunk === 'object') {
      const ch = rec.chunk as Record<string, unknown>
      if (ch.type === 'usage' && ch.usage && typeof ch.usage === 'object') {
        usage = ch.usage as Record<string, unknown>
      }
    }
  }
  return { firstMs, lastMs: lastMs || fallbackEndMs, usage }
}

function readDshText(filePath: string): string | null {
  try {
    if (filePath.toLowerCase().endsWith('.zstd')) {
      const raw = fs.readFileSync(filePath)
      const decompressed = decompressConcatenatedZstd(raw)
      return decompressed ? decompressed.toString('utf8') : null
    }
    return fs.readFileSync(filePath, 'utf8')
  } catch {
    return null
  }
}

const dshCache = new LruCache<
  string,
  {
    sig: string
    openTurnStartMs: number
    openTurnActivityMs: number
    openTurnIndex: number
    compacted?: boolean
    session: SessionMetrics | null
  }
>(512)
const dshDiscovery = new DirectoryDiscoveryCache(16, 10_000)
const dshInternalIdIndex = new InternalFileIdIndex(2048)

export function clearDshCache(): void {
  dshCache.clear()
  dshDiscovery.clear()
  dshInternalIdIndex.clear()
}

function isDshOpenTurnActive(
  openTurnStartMs: number,
  openTurnActivityMs: number,
  nowMs = Date.now()
): boolean {
  if (openTurnStartMs <= 0) return false
  const activityMs = Math.max(openTurnActivityMs, openTurnStartMs)
  return activityMs > 0 && nowMs - activityMs < 120_000
}

function isDshRunning(
  updatedAt: number,
  openTurnStartMs: number,
  openTurnActivityMs: number,
  nowMs = Date.now()
): boolean {
  if (isDshOpenTurnActive(openTurnStartMs, openTurnActivityMs, nowMs)) return true
  return updatedAt > 0 && nowMs - updatedAt < 8000
}

export function parseDshFile(
  filePath: string,
  mtimeMs: number,
  opts?: { requireFullTurns?: boolean }
): SessionMetrics | null {
  const st = statSafe(filePath)
  if (!st || !st.isFile() || st.size <= 0) return null
  const sig = `${st.size}:${Math.round(st.mtimeMs)}`
  const hit = dshCache.get(filePath)
  if (hit && hit.sig === sig && !(opts?.requireFullTurns && hit.compacted)) {
    const nowMs = Date.now()
    const logOpen = isDshOpenTurnActive(hit.openTurnStartMs, hit.openTurnActivityMs, nowMs)
    const copy = cloneSessionMetrics(
      hit.session,
      hit.session
        ? isDshRunning(hit.session.updatedAt, hit.openTurnStartMs, hit.openTurnActivityMs, nowMs)
        : undefined
    )
    if (copy) {
      copy.hasLogRunningSignal = logOpen
      if (logOpen) {
        copy.openTurnStartedAt = hit.openTurnStartMs
        copy.openTurnIndex = hit.openTurnIndex
      } else {
        delete copy.openTurnStartedAt
        delete copy.openTurnIndex
      }
    }
    return copy
  }

  if (!hit || (opts?.requireFullTurns && hit.compacted)) {
    const pHit = persistentSessionCache.get('dsh', filePath, st.size, st.mtimeMs, '', {
      requireFullTurns: opts?.requireFullTurns
    })
    if (pHit.hit) {
      const nowMs = Date.now()
      const running = pHit.session ? nowMs - pHit.session.updatedAt < 8000 : false
      const session = pHit.session ? cloneSessionMetrics(pHit.session, running) : null
      dshCache.set(filePath, {
        sig,
        openTurnStartMs: 0,
        openTurnActivityMs: 0,
        openTurnIndex: 0,
        compacted: pHit.compacted,
        session: pHit.session ? cloneSessionMetrics(pHit.session, false) : null
      })
      if (session) {
        dshInternalIdIndex.set(session.sessionId.toLowerCase(), filePath)
        for (const a of session.sessionIdAliases || []) {
          dshInternalIdIndex.set(a.toLowerCase(), filePath)
        }
      }
      return session
    }
  }

  const text = readDshText(filePath)
  if (!text) return cloneSessionMetrics(hit?.session ?? null)

  let sessionId = path.basename(path.dirname(filePath)) || path.basename(filePath)
  const aliases: string[] = []
  let cwd: string | undefined
  let explicitTitle = ''
  let fallbackTitle = ''
  let model: string | undefined
  let provider: string | undefined
  let contextWindowTokens: number | undefined
  let contextWindowModel: string | undefined
  let turnCount = 0
  let currentTurn = 0
  let lastEventTs = 0
  let openTurnStartMs = 0
  let openTurnActivityMs = 0
  let openTurnIndex = 0
  let isSubagent = false
  const stepStartByKey = new Map<string, number>()
  const turnStartByNum = new Map<number, number>()
  const turnEndByNum = new Map<number, number>()
  const steps: RawStep[] = []

  const addAlias = (raw?: string) => {
    const clean = typeof raw === 'string' ? raw.trim() : ''
    if (!clean) return
    if (clean.toLowerCase() === sessionId.toLowerCase()) return
    if (!aliases.some((a) => a.toLowerCase() === clean.toLowerCase())) {
      aliases.push(clean)
    }
  }

  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let row: Record<string, unknown>
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
      row = parsed as Record<string, unknown>
    } catch {
      continue
    }

    const evType = String(row.type || '')
    const evTime = parseIsoMs(row.time ?? row.timestamp ?? row.createdAt)
    if (evTime > lastEventTs) lastEventTs = evTime
    if (openTurnStartMs > 0 && evTime > openTurnActivityMs) {
      openTurnActivityMs = evTime
    }
    const data =
      row.data && typeof row.data === 'object' && !Array.isArray(row.data)
        ? (row.data as Record<string, unknown>)
        : {}

    if (evType === 'session') {
      const depth = Number(row.delegationDepth ?? 0)
      if (Number.isFinite(depth) && depth > 0) {
        isSubagent = true
        break
      }
      if (typeof row.id === 'string' && row.id.trim()) {
        addAlias(sessionId)
        sessionId = row.id.trim()
      }
      if (typeof row.cwd === 'string' && row.cwd.trim()) {
        cwd = row.cwd.trim()
      }
      continue
    }

    if (evType === 'session/title') {
      const rawTitle = typeof data.title === 'string' ? extractCleanSessionTitle(data.title) : null
      if (rawTitle) {
        const srcKind =
          data.source && typeof data.source === 'object'
            ? String((data.source as Record<string, unknown>).kind || '')
            : ''
        if (srcKind === 'fallback') {
          if (!fallbackTitle) fallbackTitle = rawTitle
        } else {
          explicitTitle = rawTitle
        }
      }
      continue
    }

    if (evType === 'model/selection') {
      const rawProv = typeof data.provider === 'string' ? data.provider.trim() : ''
      const rawMod = typeof data.model === 'string' ? data.model.trim() : ''
      if (rawProv) provider = rawProv
      const norm = normalizeModelName(rawMod, rawProv || provider)
      if (norm) {
        if (model && model.toLowerCase() !== norm.toLowerCase()) {
          contextWindowTokens = undefined
          contextWindowModel = undefined
        }
        model = norm
      }
      continue
    }

    if (evType === 'request/context') {
      const rawProv = typeof data.provider === 'string' ? data.provider.trim() : provider
      const rawMod = typeof data.model === 'string' ? data.model.trim() : ''
      const norm = normalizeModelName(rawMod, rawProv)
      if (norm) {
        if (model && model.toLowerCase() !== norm.toLowerCase()) {
          contextWindowTokens = undefined
          contextWindowModel = undefined
        }
        model = norm
      }
      const win = parsePositiveContextWindow(data.contextWindow ?? data.context_window)
      if (win !== undefined) {
        contextWindowTokens = win
        contextWindowModel = norm || model
      }
      continue
    }

    if (evType === 'turn/start') {
      const tNum = Number(data.turn || 0)
      currentTurn = tNum > 0 ? Math.round(tNum) : currentTurn + 1
      if (currentTurn > turnCount) turnCount = currentTurn
      if (evTime > 0) {
        turnStartByNum.set(currentTurn, evTime)
        openTurnStartMs = evTime
        openTurnActivityMs = evTime
        openTurnIndex = currentTurn
      }
      continue
    }

    if (evType === 'turn/end') {
      const tNum = Number(data.turn || currentTurn || 0)
      if (tNum > 0 && evTime > 0) {
        turnEndByNum.set(Math.round(tNum), evTime)
      }
      openTurnStartMs = 0
      openTurnActivityMs = 0
      openTurnIndex = 0
      continue
    }

    if (evType === 'step/start') {
      const tNum = Number(data.turn || currentTurn || 1)
      const sNum = Number(data.step || 1)
      if (evTime > 0) {
        stepStartByKey.set(`${tNum}:${sNum}`, evTime)
      }
      continue
    }

    if (evType === 'user/message') {
      const src =
        data.source && typeof data.source === 'object'
          ? (data.source as Record<string, unknown>)
          : undefined
      if (src?.kind === 'user') {
        if (currentTurn === 0) turnCount++
        if (!fallbackTitle) {
          const cleaned = extractCleanTitleFromParts(
            data.content,
            (s) => s.startsWith('<system-reminder>')
          )
          if (cleaned) fallbackTitle = cleaned
        }
      }
      continue
    }

    if (evType === 'assistant/message') {
      const msg =
        data.message && typeof data.message === 'object'
          ? (data.message as Record<string, unknown>)
          : {}
      const src =
        msg.source && typeof msg.source === 'object'
          ? (msg.source as Record<string, unknown>)
          : {}
      const rawProv = typeof src.provider === 'string' ? src.provider.trim() : provider
      const rawMod = typeof src.model === 'string' ? src.model.trim() : ''
      const stepModel = normalizeModelName(rawMod, rawProv) || model
      if (stepModel) {
        if (model && model.toLowerCase() !== stepModel.toLowerCase()) {
          contextWindowTokens = undefined
          contextWindowModel = undefined
        }
        model = stepModel
      }

      const streamTiming = extractStreamTimings(data.stream, evTime)
      const usageObj =
        (data.usage && typeof data.usage === 'object'
          ? (data.usage as Record<string, unknown>)
          : undefined) ?? streamTiming.usage
      if (!usageObj) continue

      const rawInput = Math.max(0, Number(usageObj.inputTokens ?? usageObj.input_tokens ?? 0))
      const cached = Math.max(
        0,
        Number(usageObj.cacheReadTokens ?? usageObj.cache_read_input_tokens ?? usageObj.cachedInputTokens ?? 0)
      )
      const cacheWrite = Math.max(
        0,
        Number(usageObj.cacheWriteTokens ?? usageObj.cache_creation_input_tokens ?? 0)
      )
      const rawOutput = Math.max(0, Number(usageObj.outputTokens ?? usageObj.output_tokens ?? 0))
      const reasoning = Math.max(
        0,
        Number(usageObj.reasoningTokens ?? usageObj.reasoning_output_tokens ?? 0)
      )
      const output = Math.max(rawOutput, reasoning)
      const reportedTotal = Math.max(0, Number(usageObj.totalTokens ?? usageObj.total_tokens ?? 0))

      // DSH logs uncached inputTokens directly (inputTokens + cacheRead + cacheWrite + output === totalTokens),
      // while defending against inclusive-input wrappers where totalTokens === inputTokens + outputTokens.
      let input = rawInput
      if (
        reportedTotal > 0 &&
        cached + cacheWrite > 0 &&
        rawInput >= cached + cacheWrite &&
        Math.abs(reportedTotal - (rawInput + output)) <= 2
      ) {
        input = Math.max(0, rawInput - cached - cacheWrite)
      }

      if (input + cached + cacheWrite + output <= 0) continue

      const tNum = Number(data.turn || currentTurn || 1)
      const sNum = Number(data.step || 1)
      const stepStartTs =
        stepStartByKey.get(`${tNum}:${sNum}`) ||
        (sNum === 1 ? turnStartByNum.get(tNum) || 0 : 0) ||
        streamTiming.firstMs ||
        evTime
      const endTs = Math.max(streamTiming.lastMs || evTime || 0, stepStartTs)
      if (endTs > lastEventTs) lastEventTs = endTs
      if (evTime > lastEventTs) lastEventTs = evTime

      const ttftMs =
        stepStartTs > 0 &&
        streamTiming.firstMs > 0 &&
        streamTiming.firstMs >= stepStartTs &&
        streamTiming.firstMs - stepStartTs < 600_000
          ? streamTiming.firstMs - stepStartTs
          : null
      const durMs =
        stepStartTs > 0 && endTs >= stepStartTs && endTs - stepStartTs < 1_800_000
          ? endTs - stepStartTs
          : null
      const genMs =
        streamTiming.firstMs > 0 &&
        endTs > streamTiming.firstMs &&
        endTs - streamTiming.firstMs < 1_800_000
          ? endTs - streamTiming.firstMs
          : durMs

      steps.push({
        turnIndex: Math.max(1, Math.round(tNum)),
        startedAt: stepStartTs,
        endedAt: endTs,
        model: stepModel,
        input,
        cached,
        cacheWrite,
        output,
        reasoning,
        ttftMs,
        durMs,
        genMs
      })
    }
  }

  if (isSubagent) {
    dshCache.set(filePath, {
      sig,
      openTurnStartMs: 0,
      openTurnActivityMs: 0,
      openTurnIndex: 0,
      compacted: false,
      session: null
    })
    persistentSessionCache.set('dsh', filePath, st.size, st.mtimeMs, '', null)
    return null
  }

  const turnWallBounds = new Map<number, TurnWallBound>()
  const allTurnNums = new Set<number>([...turnStartByNum.keys(), ...turnEndByNum.keys()])
  for (const tNum of allTurnNums) {
    const start = turnStartByNum.get(tNum) || 0
    const end = turnEndByNum.get(tNum) || 0
    if (start > 0 && end >= start) {
      turnWallBounds.set(tNum, { startedAt: start, endedAt: end })
    } else if (start > 0) {
      turnWallBounds.set(tNum, { startedAt: start })
    } else if (end > 0) {
      turnWallBounds.set(tNum, { endedAt: end })
    }
  }

  const dirBase = path.basename(path.dirname(filePath))
  addAlias(dirBase)
  const uuidMatch = dirBase.match(FILE_UUID_RE)
  if (uuidMatch?.[1]) addAlias(uuidMatch[1])

  const boundContextWindow =
    contextWindowTokens !== undefined &&
    (!contextWindowModel || !model || contextWindowModel.toLowerCase() === model.toLowerCase())
      ? contextWindowTokens
      : undefined

  const nowMs = Date.now()
  const logOpen = isDshOpenTurnActive(openTurnStartMs, openTurnActivityMs, nowMs)
  const updatedAt = resolveEffectiveUpdatedAt(steps, Math.max(mtimeMs, st.mtimeMs), lastEventTs)
  const session = buildSessionMetrics({
    source: 'dsh',
    sessionId,
    sessionIdAliases: aliases,
    title: resolveSessionTitle(
      explicitTitle || fallbackTitle,
      cwd,
      `DeepSeek Harness ${sessionId.slice(0, 8)}`
    ),
    cwd,
    model,
    contextWindowTokens: boundContextWindow,
    updatedAt,
    running: isDshRunning(updatedAt, openTurnStartMs, openTurnActivityMs, nowMs),
    turnCount,
    steps,
    turnWallBounds,
    openTurnStartedAt: logOpen ? openTurnStartMs : 0,
    openTurnIndex: logOpen ? openTurnIndex : 0,
    hasLogRunningSignal: logOpen
  })

  dshCache.set(filePath, {
    sig,
    openTurnStartMs,
    openTurnActivityMs,
    openTurnIndex,
    compacted: false,
    session
  })
  persistentSessionCache.set('dsh', filePath, st.size, st.mtimeMs, '', session, nowMs)
  if (session) {
    dshInternalIdIndex.set(session.sessionId.toLowerCase(), filePath)
    for (const a of session.sessionIdAliases || []) {
      dshInternalIdIndex.set(a.toLowerCase(), filePath)
    }
  }
  return cloneSessionMetrics(session)
}

function collectDshTargets(
  homeDir: string,
  rootOverride: string | undefined,
  limit: number,
  maxAgeMs: number,
  priorityIds: AdapterPriorityInput
): DiscoveredFileItem[] {
  const roots = defaultDshSessionsRoots(homeDir, rootOverride).filter((r) => fs.existsSync(r))
  if (!roots.length) return []
  const cacheKey = rootsCacheKey('dsh', roots)
  const { allFiles, recent, dirSig } = dshDiscovery.scan(
    cacheKey,
    roots,
    (p) => parseDshFileMeta(p) !== null,
    limit,
    maxAgeMs,
    dedupeDshFiles
  )

  const seenFiles = new Set(recent.map((r) => r.file))
  const query = parseAdapterPriorityQuery(priorityIds)
  if (query.allLower.length) {
    const extra = selectPriorityFiles({
      allFiles,
      seenFiles,
      query,
      discoveryCache: dshDiscovery,
      missScope: cacheKey,
      dirSig,
      internalIdIndex: dshInternalIdIndex,
      fileIdExtractor: extractDshFileIds
    })
    recent.push(...extra)
  }
  return recent
}

export function scanDshSessions(
  homeDir = defaultHomeDir(),
  rootOverride?: string,
  limit = 24,
  maxAgeMs = 30 * 86_400_000,
  priorityIds: AdapterPriorityInput = []
): SessionMetrics[] {
  const recent = collectDshTargets(homeDir, rootOverride, limit, maxAgeMs, priorityIds)
  const out: SessionMetrics[] = []
  for (const item of recent) {
    const s = parseDshFile(item.file, item.mtimeMs)
    if (s) out.push(s)
  }
  return out
}

export async function scanDshSessionsAsync(
  homeDir = defaultHomeDir(),
  rootOverride?: string,
  limit = 24,
  maxAgeMs = 30 * 86_400_000,
  priorityIds: AdapterPriorityInput = [],
  opts?: { isCancelled?: () => boolean; yieldEveryMs?: number }
): Promise<SessionMetrics[]> {
  if (opts?.isCancelled?.()) return []
  const recent = collectDshTargets(homeDir, rootOverride, limit, maxAgeMs, priorityIds)
  return parseItemsCooperatively(recent, (item) => parseDshFile(item.file, item.mtimeMs), opts)
}
