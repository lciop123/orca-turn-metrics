import assert from 'node:assert/strict'
import test from 'node:test'
import { buildUsageHistory, estimateCostUsd } from '../src/history.ts'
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
