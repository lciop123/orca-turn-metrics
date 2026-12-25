import fs from 'node:fs'
import path from 'node:path'
import type { AgentSource, SessionMetrics } from '../protocol.ts'
import {
  DirectoryDiscoveryCache,
  FILE_UUID_RE,
  IncrementalJsonlCache,
  InternalFileIdIndex,
  buildSessionMetrics,
  cloneSessionMetrics,
  defaultHomeDir,
  extractCleanTitleFromParts,
  normalizeModelName,
  parseAdapterPriorityQuery,
  parseIsoMs,
  parseItemsCooperatively,
  resolveEffectiveUpdatedAt,
  resolveSessionTitle,
  rootsCacheKey,
  selectPriorityFiles,
  type AdapterPriorityInput,
  type DiscoveredFileItem,
  type RawStep,
  type TurnWallBound
} from './common.ts'

export function defaultPiSessionsRoot(homeDir = defaultHomeDir(), override?: string): string {
  if (override && override.trim()) return override.trim()
  return path.join(homeDir, '.pi', 'agent', 'sessions')
}

export function defaultOmpSessionsRoots(homeDir = defaultHomeDir()): string[] {
  const roots: string[] = []
  const envDir = (process.env.OMP_CODING_AGENT_DIR ?? '').trim()
  if (envDir) {
    roots.push(path.basename(envDir).toLowerCase() === 'sessions' ? envDir : path.join(envDir, 'sessions'))
  }
  roots.push(path.join(homeDir, '.omp', 'agent', 'sessions'))
  const xdg = (process.env.XDG_DATA_HOME ?? '').trim()
  if (xdg) roots.push(path.join(xdg, 'omp', 'agent', 'sessions'))
  if (process.platform === 'linux' || process.platform === 'darwin') {
    roots.push(path.join(homeDir, '.local', 'share', 'omp', 'agent', 'sessions'))
  }
  return [...new Set(roots)]
}

export function defaultPrimeAgentSessionsRoots(homeDir = defaultHomeDir()): string[] {
  const roots: string[] = []
  const envSess = (
    process.env.PRIME_AGENT_SESSION_DIR ??
    process.env.PRIME_AGENT_CODING_AGENT_SESSION_DIR ??
    ''
  ).trim()
  if (envSess) roots.push(envSess)
  const envDir = (process.env.PRIME_AGENT_CODING_AGENT_DIR ?? '').trim()
  if (envDir) {
    roots.push(path.basename(envDir).toLowerCase() === 'sessions' ? envDir : path.join(envDir, 'sessions'))
  }
  roots.push(path.join(homeDir, '.prime', 'agent', 'sessions'))
  return [...new Set(roots)]
}

export function defaultOpenClawSessionsRoots(homeDir = defaultHomeDir()): string[] {
  const roots: string[] = []
  const envDir = (process.env.OPENCLAW_STATE_DIR ?? '').trim()
  if (envDir) {
    roots.push(path.basename(envDir).toLowerCase() === 'agents' ? envDir : path.join(envDir, 'agents'))
  }
  roots.push(path.join(homeDir, '.openclaw', 'agents'))
  roots.push(path.join(homeDir, '.clawdbot', 'agents'))
  return [...new Set(roots)]
}

function firstText(content: unknown): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  for (const part of content) {
    if (part && typeof part === 'object' && typeof (part as Record<string, unknown>).text === 'string') {
      const t = String((part as Record<string, unknown>).text).trim()
      if (t) return t
    }
  }
  return ''
}

function readPositiveFiniteMs(...values: unknown[]): number | null {
  for (const v of values) {
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v
  }
  return null
}

function isToolUseStopReason(stopReason: unknown): boolean {
  const s = typeof stopReason === 'string' ? stopReason.trim().toLowerCase() : ''
  return s === 'tooluse' || s === 'tool_use' || s === 'toolcalls' || s === 'tool_calls'
}

interface PiParseState {
  sessionId: string
  aliases: string[]
  cwd?: string
  title: string
  turnCount: number
  model?: string
  lastEventTs: number
  prevUserTs: number
  prevStepTs: number
  prevStepTurnIndex: number
  openTurnActivityMs: number
  openTurnStartMs: number
  openTurnIndex: number
  turnUserTs: Map<number, number>
  turnEndTs: Map<number, number>
  steps: RawStep[]
}

interface PiCacheResult {
  session: SessionMetrics | null
  openTurnActivityMs: number
  openTurnStartMs: number
  openTurnIndex: number
}

function createPiState(filePath: string): PiParseState {
  const stem = path.basename(filePath, '.jsonl')
  const aliases: string[] = []
  const uuidMatch = stem.match(FILE_UUID_RE)
  if (uuidMatch?.[1] && uuidMatch[1].toLowerCase() !== stem.toLowerCase()) {
    aliases.push(uuidMatch[1])
  }
  return {
    sessionId: stem,
    aliases,
    title: '',
    turnCount: 0,
    lastEventTs: 0,
    prevUserTs: 0,
    prevStepTs: 0,
    prevStepTurnIndex: 0,
    openTurnActivityMs: 0,
    openTurnStartMs: 0,
    openTurnIndex: 0,
    turnUserTs: new Map<number, number>(),
    turnEndTs: new Map<number, number>(),
    steps: []
  }
}

function clonePiState(state: PiParseState): PiParseState {
  return {
    ...state,
    aliases: [...state.aliases],
    turnUserTs: new Map(state.turnUserTs),
    turnEndTs: new Map(state.turnEndTs),
    steps: [...state.steps]
  }
}

function isPiSessionRunning(
  updatedAt: number,
  openTurnActivityMs: number,
  nowMs = Date.now()
): boolean {
  if (openTurnActivityMs > 0 && nowMs - openTurnActivityMs < 120_000) return true
  return updatedAt > 0 && nowMs - updatedAt < 8000
}

function hydratePiResult(cached: PiCacheResult | null, nowMs = Date.now()): SessionMetrics | null {
  if (!cached?.session) return null
  const openActive = cached.openTurnActivityMs > 0 && nowMs - cached.openTurnActivityMs < 120_000
  const running = isPiSessionRunning(cached.session.updatedAt, cached.openTurnActivityMs, nowMs)
  const copy = cloneSessionMetrics(cached.session, running)!
  copy.hasLogRunningSignal = openActive
  if (openActive && cached.openTurnStartMs > 0) {
    copy.openTurnStartedAt = cached.openTurnStartMs
    copy.openTurnIndex = cached.openTurnIndex
  } else {
    delete copy.openTurnStartedAt
    delete copy.openTurnIndex
  }
  if (copy.latestTurn) {
    const isLatestTurnLive = Boolean(openActive && copy.latestTurn.turnIndex === cached.openTurnIndex)
    copy.latestTurn.live = isLatestTurnLive
    if (copy.turns.length > 0 && copy.turns[0].turnIndex === copy.latestTurn.turnIndex) {
      copy.turns[0].live = isLatestTurnLive
    }
  }
  return copy
}

function feedPiLine(state: PiParseState, line: string): void {
  const trimmed = line.trim()
  if (!trimmed) return
  let entry: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
    entry = parsed as Record<string, unknown>
  } catch {
    return
  }

  if (entry.type === 'session') {
    if (typeof entry.cwd === 'string' && entry.cwd) {
      state.cwd = entry.cwd
    }
    const headerId =
      typeof entry.id === 'string' && entry.id.trim()
        ? entry.id.trim()
        : typeof entry.sessionId === 'string' && entry.sessionId.trim()
          ? entry.sessionId.trim()
          : ''
    if (
      headerId &&
      headerId.toLowerCase() !== state.sessionId.toLowerCase() &&
      !state.aliases.some((a) => a.toLowerCase() === headerId.toLowerCase())
    ) {
      state.aliases.push(headerId)
    }
    return
  }
  if (entry.type === 'model_change') {
    const rawM = String(entry.modelId || entry.model || '').trim()
    const rawP = String(entry.provider || '').trim()
    const normM = normalizeModelName(rawM, rawP)
    if (normM) state.model = normM
    return
  }
  if (entry.type !== 'message') return
  const msg = entry.message as Record<string, unknown> | undefined
  if (!msg) return
  const role = String(msg.role || '')
  const entryTs = parseIsoMs(entry.timestamp)
  const msgTs = parseIsoMs(msg.timestamp)
  const completedAt = parseIsoMs(msg.completedAt ?? msg.completed_at ?? entry.completedAt)
  // In pi/OMP JSONL logs, msg.timestamp is call start while entry.timestamp is completion flush.
  const endTs = Math.max(entryTs, completedAt, msgTs)
  if (endTs > state.lastEventTs) state.lastEventTs = endTs

  if (role === 'user' || role === 'synthetic') {
    state.turnCount++
    if (!state.title && role === 'user') {
      const cleaned = extractCleanTitleFromParts(msg.content)
      if (cleaned) state.title = cleaned
    }
    if (endTs > 0) {
      state.prevUserTs = endTs
      state.prevStepTs = endTs
      state.prevStepTurnIndex = state.turnCount
      state.turnUserTs.set(state.turnCount, endTs)
      state.openTurnActivityMs = endTs
      state.openTurnStartMs = endTs
      state.openTurnIndex = state.turnCount
    }
    return
  }

  if (role === 'toolResult' || role === 'tool' || role === 'bashExecution') {
    if (endTs > 0) {
      const tIdx = Math.max(1, state.turnCount)
      state.prevStepTs = endTs
      state.prevStepTurnIndex = tIdx
      state.openTurnActivityMs = endTs
      state.openTurnIndex = tIdx
      if (state.openTurnStartMs <= 0) {
        state.openTurnStartMs = state.turnUserTs.get(tIdx) || endTs
      }
    }
    return
  }

  if (role !== 'assistant') return

  const usage = (msg.usage || {}) as Record<string, unknown>
  const rawModel = String(msg.model || '').trim()
  const rawProvider = String(msg.provider || '').trim()
  const mModel = normalizeModelName(rawModel, rawProvider)
  if (mModel) state.model = mModel
  // pi / OMP real logs emit `totalTokens` where `output` ALREADY includes `reasoning` (inclusive).
  // Legacy/minimal fixtures without `totalTokens` (or with additive `totalTokens`) keep additive semantics.
  const rawOutput = Math.max(0, Number(usage.output || 0))
  const reasoning = Math.max(0, Number(usage.reasoning || 0))
  const input = Math.max(0, Number(usage.input || 0))
  const cached = Math.max(0, Number(usage.cacheRead || usage.cache_read || 0))
  const cacheWrite = Math.max(0, Number(usage.cacheWrite || usage.cache_write || 0))
  const rawTotal = Number(usage.totalTokens ?? usage.total_tokens ?? 0)
  const reportedTotal = Number.isFinite(rawTotal) && rawTotal > 0 ? rawTotal : 0
  const sumWithoutReasoning = input + cached + cacheWrite + rawOutput
  const sumWithReasoning = sumWithoutReasoning + reasoning
  let output: number
  if (reasoning <= 0) {
    output = rawOutput
  } else if (reportedTotal > 0) {
    const diffInclusive = Math.abs(reportedTotal - sumWithoutReasoning)
    const diffAdditive = Math.abs(reportedTotal - sumWithReasoning)
    if (diffInclusive <= 2 && diffInclusive < diffAdditive) {
      output = Math.max(rawOutput, reasoning)
    } else if (diffAdditive <= 2) {
      output = rawOutput + reasoning
    } else if (reportedTotal < sumWithReasoning && diffInclusive < diffAdditive) {
      output = Math.max(rawOutput, reasoning)
    } else {
      output = rawOutput + reasoning
    }
  } else {
    output = rawOutput + reasoning
  }

  const explicitDurMs = readPositiveFiniteMs(msg.duration, msg.durationMs)
  const explicitTtftMs = readPositiveFiniteMs(msg.ttft, msg.ttftMs)

  let durMs: number | null = explicitDurMs
  if (durMs === null) {
    if (completedAt > 0 && msgTs > 0 && completedAt > msgTs && completedAt - msgTs < 1_800_000) {
      durMs = completedAt - msgTs
    } else if (entryTs > 0 && msgTs > 0 && entryTs > msgTs && entryTs - msgTs < 1_800_000) {
      durMs = entryTs - msgTs
    } else if (
      endTs > 0 &&
      state.prevStepTs > 0 &&
      endTs > state.prevStepTs &&
      endTs - state.prevStepTs < 600_000
    ) {
      durMs = endTs - state.prevStepTs
    }
  }

  const stepStartTs =
    msgTs > 0 && msgTs < endTs
      ? msgTs
      : durMs != null && endTs > durMs
        ? endTs - durMs
        : state.prevStepTs > 0 && state.prevStepTs <= endTs
          ? state.prevStepTs
          : msgTs || endTs

  const turnIdx = Math.max(1, state.turnCount)
  if (isToolUseStopReason(msg.stopReason)) {
    if (endTs > 0) {
      state.openTurnActivityMs = endTs
      state.openTurnIndex = turnIdx
      if (state.openTurnStartMs <= 0) {
        state.openTurnStartMs = state.turnUserTs.get(turnIdx) || (msgTs > 0 ? msgTs : endTs)
      }
    }
  } else {
    state.openTurnActivityMs = 0
    state.openTurnStartMs = 0
    state.openTurnIndex = 0
  }

  // Retain terminal/assistant timestamps BEFORE the usage gate so zero-usage aborted/error turns
  // preserve their true turn end timestamp without altering token or tok/s math.
  if (endTs > 0) {
    const prevEnd = state.turnEndTs.get(turnIdx) || 0
    if (endTs > prevEnd) state.turnEndTs.set(turnIdx, endTs)
  }

  if (input + cached + output > 0) {
    // Only use genuine recorded timestamps (never extrapolated endTs - durMs) for wallMs;
    // explicit msg.duration/durationMs is genuine logged timing if timestamps are equal.
    const genuineWallStart =
      msgTs > 0 && endTs > msgTs
        ? msgTs
        : state.prevStepTs > 0 && state.prevStepTurnIndex === turnIdx && endTs > state.prevStepTs
          ? state.prevStepTs
          : 0
    const genuineWallEnd = endTs > 0 ? endTs : 0
    const hasGenuineSpan = genuineWallStart > 0 && genuineWallEnd > genuineWallStart
    const hasExplicitDur = explicitDurMs != null && explicitDurMs > 0
    state.steps.push({
      turnIndex: turnIdx,
      startedAt: stepStartTs,
      endedAt: endTs,
      wallStartedAt: hasGenuineSpan ? genuineWallStart : undefined,
      wallEndedAt: hasGenuineSpan ? genuineWallEnd : undefined,
      explicitWallMs: hasExplicitDur ? explicitDurMs : null,
      unreliableWallTime: !hasGenuineSpan && !hasExplicitDur,
      model: mModel,
      input,
      cached,
      cacheWrite,
      output,
      reasoning,
      ttftMs: explicitTtftMs,
      durMs
    })
  }

  if (endTs > 0) {
    state.prevStepTs = endTs
    state.prevStepTurnIndex = turnIdx
  }
}

function createPiFamilyCache(source: AgentSource, fallbackLabel: string) {
  return new IncrementalJsonlCache<PiParseState, PiCacheResult>({
    maxEntries: 512,
    maxHotStateEntries: 64,
    persistentSource: source,
    wrapPersistentSession: (session) => ({
      session,
      openTurnActivityMs: 0,
      openTurnStartMs: 0,
      openTurnIndex: 0
    }),
    unwrapPersistentSession: (res) => res.session,
    createState: createPiState,
    cloneState: clonePiState,
    feedLine: feedPiLine,
    buildResult: (state, _filePath, mtimeMs) => {
      const turnWallBounds = new Map<number, TurnWallBound>()
      const allTurnNums = new Set<number>([...state.turnUserTs.keys(), ...state.turnEndTs.keys()])
      for (const tNum of allTurnNums) {
        const uTs = state.turnUserTs.get(tNum) || 0
        const eTs = state.turnEndTs.get(tNum) || 0
        if (uTs > 0 && eTs > uTs) {
          turnWallBounds.set(tNum, { startedAt: uTs, endedAt: eTs })
        } else if (uTs > 0) {
          turnWallBounds.set(tNum, { startedAt: uTs })
        } else if (eTs > 0) {
          turnWallBounds.set(tNum, { endedAt: eTs })
        }
      }
      const nowMs = Date.now()
      const logOpen = state.openTurnActivityMs > 0 && nowMs - state.openTurnActivityMs < 120_000
      const updatedAt = resolveEffectiveUpdatedAt(state.steps, mtimeMs, state.lastEventTs)
      const session = buildSessionMetrics({
        source,
        sessionId: state.sessionId,
        sessionIdAliases: state.aliases,
        title: resolveSessionTitle(state.title, state.cwd, `${fallbackLabel} ${state.sessionId.slice(0, 8)}`),
        cwd: state.cwd,
        model: state.model,
        updatedAt,
        running: isPiSessionRunning(updatedAt, state.openTurnActivityMs, nowMs),
        turnCount: state.turnCount,
        steps: state.steps,
        turnWallBounds,
        openTurnStartedAt: logOpen ? state.openTurnStartMs : 0,
        openTurnIndex: logOpen ? state.openTurnIndex : 0,
        hasLogRunningSignal: logOpen
      })
      return {
        session,
        openTurnActivityMs: state.openTurnActivityMs,
        openTurnStartMs: state.openTurnStartMs,
        openTurnIndex: state.openTurnIndex
      }
    }
  })
}

const piCache = createPiFamilyCache('pi', 'pi')
const ompCache = createPiFamilyCache('omp', 'OMP')
const primeCache = createPiFamilyCache('prime-agent', 'Prime Agent')
const openclawCache = createPiFamilyCache('openclaw', 'OpenClaw')

const piDiscovery = new DirectoryDiscoveryCache(16, 10_000)
const ompDiscovery = new DirectoryDiscoveryCache(16, 10_000)
const primeDiscovery = new DirectoryDiscoveryCache(16, 10_000)
const openclawDiscovery = new DirectoryDiscoveryCache(16, 10_000)

const piInternalIdIndex = new InternalFileIdIndex(2048)
const ompInternalIdIndex = new InternalFileIdIndex(2048)
const primeInternalIdIndex = new InternalFileIdIndex(2048)
const openclawInternalIdIndex = new InternalFileIdIndex(2048)

function parsePiFamilyFile(
  cache: IncrementalJsonlCache<PiParseState, PiCacheResult>,
  idIndex: InternalFileIdIndex,
  filePath: string,
  mtimeMs: number,
  opts?: { requireFullTurns?: boolean }
): SessionMetrics | null {
  const cached = cache.parse(filePath, mtimeMs, opts)
  const session = hydratePiResult(cached)
  if (session) {
    idIndex.set(session.sessionId.toLowerCase(), filePath)
    for (const alias of session.sessionIdAliases || []) {
      idIndex.set(alias.toLowerCase(), filePath)
    }
  }
  return session
}

export function parsePiFile(
  filePath: string,
  mtimeMs: number,
  opts?: { requireFullTurns?: boolean }
): SessionMetrics | null {
  return parsePiFamilyFile(piCache, piInternalIdIndex, filePath, mtimeMs, opts)
}

export function parseOmpFile(
  filePath: string,
  mtimeMs: number,
  opts?: { requireFullTurns?: boolean }
): SessionMetrics | null {
  return parsePiFamilyFile(ompCache, ompInternalIdIndex, filePath, mtimeMs, opts)
}

export function parsePrimeAgentFile(
  filePath: string,
  mtimeMs: number,
  opts?: { requireFullTurns?: boolean }
): SessionMetrics | null {
  return parsePiFamilyFile(primeCache, primeInternalIdIndex, filePath, mtimeMs, opts)
}

export function parseOpenClawFile(
  filePath: string,
  mtimeMs: number,
  opts?: { requireFullTurns?: boolean }
): SessionMetrics | null {
  return parsePiFamilyFile(openclawCache, openclawInternalIdIndex, filePath, mtimeMs, opts)
}

export function getPiCacheStats(filePath: string) {
  return piCache.getEntryStats(filePath)
}

export function clearPiCache(): void {
  piCache.clear()
  piDiscovery.clear()
  piInternalIdIndex.clear()
  ompCache.clear()
  ompDiscovery.clear()
  ompInternalIdIndex.clear()
  primeCache.clear()
  primeDiscovery.clear()
  primeInternalIdIndex.clear()
  openclawCache.clear()
  openclawDiscovery.clear()
  openclawInternalIdIndex.clear()
}

function collectPiFamilyTargets(params: {
  prefix: string
  roots: string[]
  pred: (p: string) => boolean
  limit: number
  maxAgeMs: number
  priorityIds: AdapterPriorityInput
  discovery: DirectoryDiscoveryCache
  idIndex: InternalFileIdIndex
}): DiscoveredFileItem[] {
  const existing = params.roots.filter((r) => fs.existsSync(r))
  if (!existing.length) return []
  const cacheKey = rootsCacheKey(params.prefix, existing)
  const { allFiles, recent, dirSig } = params.discovery.scan(
    cacheKey,
    existing,
    params.pred,
    params.limit,
    params.maxAgeMs
  )
  const seenFiles = new Set(recent.map((r) => r.file))
  const query = parseAdapterPriorityQuery(params.priorityIds)
  if (query.allLower.length) {
    const extra = selectPriorityFiles({
      allFiles,
      seenFiles,
      query,
      discoveryCache: params.discovery,
      missScope: cacheKey,
      dirSig,
      internalIdIndex: params.idIndex,
      peekHeaderIds: true
    })
    recent.push(...extra)
  }
  return recent
}

function scanPiFamilyRoots(params: {
  prefix: string
  roots: string[]
  pred: (p: string) => boolean
  limit: number
  maxAgeMs: number
  priorityIds: AdapterPriorityInput
  discovery: DirectoryDiscoveryCache
  idIndex: InternalFileIdIndex
  parseFile: (f: string, mtimeMs: number) => SessionMetrics | null
}): SessionMetrics[] {
  const recent = collectPiFamilyTargets(params)
  const out: SessionMetrics[] = []
  for (const item of recent) {
    const s = params.parseFile(item.file, item.mtimeMs)
    if (s) out.push(s)
  }
  return out
}

async function scanPiFamilyRootsAsync(
  params: {
    prefix: string
    roots: string[]
    pred: (p: string) => boolean
    limit: number
    maxAgeMs: number
    priorityIds: AdapterPriorityInput
    discovery: DirectoryDiscoveryCache
    idIndex: InternalFileIdIndex
    parseFile: (f: string, mtimeMs: number) => SessionMetrics | null
  },
  opts?: { isCancelled?: () => boolean; yieldEveryMs?: number }
): Promise<SessionMetrics[]> {
  if (opts?.isCancelled?.()) return []
  const recent = collectPiFamilyTargets(params)
  return parseItemsCooperatively(recent, (item) => params.parseFile(item.file, item.mtimeMs), opts)
}

export function scanPiSessions(
  homeDir = defaultHomeDir(),
  rootOverride?: string,
  limit = 8,
  maxAgeMs = 30 * 86_400_000,
  priorityIds: AdapterPriorityInput = []
): SessionMetrics[] {
  const root = defaultPiSessionsRoot(homeDir, rootOverride)
  return scanPiFamilyRoots({
    prefix: 'pi',
    roots: [root],
    pred: (p) => p.endsWith('.jsonl'),
    limit,
    maxAgeMs,
    priorityIds,
    discovery: piDiscovery,
    idIndex: piInternalIdIndex,
    parseFile: parsePiFile
  })
}

export async function scanPiSessionsAsync(
  homeDir = defaultHomeDir(),
  rootOverride?: string,
  limit = 8,
  maxAgeMs = 30 * 86_400_000,
  priorityIds: AdapterPriorityInput = [],
  opts?: { isCancelled?: () => boolean; yieldEveryMs?: number }
): Promise<SessionMetrics[]> {
  const root = defaultPiSessionsRoot(homeDir, rootOverride)
  return scanPiFamilyRootsAsync(
    {
      prefix: 'pi',
      roots: [root],
      pred: (p) => p.endsWith('.jsonl'),
      limit,
      maxAgeMs,
      priorityIds,
      discovery: piDiscovery,
      idIndex: piInternalIdIndex,
      parseFile: parsePiFile
    },
    opts
  )
}

export function scanOmpSessions(
  homeDir = defaultHomeDir(),
  limit = 8,
  maxAgeMs = 30 * 86_400_000,
  priorityIds: AdapterPriorityInput = []
): SessionMetrics[] {
  return scanPiFamilyRoots({
    prefix: 'omp',
    roots: defaultOmpSessionsRoots(homeDir),
    pred: (p) => p.endsWith('.jsonl'),
    limit,
    maxAgeMs,
    priorityIds,
    discovery: ompDiscovery,
    idIndex: ompInternalIdIndex,
    parseFile: parseOmpFile
  })
}

export async function scanOmpSessionsAsync(
  homeDir = defaultHomeDir(),
  limit = 8,
  maxAgeMs = 30 * 86_400_000,
  priorityIds: AdapterPriorityInput = [],
  opts?: { isCancelled?: () => boolean; yieldEveryMs?: number }
): Promise<SessionMetrics[]> {
  return scanPiFamilyRootsAsync(
    {
      prefix: 'omp',
      roots: defaultOmpSessionsRoots(homeDir),
      pred: (p) => p.endsWith('.jsonl'),
      limit,
      maxAgeMs,
      priorityIds,
      discovery: ompDiscovery,
      idIndex: ompInternalIdIndex,
      parseFile: parseOmpFile
    },
    opts
  )
}

export function scanPrimeAgentSessions(
  homeDir = defaultHomeDir(),
  limit = 8,
  maxAgeMs = 30 * 86_400_000,
  priorityIds: AdapterPriorityInput = []
): SessionMetrics[] {
  return scanPiFamilyRoots({
    prefix: 'prime-agent',
    roots: defaultPrimeAgentSessionsRoots(homeDir),
    pred: (p) => p.endsWith('.jsonl'),
    limit,
    maxAgeMs,
    priorityIds,
    discovery: primeDiscovery,
    idIndex: primeInternalIdIndex,
    parseFile: parsePrimeAgentFile
  })
}

export async function scanPrimeAgentSessionsAsync(
  homeDir = defaultHomeDir(),
  limit = 8,
  maxAgeMs = 30 * 86_400_000,
  priorityIds: AdapterPriorityInput = [],
  opts?: { isCancelled?: () => boolean; yieldEveryMs?: number }
): Promise<SessionMetrics[]> {
  return scanPiFamilyRootsAsync(
    {
      prefix: 'prime-agent',
      roots: defaultPrimeAgentSessionsRoots(homeDir),
      pred: (p) => p.endsWith('.jsonl'),
      limit,
      maxAgeMs,
      priorityIds,
      discovery: primeDiscovery,
      idIndex: primeInternalIdIndex,
      parseFile: parsePrimeAgentFile
    },
    opts
  )
}

export function scanOpenClawSessions(
  homeDir = defaultHomeDir(),
  limit = 8,
  maxAgeMs = 30 * 86_400_000,
  priorityIds: AdapterPriorityInput = []
): SessionMetrics[] {
  return scanPiFamilyRoots({
    prefix: 'openclaw',
    roots: defaultOpenClawSessionsRoots(homeDir),
    pred: (p) => p.endsWith('.jsonl') && p.replace(/\\/g, '/').includes('/sessions/'),
    limit,
    maxAgeMs,
    priorityIds,
    discovery: openclawDiscovery,
    idIndex: openclawInternalIdIndex,
    parseFile: parseOpenClawFile
  })
}

export async function scanOpenClawSessionsAsync(
  homeDir = defaultHomeDir(),
  limit = 8,
  maxAgeMs = 30 * 86_400_000,
  priorityIds: AdapterPriorityInput = [],
  opts?: { isCancelled?: () => boolean; yieldEveryMs?: number }
): Promise<SessionMetrics[]> {
  return scanPiFamilyRootsAsync(
    {
      prefix: 'openclaw',
      roots: defaultOpenClawSessionsRoots(homeDir),
      pred: (p) => p.endsWith('.jsonl') && p.replace(/\\/g, '/').includes('/sessions/'),
      limit,
      maxAgeMs,
      priorityIds,
      discovery: openclawDiscovery,
      idIndex: openclawInternalIdIndex,
      parseFile: parseOpenClawFile
    },
    opts
  )
}
