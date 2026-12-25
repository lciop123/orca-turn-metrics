import { performance } from 'node:perf_hooks'
import type { AgentSource, PluginConfig, SessionMetrics } from '../protocol.ts'
import { persistentSessionCache } from '../session-cache.ts'
import {
  parseAntigravityFile,
  scanAntigravitySessions,
  scanAntigravitySessionsAsync
} from './antigravity.ts'
import {
  parseClaudeFile,
  parseQoderFile,
  scanClaudeSessions,
  scanClaudeSessionsAsync,
  scanQoderSessions,
  scanQoderSessionsAsync
} from './claude.ts'
import { parseCodexFile, scanCodexSessions, scanCodexSessionsAsync } from './codex.ts'
import {
  defaultHomeDir,
  statSafe,
  yieldToEventLoop,
  type AdapterPriorityInput,
  type PriorityLookupInput
} from './common.ts'
import { parseCopilotFile, scanCopilotSessions } from './copilot.ts'
import { parseDshFile, scanDshSessions, scanDshSessionsAsync } from './dsh.ts'
import {
  parseKimiStateFile,
  scanDevinSessions,
  scanDroidSessions,
  scanJcodeSessions,
  scanKimiSessions,
  scanMuseSessions
} from './extra-agents.ts'
import {
  parseGeminiFile,
  parseQwenCodeFile,
  scanGeminiSessions,
  scanQwenCodeSessions
} from './gemini.ts'
import { parseHermesFile, scanHermesSessions } from './hermes.ts'
import { scanOpenCodeSessions } from './opencode.ts'
import {
  parseOmpFile,
  parseOpenClawFile,
  parsePiFile,
  parsePrimeAgentFile,
  scanOmpSessions,
  scanOmpSessionsAsync,
  scanOpenClawSessions,
  scanOpenClawSessionsAsync,
  scanPiSessions,
  scanPiSessionsAsync,
  scanPrimeAgentSessions,
  scanPrimeAgentSessionsAsync
} from './pi.ts'
import { scanZcodeSessions } from './zcode.ts'

function priorityForSource(
  priorityInput: PriorityLookupInput,
  source: AgentSource
): AdapterPriorityInput {
  if (Array.isArray(priorityInput)) return priorityInput
  const ids = [...(priorityInput.bySource?.[source] || []), ...(priorityInput.any || [])]
  const exactIds = priorityInput.exactOnlyBySource?.[source] || []
  if (!ids.length && !exactIds.length) return []
  return { ids, exactIds }
}

export interface AsyncCollectOptions {
  /** Restrict scanning to a specific subset of sources (used by Stage 1 focused cold start). */
  sources?: readonly AgentSource[]
  /** Abort hook checked between adapters and during cooperative file loops. */
  isCancelled?: () => boolean
  /** Event-loop yield slice budget in milliseconds (default 12 ms). */
  yieldEveryMs?: number
}

export function collectAllSessions(
  config: PluginConfig,
  homeDir = defaultHomeDir(),
  perSourceLimit = 24,
  priorityIds: PriorityLookupInput = [],
  maxAgeMs = 30 * 86_400_000
): SessionMetrics[] {
  const results: SessionMetrics[] = []
  const enabled: Record<AgentSource, () => SessionMetrics[]> = {
    antigravity: () =>
      scanAntigravitySessions(homeDir, perSourceLimit, priorityForSource(priorityIds, 'antigravity'), maxAgeMs),
    claude: () =>
      scanClaudeSessions(homeDir, perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'claude')),
    codex: () =>
      scanCodexSessions(homeDir, perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'codex')),
    opencode: () =>
      scanOpenCodeSessions(
        homeDir,
        config.opencodeDbPath,
        perSourceLimit,
        maxAgeMs,
        priorityForSource(priorityIds, 'opencode')
      ),
    gemini: () =>
      scanGeminiSessions(homeDir, perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'gemini')),
    pi: () =>
      scanPiSessions(homeDir, config.piSessionsPath, perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'pi')),
    hermes: () =>
      scanHermesSessions(
        homeDir,
        config.hermesStatePath,
        perSourceLimit,
        maxAgeMs,
        priorityForSource(priorityIds, 'hermes')
      ),
    dsh: () =>
      scanDshSessions(homeDir, config.dshSessionsPath, perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'dsh')),
    zcode: () =>
      scanZcodeSessions(homeDir, config.zcodeDbPath, perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'zcode')),
    copilot: () =>
      scanCopilotSessions(homeDir, perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'copilot')),
    omp: () =>
      scanOmpSessions(homeDir, perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'omp')),
    'prime-agent': () =>
      scanPrimeAgentSessions(homeDir, perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'prime-agent')),
    openclaw: () =>
      scanOpenClawSessions(homeDir, perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'openclaw')),
    qoder: () =>
      scanQoderSessions(homeDir, perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'qoder')),
    kimi: () =>
      scanKimiSessions(homeDir, perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'kimi')),
    muse: () =>
      scanMuseSessions(homeDir, perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'muse')),
    devin: () =>
      scanDevinSessions(homeDir, perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'devin')),
    jcode: () =>
      scanJcodeSessions(homeDir, perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'jcode')),
    droid: () =>
      scanDroidSessions(homeDir, perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'droid')),
    'qwen-code': () =>
      scanQwenCodeSessions(homeDir, perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'qwen-code'))
  }

  for (const [source, fn] of Object.entries(enabled) as Array<[AgentSource, () => SessionMetrics[]]>) {
    if (config.enabledSources[source] === false) continue
    try {
      results.push(...fn())
    } catch {
      /* keep other adapters working */
    }
  }

  results.sort((a, b) => {
    if (a.running !== b.running) return a.running ? -1 : 1
    return b.updatedAt - a.updatedAt
  })
  return results
}

export async function collectAllSessionsAsync(
  config: PluginConfig,
  homeDir = defaultHomeDir(),
  perSourceLimit = 24,
  priorityIds: PriorityLookupInput = [],
  maxAgeMs = 30 * 86_400_000,
  options?: AsyncCollectOptions
): Promise<SessionMetrics[]> {
  const isCancelled = options?.isCancelled
  if (isCancelled?.()) return []
  const yieldEveryMs = Math.max(4, options?.yieldEveryMs ?? 12)
  const coopOpts = { isCancelled, yieldEveryMs }

  const runners: Record<AgentSource, () => Promise<SessionMetrics[]> | SessionMetrics[]> = {
    antigravity: () =>
      scanAntigravitySessionsAsync(
        homeDir,
        perSourceLimit,
        priorityForSource(priorityIds, 'antigravity'),
        maxAgeMs,
        coopOpts
      ),
    claude: () =>
      scanClaudeSessionsAsync(
        homeDir,
        perSourceLimit,
        maxAgeMs,
        priorityForSource(priorityIds, 'claude'),
        coopOpts
      ),
    codex: () =>
      scanCodexSessionsAsync(
        homeDir,
        perSourceLimit,
        maxAgeMs,
        priorityForSource(priorityIds, 'codex'),
        coopOpts
      ),
    opencode: () =>
      scanOpenCodeSessions(
        homeDir,
        config.opencodeDbPath,
        perSourceLimit,
        maxAgeMs,
        priorityForSource(priorityIds, 'opencode')
      ),
    gemini: () =>
      scanGeminiSessions(homeDir, perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'gemini')),
    pi: () =>
      scanPiSessionsAsync(
        homeDir,
        config.piSessionsPath,
        perSourceLimit,
        maxAgeMs,
        priorityForSource(priorityIds, 'pi'),
        coopOpts
      ),
    hermes: () =>
      scanHermesSessions(
        homeDir,
        config.hermesStatePath,
        perSourceLimit,
        maxAgeMs,
        priorityForSource(priorityIds, 'hermes')
      ),
    dsh: () =>
      scanDshSessionsAsync(
        homeDir,
        config.dshSessionsPath,
        perSourceLimit,
        maxAgeMs,
        priorityForSource(priorityIds, 'dsh'),
        coopOpts
      ),
    zcode: () =>
      scanZcodeSessions(homeDir, config.zcodeDbPath, perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'zcode')),
    copilot: () =>
      scanCopilotSessions(homeDir, perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'copilot')),
    omp: () =>
      scanOmpSessionsAsync(homeDir, perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'omp'), coopOpts),
    'prime-agent': () =>
      scanPrimeAgentSessionsAsync(
        homeDir,
        perSourceLimit,
        maxAgeMs,
        priorityForSource(priorityIds, 'prime-agent'),
        coopOpts
      ),
    openclaw: () =>
      scanOpenClawSessionsAsync(
        homeDir,
        perSourceLimit,
        maxAgeMs,
        priorityForSource(priorityIds, 'openclaw'),
        coopOpts
      ),
    qoder: () =>
      scanQoderSessionsAsync(homeDir, perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'qoder'), coopOpts),
    kimi: () =>
      scanKimiSessions(homeDir, perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'kimi')),
    muse: () =>
      scanMuseSessions(homeDir, perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'muse')),
    devin: () =>
      scanDevinSessions(homeDir, perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'devin')),
    jcode: () =>
      scanJcodeSessions(homeDir, perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'jcode')),
    droid: () =>
      scanDroidSessions(homeDir, perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'droid')),
    'qwen-code': () =>
      scanQwenCodeSessions(homeDir, perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'qwen-code'))
  }

  const targetSources: AgentSource[] = options?.sources?.length
    ? [...new Set(options.sources)]
    : (Object.keys(runners) as AgentSource[])

  const results: SessionMetrics[] = []
  let sliceStart = performance.now()

  for (let i = 0; i < targetSources.length; i++) {
    if (isCancelled?.()) return []
    const source = targetSources[i]
    if (config.enabledSources[source] === false) continue
    const fn = runners[source]
    if (!fn) continue
    try {
      const batch = await fn()
      if (isCancelled?.()) return []
      if (batch.length) results.push(...batch)
    } catch {
      /* keep other adapters working */
    }
    if (i + 1 < targetSources.length && performance.now() - sliceStart >= yieldEveryMs) {
      await yieldToEventLoop()
      if (isCancelled?.()) return []
      sliceStart = performance.now()
    }
  }

  results.sort((a, b) => {
    if (a.running !== b.running) return a.running ? -1 : 1
    return b.updatedAt - a.updatedAt
  })
  return results
}

/**
 * Re-parses a single compacted cached session on demand with full 30-turn detail
 * when it becomes the focused/pinned Live Session.
 */
export function hydrateCompactedSession(
  config: PluginConfig,
  homeDir: string,
  session: SessionMetrics
): SessionMetrics | null {
  const loc = persistentSessionCache.getCompactedEntryLocation(session.key)
  if (!loc) return null
  const { source, filePathOrId } = loc
  try {
    if (source === 'opencode') {
      const res = scanOpenCodeSessions(
        homeDir,
        config.opencodeDbPath,
        1,
        366 * 86_400_000,
        { exactIds: [session.sessionId] },
        { requireFullTurns: true }
      )
      const hit = res.find((s) => s.key === session.key) || null
      if (hit) persistentSessionCache.markSessionHydrated(session.key)
      return hit
    }
    if (source === 'zcode') {
      const res = scanZcodeSessions(
        homeDir,
        config.zcodeDbPath,
        1,
        366 * 86_400_000,
        { exactIds: [session.sessionId] },
        { requireFullTurns: true }
      )
      const hit = res.find((s) => s.key === session.key) || null
      if (hit) persistentSessionCache.markSessionHydrated(session.key)
      return hit
    }
    const st = statSafe(filePathOrId)
    if (!st || !st.isFile()) return null
    const opts = { requireFullTurns: true }
    let hydrated: SessionMetrics | null = null
    switch (source) {
      case 'antigravity':
        hydrated = parseAntigravityFile(filePathOrId, st.mtimeMs, opts)
        break
      case 'claude':
        hydrated = parseClaudeFile(filePathOrId, st.mtimeMs, opts)
        break
      case 'qoder':
        hydrated = parseQoderFile(filePathOrId, st.mtimeMs, opts)
        break
      case 'codex':
        hydrated = parseCodexFile(filePathOrId, st.mtimeMs, opts)
        break
      case 'dsh':
        hydrated = parseDshFile(filePathOrId, st.mtimeMs, opts)
        break
      case 'pi':
        hydrated = parsePiFile(filePathOrId, st.mtimeMs, opts)
        break
      case 'omp':
        hydrated = parseOmpFile(filePathOrId, st.mtimeMs, opts)
        break
      case 'prime-agent':
        hydrated = parsePrimeAgentFile(filePathOrId, st.mtimeMs, opts)
        break
      case 'openclaw':
        hydrated = parseOpenClawFile(filePathOrId, st.mtimeMs, opts)
        break
      case 'copilot':
        hydrated = parseCopilotFile(filePathOrId, st.mtimeMs, opts)
        break
      case 'gemini':
        hydrated = parseGeminiFile(filePathOrId, st.mtimeMs, opts)
        break
      case 'qwen-code':
        hydrated = parseQwenCodeFile(filePathOrId, st.mtimeMs, opts)
        break
      case 'hermes':
        hydrated = parseHermesFile(filePathOrId, st.mtimeMs, opts)
        break
      case 'kimi':
        hydrated = parseKimiStateFile(filePathOrId, st.mtimeMs, opts)
        break
      default:
        return null
    }
    if (hydrated) {
      persistentSessionCache.markSessionHydrated(session.key)
    }
    return hydrated
  } catch {
    return null
  }
}
