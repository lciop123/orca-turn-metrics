import fs from 'node:fs'
import path from 'node:path'
import type { SessionMetrics } from '../protocol.ts'
import {
  buildSessionMetrics,
  defaultHomeDir,
  listRecentFiles,
  normalizeModelName,
  orcaAppDataRoots,
  parseIsoMs,
  statSafe,
  walkFiles,
  type RawStep
} from './common.ts'

const UUID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i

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

const codexCache = new Map<string, { sig: string; session: SessionMetrics | null }>()

export function parseCodexFile(filePath: string, mtimeMs: number): SessionMetrics | null {
  const st = statSafe(filePath)
  if (!st) return null
  const sig = `${st.size}:${Math.round(st.mtimeMs)}`
  const hit = codexCache.get(filePath)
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

  const fnMatch = path.basename(filePath).match(UUID_RE)
  let sessionId = fnMatch ? fnMatch[1].toLowerCase() : path.basename(filePath, '.jsonl')
  let cwd: string | undefined
  let branch: string | undefined
  let model: string | undefined
  let title = ''
  let turnCount = 0
  let sawTaskStarted = false
  let lastCallStartTs = 0
  let firstRespTs = 0
  let lastTotalTokens = 0
  const seenTotals = new Set<number>()
  const steps: RawStep[] = []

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
    const payload = (row.payload || {}) as Record<string, unknown>

    if (row.type === 'session_meta') {
      const sid = String(payload.session_id || payload.id || '')
      if (sid) sessionId = sid
      if (typeof payload.cwd === 'string' && payload.cwd) cwd = payload.cwd
      const git = payload.git as Record<string, unknown> | undefined
      if (typeof git?.branch === 'string' && git.branch) branch = git.branch
      continue
    }

    if (row.type === 'event_msg' && payload.type === 'task_started') {
      sawTaskStarted = true
      turnCount++
      if (ts) lastCallStartTs = ts
      firstRespTs = 0
      continue
    }

    if (row.type === 'event_msg' && payload.type === 'user_message') {
      if (!sawTaskStarted) turnCount++
      if (!title && typeof payload.message === 'string' && payload.message.trim()) {
        title = payload.message.trim()
      }
      if (ts) lastCallStartTs = ts
      firstRespTs = 0
      continue
    }

    if (row.type === 'turn_context') {
      if (typeof payload.cwd === 'string' && payload.cwd) cwd = payload.cwd
      if (typeof payload.model === 'string' && payload.model) {
        model = normalizeModelName(payload.model) || model
      }
      if (ts) lastCallStartTs = ts
      firstRespTs = 0
      continue
    }

    if (row.type === 'response_item') {
      const pt = String(payload.type || '')
      const role = String(payload.role || '')
      if (role === 'user') {
        const txt = extractCodexText(payload.content)
        if (txt && !title) title = txt
        if (!sawTaskStarted && txt) turnCount++
        if (ts) lastCallStartTs = ts
        firstRespTs = 0
      } else if (pt.endsWith('_output')) {
        if (ts) lastCallStartTs = ts
        firstRespTs = 0
      } else if (role === 'assistant' || pt === 'reasoning' || pt.endsWith('_call')) {
        if (!firstRespTs && ts) firstRespTs = ts
      }
      continue
    }

    let usage: Record<string, unknown> | undefined
    let cumTotal = 0
    if (row.type === 'token_usage_record') {
      usage = payload.usage as Record<string, unknown> | undefined
      const threadUsage = payload.thread_token_usage as Record<string, unknown> | undefined
      cumTotal = Number(threadUsage?.total_tokens || 0)
    } else if (row.type === 'event_msg' && payload.type === 'token_count') {
      const info = payload.info as Record<string, unknown> | undefined
      usage = info?.last_token_usage as Record<string, unknown> | undefined
      const totUsage = info?.total_token_usage as Record<string, unknown> | undefined
      cumTotal = Number(totUsage?.total_tokens || 0)
    }
    if (!usage) continue
    if (cumTotal > 0 && (seenTotals.has(cumTotal) || lastTotalTokens === cumTotal)) continue
    if (cumTotal > 0) {
      seenTotals.add(cumTotal)
      lastTotalTokens = cumTotal
    }

    const rawIn = Math.max(0, Number(usage.input_tokens || 0))
    const cached = Math.max(0, Number(usage.cached_input_tokens || 0))
    const startTs = lastCallStartTs
    const durMs = startTs && ts >= startTs && ts - startTs < 1_800_000 ? ts - startTs : undefined
    const ttftMs =
      startTs && firstRespTs && firstRespTs >= startTs && firstRespTs <= ts
        ? firstRespTs - startTs
        : undefined
    if (ts) lastCallStartTs = ts
    firstRespTs = 0

    steps.push({
      turnIndex: Math.max(1, turnCount),
      startedAt: startTs || ts,
      endedAt: ts,
      model,
      input: Math.max(0, rawIn - cached),
      cached,
      cacheWrite: Math.max(0, Number(usage.cache_write_input_tokens || 0)),
      output: Math.max(0, Number(usage.output_tokens || 0)),
      reasoning: Math.max(0, Number(usage.reasoning_output_tokens || 0)),
      ttftMs: ttftMs ?? null,
      durMs: durMs ?? null
    })
  }

  const session = buildSessionMetrics({
    source: 'codex',
    sessionId,
    title: title || `Codex ${sessionId.slice(0, 8)}`,
    cwd,
    branch,
    model,
    updatedAt: mtimeMs,
    running: Date.now() - mtimeMs < 8000,
    turnCount,
    steps
  })

  if (codexCache.size > 150) codexCache.clear()
  codexCache.set(filePath, { sig, session })
  return session ? { ...session } : null
}

export function scanCodexSessions(
  homeDir = defaultHomeDir(),
  limit = 8,
  maxAgeMs = 30 * 86_400_000
): SessionMetrics[] {
  const allFiles: string[] = []
  for (const root of codexSessionRoots(homeDir)) {
    walkFiles(root, (p) => p.endsWith('.jsonl'), allFiles)
  }
  const deduped = dedupeCodexFiles(allFiles)
  const recent = listRecentFiles(deduped, limit, maxAgeMs)
  const out: SessionMetrics[] = []
  for (const item of recent) {
    const s = parseCodexFile(item.file, item.mtimeMs)
    if (s) out.push(s)
  }
  return out
}
