import fs from 'node:fs'
import path from 'node:path'
import type { SessionMetrics } from '../protocol.ts'
import {
  buildSessionMetrics,
  defaultHomeDir,
  listRecentFiles,
  normalizeModelName,
  parseIsoMs,
  statSafe,
  walkFiles,
  type RawStep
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
}

const claudeCache = new Map<string, { sig: string; session: SessionMetrics | null }>()

export function parseClaudeFile(filePath: string, mtimeMs: number): SessionMetrics | null {
  const st = statSafe(filePath)
  if (!st) return null
  const sig = `${st.size}:${Math.round(st.mtimeMs)}`
  const hit = claudeCache.get(filePath)
  if (hit && hit.sig === sig) {
    return hit.session
      ? { ...hit.session, running: Date.now() - hit.session.updatedAt < 8000 }
      : null
  }

  let raw = ''
  try {
    raw = fs.readFileSync(filePath, 'utf8')
  } catch {
    return hit?.session ?? null
  }

  let sessionId = path.basename(filePath, '.jsonl')
  let cwd: string | undefined
  let branch: string | undefined
  let title = ''
  let turnCount = 0
  let lastReqTs = 0
  let lastReqId = ''
  let lastReqModel: string | undefined
  const reqById = new Map<string, { ts: number; model?: string }>()
  const groups = new Map<string, GroupAcc>()

  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let row: Record<string, unknown>
    try {
      row = JSON.parse(trimmed) as Record<string, unknown>
    } catch {
      continue
    }

    const ts = parseIsoMs(row.timestamp)
    if (typeof row.cwd === 'string' && row.cwd) cwd = row.cwd
    if (typeof row.gitBranch === 'string' && row.gitBranch) branch = row.gitBranch
    if (typeof row.sessionId === 'string' && row.sessionId) sessionId = row.sessionId
    else if (typeof row.session_id === 'string' && row.session_id) sessionId = row.session_id

    if (row.type === 'api-request') {
      const rid = typeof row.id === 'string' ? row.id : ''
      const params = row.params as Record<string, unknown> | undefined
      const rm = typeof params?.model === 'string' ? params.model : undefined
      if (rid && ts) reqById.set(rid, { ts, model: rm })
      if (ts) {
        lastReqId = rid
        lastReqTs = ts
        lastReqModel = rm
      }
      continue
    }

    if (row.type === 'user') {
      if (!row.isMeta) {
        const msg = row.message as Record<string, unknown> | undefined
        const userText = extractUserText(msg?.content)
        if (userText) {
          turnCount++
          if (!title) title = userText
        }
      }
      if (ts) lastReqTs = ts
      continue
    }

    if (row.type !== 'assistant') continue
    const msg = (row.message || {}) as Record<string, unknown>
    const usage = msg.usage as Record<string, unknown> | undefined
    if (!usage) continue

    const msgId = String(msg.id || row.uuid || ts)
    const reqRef = String(row.requestRef || row.requestId || lastReqId || '')
    const dedupId = `${msgId}:${row.requestId ? String(row.requestId) : ''}`
    const reqInfo =
      (reqRef ? reqById.get(reqRef) : undefined) ||
      (lastReqTs && ts >= lastReqTs && ts - lastReqTs < 600_000
        ? { ts: lastReqTs, model: lastReqModel }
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
    const output = Math.max(0, Number(usage.output_tokens || 0))
    const reasoning = Math.max(0, Number(outDetails?.thinking_tokens || 0))

    const prev = groups.get(dedupId)
    if (!prev) {
      groups.set(dedupId, {
        turnIndex: Math.max(1, turnCount),
        firstTs: ts,
        lastTs: ts,
        startTs: reqInfo?.ts,
        model,
        input,
        cached,
        cacheWrite,
        output,
        reasoning
      })
    } else {
      prev.lastTs = Math.max(prev.lastTs, ts)
      prev.input = Math.max(prev.input, input)
      prev.cached = Math.max(prev.cached, cached)
      prev.cacheWrite = Math.max(prev.cacheWrite, cacheWrite)
      prev.output = Math.max(prev.output, output)
      prev.reasoning = Math.max(prev.reasoning, reasoning)
      if (model) prev.model = model
    }
    if (ts) lastReqTs = ts
  }

  const steps: RawStep[] = [...groups.values()].map((g) => {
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
    return {
      turnIndex: g.turnIndex,
      startedAt: g.startTs || g.firstTs,
      endedAt: Math.max(g.firstTs, g.lastTs),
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

  const session = buildSessionMetrics({
    source: 'claude',
    sessionId,
    title: title || `Claude ${sessionId.slice(0, 8)}`,
    cwd,
    branch,
    updatedAt: mtimeMs,
    running: Date.now() - mtimeMs < 8000,
    turnCount,
    steps
  })

  if (claudeCache.size > 150) claudeCache.clear()
  claudeCache.set(filePath, { sig, session })
  return session ? { ...session } : null
}

export function scanClaudeSessions(
  homeDir = defaultHomeDir(),
  limit = 8,
  maxAgeMs = 30 * 86_400_000
): SessionMetrics[] {
  const files = walkFiles(path.join(homeDir, '.claude', 'projects'), (p) => p.endsWith('.jsonl'))
  const recent = listRecentFiles(files, limit, maxAgeMs)
  const out: SessionMetrics[] = []
  for (const item of recent) {
    const s = parseClaudeFile(item.file, item.mtimeMs)
    if (s) out.push(s)
  }
  return out
}
