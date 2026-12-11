import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { parseClaudeFile } from '../src/adapters/claude.ts'
import { parseCodexFile } from '../src/adapters/codex.ts'
import { parseGeminiFile } from '../src/adapters/gemini.ts'
import {
  discoverHermesSources,
  parseHermesFile,
  scanHermesDb,
  scanHermesSessions
} from '../src/adapters/hermes.ts'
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
  matchesSessionId,
  matchesSessionIdSet,
  normalizeAgentHint,
  orderSessionsForDisplay,
  pickActiveSession
} from '../src/selection.ts'

const req = createRequire(import.meta.url)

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
      clickOpenMode: 'sidebar',
      defaultPanelTab: 'history',
      popoverAutoClose: true,
      tokenScope: 'session',
      panelTheme: 'auto',
      language: 'auto',
      showAgentPrefix: false,
      pollIntervalSec: 3,
      opencodeDbPath: '',
      piSessionsPath: '',
      hermesStatePath: '',
      enabledSources: {
        antigravity: true,
        claude: true,
        codex: true,
        opencode: true,
        gemini: true,
        pi: true,
        hermes: true
      }
    }
    const sessions = collectAllSessions(cfg, emptyHome, 3)
    assert.ok(Array.isArray(sessions))
  })
})

test('parses Hermes Agent state.db (session totals, per-message usage, profiles) and JSONL files', () => {
  withTempDir((home) => {
    const { DatabaseSync } = req('node:sqlite') as { DatabaseSync: new (p: string) => any }
    const hermesRoot = path.join(home, '.hermes')
    const profileRoot = path.join(hermesRoot, 'profiles', 'worker-a')
    const legacyDir = path.join(hermesRoot, 'sessions')
    fs.mkdirSync(profileRoot, { recursive: true })
    fs.mkdirSync(legacyDir, { recursive: true })

    // 1. Primary state.db with CanonicalUsage session-level totals + messages table
    const mainDbPath = path.join(hermesRoot, 'state.db')
    const db = new DatabaseSync(mainDbPath)
    const nowSec = Math.floor(Date.now() / 1000)
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        title TEXT,
        model TEXT,
        cwd TEXT,
        started_at REAL NOT NULL,
        ended_at REAL,
        message_count INTEGER DEFAULT 0,
        input_tokens INTEGER DEFAULT 0,
        output_tokens INTEGER DEFAULT 0,
        cache_read_tokens INTEGER DEFAULT 0,
        cache_write_tokens INTEGER DEFAULT 0,
        reasoning_tokens INTEGER DEFAULT 0
      );
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT,
        timestamp REAL NOT NULL,
        token_count INTEGER,
        usage TEXT,
        ttft_ms REAL,
        duration_ms REAL
      );
    `)
    db.prepare(
      `INSERT INTO sessions (id, source, title, model, cwd, started_at, ended_at, message_count, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      'hermes-sess-1',
      'cli',
      'Audit billing pipeline',
      'anthropic/claude-sonnet-4-5',
      'E:/projects/billing',
      nowSec - 30,
      nowSec - 10,
      2,
      2000,
      400,
      8000,
      0,
      100
    )
    db.prepare(
      `INSERT INTO messages (session_id, role, content, timestamp, token_count, usage, ttft_ms, duration_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run('hermes-sess-1', 'user', 'Audit billing pipeline', nowSec - 20, null, null, null, null)
    db.prepare(
      `INSERT INTO messages (session_id, role, content, timestamp, token_count, usage, ttft_ms, duration_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run('hermes-sess-1', 'assistant', 'Done auditing.', nowSec - 16, 400, null, 1000, 3000)

    // 2. Session with per-message usage JSON
    db.prepare(
      `INSERT INTO sessions (id, source, title, model, cwd, started_at, ended_at, message_count, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      'hermes-sess-2',
      'tui',
      '',
      'openai/gpt-5',
      'E:/projects/billing',
      nowSec - 60,
      nowSec - 40,
      4,
      1500,
      300,
      4500,
      0,
      50
    )
    db.prepare(
      `INSERT INTO messages (session_id, role, content, timestamp, usage, ttft_ms, duration_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run('hermes-sess-2', 'user', 'Fix flaky test', nowSec - 55, null, null, null)
    db.prepare(
      `INSERT INTO messages (session_id, role, content, timestamp, usage, ttft_ms, duration_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(
      'hermes-sess-2',
      'assistant',
      'Patched.',
      nowSec - 50,
      JSON.stringify({ input_tokens: 1500, cache_read_tokens: 4500, output_tokens: 300, reasoning_tokens: 50 }),
      500,
      2500
    )
    db.close()

    // 3. Profile state.db with minimal schema (no cwd, no cache_write_tokens, no messages table)
    const profileDbPath = path.join(profileRoot, 'state.db')
    const pdb = new DatabaseSync(profileDbPath)
    pdb.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        model TEXT,
        started_at REAL NOT NULL,
        ended_at REAL,
        message_count INTEGER DEFAULT 0,
        input_tokens INTEGER DEFAULT 0,
        output_tokens INTEGER DEFAULT 0,
        cache_read_tokens INTEGER DEFAULT 0
      );
    `)
    pdb.prepare(
      `INSERT INTO sessions (id, model, started_at, ended_at, message_count, input_tokens, output_tokens, cache_read_tokens)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run('hermes-prof-1', 'deepseek-r1', nowSec - 100, nowSec - 90, 4, 1000, 250, 3000)
    pdb.close()

    // 4. Legacy JSONL file
    const legacyFile = path.join(legacyDir, 'hermes-legacy-1.jsonl')
    fs.writeFileSync(
      legacyFile,
      [
        JSON.stringify({ type: 'session_meta', session_id: 'hermes-legacy-1', cwd: 'E:/projects/legacy', model: 'gpt-4o' }),
        JSON.stringify({ role: 'user', content: 'Summarize logs', timestamp: new Date((nowSec - 200) * 1000).toISOString() }),
        JSON.stringify({
          role: 'assistant',
          content: 'Summary ready',
          timestamp: new Date((nowSec - 196) * 1000).toISOString(),
          usage: { prompt_tokens: 4000, prompt_tokens_details: { cached_tokens: 3000 }, completion_tokens: 200 }
        })
      ].join('\n'),
      'utf8'
    )

    const dbSessions = scanHermesDb(mainDbPath, 10)
    assert.equal(dbSessions.length, 2)
    const s1 = dbSessions.find((s) => s.sessionId === 'hermes-sess-1')!
    assert.ok(s1)
    assert.equal(s1.source, 'hermes')
    assert.equal(s1.model, 'claude-sonnet-4-5')
    assert.equal(s1.cwd, 'E:/projects/billing')
    assert.equal(s1.turnCount, 1)
    assert.equal(s1.totals.input, 2000)
    assert.equal(s1.totals.cached, 8000)
    assert.equal(s1.totals.output, 400)
    assert.equal(s1.totals.totalTokens, 10400)
    assert.equal(s1.totals.cachePct, 80)
    assert.equal(s1.latestTurn?.ttftMs, 1000)
    // effectiveGenMs = durMs(3000) - ttftMs(1000) = 2000ms => 400 / 2s = 200 tok/s
    assert.equal(Math.round(s1.latestTurn?.tps || 0), 200)
    assert.match(formatStatusBarText(s1, 'session', true), /^\[HRM\] 10\.4k tokens • 80% 缓存/)

    const s2 = dbSessions.find((s) => s.sessionId === 'hermes-sess-2')!
    assert.ok(s2)
    assert.equal(s2.title, 'Fix flaky test')
    assert.equal(s2.totals.cachePct, 75)
    assert.equal(s2.latestTurn?.ttftMs, 500)
    assert.equal(Math.round(s2.latestTurn?.tps || 0), 150)

    const legacy = parseHermesFile(legacyFile, Date.now())
    assert.ok(legacy)
    assert.equal(legacy.totals.input, 1000)
    assert.equal(legacy.totals.cached, 3000)
    assert.equal(legacy.totals.output, 200)
    assert.equal(legacy.totals.cachePct, 75)

    // Full scan discovers main db, profile db, and legacy JSONL
    const all = scanHermesSessions(home, undefined, 20)
    assert.equal(all.length, 4)
    assert.ok(all.some((s) => s.sessionId === 'hermes-prof-1' && s.totals.cachePct === 75))
    assert.equal(normalizeAgentHint('hermes'), 'hermes')
    assert.equal(normalizeAgentHint('hermes-agent'), 'hermes')
  })
})

test('Hermes regression tests: open sessions past 24 newer sessions, null/0 fallbacks, override non-pollution, env isolation, timeless mtime, DB-over-JSONL dedup', () => {
  withTempDir((home) => {
    const { DatabaseSync } = req('node:sqlite') as { DatabaseSync: new (p: string) => any }
    const hermesRoot = path.join(home, '.hermes')
    const legacyDir = path.join(hermesRoot, 'sessions')
    const extraDir = path.join(hermesRoot, 'plugins', 'other')
    fs.mkdirSync(legacyDir, { recursive: true })
    fs.mkdirSync(extraDir, { recursive: true })

    // Unrelated JSON file inside override root must NOT be ingested when state.db exists
    fs.writeFileSync(
      path.join(extraDir, 'unrelated.json'),
      JSON.stringify({
        id: 'unrelated-polluter',
        messages: [
          { role: 'user', content: 'noise' },
          { role: 'assistant', content: 'noise', usage: { input_tokens: 999, output_tokens: 111 } }
        ]
      }),
      'utf8'
    )

    const dbPath = path.join(hermesRoot, 'state.db')
    const db = new DatabaseSync(dbPath)
    const nowSec = Math.floor(Date.now() / 1000)
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        title TEXT,
        model TEXT,
        started_at REAL,
        ended_at REAL,
        message_count INTEGER DEFAULT 0,
        input_tokens INTEGER DEFAULT 0,
        prompt_tokens INTEGER DEFAULT 0,
        output_tokens INTEGER DEFAULT 0,
        completion_tokens INTEGER DEFAULT 0,
        cache_read_tokens INTEGER DEFAULT 0
      );
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT,
        timestamp REAL,
        ttft_ms REAL DEFAULT 0,
        first_token_ms REAL,
        duration_ms REAL DEFAULT 0,
        latency_ms REAL
      );
    `)

    // 1. Long-lived OPEN session started 2 hours ago, with a fresh message 2 seconds ago
    db.prepare(
      `INSERT INTO sessions (id, title, model, started_at, ended_at, message_count, input_tokens, prompt_tokens, output_tokens, completion_tokens, cache_read_tokens)
       VALUES (?, ?, ?, ?, NULL, 4, 0, 5000, 0, 400, 3000)`
    ).run('20261211_160000_open01', 'Long running worker', 'gpt-5', nowSec - 7200)
    db.prepare(
      `INSERT INTO messages (session_id, role, content, timestamp, ttft_ms, first_token_ms, duration_ms, latency_ms)
       VALUES (?, 'user', 'Keep working', ?, 0, NULL, 0, NULL)`
    ).run('20261211_160000_open01', nowSec - 5)
    db.prepare(
      `INSERT INTO messages (session_id, role, content, timestamp, ttft_ms, first_token_ms, duration_ms, latency_ms)
       VALUES (?, 'assistant', 'Still active', ?, 0, 500, 0, 2500)`
    ).run('20261211_160000_open01', nowSec - 2)

    // 2. 30 newer closed short sessions (> limit 24)
    const insSess = db.prepare(
      `INSERT INTO sessions (id, title, model, started_at, ended_at, message_count, input_tokens, output_tokens, cache_read_tokens)
       VALUES (?, ?, 'gpt-5', ?, ?, 2, 100, 50, 100)`
    )
    for (let i = 0; i < 30; i++) {
      const t = nowSec - 600 + i * 10
      insSess.run(`20261211_1750${String(i).padStart(2, '0')}_closed`, `Cron #${i}`, t, t + 5)
    }

    // 3. Timeless row (started_at = 0, ended_at = NULL) should fall back to db mtime, not Date.now()
    db.prepare(
      `INSERT INTO sessions (id, title, model, started_at, ended_at, message_count, input_tokens, output_tokens, cache_read_tokens)
       VALUES ('timeless-1', 'Timeless', 'gpt-5', 0, NULL, 2, 200, 50, 0)`
    ).run()
    db.close()

    // Sparser legacy JSONL with SAME sessionId as rich open DB session must NOT overwrite DB record
    const sparseJsonl = path.join(legacyDir, '20261211_160000_open01.jsonl')
    fs.writeFileSync(
      sparseJsonl,
      [
        JSON.stringify({ type: 'session_meta', session_id: '20261211_160000_open01', model: 'gpt-5' }),
        JSON.stringify({ role: 'user', content: 'sparse' }),
        JSON.stringify({ role: 'assistant', content: 'sparse', usage: { input_tokens: 10, output_tokens: 5 } })
      ].join('\n'),
      'utf8'
    )

    // Override pointing to hermesRoot should find state.db + sessions/* only, NOT plugins/other/unrelated.json
    const discovered = discoverHermesSources(home, hermesRoot)
    assert.equal(discovered.dbPaths.length, 1)
    assert.ok(!discovered.sessionFiles.some((f) => f.endsWith('unrelated.json')))

    // HERMES_HOME env var must NOT leak when scanning a non-default temp homeDir
    const prevHermesHome = process.env.HERMES_HOME
    process.env.HERMES_HOME = hermesRoot
    try {
      withTempDir((emptyOtherHome) => {
        const isolated = discoverHermesSources(emptyOtherHome)
        assert.equal(isolated.dbPaths.length, 0)
        assert.equal(isolated.sessionFiles.length, 0)
      })
    } finally {
      if (prevHermesHome === undefined) delete process.env.HERMES_HOME
      else process.env.HERMES_HOME = prevHermesHome
    }

    const sessions = scanHermesSessions(home, undefined, 24)
    assert.equal(sessions.length, 24)
    // Open long-lived session MUST be retained and ranked #1 (running)
    const open = sessions.find((s) => s.sessionId === '20261211_160000_open01')!
    assert.ok(open, 'open long-lived session must not be dropped past 24 newer sessions')
    assert.equal(open.running, true)
    // input_tokens=0 / output_tokens=0 fell back to prompt_tokens(5000)-cached(3000)=2000 & completion_tokens=400
    assert.equal(open.totals.input, 2000)
    assert.equal(open.totals.cached, 3000)
    assert.equal(open.totals.output, 400)
    // ttft_ms=0 / duration_ms=0 fell back to first_token_ms=500 & latency_ms=2500 => genMs=2000 => 200 tok/s
    assert.equal(open.latestTurn?.ttftMs, 500)
    assert.equal(Math.round(open.latestTurn?.tps || 0), 200)
    // Sparser legacy JSONL did NOT overwrite richer DB record
    assert.equal(open.totals.totalTokens, 5400)

    // Backdate state.db mtime by 40 days to verify timeless row respects maxAgeMs cutoff
    const oldTime = new Date(Date.now() - 40 * 86_400_000)
    fs.utimesSync(dbPath, oldTime, oldTime)
    const recentOnly = scanHermesDb(dbPath, 40, 30 * 86_400_000)
    assert.ok(!recentOnly.some((s) => s.sessionId === 'timeless-1'))
  })
})

test('Hermes timestamp-prefixed session IDs do not collide under strict prefix matching', () => {
  const s1 = makeFakeSession({
    key: 'hermes:20261211_180001_aaaaaa',
    source: 'hermes',
    sessionId: '20261211_180001_aaaaaa'
  })
  const s2 = makeFakeSession({
    key: 'hermes:20261211_180002_bbbbbb',
    source: 'hermes',
    sessionId: '20261211_180002_bbbbbb'
  })

  // Same first 12 chars ("20261211_180"), but both are full-length distinct IDs -> MUST NOT match
  assert.equal(matchesSessionId(s1, s2.sessionId), false)
  assert.equal(matchesSessionIdSet(s1, new Set([s2.sessionId])), false)

  // Genuine truncated prefix (>= 8 chars) -> MUST match
  assert.equal(matchesSessionId(s1, '20261211_180001'), true)
  assert.equal(matchesSessionIdSet(s1, new Set(['20261211_180001'])), true)
  assert.equal(matchesSessionId(s2, '20261211_180001'), false)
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
