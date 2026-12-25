import path from 'node:path'
import type { SessionMetrics } from '../protocol.ts'
import {
  DirectoryDiscoveryCache,
  IncrementalJsonlCache,
  InternalFileIdIndex,
  buildSessionMetrics,
  cloneSessionMetrics,
  defaultHomeDir,
  extractCleanSessionTitle,
  extractCleanTitleFromParts,
  normalizeModelName,
  orcaAppDataRoots,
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

const UUID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i
const CODEX_HEAD_TS_RE = /"timestamp"\s*:\s*(?:"([^"]+)"|(\d+(?:\.\d+)?))/
const CODEX_HANDLED_EVENT_MSG_RE =
  /"type"\s*:\s*"(?:task_started|task_complete|turn_aborted|user_message|agent_reasoning|agent_message|token_count)"/

function codexSessionRoots(homeDir: string): string[] {
  const roots = [path.join(homeDir, '.codex', 'sessions')]
  for (const appRoot of orcaAppDataRoots(homeDir)) {
    roots.push(path.join(appRoot, 'codex-runtime-home', 'home', 'sessions'))
    roots.push(path.join(appRoot, 'codex-runtime-home', 'sessions'))
  }
  return [...new Set(roots)]
}

function dedupeCodexFiles(files: string[]): string[] {
  const bestBySession = new Map<string, { file: string; size: number; mtimeMs: number }>()
  const plain: string[] = []
  for (const f of files) {
    const st = statSafe(f)
    if (!st) continue
    const m = path.basename(f).match(UUID_RE)
    if (!m) {
      plain.push(f)
      continue
    }
    const key = m[1].toLowerCase()
    const prev = bestBySession.get(key)
    if (!prev || st.size > prev.size || (st.size === prev.size && st.mtimeMs > prev.mtimeMs)) {
      bestBySession.set(key, { file: f, size: st.size, mtimeMs: st.mtimeMs })
    }
  }
  return [...plain, ...[...bestBySession.values()].map((x) => x.file)]
}

function extractCodexText(content: unknown): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  for (const p of content) {
    if (p && typeof p === 'object' && typeof (p as Record<string, unknown>).text === 'string') {
      const t = String((p as Record<string, unknown>).text).trim()
      if (t && !t.startsWith('<environment_context>') && !t.startsWith('# AGENTS.md')) return t
    }
  }
  return ''
}

function isVisibleAssistantPayload(payload: Record<string, unknown>): boolean {
  if (String(payload.role || '') !== 'assistant') return false
  const content = payload.content
  if (typeof content === 'string') return content.trim().length > 0
  if (!Array.isArray(content) || content.length === 0) return false
  for (const part of content) {
    if (typeof part === 'string' && part.trim().length > 0) return true
    if (part && typeof part === 'object') {
      const rec = part as Record<string, unknown>
      const pType = String(rec.type || '')
      if (pType === 'output_text' || pType === 'text' || pType === '') {
        if (typeof rec.text === 'string' && rec.text.trim().length > 0) return true
      }
    }
  }
  return false
}

interface CodexParseState {
  sessionId: string
  cwd?: string
  branch?: string
  model?: string
  contextWindowTokens?: number
  contextWindowModel?: string
  title: string
  turnCount: number
  sawTaskStarted: boolean
  lastEventTs: number
  lastCallStartTs: number
  firstActivityTs: number
  firstVisibleTextTs: number
  lastTotalTokens: number
  seenTotals: Set<number>
  turnStartByNum: Map<number, number>
  turnEndByNum: Map<number, number>
  openTurnStartMs: number
  openTurnIndex: number
  steps: RawStep[]
}

function createCodexState(filePath: string): CodexParseState {
  const fnMatch = path.basename(filePath).match(UUID_RE)
  return {
    sessionId: fnMatch ? fnMatch[1].toLowerCase() : path.basename(filePath, '.jsonl'),
    title: '',
    turnCount: 0,
    sawTaskStarted: false,
    lastEventTs: 0,
    lastCallStartTs: 0,
    firstActivityTs: 0,
    firstVisibleTextTs: 0,
    lastTotalTokens: 0,
    seenTotals: new Set<number>(),
    turnStartByNum: new Map<number, number>(),
    turnEndByNum: new Map<number, number>(),
    openTurnStartMs: 0,
    openTurnIndex: 0,
    steps: []
  }
}

function cloneCodexState(state: CodexParseState): CodexParseState {
  return {
    ...state,
    seenTotals: new Set(state.seenTotals),
    turnStartByNum: new Map(state.turnStartByNum),
    turnEndByNum: new Map(state.turnEndByNum),
    steps: [...state.steps]
  }
}

function feedCodexLine(state: CodexParseState, line: string): void {
  const trimmed = line.trim()
  if (!trimmed) return

  // O(1) head pre-filter for giant non-usage Codex lines (item_completed & *_tool_call_output = ~82% of bytes)
  const head = trimmed.length > 256 ? trimmed.slice(0, 256) : trimmed
  if (
    (head.includes('"type":"event_msg"') || head.includes('"type": "event_msg"')) &&
    (head.includes('"type":"item_completed"') || head.includes('"type": "item_completed"')) &&
    !CODEX_HANDLED_EVENT_MSG_RE.test(head)
  ) {
    return
  }
  if (
    (head.includes('"type":"response_item"') || head.includes('"type": "response_item"')) &&
    (head.includes('"type":"custom_tool_call_output"') ||
      head.includes('"type": "custom_tool_call_output"') ||
      head.includes('"type":"function_call_output"') ||
      head.includes('"type": "function_call_output"')) &&
    !head.includes('"role"')
  ) {
    const tsMatch = CODEX_HEAD_TS_RE.exec(head)
    if (tsMatch) {
      const rawTs = tsMatch[1] !== undefined ? tsMatch[1] : Number(tsMatch[2])
      const ts = parseIsoMs(rawTs)
      if (ts > state.lastEventTs) state.lastEventTs = ts
      if (ts) state.lastCallStartTs = ts
      state.firstActivityTs = 0
      state.firstVisibleTextTs = 0
      return
    }
  }

  let row: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
    row = parsed as Record<string, unknown>
  } catch {
    return
  }
  const ts = parseIsoMs(row.timestamp)
  const markEventTs = () => {
    if (ts > state.lastEventTs) state.lastEventTs = ts
  }
  const payload = (row.payload || {}) as Record<string, unknown>

  if (row.type === 'session_meta') {
    const sid = String(payload.session_id || payload.id || '')
    if (sid) state.sessionId = sid
    if (typeof payload.cwd === 'string' && payload.cwd) state.cwd = payload.cwd
    const git = payload.git as Record<string, unknown> | undefined
    if (typeof git?.branch === 'string' && git.branch) state.branch = git.branch
    return
  }

  if (row.type === 'event_msg' && payload.type === 'task_started') {
    markEventTs()
    state.sawTaskStarted = true
    state.turnCount++
    if (ts) {
      state.lastCallStartTs = ts
      state.turnStartByNum.set(state.turnCount, ts)
      state.openTurnStartMs = ts
      state.openTurnIndex = state.turnCount
    }
    state.firstActivityTs = 0
    state.firstVisibleTextTs = 0
    return
  }

  if (row.type === 'event_msg' && (payload.type === 'task_complete' || payload.type === 'turn_aborted')) {
    markEventTs()
    if (ts > 0 && state.turnCount > 0) {
      state.turnEndByNum.set(state.turnCount, ts)
    }
    state.openTurnStartMs = 0
    state.openTurnIndex = 0
    return
  }

  if (row.type === 'event_msg' && payload.type === 'user_message') {
    markEventTs()
    if (!state.sawTaskStarted) state.turnCount++
    if (!state.title && typeof payload.message === 'string' && payload.message.trim()) {
      const cleaned = extractCleanSessionTitle(payload.message)
      if (cleaned) state.title = cleaned
    }
    if (ts) {
      state.lastCallStartTs = ts
      if (!state.turnStartByNum.has(state.turnCount)) {
        state.turnStartByNum.set(state.turnCount, ts)
      }
    }
    state.firstActivityTs = 0
    state.firstVisibleTextTs = 0
    return
  }

  if (row.type === 'event_msg' && payload.type === 'agent_reasoning') {
    markEventTs()
    if (ts && !state.firstActivityTs) state.firstActivityTs = ts
    return
  }

  if (row.type === 'event_msg' && payload.type === 'agent_message') {
    const visibleMsg =
      typeof payload.message === 'string'
        ? payload.message.trim()
        : typeof payload.text === 'string'
          ? payload.text.trim()
          : ''
    if (visibleMsg.length > 0) {
      markEventTs()
      if (ts) {
        if (!state.firstActivityTs) state.firstActivityTs = ts
        if (!state.firstVisibleTextTs) state.firstVisibleTextTs = ts
      }
    }
    return
  }

  if (row.type === 'turn_context') {
    markEventTs()
    if (typeof payload.cwd === 'string' && payload.cwd) state.cwd = payload.cwd
    if (typeof payload.model === 'string' && payload.model) {
      const nextModel = normalizeModelName(payload.model)
      if (nextModel) {
        if (state.model && state.model.toLowerCase() !== nextModel.toLowerCase()) {
          // Clear previous model's logged window limit on model switch until the new model logs its own.
          state.contextWindowTokens = undefined
          state.contextWindowModel = undefined
        }
        state.model = nextModel
      }
    }
    if (ts) state.lastCallStartTs = ts
    state.firstActivityTs = 0
    state.firstVisibleTextTs = 0
    return
  }

  if (row.type === 'response_item') {
    const pt = String(payload.type || '')
    const role = String(payload.role || '')
    if (role === 'user') {
      markEventTs()
      const txt = extractCodexText(payload.content)
      if (!state.title) {
        const cleaned = extractCleanTitleFromParts(
          payload.content,
          (t) => t.startsWith('<environment_context>') || t.startsWith('# AGENTS.md')
        )
        if (cleaned) state.title = cleaned
      }
      if (!state.sawTaskStarted && txt) state.turnCount++
      if (ts) {
        state.lastCallStartTs = ts
        if (state.turnCount > 0 && !state.turnStartByNum.has(state.turnCount)) {
          state.turnStartByNum.set(state.turnCount, ts)
        }
      }
      state.firstActivityTs = 0
      state.firstVisibleTextTs = 0
    } else if (pt.endsWith('_output')) {
      markEventTs()
      if (ts) state.lastCallStartTs = ts
      state.firstActivityTs = 0
      state.firstVisibleTextTs = 0
    } else if (isVisibleAssistantPayload(payload)) {
      markEventTs()
      if (ts) {
        if (!state.firstActivityTs) state.firstActivityTs = ts
        if (!state.firstVisibleTextTs) state.firstVisibleTextTs = ts
      }
    } else if (role === 'assistant' || pt === 'reasoning' || pt.endsWith('_call')) {
      markEventTs()
      if (ts && !state.firstActivityTs) state.firstActivityTs = ts
    }
    return
  }

  let usage: Record<string, unknown> | undefined
  let cumTotal = 0
  let loggedCtxWindow: number | undefined
  if (row.type === 'token_usage_record') {
    usage = payload.usage as Record<string, unknown> | undefined
    const threadUsage = payload.thread_token_usage as Record<string, unknown> | undefined
    cumTotal = Number(threadUsage?.total_tokens || 0)
    loggedCtxWindow =
      parsePositiveContextWindow(payload.model_context_window) ??
      parsePositiveContextWindow(payload.context_window)
  } else if (row.type === 'event_msg' && payload.type === 'token_count') {
    const info = payload.info as Record<string, unknown> | undefined
    usage = info?.last_token_usage as Record<string, unknown> | undefined
    const totUsage = info?.total_token_usage as Record<string, unknown> | undefined
    cumTotal = Number(totUsage?.total_tokens || 0)
    loggedCtxWindow = parsePositiveContextWindow(info?.model_context_window)
  }
  if (loggedCtxWindow !== undefined) {
    state.contextWindowTokens = loggedCtxWindow
    state.contextWindowModel = state.model
  }
  if (!usage) return
  if (cumTotal > 0 && (state.seenTotals.has(cumTotal) || state.lastTotalTokens === cumTotal)) return
  markEventTs()
  if (cumTotal > 0) {
    state.seenTotals.add(cumTotal)
    state.lastTotalTokens = cumTotal
  }

  const rawIn = Math.max(0, Number(usage.input_tokens || 0))
  const cached = Math.max(0, Number(usage.cached_input_tokens || 0))
  const reasoning = Math.max(0, Number(usage.reasoning_output_tokens || 0))
  // OpenAI / Codex output_tokens already includes reasoning_output_tokens (subset-style)
  const output = Math.max(Math.max(0, Number(usage.output_tokens || 0)), reasoning)

  const startTs = state.lastCallStartTs
  const durMs = startTs && ts >= startTs && ts - startTs < 1_800_000 ? ts - startTs : null
  const ttftMs =
    startTs &&
    state.firstVisibleTextTs &&
    state.firstVisibleTextTs >= startTs &&
    state.firstVisibleTextTs <= ts
      ? state.firstVisibleTextTs - startTs
      : null
  const activityLatencyMs =
    startTs &&
    state.firstActivityTs &&
    state.firstActivityTs >= startTs &&
    state.firstActivityTs <= ts
      ? state.firstActivityTs - startTs
      : null
  const genMs =
    durMs != null
      ? activityLatencyMs != null && activityLatencyMs < durMs
        ? durMs - activityLatencyMs
        : durMs
      : null

  if (ts) state.lastCallStartTs = ts
  state.firstActivityTs = 0
  state.firstVisibleTextTs = 0

  const turnIdx = Math.max(1, state.turnCount)
  const hasGenuineStepWall = startTs > 0 && ts > startTs
  state.steps.push({
    turnIndex: turnIdx,
    startedAt: startTs || ts,
    endedAt: ts,
    wallStartedAt: hasGenuineStepWall ? startTs : undefined,
    wallEndedAt: ts > 0 ? ts : undefined,
    unreliableWallTime: !hasGenuineStepWall && !(state.turnStartByNum.get(turnIdx) && ts > (state.turnStartByNum.get(turnIdx) || 0)),
    model: state.model,
    input: Math.max(0, rawIn - cached),
    cached,
    cacheWrite: Math.max(0, Number(usage.cache_write_input_tokens || 0)),
    output,
    reasoning,
    ttftMs,
    durMs,
    genMs
  })
}

const codexCache = new IncrementalJsonlCache<CodexParseState, SessionMetrics | null>({
  maxEntries: 512,
  maxHotStateEntries: 64,
  persistentSource: 'codex',
  wrapPersistentSession: (session) => session,
  unwrapPersistentSession: (session) => session,
  createState: createCodexState,
  cloneState: cloneCodexState,
  feedLine: feedCodexLine,
  buildResult: (state, _filePath, mtimeMs) => {
    const turnWallBounds = new Map<number, TurnWallBound>()
    const allTurnNums = new Set<number>([...state.turnStartByNum.keys(), ...state.turnEndByNum.keys()])
    for (const tNum of allTurnNums) {
      const start = state.turnStartByNum.get(tNum) || 0
      const end = state.turnEndByNum.get(tNum) || 0
      if (start > 0 && end >= start) turnWallBounds.set(tNum, { startedAt: start, endedAt: end })
      else if (start > 0) turnWallBounds.set(tNum, { startedAt: start })
      else if (end > 0) turnWallBounds.set(tNum, { endedAt: end })
    }
    const nowMs = Date.now()
    const logOpen = state.openTurnStartMs > 0 && nowMs - Math.max(state.openTurnStartMs, state.lastEventTs) < 120_000
    const updatedAt = resolveEffectiveUpdatedAt(state.steps, mtimeMs, state.lastEventTs)
    const boundContextWindow =
      state.contextWindowTokens !== undefined &&
      (!state.contextWindowModel ||
        !state.model ||
        state.contextWindowModel.toLowerCase() === state.model.toLowerCase())
        ? state.contextWindowTokens
        : undefined
    return buildSessionMetrics({
      source: 'codex',
      sessionId: state.sessionId,
      title: resolveSessionTitle(state.title, state.cwd, `Codex ${state.sessionId.slice(0, 8)}`),
      cwd: state.cwd,
      branch: state.branch,
      model: state.model,
      contextWindowTokens: boundContextWindow,
      updatedAt,
      running: nowMs - updatedAt < 8000 || logOpen,
      turnCount: state.turnCount,
      steps: state.steps,
      turnWallBounds,
      openTurnStartedAt: logOpen ? state.openTurnStartMs : 0,
      openTurnIndex: logOpen ? state.openTurnIndex : 0,
      hasLogRunningSignal: logOpen
    })
  },
  refreshHit: (session) => {
    if (!session) return null
    const nowMs = Date.now()
    const logOpen = Boolean(
      session.hasLogRunningSignal &&
        session.openTurnStartedAt &&
        nowMs - Math.max(session.openTurnStartedAt, session.updatedAt) < 120_000
    )
    const copy = cloneSessionMetrics(session, nowMs - session.updatedAt < 8000 || logOpen)!
    if (!logOpen) {
      copy.hasLogRunningSignal = false
      delete copy.openTurnStartedAt
      delete copy.openTurnIndex
    }
    return copy
  }
})

const codexDiscovery = new DirectoryDiscoveryCache(16, 10_000)
const codexInternalIdIndex = new InternalFileIdIndex(2048)

export function parseCodexFile(
  filePath: string,
  mtimeMs: number,
  opts?: { requireFullTurns?: boolean }
): SessionMetrics | null {
  const session = codexCache.parse(filePath, mtimeMs, opts)
  if (session?.sessionId) {
    codexInternalIdIndex.set(session.sessionId.toLowerCase(), filePath)
  }
  return session
}

export function getCodexCacheStats(filePath: string) {
  return codexCache.getEntryStats(filePath)
}

export function clearCodexCache(): void {
  codexCache.clear()
  codexDiscovery.clear()
  codexInternalIdIndex.clear()
}

function collectCodexTargets(
  homeDir: string,
  limit: number,
  maxAgeMs: number,
  priorityIds: AdapterPriorityInput
): DiscoveredFileItem[] {
  const roots = codexSessionRoots(homeDir)
  const cacheKey = rootsCacheKey('codex', roots)
  const { allFiles, recent, dirSig } = codexDiscovery.scan(
    cacheKey,
    roots,
    (p) => p.endsWith('.jsonl'),
    limit,
    maxAgeMs,
    dedupeCodexFiles
  )
  const seenFiles = new Set(recent.map((r) => r.file))
  const query = parseAdapterPriorityQuery(priorityIds)
  if (query.allLower.length) {
    const extra = selectPriorityFiles({
      allFiles,
      seenFiles,
      query,
      discoveryCache: codexDiscovery,
      missScope: cacheKey,
      dirSig,
      internalIdIndex: codexInternalIdIndex
    })
    recent.push(...extra)
  }
  return recent
}

export function scanCodexSessions(
  homeDir = defaultHomeDir(),
  limit = 8,
  maxAgeMs = 30 * 86_400_000,
  priorityIds: AdapterPriorityInput = []
): SessionMetrics[] {
  const recent = collectCodexTargets(homeDir, limit, maxAgeMs, priorityIds)
  const out: SessionMetrics[] = []
  for (const item of recent) {
    const s = parseCodexFile(item.file, item.mtimeMs)
    if (s) out.push(s)
  }
  return out
}

export async function scanCodexSessionsAsync(
  homeDir = defaultHomeDir(),
  limit = 8,
  maxAgeMs = 30 * 86_400_000,
  priorityIds: AdapterPriorityInput = [],
  opts?: { isCancelled?: () => boolean; yieldEveryMs?: number }
): Promise<SessionMetrics[]> {
  if (opts?.isCancelled?.()) return []
  const recent = collectCodexTargets(homeDir, limit, maxAgeMs, priorityIds)
  return parseItemsCooperatively(recent, (item) => parseCodexFile(item.file, item.mtimeMs), opts)
}
