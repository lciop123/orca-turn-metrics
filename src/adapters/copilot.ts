import fs from 'node:fs'
import path from 'node:path'
import { toLocalDateKey, type SessionMetrics } from '../protocol.ts'
import { persistentSessionCache } from '../session-cache.ts'
import {
  DirectoryDiscoveryCache,
  FILE_UUID_RE,
  InternalFileIdIndex,
  LruCache,
  buildSessionMetrics,
  cloneSessionMetrics,
  defaultHomeDir,
  extractCleanSessionTitle,
  normalizeModelName,
  parseAdapterPriorityQuery,
  parseIsoMs,
  resolveEffectiveUpdatedAt,
  resolveSessionTitle,
  rootsCacheKey,
  selectPriorityFiles,
  statSafe,
  type AdapterPriorityInput,
  type RawStep,
  type TurnWallBound
} from './common.ts'

const COPILOT_OPEN_TURN_MAX_IDLE_MS = 120_000
const UNKNOWN_COPILOT_MODEL_KEY = '__unknown__'

export function defaultCopilotSessionsRoot(homeDir = defaultHomeDir()): string {
  const envHome = (process.env.COPILOT_HOME ?? '').trim()
  const base = envHome || path.join(homeDir, '.copilot')
  return path.join(base, 'session-state')
}

function extractCopilotFileIds(filePath: string): string[] {
  const out: string[] = []
  const base = path.basename(filePath, '.jsonl').toLowerCase()
  const parent = path.basename(path.dirname(filePath)).toLowerCase()
  for (const cand of [parent, base]) {
    if (!cand || cand === 'events' || cand === 'session-state') continue
    if (!out.includes(cand)) out.push(cand)
    const uuid = cand.match(FILE_UUID_RE)
    if (uuid?.[1] && !out.includes(uuid[1])) out.push(uuid[1])
  }
  return out
}

interface CopilotCacheEntry {
  sig: string
  openTurnStartMs: number
  openTurnActivityMs: number
  openTurnIndex: number
  compacted?: boolean
  session: SessionMetrics | null
}

const copilotCache = new LruCache<string, CopilotCacheEntry>(512)
const copilotDiscovery = new DirectoryDiscoveryCache(16, 10_000)
const copilotInternalIdIndex = new InternalFileIdIndex(2048)

export function clearCopilotCache(): void {
  copilotCache.clear()
  copilotDiscovery.clear()
  copilotInternalIdIndex.clear()
}

export interface CopilotModelUsage {
  input: number
  cached: number
  cacheWrite: number
  output: number
  reasoning: number
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}

/**
 * NaN-safe non-negative token extractor.
 * Safely unwraps `{ tokenCount }` / `{ tokens }` / `{ count }` objects and returns 0
 * for non-numeric, negative, NaN, Infinity, or unexpected object payloads.
 */
export function safeNum(v: unknown): number {
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const rec = v as Record<string, unknown>
    if ('tokenCount' in rec) return safeNum(rec.tokenCount)
    if ('tokens' in rec) return safeNum(rec.tokens)
    if ('count' in rec) return safeNum(rec.count)
    return 0
  }
  if (typeof v === 'number') {
    return Number.isFinite(v) && v > 0 ? v : 0
  }
  if (typeof v === 'string') {
    const t = v.trim()
    if (!t) return 0
    const n = Number(t)
    return Number.isFinite(n) && n > 0 ? n : 0
  }
  return 0
}

function pickSafeNum(...vals: unknown[]): number {
  for (const v of vals) {
    const n = safeNum(v)
    if (n > 0) return n
  }
  return 0
}

/**
 * Unified Copilot usage extractor supporting:
 * - Copilot camelCase (`inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `reasoningTokens`)
 * - snake_case (`input_tokens`, `output_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`, `reasoning_output_tokens`)
 * - OpenAI aliases (`promptTokens`/`prompt_tokens`, `completionTokens`/`completion_tokens`, `cachedTokens`/`cached_tokens`, `prompt_tokens_details.cached_tokens`, `completion_tokens_details.reasoning_tokens`)
 * - Gemini aliases (`promptTokenCount`, `candidatesTokenCount`, `cachedContentTokenCount`, `thoughtsTokenCount`)
 * - Copilot `tokenDetails` maps (`tokenDetails.{input,cache_read,cache_write,output,reasoning}.tokenCount`)
 * - Nested `usage`, `usageMetadata`, and `tokenDetails` containers
 */
export function extractCopilotUsage(raw: unknown): CopilotModelUsage | null {
  const rec = asRecord(raw)
  if (!rec) return null

  const nestedUsage = asRecord(rec.usage) ?? asRecord(rec.usageMetadata)
  const usage = nestedUsage ?? rec
  const tokenDetails =
    asRecord(rec.tokenDetails) ??
    asRecord(usage.tokenDetails) ??
    asRecord(rec.token_details) ??
    asRecord(usage.token_details)

  const promptDetails =
    asRecord(usage.prompt_tokens_details) ??
    asRecord(usage.promptTokensDetails) ??
    asRecord(rec.prompt_tokens_details) ??
    asRecord(rec.promptTokensDetails)
  const compDetails =
    asRecord(usage.completion_tokens_details) ??
    asRecord(usage.completionTokensDetails) ??
    asRecord(rec.completion_tokens_details) ??
    asRecord(rec.completionTokensDetails)

  // 1. Check flat/nested usage fields first (camelCase, snake_case, OpenAI, Gemini)
  const rawIn = pickSafeNum(
    usage.inputTokens,
    usage.input_tokens,
    usage.promptTokens,
    usage.prompt_tokens,
    usage.promptTokenCount
  )
  const flatCached = pickSafeNum(
    usage.cacheReadTokens,
    usage.cache_read_input_tokens,
    usage.cache_read_tokens,
    usage.cachedTokens,
    usage.cached_tokens,
    usage.cachedContentTokenCount,
    promptDetails?.cached_tokens,
    promptDetails?.cachedTokens
  )
  const flatCacheWrite = pickSafeNum(
    usage.cacheWriteTokens,
    usage.cache_creation_input_tokens,
    usage.cache_write_tokens,
    usage.cacheCreationTokens
  )
  const flatOut = pickSafeNum(
    usage.outputTokens,
    usage.output_tokens,
    usage.completionTokens,
    usage.completion_tokens,
    usage.candidatesTokenCount
  )
  const flatReasoning = pickSafeNum(
    usage.reasoningTokens,
    usage.reasoning_output_tokens,
    usage.reasoning_tokens,
    usage.thoughtsTokenCount,
    compDetails?.reasoning_tokens,
    compDetails?.reasoningTokens
  )

  const hasFlat = rawIn + flatCached + flatCacheWrite + flatOut + flatReasoning > 0
  if (hasFlat) {
    const isGeminiExclusiveOutput =
      usage.outputTokens === undefined &&
      usage.output_tokens === undefined &&
      usage.completionTokens === undefined &&
      usage.completion_tokens === undefined &&
      (usage.candidatesTokenCount !== undefined || usage.thoughtsTokenCount !== undefined)
    const output = isGeminiExclusiveOutput ? flatOut + flatReasoning : Math.max(flatOut, flatReasoning)
    // Safely handle cacheReadTokens > inputTokens (e.g. gemini-4-argon pattern) without negative inputs or NaN
    const input =
      rawIn >= flatCached + flatCacheWrite ? Math.max(0, rawIn - flatCached - flatCacheWrite) : rawIn
    if (input + flatCached + flatCacheWrite + output > 0) {
      return {
        input,
        cached: flatCached,
        cacheWrite: flatCacheWrite,
        output,
        reasoning: flatReasoning
      }
    }
  }

  // 2. Fall back to Copilot `tokenDetails` map (where `input` is already uncached input)
  if (tokenDetails) {
    const tdIn = pickSafeNum(
      tokenDetails.input,
      tokenDetails.uncached_input,
      tokenDetails.uncachedInput,
      tokenDetails.prompt
    )
    const tdCached = pickSafeNum(
      tokenDetails.cache_read,
      tokenDetails.cacheRead,
      tokenDetails.cached,
      tokenDetails.cache_read_input
    )
    const tdCacheWrite = pickSafeNum(
      tokenDetails.cache_write,
      tokenDetails.cacheWrite,
      tokenDetails.cache_creation,
      tokenDetails.cacheCreation
    )
    const tdOut = pickSafeNum(tokenDetails.output, tokenDetails.completion)
    const tdReasoning = pickSafeNum(
      tokenDetails.reasoning,
      tokenDetails.thoughts,
      tokenDetails.thinking
    )
    const output = Math.max(tdOut, tdReasoning)
    if (tdIn + tdCached + tdCacheWrite + output > 0) {
      return {
        input: tdIn,
        cached: tdCached,
        cacheWrite: tdCacheWrite,
        output,
        reasoning: tdReasoning
      }
    }
  }

  return null
}

function addModelUsage(target: Map<string, CopilotModelUsage>, modelKey: string, u: CopilotModelUsage): void {
  const prev = target.get(modelKey)
  if (prev) {
    prev.input += u.input
    prev.cached += u.cached
    prev.cacheWrite += u.cacheWrite
    prev.output += u.output
    prev.reasoning += u.reasoning
  } else {
    target.set(modelKey, { ...u })
  }
}

function sumModelMetrics(rawMetrics: Record<string, unknown>): Map<string, CopilotModelUsage> {
  const out = new Map<string, CopilotModelUsage>()
  for (const [rawModel, entry] of Object.entries(rawMetrics)) {
    const usage = extractCopilotUsage(entry)
    if (!usage) continue
    const model = normalizeModelName(rawModel) || rawModel.trim() || UNKNOWN_COPILOT_MODEL_KEY
    addModelUsage(out, model, usage)
  }
  return out
}

function extractSnapshotUsageMap(
  data: Record<string, unknown>,
  fallbackModel?: string
): Map<string, CopilotModelUsage> {
  const rawMetrics = asRecord(data.modelMetrics)
  if (rawMetrics) {
    const byModel = sumModelMetrics(rawMetrics)
    if (byModel.size > 0) return byModel
  }
  const snap = asRecord(data.accountingSnapshot)
  const directUsage =
    (snap ? extractCopilotUsage(snap) : null) ??
    extractCopilotUsage(data)
  if (directUsage) {
    const out = new Map<string, CopilotModelUsage>()
    const mKey = fallbackModel || UNKNOWN_COPILOT_MODEL_KEY
    out.set(mKey, directUsage)
    return out
  }
  return new Map()
}

function unquoteYamlValue(raw: string): string {
  const t = raw.trim()
  if (t.length >= 2) {
    if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
      return t.slice(1, -1).trim()
    }
  }
  return t
}

function readCopilotWorkspaceYaml(eventsFilePath: string): {
  cwd?: string
  summary?: string
  branch?: string
} {
  const wsPath = path.join(path.dirname(eventsFilePath), 'workspace.yaml')
  const st = statSafe(wsPath)
  if (!st || !st.isFile() || st.size <= 0 || st.size > 65_536) return {}
  let text = ''
  try {
    text = fs.readFileSync(wsPath, 'utf8')
  } catch {
    return {}
  }
  let cwd: string | undefined
  let summary: string | undefined
  let branch: string | undefined
  for (const line of text.split(/\r?\n/)) {
    if (!line || line.startsWith(' ') || line.startsWith('\t') || line.startsWith('#')) continue
    const m = line.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/)
    if (!m) continue
    const k = m[1].toLowerCase()
    const v = unquoteYamlValue(m[2])
    if (!v || v === 'null' || v === '~') continue
    if ((k === 'cwd' || k === 'git_root' || k === 'gitroot') && !cwd) {
      cwd = v
    } else if ((k === 'summary' || k === 'title') && !summary) {
      summary = v
    } else if (k === 'branch' && !branch) {
      branch = v
    }
  }
  return { cwd, summary, branch }
}

function isCopilotOpenTurnFresh(
  openTurnStartMs: number,
  openTurnActivityMs: number,
  nowMs: number
): boolean {
  return (
    openTurnStartMs > 0 &&
    openTurnActivityMs > 0 &&
    nowMs - openTurnActivityMs < COPILOT_OPEN_TURN_MAX_IDLE_MS
  )
}

export function parseCopilotFile(
  filePath: string,
  mtimeMs: number,
  opts?: { requireFullTurns?: boolean }
): SessionMetrics | null {
  const st = statSafe(filePath)
  if (!st || !st.isFile() || st.size <= 0) return null
  const wsPath = path.join(path.dirname(filePath), 'workspace.yaml')
  const wsSt = statSafe(wsPath)
  const auxSig = `${wsSt?.size || 0}:${Math.round(wsSt?.mtimeMs || 0)}`
  const sig = `${st.size}:${Math.round(st.mtimeMs)}:${auxSig}`
  const nowMs = Date.now()
  const hit = copilotCache.get(filePath)
  if (hit && hit.sig === sig && !(opts?.requireFullTurns && hit.compacted)) {
    if (!hit.session) return null
    const logOpen = isCopilotOpenTurnFresh(hit.openTurnStartMs, hit.openTurnActivityMs, nowMs)
    const copy = cloneSessionMetrics(hit.session, nowMs - hit.session.updatedAt < 8000 || logOpen)!
    copy.hasLogRunningSignal = logOpen
    if (logOpen) {
      copy.openTurnStartedAt = hit.openTurnStartMs
      copy.openTurnIndex = hit.openTurnIndex
    } else {
      delete copy.openTurnStartedAt
      delete copy.openTurnIndex
    }
    return copy
  }

  if (!hit || (opts?.requireFullTurns && hit.compacted)) {
    const pHit = persistentSessionCache.get('copilot', filePath, st.size, st.mtimeMs, auxSig, {
      requireFullTurns: opts?.requireFullTurns
    })
    if (pHit.hit) {
      const running = pHit.session ? nowMs - pHit.session.updatedAt < 8000 : false
      const session = pHit.session ? cloneSessionMetrics(pHit.session, running) : null
      copilotCache.set(filePath, {
        sig,
        openTurnStartMs: 0,
        openTurnActivityMs: 0,
        openTurnIndex: 0,
        compacted: pHit.compacted,
        session: pHit.session ? cloneSessionMetrics(pHit.session, false) : null
      })
      if (session) {
        copilotInternalIdIndex.set(session.sessionId.toLowerCase(), filePath)
        for (const a of session.sessionIdAliases || []) {
          copilotInternalIdIndex.set(a.toLowerCase(), filePath)
        }
      }
      return session
    }
  }

  let raw = ''
  try {
    raw = fs.readFileSync(filePath, 'utf8')
  } catch {
    return cloneSessionMetrics(hit?.session ?? null)
  }

  const parentDir = path.basename(path.dirname(filePath))
  let sessionId =
    parentDir && parentDir !== 'session-state'
      ? parentDir
      : path.basename(filePath, '.jsonl')
  const aliases: string[] = []
  let cwd: string | undefined
  let branch: string | undefined
  let title = ''
  let model: string | undefined
  let turnCount = 0
  let firstEventTs = 0
  let lastEventTs = 0
  let lastTurnStartTs = 0
  const turnUserTs = new Map<number, number>()
  const modelFirstSeenTs = new Map<string, number>()
  const perCallSteps: Array<{ seq: number; step: RawStep }> = []
  const turnHasPrimaryUsage = new Set<number>()

  // Running accounted totals (combining per-call assistant.usage + checkpoints chronologically)
  // so session-wide cumulative snapshots never double-count already-accounted per-call steps.
  const accountedByModel = new Map<string, CopilotModelUsage>()
  let accountedSessionTotal: CopilotModelUsage = {
    input: 0,
    cached: 0,
    cacheWrite: 0,
    output: 0,
    reasoning: 0
  }
  const checkpointSteps: Array<{ seq: number; step: RawStep }> = []
  let lastCheckpointTs = 0
  let eventSeq = 0
  let lastCoveredUsageSeq = 0
  let shutdownSeq = 0

  // Live output-only fallback from assistant.message (used strictly for messages after last covered usage/checkpoint)
  const outputFallbackMsgs: Array<{
    seq: number
    turnIndex: number
    startedAt: number
    ts: number
    model?: string
    output: number
  }> = []

  // Track open/in-progress turn from assistant.turn_start -> assistant.turn_end
  let openTurnStartMs = 0
  let openTurnActivityMs = 0
  let openTurnIndex = 0

  // Track shutdown summaries (deduplicating cumulative snapshots when accountingSnapshot is present)
  let shutdownByModel = new Map<string, CopilotModelUsage>()
  let cumulativeSnapshotActive = false
  let shutdownTotalDurMs = 0
  let shutdownTs = 0

  const noteModelSeen = (m: string | undefined, ts: number): void => {
    if (!m || ts <= 0) return
    const prev = modelFirstSeenTs.get(m)
    if (prev == null || ts < prev) modelFirstSeenTs.set(m, ts)
  }

  for (const line of raw.split(/\r?\n/)) {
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
    eventSeq++
    const ts = parseIsoMs(row.timestamp)
    if (ts > 0) {
      if (!firstEventTs || ts < firstEventTs) firstEventTs = ts
      if (ts > lastEventTs) lastEventTs = ts
      if (openTurnStartMs > 0 && ts > openTurnActivityMs) {
        openTurnActivityMs = ts
      }
    }
    const data = asRecord(row.data) ?? {}

    if (evType === 'session.start') {
      if (typeof data.sessionId === 'string' && data.sessionId.trim()) {
        if (data.sessionId.trim().toLowerCase() !== sessionId.toLowerCase()) {
          aliases.push(sessionId)
        }
        sessionId = data.sessionId.trim()
      }
      const stMs = parseIsoMs(data.startTime)
      if (stMs > 0) {
        if (!firstEventTs || stMs < firstEventTs) firstEventTs = stMs
        if (stMs > lastEventTs) lastEventTs = stMs
      }
      const sm = normalizeModelName(
        typeof data.selectedModel === 'string'
          ? data.selectedModel
          : typeof data.model === 'string'
            ? data.model
            : ''
      )
      if (sm) {
        model = sm
        noteModelSeen(sm, stMs || ts)
      }
      const ctx = asRecord(data.context)
      if (ctx) {
        if (typeof ctx.cwd === 'string' && ctx.cwd.trim()) cwd = ctx.cwd.trim()
        else if (typeof ctx.gitRoot === 'string' && ctx.gitRoot.trim()) cwd = ctx.gitRoot.trim()
        if (typeof ctx.branch === 'string' && ctx.branch.trim()) branch = ctx.branch.trim()
      } else if (typeof data.cwd === 'string' && data.cwd.trim()) {
        cwd = data.cwd.trim()
      }
      continue
    }

    if (evType === 'session.model_change') {
      const nm = normalizeModelName(
        typeof data.newModel === 'string'
          ? data.newModel
          : typeof data.model === 'string'
            ? data.model
            : ''
      )
      if (nm) {
        model = nm
        noteModelSeen(nm, ts)
      }
      continue
    }

    if (evType === 'session.info' && !cwd && typeof data.message === 'string') {
      const m = data.message.match(/^Folder (.+) has been added to trusted folders\.$/)
      if (m?.[1]) cwd = m[1].trim()
      continue
    }

    if (evType === 'user.message') {
      turnCount++
      if (!title) {
        const content =
          typeof data.content === 'string'
            ? data.content
            : typeof data.transformedContent === 'string'
              ? data.transformedContent
              : ''
        const cleaned = extractCleanSessionTitle(content)
        if (cleaned) title = cleaned
      }
      if (ts > 0) {
        lastTurnStartTs = ts
        turnUserTs.set(turnCount, ts)
      }
      continue
    }

    if (evType === 'assistant.turn_start') {
      const tIdx = Math.max(1, turnCount)
      if (ts > 0) {
        lastTurnStartTs = ts
        if (turnCount > 0 && !turnUserTs.has(turnCount)) {
          turnUserTs.set(turnCount, ts)
        }
        openTurnStartMs = ts
        openTurnActivityMs = ts
        openTurnIndex = tIdx
      } else if (lastTurnStartTs > 0) {
        openTurnStartMs = lastTurnStartTs
        openTurnActivityMs = Math.max(lastTurnStartTs, lastEventTs)
        openTurnIndex = tIdx
      }
      continue
    }

    if (evType === 'assistant.turn_end') {
      openTurnStartMs = 0
      openTurnActivityMs = 0
      openTurnIndex = 0
      continue
    }

    if (evType === 'tool.execution_complete') {
      if (ts > 0) lastTurnStartTs = ts
      continue
    }

    if (evType === 'assistant.message') {
      const msgModel = normalizeModelName(typeof data.model === 'string' ? data.model : '') || model
      if (msgModel) {
        model = msgModel
        noteModelSeen(msgModel, ts)
      }
      const outTok = pickSafeNum(data.outputTokens, data.output_tokens)
      if (outTok > 0) {
        outputFallbackMsgs.push({
          seq: eventSeq,
          turnIndex: Math.max(1, turnCount),
          startedAt: lastTurnStartTs || ts,
          ts,
          model: msgModel,
          output: outTok
        })
      }
      continue
    }

    if (evType === 'assistant.usage') {
      const uModel = normalizeModelName(typeof data.model === 'string' ? data.model : '') || model
      if (uModel) {
        model = uModel
        noteModelSeen(uModel, ts)
      }
      const usage = extractCopilotUsage(data)
      if (usage) {
        const explicitDur =
          typeof data.duration === 'number' && Number.isFinite(data.duration) && data.duration > 0
            ? data.duration
            : typeof data.durationMs === 'number' && Number.isFinite(data.durationMs) && data.durationMs > 0
              ? data.durationMs
              : null
        const durMs =
          explicitDur ??
          (lastTurnStartTs > 0 && ts > lastTurnStartTs && ts - lastTurnStartTs < 600_000
            ? ts - lastTurnStartTs
            : null)
        const turnIdx = Math.max(1, turnCount)
        const hasGenuineSpan = ts > 0 && lastTurnStartTs > 0 && ts > lastTurnStartTs
        perCallSteps.push({
          seq: eventSeq,
          step: {
            turnIndex: turnIdx,
            startedAt: lastTurnStartTs || ts,
            endedAt: ts,
            wallStartedAt: hasGenuineSpan ? lastTurnStartTs : undefined,
            wallEndedAt: ts > 0 ? ts : undefined,
            explicitWallMs: explicitDur,
            unreliableWallTime: !hasGenuineSpan && explicitDur == null,
            model: uModel,
            input: usage.input,
            cached: usage.cached,
            cacheWrite: usage.cacheWrite,
            output: usage.output,
            reasoning: usage.reasoning,
            ttftMs: null,
            durMs
          }
        })
        addModelUsage(accountedByModel, uModel || UNKNOWN_COPILOT_MODEL_KEY, usage)
        accountedSessionTotal = {
          input: accountedSessionTotal.input + usage.input,
          cached: accountedSessionTotal.cached + usage.cached,
          cacheWrite: accountedSessionTotal.cacheWrite + usage.cacheWrite,
          output: accountedSessionTotal.output + usage.output,
          reasoning: accountedSessionTotal.reasoning + usage.reasoning
        }
        lastCoveredUsageSeq = eventSeq
        turnHasPrimaryUsage.add(turnIdx)
      }
      if (ts > 0) lastTurnStartTs = ts
      continue
    }

    if (evType === 'session.usage_checkpoint') {
      const cpModel =
        normalizeModelName(
          typeof data.currentModel === 'string'
            ? data.currentModel
            : typeof data.model === 'string'
              ? data.model
              : ''
        ) || model
      if (cpModel) {
        model = cpModel
        noteModelSeen(cpModel, ts)
      }
      const rawMetrics = asRecord(data.modelMetrics)
      const byModelMetrics = rawMetrics ? sumModelMetrics(rawMetrics) : new Map<string, CopilotModelUsage>()
      const cpTs = ts || lastEventTs || mtimeMs
      const turnIdx = Math.max(1, turnCount)

      if (byModelMetrics.size > 0) {
        lastCoveredUsageSeq = eventSeq
        let sumIn = 0
        let sumCached = 0
        let sumCacheWrite = 0
        let sumOut = 0
        let sumReas = 0
        for (const [mKey, cur] of byModelMetrics.entries()) {
          const prev = accountedByModel.get(mKey)
          const dIn = Math.max(0, cur.input - (prev?.input || 0))
          const dCached = Math.max(0, cur.cached - (prev?.cached || 0))
          const dCacheWrite = Math.max(0, cur.cacheWrite - (prev?.cacheWrite || 0))
          const dOut = Math.max(0, cur.output - (prev?.output || 0))
          const dReas = Math.max(0, cur.reasoning - (prev?.reasoning || 0))
          const nextHigh: CopilotModelUsage = {
            input: Math.max(prev?.input || 0, cur.input),
            cached: Math.max(prev?.cached || 0, cur.cached),
            cacheWrite: Math.max(prev?.cacheWrite || 0, cur.cacheWrite),
            output: Math.max(prev?.output || 0, cur.output),
            reasoning: Math.max(prev?.reasoning || 0, cur.reasoning)
          }
          accountedByModel.set(mKey, nextHigh)
          sumIn += nextHigh.input
          sumCached += nextHigh.cached
          sumCacheWrite += nextHigh.cacheWrite
          sumOut += nextHigh.output
          sumReas += nextHigh.reasoning
          if (dIn + dCached + dCacheWrite + dOut > 0) {
            const stepModel = mKey === UNKNOWN_COPILOT_MODEL_KEY ? undefined : mKey
            if (stepModel) noteModelSeen(stepModel, cpTs)
            checkpointSteps.push({
              seq: eventSeq,
              step: {
                turnIndex: turnIdx,
                startedAt: lastTurnStartTs || cpTs,
                endedAt: cpTs,
                unreliableWallTime: true,
                model: stepModel,
                input: dIn,
                cached: dCached,
                cacheWrite: dCacheWrite,
                output: dOut,
                reasoning: dReas,
                ttftMs: null,
                durMs: null
              }
            })
            if (cpTs > lastCheckpointTs) lastCheckpointTs = cpTs
          }
        }
        accountedSessionTotal = {
          input: Math.max(accountedSessionTotal.input, sumIn),
          cached: Math.max(accountedSessionTotal.cached, sumCached),
          cacheWrite: Math.max(accountedSessionTotal.cacheWrite, sumCacheWrite),
          output: Math.max(accountedSessionTotal.output, sumOut),
          reasoning: Math.max(accountedSessionTotal.reasoning, sumReas)
        }
      } else {
        // Session-wide cumulative snapshot (accountingSnapshot.tokenDetails) -> net against
        // total already-accounted usage (including prior assistant.usage + checkpoints)
        // so mixed sessions and mid-session model switches never double-count prior models.
        const snap = asRecord(data.accountingSnapshot)
        const cur = (snap ? extractCopilotUsage(snap) : null) ?? extractCopilotUsage(data)
        if (cur) {
          lastCoveredUsageSeq = eventSeq
          const dIn = Math.max(0, cur.input - accountedSessionTotal.input)
          const dCached = Math.max(0, cur.cached - accountedSessionTotal.cached)
          const dCacheWrite = Math.max(0, cur.cacheWrite - accountedSessionTotal.cacheWrite)
          const dOut = Math.max(0, cur.output - accountedSessionTotal.output)
          const dReas = Math.max(0, cur.reasoning - accountedSessionTotal.reasoning)
          accountedSessionTotal = {
            input: Math.max(accountedSessionTotal.input, cur.input),
            cached: Math.max(accountedSessionTotal.cached, cur.cached),
            cacheWrite: Math.max(accountedSessionTotal.cacheWrite, cur.cacheWrite),
            output: Math.max(accountedSessionTotal.output, cur.output),
            reasoning: Math.max(accountedSessionTotal.reasoning, cur.reasoning)
          }
          if (dIn + dCached + dCacheWrite + dOut > 0) {
            const mKey = cpModel || UNKNOWN_COPILOT_MODEL_KEY
            addModelUsage(accountedByModel, mKey, {
              input: dIn,
              cached: dCached,
              cacheWrite: dCacheWrite,
              output: dOut,
              reasoning: dReas
            })
            if (cpModel) noteModelSeen(cpModel, cpTs)
            checkpointSteps.push({
              seq: eventSeq,
              step: {
                turnIndex: turnIdx,
                startedAt: lastTurnStartTs || cpTs,
                endedAt: cpTs,
                unreliableWallTime: true,
                model: cpModel,
                input: dIn,
                cached: dCached,
                cacheWrite: dCacheWrite,
                output: dOut,
                reasoning: dReas,
                ttftMs: null,
                durMs: null
              }
            })
            if (cpTs > lastCheckpointTs) lastCheckpointTs = cpTs
          }
        }
      }
      continue
    }

    if (evType === 'session.shutdown') {
      openTurnStartMs = 0
      openTurnActivityMs = 0
      openTurnIndex = 0
      const cm = normalizeModelName(
        typeof data.currentModel === 'string'
          ? data.currentModel
          : typeof data.model === 'string'
            ? data.model
            : ''
      )
      if (cm) {
        model = cm
        noteModelSeen(cm, ts)
      }
      const dur = safeNum(data.totalApiDurationMs)
      if (dur > 0) shutdownTotalDurMs = dur
      if (ts > 0) shutdownTs = ts

      const isCumulative = asRecord(data.accountingSnapshot) !== null
      const parsedMap = extractSnapshotUsageMap(data, cm || model)
      if (parsedMap.size > 0) {
        lastCoveredUsageSeq = eventSeq
        shutdownSeq = eventSeq
        if (isCumulative) {
          shutdownByModel = parsedMap
          cumulativeSnapshotActive = true
        } else if (cumulativeSnapshotActive) {
          shutdownByModel = parsedMap
          cumulativeSnapshotActive = false
        } else {
          for (const [mk, mv] of parsedMap.entries()) {
            addModelUsage(shutdownByModel, mk, mv)
          }
        }
      }
    }
  }

  // Fallback to sibling workspace.yaml when cwd / title / branch are absent from events.jsonl
  if (!cwd || !title || !branch) {
    const wsMeta = readCopilotWorkspaceYaml(filePath)
    if (!cwd && wsMeta.cwd) cwd = wsMeta.cwd
    if (!branch && wsMeta.branch) branch = wsMeta.branch
    if (!title && wsMeta.summary) {
      const cleaned = extractCleanSessionTitle(wsMeta.summary)
      if (cleaned) title = cleaned
    }
  }

  // Combine already-netted per-call steps and chronological checkpoint deltas
  const taggedSteps: Array<{ seq: number; step: RawStep }> = [
    ...perCallSteps,
    ...checkpointSteps
  ]
  let hasMeasuredContext: boolean | undefined
  if (perCallSteps.length === 0 && checkpointSteps.length > 0) {
    hasMeasuredContext = false
  }
  let extraSessionTotals:
    | {
        input: number
        cached: number
        cacheWrite: number
        output: number
        reasoning: number
        turns?: number
        byModel?: Array<{
          model: string
          input: number
          cached: number
          cacheWrite: number
          output: number
          reasoning: number
        }>
      }
    | undefined

  // Reconcile shutdownByModel per-model residuals against all already-emitted steps (fixes Bug 3!)
  if (shutdownByModel.size > 0) {
    const emittedByModel = new Map<string, CopilotModelUsage>()
    for (const { step: stStep } of taggedSteps) {
      addModelUsage(emittedByModel, stStep.model || UNKNOWN_COPILOT_MODEL_KEY, {
        input: stStep.input,
        cached: stStep.cached,
        cacheWrite: stStep.cacheWrite,
        output: stStep.output,
        reasoning: stStep.reasoning
      })
    }

    const residualByModel = new Map<string, CopilotModelUsage>()
    for (const [mKey, shutU] of shutdownByModel.entries()) {
      const em = emittedByModel.get(mKey)
      const rIn = Math.max(0, shutU.input - (em?.input || 0))
      const rCached = Math.max(0, shutU.cached - (em?.cached || 0))
      const rCacheWrite = Math.max(0, shutU.cacheWrite - (em?.cacheWrite || 0))
      const rOut = Math.max(0, shutU.output - (em?.output || 0))
      const rReas = Math.max(0, shutU.reasoning - (em?.reasoning || 0))
      if (rIn + rCached + rCacheWrite + rOut > 0) {
        residualByModel.set(mKey, {
          input: rIn,
          cached: rCached,
          cacheWrite: rCacheWrite,
          output: rOut,
          reasoning: rReas
        })
      }
    }

    if (residualByModel.size > 0) {
      const hadNoPriorSteps = taggedSteps.length === 0
      if (hadNoPriorSteps) hasMeasuredContext = false
      const startDate = firstEventTs > 0 ? toLocalDateKey(firstEventTs) : ''
      const endTs = shutdownTs || lastEventTs || mtimeMs
      const endDate = endTs > 0 ? toLocalDateKey(endTs) : ''
      const isSingleDay = Boolean(endDate && (!startDate || startDate === endDate))
      const lastCpDate = lastCheckpointTs > 0 ? toLocalDateKey(lastCheckpointTs) : ''

      const unattributedResiduals: Array<{
        model: string
        input: number
        cached: number
        cacheWrite: number
        output: number
        reasoning: number
      }> = []

      let emittedResidualIdx = 0
      const effectiveTurns = Math.max(1, turnCount)
      const modelCount = residualByModel.size
      const residualTurnIndex = hadNoPriorSteps ? 1 : Math.max(1, turnCount)
      const resSeq = shutdownSeq || ++eventSeq

      for (const [mKey, u] of residualByModel.entries()) {
        const mSeenTs = modelFirstSeenTs.get(mKey) || 0
        const mSeenDate = mSeenTs > 0 ? toLocalDateKey(mSeenTs) : ''
        const canDateResidual = Boolean(
          endDate &&
            (isSingleDay ||
              (lastCpDate && lastCpDate === endDate) ||
              (!hadNoPriorSteps && mSeenDate && mSeenDate === endDate))
        )
        if (canDateResidual) {
          emittedResidualIdx++
          taggedSteps.push({
            seq: resSeq,
            step: {
              turnIndex: residualTurnIndex,
              startedAt: hadNoPriorSteps ? firstEventTs || endTs : Math.max(mSeenTs, lastCheckpointTs) || endTs,
              endedAt: endTs,
              unreliableWallTime: true,
              model: mKey === UNKNOWN_COPILOT_MODEL_KEY ? undefined : mKey,
              input: u.input,
              cached: u.cached,
              cacheWrite: u.cacheWrite,
              output: u.output,
              reasoning: u.reasoning,
              ttftMs: null,
              durMs: hadNoPriorSteps && modelCount === 1 && shutdownTotalDurMs > 0 ? shutdownTotalDurMs : null,
              ...(hadNoPriorSteps ? { representedTurns: emittedResidualIdx === 1 ? effectiveTurns : 0 } : {})
            }
          })
        } else {
          unattributedResiduals.push({
            model: mKey === UNKNOWN_COPILOT_MODEL_KEY ? model || 'unknown' : mKey,
            input: u.input,
            cached: u.cached,
            cacheWrite: u.cacheWrite,
            output: u.output,
            reasoning: u.reasoning
          })
        }
      }

      if (unattributedResiduals.length > 0) {
        let input = 0
        let cached = 0
        let cacheWrite = 0
        let output = 0
        let reasoning = 0
        for (const r of unattributedResiduals) {
          input += r.input
          cached += r.cached
          cacheWrite += r.cacheWrite
          output += r.output
          reasoning += r.reasoning
        }
        extraSessionTotals = {
          input,
          cached,
          cacheWrite,
          output,
          reasoning,
          turns: hadNoPriorSteps ? effectiveTurns : 0,
          byModel: unattributedResiduals
        }
      }
    }
  }

  // Output-only live fallback from assistant.message strictly for messages occurring AFTER
  // the last covered usage/checkpoint/shutdown event (and on turns without assistant.usage).
  if (outputFallbackMsgs.length > 0) {
    let addedOutputOnly = false
    for (const msg of outputFallbackMsgs) {
      if (msg.seq <= lastCoveredUsageSeq) continue
      if (turnHasPrimaryUsage.has(msg.turnIndex)) continue
      taggedSteps.push({
        seq: msg.seq,
        step: {
          turnIndex: msg.turnIndex,
          startedAt: msg.startedAt || msg.ts || lastEventTs || mtimeMs,
          endedAt: msg.ts || lastEventTs || mtimeMs,
          unreliableWallTime: true,
          model: msg.model,
          input: 0,
          cached: 0,
          cacheWrite: 0,
          output: msg.output,
          reasoning: 0,
          ttftMs: null,
          durMs: null
        }
      })
      addedOutputOnly = true
    }
    if (addedOutputOnly && perCallSteps.length === 0) {
      hasMeasuredContext = false
    }
  }

  // Sort merged steps chronologically so latestContext always reflects the genuinely most recent step
  taggedSteps.sort((a, b) => {
    const ta = a.step.endedAt || a.step.startedAt || 0
    const tb = b.step.endedAt || b.step.startedAt || 0
    if (ta !== tb) return ta - tb
    if (a.step.turnIndex !== b.step.turnIndex) return a.step.turnIndex - b.step.turnIndex
    return a.seq - b.seq
  })
  const steps: RawStep[] = taggedSteps.map((t) => t.step)

  const turnWallBounds = new Map<number, TurnWallBound>()
  if (perCallSteps.length > 0) {
    for (const [tNum, uTs] of turnUserTs.entries()) {
      if (uTs > 0) turnWallBounds.set(tNum, { startedAt: uTs })
    }
  }

  const logOpen = isCopilotOpenTurnFresh(openTurnStartMs, openTurnActivityMs, nowMs)
  const updatedAt = resolveEffectiveUpdatedAt(steps, Math.max(mtimeMs, st.mtimeMs), lastEventTs)
  const session = buildSessionMetrics({
    source: 'copilot',
    sessionId,
    sessionIdAliases: aliases,
    title: resolveSessionTitle(title, cwd, `GitHub Copilot ${sessionId.slice(0, 8)}`),
    cwd,
    branch,
    model,
    updatedAt,
    running: nowMs - updatedAt < 8000 || logOpen,
    turnCount,
    steps,
    ...(turnWallBounds.size > 0 ? { turnWallBounds } : {}),
    hasMeasuredContext,
    extraSessionTotals,
    openTurnStartedAt: logOpen ? openTurnStartMs : 0,
    openTurnIndex: logOpen ? openTurnIndex : 0,
    hasLogRunningSignal: logOpen
  })

  copilotCache.set(filePath, {
    sig,
    openTurnStartMs,
    openTurnActivityMs,
    openTurnIndex,
    compacted: false,
    session
  })
  const latestFileMtime = Math.max(st.mtimeMs, wsSt?.mtimeMs || 0)
  if (nowMs - latestFileMtime >= 10_000) {
    persistentSessionCache.set('copilot', filePath, st.size, st.mtimeMs, auxSig, session, nowMs)
  }
  if (session) {
    copilotInternalIdIndex.set(session.sessionId.toLowerCase(), filePath)
    for (const a of session.sessionIdAliases || []) {
      copilotInternalIdIndex.set(a.toLowerCase(), filePath)
    }
  }
  return cloneSessionMetrics(session)
}

export function scanCopilotSessions(
  homeDir = defaultHomeDir(),
  limit = 16,
  maxAgeMs = 30 * 86_400_000,
  priorityIds: AdapterPriorityInput = []
): SessionMetrics[] {
  const root = defaultCopilotSessionsRoot(homeDir)
  if (!fs.existsSync(root)) return []
  const cacheKey = rootsCacheKey('copilot', [root])
  const { allFiles, recent, dirSig } = copilotDiscovery.scan(
    cacheKey,
    [root],
    (p) => p.endsWith('.jsonl'),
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
      discoveryCache: copilotDiscovery,
      missScope: cacheKey,
      dirSig,
      internalIdIndex: copilotInternalIdIndex,
      fileIdExtractor: extractCopilotFileIds
    })
    recent.push(...extra)
  }
  const out: SessionMetrics[] = []
  for (const item of recent) {
    const s = parseCopilotFile(item.file, item.mtimeMs)
    if (s) out.push(s)
  }
  return out
}
