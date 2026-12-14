import type { AgentSource, PluginConfig, SessionMetrics } from '../protocol.ts'
import { scanAntigravitySessions } from './antigravity.ts'
import { scanClaudeSessions } from './claude.ts'
import { scanCodexSessions } from './codex.ts'
import { defaultHomeDir } from './common.ts'
import { scanGeminiSessions } from './gemini.ts'
import { scanHermesSessions } from './hermes.ts'
import { scanOpenCodeSessions } from './opencode.ts'
import { scanPiSessions } from './pi.ts'

export function collectAllSessions(
  config: PluginConfig,
  homeDir = defaultHomeDir(),
  perSourceLimit = 24,
  priorityIds: string[] = [],
  maxAgeMs = 30 * 86_400_000
): SessionMetrics[] {
  const results: SessionMetrics[] = []
  const enabled: Partial<Record<AgentSource, () => SessionMetrics[]>> = {
    antigravity: () => scanAntigravitySessions(homeDir, perSourceLimit, priorityIds, maxAgeMs),
    claude: () => scanClaudeSessions(homeDir, perSourceLimit, maxAgeMs, priorityIds),
    codex: () => scanCodexSessions(homeDir, perSourceLimit, maxAgeMs, priorityIds),
    opencode: () =>
      scanOpenCodeSessions(homeDir, config.opencodeDbPath, perSourceLimit, maxAgeMs, priorityIds),
    gemini: () => scanGeminiSessions(homeDir, perSourceLimit, maxAgeMs, priorityIds),
    pi: () => scanPiSessions(homeDir, config.piSessionsPath, perSourceLimit, maxAgeMs, priorityIds),
    hermes: () =>
      scanHermesSessions(homeDir, config.hermesStatePath, perSourceLimit, maxAgeMs, priorityIds)
  }

  for (const [source, fn] of Object.entries(enabled) as Array<[AgentSource, () => SessionMetrics[]]>) {
    if (!config.enabledSources[source]) continue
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
