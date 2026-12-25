import fs from 'node:fs'
import path from 'node:path'
import type { AgentSource, SessionMetrics } from '../protocol.ts'
import {
  DirectoryDiscoveryCache,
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

function extractUserText(content: unknown): string | null {
  if (typeof content === 'string') {
    const s = content.trim()
    return s && !s.startsWith('<local-command') && !s.startsWith('<command-name') ? s : null
  }
  if (!Array.isArray(content)) return null
  const nonTool = content.filter(
    (p) => p && typeof p === 'object' && (p as Record<string, unknown>).type !== 'tool_result'
  )
  if (!nonTool.length) return null
  for (const part of nonTool) {
    const rec = part as Record<string, unknown>
    if (typeof rec.text === 'string' && rec.text.trim()) return rec.text.trim()
  }
  return '用户消息'
}

function isClaudeToolResultContent(content: unknown): boolean {
  if (!Array.isArray(content)) return false
  return content.some(
    (p) => p && typeof p === 'object' && (p as Record<string, unknown>).type === 'tool_result'
  )
}

function isClaudeToolUseMessage(msg: Record<string, unknown>): boolean {
  const sr = String(msg.stop_reason ?? msg.stopReason ?? '').trim().toLowerCase()
  if (sr === 'tool_use' || sr === 'tooluse' || sr === 'tool_calls' || sr === 'toolcalls') {
    return true
  }
  const content = msg.content
  if (Array.isArray(content)) {
    for (const part of content) {
      if (!part || typeof part !== 'object') continue
      const t = String((part as Record<string, unknown>).type || '').trim().toLowerCase()
      if (t === 'tool_use' || t === 'server_tool_use') return true
    }
  }
  return false
}

function isClaudeTerminalStopReason(msg: Record<string, unknown>): boolean {
  const sr = String(msg.stop_reason ?? msg.stopReason ?? '').trim().toLowerCase()
  return (
    sr === 'end_turn' ||
    sr === 'stop_sequence' ||
    sr === 'max_tokens' ||
    sr === 'refusal' ||
    sr === 'stop'
  )
}

type GroupAcc = {
  turnIndex: number
  firstTs: number
  lastTs: number
  startTs?: number
  model?: string
  input: number
  cached: number
  cacheWrite: number
  output: number
  reasoning: number
  hasToolUse?: boolean
}

interface ClaudeParseState {
  sessionId: string
  cwd?: string
  branch?: string
  title: string
  turnCount: number
  lastEventTs: number
  lastReqTs: number
  lastReqId: string
  lastReqModel?: string
  openTurnActivityMs: number
  openTurnStartMs: number
  openTurnIndex: number
  reqById: Map<string, { ts: number; model?: string }>
  turnUserTs: Map<number, number>
  groups: Map<string, GroupAcc>
}

interface ClaudeCacheResult {
  session: SessionMetrics | null
  openTurnActivityMs: number
  openTurnStartMs: number
  openTurnIndex: number
}

function createClaudeState(filePath: string): ClaudeParseState {
  return {
    sessionId: path.basename(filePath, '.jsonl'),
    title: '',
    turnCount: 0,
    lastEventTs: 0,
    lastReqTs: 0,
    lastReqId: '',
    openTurnActivityMs: 0,
    openTurnStartMs: 0,
    openTurnIndex: 0,
    reqById: new Map(),
    turnUserTs: new Map(),
    groups: new Map()
  }
}

function cloneClaudeState(state: ClaudeParseState): ClaudeParseState {
  return {
    ...state,
    reqById: new Map(state.reqById),
    turnUserTs: new Map(state.turnUserTs),
    groups: new Map([...state.groups.entries()].map(([k, v]) => [k, { ...v }]))
  }
}

function feedClaudeLine(state: ClaudeParseState, line: string): void {
  const trimmed = line.trim()
  if (!trimmed) return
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
  if (typeof row.cwd === 'string' && row.cwd) state.cwd = row.cwd
  if (typeof row.gitBranch === 'string' && row.gitBranch) state.branch = row.gitBranch
  if (typeof row.sessionId === 'string' && row.sessionId) state.sessionId = row.sessionId
  else if (typeof row.session_id === 'string' && row.session_id) state.sessionId = row.session_id

  if (row.type === 'workspace-directories' && !state.cwd && Array.isArray(row.directories)) {
    const first = row.directories.find((d) => typeof d === 'string' && d.trim()) as string | undefined
    if (first) state.cwd = first.trim()
    return
  }

  if (row.type === 'runtime-config') {
    markEventTs()
    if (typeof row.model === 'string' && row.model.trim()) {
      state.lastReqModel = row.model.trim()
    }
    return
  }

  if (row.type === 'api-request') {
    markEventTs()
    const rid = typeof row.id === 'string' ? row.id : ''
    const params = row.params as Record<string, unknown> | undefined
    const rm = typeof params?.model === 'string' ? params.model : undefined
    if (rid && ts) state.reqById.set(rid, { ts, model: rm })
    if (ts) {
      state.lastReqId = rid
      state.lastReqTs = ts
      state.lastReqModel = rm
      if (state.openTurnStartMs > 0 && ts > state.openTurnActivityMs) {
        state.openTurnActivityMs = ts
      }
    }
    return
  }

  if (row.type === 'progress') {
    if (ts > 0 && state.openTurnStartMs > 0 && ts > state.openTurnActivityMs) {
      markEventTs()
      state.openTurnActivityMs = ts
    }
    return
  }

  if (row.type === 'user') {
    if (!row.isMeta) {
      markEventTs()
      const msg = row.message as Record<string, unknown> | undefined
      const userText = extractUserText(msg?.content)
      if (userText) {
        state.turnCount++
        if (ts > 0) {
          state.turnUserTs.set(state.turnCount, ts)
          state.openTurnStartMs = ts
          state.openTurnActivityMs = ts
          state.openTurnIndex = state.turnCount
        }
        if (!state.title && userText !== '用户消息') {
          const cleaned = extractCleanTitleFromParts(
            msg?.content,
            (s) => s.startsWith('<local-command') || s.startsWith('<command-name')
          )
          if (cleaned) state.title = cleaned
        }
      } else if (isClaudeToolResultContent(msg?.content) && ts > 0) {
        // Tool execution finished inside the current turn; keep open turn alive until final assistant reply.
        const tIdx = Math.max(1, state.turnCount)
        state.openTurnIndex = tIdx
        if (ts > state.openTurnActivityMs) state.openTurnActivityMs = ts
        if (state.openTurnStartMs <= 0) {
          state.openTurnStartMs = state.turnUserTs.get(tIdx) || ts
        }
      }
      if (ts) state.lastReqTs = ts
    }
    return
  }

  if (row.type !== 'assistant') return
  const msg = (row.message || {}) as Record<string, unknown>
  const usage = msg.usage as Record<string, unknown> | undefined
  const isToolUse = isClaudeToolUseMessage(msg)
  const isTerminal = isClaudeTerminalStopReason(msg)
  if (!usage) {
    const content = msg.content
    const hasContent =
      (typeof content === 'string' && content.trim().length > 0) ||
      (Array.isArray(content) && content.length > 0)
    if (hasContent) markEventTs()
    if (isToolUse && ts > 0) {
      const tIdx = Math.max(1, state.turnCount)
      state.openTurnIndex = tIdx
      if (ts > state.openTurnActivityMs) state.openTurnActivityMs = ts
      if (state.openTurnStartMs <= 0) {
        state.openTurnStartMs = state.turnUserTs.get(tIdx) || ts
      }
    } else if (isTerminal) {
      state.openTurnActivityMs = 0
      state.openTurnStartMs = 0
      state.openTurnIndex = 0
    }
    return
  }
  markEventTs()

  const msgId = String(msg.id || row.uuid || ts)
  const reqRef = String(row.requestRef || row.requestId || state.lastReqId || '')
  const dedupId = `${msgId}:${row.requestId ? String(row.requestId) : ''}`
  const reqInfo =
    (reqRef ? state.reqById.get(reqRef) : undefined) ||
    (state.lastReqTs && ts >= state.lastReqTs && ts - state.lastReqTs < 600_000
      ? { ts: state.lastReqTs, model: state.lastReqModel }
      : undefined)

  const rawModel =
    typeof msg.model === 'string' && msg.model && msg.model !== '<synthetic>'
      ? msg.model
      : reqInfo?.model
  const model = normalizeModelName(rawModel)
  const outDetails = usage.output_tokens_details as Record<string, unknown> | undefined

  const input = Math.max(0, Number(usage.input_tokens || 0))
  const cached = Math.max(0, Number(usage.cache_read_input_tokens || 0))
  const cacheWrite = Math.max(0, Number(usage.cache_creation_input_tokens || 0))
  const reasoning = Math.max(0, Number(outDetails?.thinking_tokens || 0))
  // Anthropic output_tokens already includes thinking_tokens (subset-style)
  const output = Math.max(Math.max(0, Number(usage.output_tokens || 0)), reasoning)

  const turnIdx = Math.max(1, state.turnCount)
  const prev = state.groups.get(dedupId)
  const groupHasToolUse = Boolean((prev?.hasToolUse || isToolUse) && !isTerminal)
  if (!prev) {
    state.groups.set(dedupId, {
      turnIndex: turnIdx,
      firstTs: ts,
      lastTs: ts,
      startTs: reqInfo?.ts,
      model,
      input,
      cached,
      cacheWrite,
      output,
      reasoning,
      hasToolUse: groupHasToolUse
    })
  } else {
    prev.lastTs = Math.max(prev.lastTs, ts)
    prev.input = Math.max(prev.input, input)
    prev.cached = Math.max(prev.cached, cached)
    prev.cacheWrite = Math.max(prev.cacheWrite, cacheWrite)
    prev.output = Math.max(prev.output, output)
    prev.reasoning = Math.max(prev.reasoning, reasoning)
    prev.hasToolUse = groupHasToolUse
    if (model) prev.model = model
  }
  if (groupHasToolUse) {
    if (ts > 0) {
      state.openTurnIndex = turnIdx
      if (ts > state.openTurnActivityMs) state.openTurnActivityMs = ts
      if (state.openTurnStartMs <= 0) {
        state.openTurnStartMs = state.turnUserTs.get(turnIdx) || reqInfo?.ts || ts
      }
    }
  } else {
    state.openTurnActivityMs = 0
    state.openTurnStartMs = 0
    state.openTurnIndex = 0
  }
  if (ts) state.lastReqTs = ts
}

function hydrateClaudeResult(cached: ClaudeCacheResult | null, nowMs = Date.now()): SessionMetrics | null {
  if (!cached?.session) return null
  const openActive =
    cached.openTurnActivityMs > 0 &&
    cached.openTurnStartMs > 0 &&
    nowMs - cached.openTurnActivityMs < 120_000
  const running = nowMs - cached.session.updatedAt < 8000 || openActive
  const copy = cloneSessionMetrics(cached.session, running)!
  copy.hasLogRunningSignal = openActive
  if (openActive) {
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

function createClaudeFamilyCache(source: AgentSource, fallbackLabel: string) {
  return new IncrementalJsonlCache<ClaudeParseState, ClaudeCacheResult>({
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
    createState: createClaudeState,
    cloneState: cloneClaudeState,
    feedLine: feedClaudeLine,
    buildResult: (state, _filePath, mtimeMs) => {
      const steps: RawStep[] = [...state.groups.values()].map((g) => {
        const chunkSpan = g.lastTs > g.firstTs ? g.lastTs - g.firstTs : 0
        const durMs = g.startTs
          ? Math.max(g.firstTs, g.lastTs) - g.startTs
          : chunkSpan > 0
            ? chunkSpan
            : null
        const hasStreamSpan = chunkSpan >= 500
        const ttftMs =
          hasStreamSpan && g.startTs && g.firstTs >= g.startTs ? g.firstTs - g.startTs : null
        const genMs = hasStreamSpan ? chunkSpan : durMs
        const wallEnd = Math.max(g.firstTs, g.lastTs)
        const wallStart = g.startTs || (g.lastTs > g.firstTs ? g.firstTs : 0)
        const hasStepWall = wallStart > 0 && wallEnd > wallStart
        return {
          turnIndex: g.turnIndex,
          startedAt: g.startTs || g.firstTs,
          endedAt: wallEnd,
          wallStartedAt: hasStepWall ? wallStart : undefined,
          wallEndedAt: wallEnd > 0 ? wallEnd : undefined,
          unreliableWallTime: !hasStepWall && !(state.turnUserTs.get(g.turnIndex) && wallEnd > (state.turnUserTs.get(g.turnIndex) || 0)),
          model: g.model,
          input: g.input,
          cached: g.cached,
          cacheWrite: g.cacheWrite,
          output: g.output,
          reasoning: g.reasoning,
          ttftMs,
          durMs,
          genMs
        }
      })
      const turnWallBounds = new Map<number, TurnWallBound>()
      for (const [tNum, uTs] of state.turnUserTs.entries()) {
        if (uTs > 0) turnWallBounds.set(tNum, { startedAt: uTs })
      }
      const nowMs = Date.now()
      const logOpen =
        state.openTurnActivityMs > 0 &&
        state.openTurnStartMs > 0 &&
        nowMs - state.openTurnActivityMs < 120_000
      const updatedAt = resolveEffectiveUpdatedAt(steps, mtimeMs, state.lastEventTs)
      const session = buildSessionMetrics({
        source,
        sessionId: state.sessionId,
        title: resolveSessionTitle(
          state.title,
          state.cwd,
          `${fallbackLabel} ${state.sessionId.slice(0, 8)}`
        ),
        cwd: state.cwd,
        branch: state.branch,
        updatedAt,
        running: nowMs - updatedAt < 8000 || logOpen,
        turnCount: state.turnCount,
        steps,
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
    },
    refreshHit: (cached) => cached
  })
}

const claudeCache = createClaudeFamilyCache('claude', 'Claude')
const qoderCache = createClaudeFamilyCache('qoder', 'Qoder CLI')

const claudeDiscovery = new DirectoryDiscoveryCache(16, 10_000)
const claudeInternalIdIndex = new InternalFileIdIndex(2048)
const qoderDiscovery = new DirectoryDiscoveryCache(16, 10_000)
const qoderInternalIdIndex = new InternalFileIdIndex(2048)

export function parseClaudeFile(
  filePath: string,
  mtimeMs: number,
  opts?: { requireFullTurns?: boolean }
): SessionMetrics | null {
  const session = hydrateClaudeResult(claudeCache.parse(filePath, mtimeMs, opts))
  if (session?.sessionId) {
    claudeInternalIdIndex.set(session.sessionId.toLowerCase(), filePath)
  }
  return session
}

export function parseQoderFile(
  filePath: string,
  mtimeMs: number,
  opts?: { requireFullTurns?: boolean }
): SessionMetrics | null {
  const session = hydrateClaudeResult(qoderCache.parse(filePath, mtimeMs, opts))
  if (session?.sessionId) {
    qoderInternalIdIndex.set(session.sessionId.toLowerCase(), filePath)
  }
  return session
}

export function getClaudeCacheStats(filePath: string) {
  return claudeCache.getEntryStats(filePath)
}

export function clearClaudeCache(): void {
  claudeCache.clear()
  claudeDiscovery.clear()
  claudeInternalIdIndex.clear()
  qoderCache.clear()
  qoderDiscovery.clear()
  qoderInternalIdIndex.clear()
}

function collectClaudeTargets(
  homeDir: string,
  limit: number,
  maxAgeMs: number,
  priorityIds: AdapterPriorityInput
): DiscoveredFileItem[] {
  const roots = [path.join(homeDir, '.claude', 'projects')]
  const envDir = (process.env.CLAUDE_CONFIG_DIR ?? '').trim()
  if (envDir) roots.unshift(path.join(envDir, 'projects'))
  const existing = [...new Set(roots)].filter((r) => fs.existsSync(r))
  if (!existing.length) return []
  const cacheKey = rootsCacheKey('claude', existing)
  const { allFiles, recent, dirSig } = claudeDiscovery.scan(
    cacheKey,
    existing,
    (p) => p.endsWith('.jsonl') && !p.replace(/\\/g, '/').includes('/subagents/'),
    limit,
    maxAgeMs
  )
  const seenFiles = new Set(recent.map((r) => r.file))
  const query = parseAdapterPriorityQuery(priorityIds)
  if (query.allLower.length) {
    const extra = selectPriorityFiles({
      allFiles,
      seenFiles,
      query,
      discoveryCache: claudeDiscovery,
      missScope: cacheKey,
      dirSig,
      internalIdIndex: claudeInternalIdIndex
    })
    recent.push(...extra)
  }
  return recent
}

export function scanClaudeSessions(
  homeDir = defaultHomeDir(),
  limit = 8,
  maxAgeMs = 30 * 86_400_000,
  priorityIds: AdapterPriorityInput = []
): SessionMetrics[] {
  const recent = collectClaudeTargets(homeDir, limit, maxAgeMs, priorityIds)
  const out: SessionMetrics[] = []
  for (const item of recent) {
    const s = parseClaudeFile(item.file, item.mtimeMs)
    if (s) out.push(s)
  }
  return out
}

export async function scanClaudeSessionsAsync(
  homeDir = defaultHomeDir(),
  limit = 8,
  maxAgeMs = 30 * 86_400_000,
  priorityIds: AdapterPriorityInput = [],
  opts?: { isCancelled?: () => boolean; yieldEveryMs?: number }
): Promise<SessionMetrics[]> {
  if (opts?.isCancelled?.()) return []
  const recent = collectClaudeTargets(homeDir, limit, maxAgeMs, priorityIds)
  return parseItemsCooperatively(recent, (item) => parseClaudeFile(item.file, item.mtimeMs), opts)
}

function collectQoderTargets(
  homeDir: string,
  limit: number,
  maxAgeMs: number,
  priorityIds: AdapterPriorityInput
): DiscoveredFileItem[] {
  const roots = [
    path.join(homeDir, '.qoder', 'projects'),
    path.join(homeDir, '.qoder-cn', 'projects')
  ].filter((r) => fs.existsSync(r))
  if (!roots.length) return []
  const cacheKey = rootsCacheKey('qoder', roots)
  const { allFiles, recent, dirSig } = qoderDiscovery.scan(
    cacheKey,
    roots,
    (p) => p.endsWith('.jsonl') && !p.replace(/\\/g, '/').includes('/subagents/'),
    limit,
    maxAgeMs
  )
  const seenFiles = new Set(recent.map((r) => r.file))
  const query = parseAdapterPriorityQuery(priorityIds)
  if (query.allLower.length) {
    const extra = selectPriorityFiles({
      allFiles,
      seenFiles,
      query,
      discoveryCache: qoderDiscovery,
      missScope: cacheKey,
      dirSig,
      internalIdIndex: qoderInternalIdIndex
    })
    recent.push(...extra)
  }
  return recent
}

export function scanQoderSessions(
  homeDir = defaultHomeDir(),
  limit = 8,
  maxAgeMs = 30 * 86_400_000,
  priorityIds: AdapterPriorityInput = []
): SessionMetrics[] {
  const recent = collectQoderTargets(homeDir, limit, maxAgeMs, priorityIds)
  const out: SessionMetrics[] = []
  for (const item of recent) {
    const s = parseQoderFile(item.file, item.mtimeMs)
    if (s) out.push(s)
  }
  return out
}

export async function scanQoderSessionsAsync(
  homeDir = defaultHomeDir(),
  limit = 8,
  maxAgeMs = 30 * 86_400_000,
  priorityIds: AdapterPriorityInput = [],
  opts?: { isCancelled?: () => boolean; yieldEveryMs?: number }
): Promise<SessionMetrics[]> {
  if (opts?.isCancelled?.()) return []
  const recent = collectQoderTargets(homeDir, limit, maxAgeMs, priorityIds)
  return parseItemsCooperatively(recent, (item) => parseQoderFile(item.file, item.mtimeMs), opts)
}
