import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { parseClaudeFile } from '../src/adapters/claude.ts'
import { parseCodexFile } from '../src/adapters/codex.ts'
import { parseGeminiFile } from '../src/adapters/gemini.ts'
import { collectAllSessions } from '../src/adapters/index.ts'
import { parsePiFile } from '../src/adapters/pi.ts'
import {
  normalizeNativeIdVariants,
  resolveWorkspaceDomainMatch,
  workspaceLookupKeys,
  type OrcaDomainIndex
} from '../src/orca-domain.ts'
import { formatStatusBarText, type PluginConfig, type SessionMetrics } from '../src/protocol.ts'
import {
  extractFocusedSessionHint,
  orderSessionsForDisplay,
  pickActiveSession
} from '../src/selection.ts'

function withTempDir(fn: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-turn-metrics-test-'))
  try {
    fn(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

test('parses Claude JSONL turns, cache, TTFT and TPS accurately', () => {
  withTempDir((dir) => {
    const file = path.join(dir, 'sess-1.jsonl')
    const lines = [
      JSON.stringify({
        type: 'user',
        timestamp: '2026-12-08T10:00:00.000Z',
        cwd: 'E:/repo',
        gitBranch: 'main',
        sessionId: 'sess-claude-1',
        message: { role: 'user', content: 'Explain this bug' }
      }),
      JSON.stringify({
        type: 'api-request',
        id: 'req-1',
        timestamp: '2026-12-08T10:00:00.200Z',
        params: { model: 'claude-sonnet-4-5' }
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-08T10:00:02.200Z',
        requestId: 'req-1',
        message: {
          id: 'msg-1',
          model: 'claude-sonnet-4-5',
          usage: {
            input_tokens: 1000,
            cache_read_input_tokens: 9000,
            cache_creation_input_tokens: 0,
            output_tokens: 200
          }
        }
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-08T10:00:04.200Z',
        requestId: 'req-1',
        message: {
          id: 'msg-1',
          model: 'claude-sonnet-4-5',
          usage: {
            input_tokens: 1000,
            cache_read_input_tokens: 9000,
            cache_creation_input_tokens: 0,
            output_tokens: 400
          }
        }
      }),
      // Tool result user row must NOT increment human turn count
      JSON.stringify({
        type: 'user',
        timestamp: '2026-12-08T10:00:04.300Z',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] }
      })
    ]
    fs.writeFileSync(file, lines.join('\n'), 'utf8')
    const s = parseClaudeFile(file, Date.now())
    assert.ok(s)
    assert.equal(s.turnCount, 1)
    assert.equal(s.totals.totalTokens, 10400)
    assert.equal(s.totals.cachePct, 90)
    assert.equal(s.latestTurn?.ttftMs, 2000)
    assert.equal(Math.round(s.latestTurn?.tps || 0), 200)
    const bar = formatStatusBarText(s, 'session', false)
    assert.match(bar, /10\.4k tokens • 90% 缓存 │ 1 回合 │ TTFT 2\.0s │ 200\.0 tok\/s/)
  })
})

test('parses Codex JSONL turns and token_count without double counting', () => {
  withTempDir((dir) => {
    const file = path.join(dir, 'rollout-12345678-1234-1234-1234-1234567890ab.jsonl')
    const lines = [
      JSON.stringify({
        type: 'session_meta',
        timestamp: '2026-12-08T10:00:00.000Z',
        payload: { id: '12345678-1234-1234-1234-1234567890ab', cwd: 'E:/repo', git: { branch: 'feat' } }
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-08T10:00:00.500Z',
        payload: { type: 'task_started' }
      }),
      JSON.stringify({
        type: 'turn_context',
        timestamp: '2026-12-08T10:00:00.600Z',
        payload: { model: 'gpt-5-codex', cwd: 'E:/repo' }
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-08T10:00:02.600Z',
        payload: { type: 'message', role: 'assistant' }
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-08T10:00:06.600Z',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: {
              input_tokens: 10000,
              cached_input_tokens: 6000,
              output_tokens: 400
            },
            total_token_usage: { total_tokens: 10400 }
          }
        }
      })
    ]
    fs.writeFileSync(file, lines.join('\n'), 'utf8')
    const s = parseCodexFile(file, Date.now())
    assert.ok(s)
    assert.equal(s.turnCount, 1)
    assert.equal(s.totals.input, 4000)
    assert.equal(s.totals.cached, 6000)
    assert.equal(s.totals.cachePct, 60)
    assert.equal(s.latestTurn?.ttftMs, 2000)
    assert.equal(Math.round(s.latestTurn?.tps || 0), 100)
  })
})

test('parses Gemini CLI and pi session files', () => {
  withTempDir((dir) => {
    const gemDir = path.join(dir, 'proj', 'chats')
    fs.mkdirSync(gemDir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'proj', '.project_root'), 'E:/repo', 'utf8')
    const gemFile = path.join(gemDir, 'chat-1.json')
    fs.writeFileSync(
      gemFile,
      JSON.stringify({
        sessionId: 'gem-1',
        startTime: '2026-12-08T10:00:00.000Z',
        messages: [
          { id: '1', type: 'user', content: 'Hi', timestamp: '2026-12-08T10:00:01.000Z' },
          {
            id: '2',
            type: 'gemini',
            model: 'gemini-2.5-pro',
            timestamp: '2026-12-08T10:00:03.000Z',
            tokens: { input: 2000, cached: 1000, output: 150, thoughts: 50 }
          }
        ]
      }),
      'utf8'
    )
    const gs = parseGeminiFile(gemFile, Date.now())
    assert.ok(gs)
    assert.equal(gs.turnCount, 1)
    assert.equal(gs.totals.totalTokens, 2200)
    assert.equal(gs.totals.cachePct, 50)
    assert.equal(Math.round(gs.latestTurn?.tps || 0), 100)

    const piFile = path.join(dir, 'pi-1.jsonl')
    fs.writeFileSync(
      piFile,
      [
        JSON.stringify({ type: 'session', cwd: 'E:/repo' }),
        JSON.stringify({
          type: 'message',
          timestamp: '2026-12-08T10:00:00.000Z',
          message: { role: 'user', content: 'Test pi' }
        }),
        JSON.stringify({
          type: 'message',
          timestamp: '2026-12-08T10:00:02.000Z',
          message: {
            role: 'assistant',
            model: 'claude-sonnet-4',
            durationMs: 2000,
            usage: { input: 500, cacheRead: 1500, output: 120, reasoning: 80 }
          }
        })
      ].join('\n'),
      'utf8'
    )
    const ps = parsePiFile(piFile, Date.now())
    assert.ok(ps)
    assert.equal(ps.turnCount, 1)
    assert.equal(ps.totals.cachePct, 75)
    assert.equal(Math.round(ps.latestTurn?.tps || 0), 100)
  })
})

test('collectAllSessions handles empty or real home directory without throwing', () => {
  withTempDir((emptyHome) => {
    const cfg: PluginConfig = {
      tokenScope: 'session',
      showAgentPrefix: false,
      pollIntervalSec: 3,
      opencodeDbPath: '',
      piSessionsPath: '',
      enabledSources: {
        antigravity: true,
        claude: true,
        codex: true,
        opencode: true,
        gemini: true,
        pi: true
      }
    }
    const sessions = collectAllSessions(cfg, emptyHome, 3)
    assert.ok(Array.isArray(sessions))
  })
})

function makeFakeSession(overrides: Partial<SessionMetrics>): SessionMetrics {
  return {
    key: 'claude:s1',
    source: 'claude',
    sessionId: 'sess-default-1111',
    title: 'Test Session',
    cwd: 'E:/ws-a',
    updatedAt: 1000,
    running: false,
    turnCount: 1,
    totals: { input: 100, cached: 0, cacheWrite: 0, output: 50, reasoning: 0, totalTokens: 150, cachePct: 0 },
    latestTurn: null,
    latestContext: null,
    avgTps: null,
    avgTtftMs: null,
    turns: [],
    ...overrides
  }
}

test('pickActiveSession prioritizes focused session hint and focused workspace over background running', () => {
  const sWsARunning = makeFakeSession({
    key: 'claude:wsA-1',
    source: 'claude',
    sessionId: 'aaaa1111-0000-0000-0000-000000000001',
    cwd: 'E:/ws-a',
    running: true,
    updatedAt: 5000
  })
  const sWsBIdle1 = makeFakeSession({
    key: 'codex:wsB-1',
    source: 'codex',
    sessionId: 'bbbb2222-0000-0000-0000-000000000002',
    cwd: 'E:/ws-b',
    running: false,
    updatedAt: 4000
  })
  const sWsBIdle2 = makeFakeSession({
    key: 'antigravity:wsB-2',
    source: 'antigravity',
    sessionId: 'cccc3333-0000-0000-0000-000000000003',
    cwd: 'E:/ws-b',
    running: false,
    updatedAt: 3000
  })
  const all = [sWsARunning, sWsBIdle1, sWsBIdle2]

  // Switching to ws-b should NOT get hijacked by a background running session in ws-a
  const rWsB = pickActiveSession(all, {
    pinnedKey: null,
    focusedPath: 'E:/ws-b',
    workspaceSessionPrefixes: new Set()
  })
  assert.equal(rWsB.session?.key, 'codex:wsB-1')
  assert.equal(rWsB.followMode, 'workspace-recent')

  // Forward-compatible activeAgent hint (PR #56974) selects exact tab within ws-b
  const hint = extractFocusedSessionHint({
    workspaceId: 'ws-b',
    activeAgent: {
      surface: 'chat',
      orcaSessionId: 'orca-chat-9',
      providerSessionId: 'cccc3333-0000-0000-0000-000000000003',
      terminalId: null,
      agent: 'antigravity'
    }
  })
  const rHint = pickActiveSession(all, {
    pinnedKey: null,
    focusedPath: 'E:/ws-b',
    workspaceSessionPrefixes: new Set(),
    focusedHint: hint
  })
  assert.equal(rHint.session?.key, 'antigravity:wsB-2')
  assert.equal(rHint.followMode, 'focused-session')

  // Same-workspace agent.status.changed session switches immediately
  const rEvent = pickActiveSession(all, {
    pinnedKey: null,
    focusedPath: 'E:/ws-b',
    workspaceSessionPrefixes: new Set(),
    lastEventSessionId: 'cccc3333-0000-0000-0000-000000000003'
  })
  assert.equal(rEvent.session?.key, 'antigravity:wsB-2')
  assert.equal(rEvent.followMode, 'workspace-active')

  // Display order puts focused workspace sessions first
  const ordered = orderSessionsForDisplay(all, {
    focusedPath: 'E:/ws-b',
    workspaceSessionPrefixes: new Set()
  })
  assert.equal(ordered[0].key, 'codex:wsB-1')
  assert.equal(ordered[0].inFocusedWorkspace, true)
  assert.equal(ordered[1].key, 'antigravity:wsB-2')
  assert.equal(ordered[1].inFocusedWorkspace, true)
  assert.equal(ordered[2].key, 'claude:wsA-1')
  assert.equal(ordered[2].inFocusedWorkspace, false)
})

test('shared-path sibling workspaces count independently and never borrow each other', () => {
  const sConv1 = makeFakeSession({
    key: 'antigravity:11111111-1111-1111-1111-111111111111',
    source: 'antigravity',
    sessionId: '11111111-1111-1111-1111-111111111111',
    cwd: '/tmp/shared-workspace',
    running: true,
    updatedAt: 9000
  })
  const sConv2 = makeFakeSession({
    key: 'antigravity:22222222-2222-2222-2222-222222222222',
    source: 'antigravity',
    sessionId: '22222222-2222-2222-2222-222222222222',
    cwd: '/tmp/shared-workspace',
    running: false,
    updatedAt: 8000
  })
  const all = [sConv1, sConv2]

  // Switching to sibling conversation #2 (same cwd!) must select conv2 even while conv1 is running
  const r2 = pickActiveSession(all, {
    pinnedKey: null,
    focusedPath: '/tmp/shared-workspace',
    workspaceSessionPrefixes: new Set(),
    exactWorkspaceNativeIds: ['22222222-2222-2222-2222-222222222222'],
    otherWorkspaceNativeIds: new Set(['11111111-1111-1111-1111-111111111111']),
    strictWorkspaceIsolation: true
  })
  assert.equal(r2.session?.key, sConv2.key)
  assert.equal(r2.followMode, 'focused-session')

  // Switching to a brand-new empty sibling conversation (same cwd!) must show 0 tokens, NOT conv1
  const rEmpty = pickActiveSession(all, {
    pinnedKey: null,
    focusedPath: '/tmp/shared-workspace',
    workspaceSessionPrefixes: new Set(),
    exactWorkspaceNativeIds: [],
    otherWorkspaceNativeIds: new Set([
      '11111111-1111-1111-1111-111111111111',
      '22222222-2222-2222-2222-222222222222'
    ]),
    strictWorkspaceIsolation: true
  })
  assert.equal(rEmpty.session, null)
  assert.equal(rEmpty.followMode, 'workspace-empty')
})

test('resolveWorkspaceDomainMatch resolves workspace aliases and pi paths cleanly', () => {
  const wsA = 'repo-1::/tmp/shared::workspace:aaaaaaaa-1111-2222-3333-444444444444'
  const wsB = 'repo-1::/tmp/shared::workspace:bbbbbbbb-1111-2222-3333-444444444444'
  const piNative = '/home/user/.pi/agent/sessions/proj/2026-12-01_pi-session-1.jsonl'

  const recordsByWorkspaceKey = new Map()
  const recA = {
    orcaSessionId: 'orca-a',
    workspaceId: wsA,
    provider: 'antigravity',
    adoptedNativeId: 'native-a-12345678',
    nativeIds: ['native-a-12345678'],
    lastActivityAt: 2000
  }
  const recB = {
    orcaSessionId: 'orca-b',
    workspaceId: wsB,
    provider: 'pi',
    adoptedNativeId: piNative,
    nativeIds: [piNative],
    lastActivityAt: 1000
  }
  for (const k of workspaceLookupKeys(wsA)) recordsByWorkspaceKey.set(k, [recA])
  for (const k of workspaceLookupKeys(wsB)) recordsByWorkspaceKey.set(k, [recB])

  const workspaceKeyByNativeId = new Map<string, string>()
  for (const v of normalizeNativeIdVariants('native-a-12345678')) workspaceKeyByNativeId.set(v, wsA.toLowerCase())
  for (const v of normalizeNativeIdVariants(piNative)) workspaceKeyByNativeId.set(v, wsB.toLowerCase())

  const idx: OrcaDomainIndex = {
    recordsByWorkspaceKey,
    activeOrcaSessionByWorkspaceKey: new Map(),
    workspaceKeyByNativeId
  }

  const mA = resolveWorkspaceDomainMatch(wsA, idx)
  const mBAlias = resolveWorkspaceDomainMatch('wt2:local:bbbbbbbb-1111-2222-3333-444444444444', idx)

  assert.equal(mA.hasWorkspaceRecord, true)
  assert.deepEqual(mA.nativeIds, ['native-a-12345678'])
  assert.equal(mBAlias.hasWorkspaceRecord, true)
  assert.ok(mBAlias.nativeIds.includes('2026-12-01_pi-session-1'))
  assert.ok(mBAlias.otherWorkspaceNativeIds.has('native-a-12345678'))
})
