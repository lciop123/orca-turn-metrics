import assert from 'node:assert/strict'
import test from 'node:test'
import { buildUsageHistory, estimateCostUsd, resolveSessionProject, type ProjectCatalog } from '../src/history.ts'
import type { SessionMetrics } from '../src/protocol.ts'

const DAY = 86_400_000

function makeSession(overrides: Partial<SessionMetrics> & { key: string; updatedAt: number }): SessionMetrics {
  return {
    source: 'claude',
    sessionId: overrides.key,
    title: 'Test Session',
    model: 'claude-sonnet-4-5',
    running: false,
    turnCount: 2,
    totals: {
      input: 1000,
      cached: 9000,
      cacheWrite: 0,
      output: 500,
      reasoning: 0,
      totalTokens: 10500,
      cachePct: 90
    },
    latestTurn: null,
    latestContext: null,
    avgTps: 100,
    avgTtftMs: 1200,
    turns: [],
    ...overrides
  }
}

test('buildUsageHistory computes streaks, ranges, heatmap and model breakdown', () => {
  const now = new Date(2026, 11, 9, 12, 0, 0).getTime()
  const sessions: SessionMetrics[] = [
    makeSession({
      key: 'claude:s1',
      source: 'claude',
      model: 'claude-sonnet-4-5',
      updatedAt: now,
      turnCount: 3,
      totals: { input: 2000, cached: 18000, cacheWrite: 0, output: 1000, reasoning: 0, totalTokens: 21000, cachePct: 90 }
    }),
    makeSession({
      key: 'antigravity:s2',
      source: 'antigravity',
      model: 'gemini-4-neon-medium',
      updatedAt: now - DAY,
      turnCount: 2,
      totals: { input: 5000, cached: 45000, cacheWrite: 0, output: 2000, reasoning: 500, totalTokens: 52000, cachePct: 90 }
    }),
    makeSession({
      key: 'codex:s3',
      source: 'codex',
      model: 'gpt-5-codex',
      updatedAt: now - 2 * DAY,
      turnCount: 1,
      totals: { input: 1000, cached: 3000, cacheWrite: 0, output: 400, reasoning: 0, totalTokens: 4400, cachePct: 75 }
    }),
    makeSession({
      key: 'claude:s-old',
      source: 'claude',
      model: 'claude-sonnet-4-5',
      updatedAt: now - 40 * DAY,
      turnCount: 4,
      totals: { input: 10000, cached: 90000, cacheWrite: 0, output: 3000, reasoning: 0, totalTokens: 103000, cachePct: 90 }
    })
  ]

  const all = buildUsageHistory(sessions, 'all', now)
  assert.equal(all.sessionCount, 4)
  assert.equal(all.turnCount, 10)
  assert.equal(all.totalTokens, 180400)
  assert.equal(all.cacheSavedTokens, 156000)
  assert.equal(all.activeDays, 4)
  assert.equal(all.currentStreakDays, 3)
  assert.equal(all.longestStreakDays, 3)
  assert.equal(all.heatmapDays.length, 365)
  assert.equal(all.models.length, 3)
  assert.equal(all.models[0].model, 'claude-sonnet-4-5')
  assert.ok(all.estimatedCostUsd != null && all.estimatedCostUsd > 0)

  const recent7d = buildUsageHistory(sessions, '7d', now)
  assert.equal(recent7d.sessionCount, 3)
  assert.equal(recent7d.turnCount, 6)
  assert.equal(recent7d.activeDays, 3)
  assert.equal(recent7d.currentStreakDays, 3)

  const recent30d = buildUsageHistory(sessions, '30d', now)
  assert.equal(recent30d.sessionCount, 3)
})

test('estimateCostUsd returns null for unknown models and positive cost for known ones', () => {
  assert.equal(estimateCostUsd('my-custom-local-llm', 1000, 0, 0, 500), null)
  const cost = estimateCostUsd('claude-sonnet-4-5', 1_000_000, 0, 0, 1_000_000)
  assert.equal(cost, 18)
})

test('buildUsageHistory aggregates token consumption by Project across worktrees, agents, and fallback CWDs', () => {
  const now = new Date(2026, 11, 9, 12, 0, 0).getTime()
  const catalog: ProjectCatalog = {
    projects: [
      { id: 'proj-alpha', name: 'Alpha Service', path: 'E:/repos/alpha' },
      { id: 'proj-beta', name: 'Beta Web', path: 'E:/repos/beta' }
    ],
    workspaces: [
      { id: 'wt2:local:11111111-1111-1111-1111-111111111111', name: 'feat-auth', path: 'C:/Users/dev/orca/workspaces/alpha/feat-auth', projectId: 'proj-alpha', projectName: 'Alpha Service' },
      { id: 'wt2:local:22222222-2222-2222-2222-222222222222', name: 'fix-db', path: 'C:/Users/dev/orca/workspaces/alpha/fix-db', projectId: 'proj-alpha', projectName: 'Alpha Service' }
    ],
    workspaceIdByNativeId: new Map([
      ['hermes-alpha-1', 'wt2:local:11111111-1111-1111-1111-111111111111']
    ])
  }

  const sessions: SessionMetrics[] = [
    // Mapped by domain nativeId -> Alpha Service (even without cwd!)
    makeSession({
      key: 'hermes:hermes-alpha-1',
      source: 'hermes',
      sessionId: 'hermes-alpha-1',
      model: 'claude-sonnet-4-5',
      updatedAt: now,
      turnCount: 3,
      totals: { input: 2000, cached: 8000, cacheWrite: 0, output: 1000, reasoning: 0, totalTokens: 11000, cachePct: 80 }
    }),
    // Mapped by second worktree path -> same Alpha Service
    makeSession({
      key: 'codex:codex-alpha-2',
      source: 'codex',
      sessionId: 'codex-alpha-2',
      cwd: 'C:/Users/dev/orca/workspaces/alpha/fix-db',
      model: 'gpt-5-codex',
      updatedAt: now - DAY,
      turnCount: 2,
      totals: { input: 3000, cached: 7000, cacheWrite: 0, output: 1000, reasoning: 0, totalTokens: 11000, cachePct: 70 }
    }),
    // Mapped by Orca project root path -> Beta Web
    makeSession({
      key: 'pi:pi-beta-1',
      source: 'pi',
      sessionId: 'pi-beta-1',
      cwd: 'E:/repos/beta/packages/ui',
      model: 'claude-sonnet-4-5',
      updatedAt: now - 2 * DAY,
      turnCount: 1,
      totals: { input: 1000, cached: 3000, cacheWrite: 0, output: 500, reasoning: 0, totalTokens: 4500, cachePct: 75 }
    }),
    // Unregistered Orca worktree path convention -> merges two sibling worktrees under "gamma-app"
    makeSession({
      key: 'claude:gamma-1',
      source: 'claude',
      sessionId: 'gamma-1',
      cwd: 'C:/Users/dev/orca/workspaces/gamma-app/branch-a',
      model: 'claude-sonnet-4-5',
      updatedAt: now - 3 * DAY,
      turnCount: 1,
      totals: { input: 1000, cached: 1000, cacheWrite: 0, output: 200, reasoning: 0, totalTokens: 2200, cachePct: 50 }
    }),
    makeSession({
      key: 'codex:gamma-2',
      source: 'codex',
      sessionId: 'gamma-2',
      cwd: 'C:/Users/dev/orca/workspaces/gamma-app/branch-b',
      model: 'gpt-5-codex',
      updatedAt: now - 40 * DAY,
      turnCount: 2,
      totals: { input: 2000, cached: 2000, cacheWrite: 0, output: 300, reasoning: 0, totalTokens: 4300, cachePct: 50 }
    }),
    // No cwd & no mapping -> unassigned
    makeSession({
      key: 'gemini:unassigned-1',
      source: 'gemini',
      sessionId: 'unassigned-1',
      model: 'gemini-2.5-pro',
      updatedAt: now,
      turnCount: 1,
      totals: { input: 500, cached: 500, cacheWrite: 0, output: 100, reasoning: 0, totalTokens: 1100, cachePct: 50 }
    })
  ]

  const all = buildUsageHistory(sessions, 'all', now, catalog)
  assert.equal(all.projects.length, 4)

  const alpha = all.projects[0]
  assert.equal(alpha.projectName, 'Alpha Service')
  assert.equal(alpha.sessionCount, 2)
  assert.equal(alpha.turnCount, 5)
  assert.equal(alpha.totalTokens, 22000)
  assert.equal(alpha.cachePct, 75)
  assert.deepEqual([...alpha.sources].sort(), ['codex', 'hermes'])
  assert.ok(alpha.estimatedCostUsd != null && alpha.estimatedCostUsd > 0)

  const gamma = all.projects.find((p) => p.projectName === 'gamma-app')!
  assert.ok(gamma)
  assert.equal(gamma.sessionCount, 2)
  assert.equal(gamma.totalTokens, 6500)
  assert.deepEqual([...gamma.sources].sort(), ['claude', 'codex'])

  const beta = all.projects.find((p) => p.projectName === 'Beta Web')!
  assert.ok(beta)
  assert.equal(beta.totalTokens, 4500)

  const unassigned = all.projects.find((p) => p.projectKey === '__unassigned__')!
  assert.ok(unassigned)
  assert.equal(unassigned.projectName, '未归属项目')
  assert.equal(unassigned.totalTokens, 1100)

  // 7d range excludes the 40-day-old gamma-2 session
  const recent7d = buildUsageHistory(sessions, '7d', now, catalog)
  const gamma7d = recent7d.projects.find((p) => p.projectName === 'gamma-app')!
  assert.equal(gamma7d.sessionCount, 1)
  assert.equal(gamma7d.totalTokens, 2200)

  // Standalone CWD fallback without catalog
  const standalone = resolveSessionProject(
    makeSession({ key: 'claude:solo', cwd: 'D:/work/my-cool-tool', updatedAt: now })
  )
  assert.equal(standalone.projectName, 'my-cool-tool')
  assert.equal(standalone.projectKey, 'path:d:/work/my-cool-tool')

  // Workspace with projectName (no projectId) and Orca worktree path for same project merge cleanly
  const nameOnlyCatalog: ProjectCatalog = {
    workspaces: [
      { id: 'ws-delta-1', path: 'E:/custom/delta-checkout', projectName: 'delta-svc' }
    ]
  }
  const merged = buildUsageHistory(
    [
      makeSession({ key: 'hermes:d1', source: 'hermes', cwd: 'E:/custom/delta-checkout', updatedAt: now }),
      makeSession({ key: 'codex:d2', source: 'codex', cwd: 'C:/Users/dev/orca/workspaces/delta-svc/wt-2', updatedAt: now })
    ],
    'all',
    now,
    nameOnlyCatalog
  )
  assert.equal(merged.projects.length, 1)
  assert.equal(merged.projects[0].projectName, 'delta-svc')
  assert.equal(merged.projects[0].sessionCount, 2)
})
