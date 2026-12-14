import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import {
  clearAntigravityCache,
  parseAntigravityFile,
  scanAntigravitySessions
} from '../src/adapters/antigravity.ts'
import { clearClaudeCache, parseClaudeFile, scanClaudeSessions } from '../src/adapters/claude.ts'
import { clearCodexCache, parseCodexFile, scanCodexSessions } from '../src/adapters/codex.ts'
import {
  annotateTurnContextDeltas,
  buildSessionMetrics,
  extractCleanSessionTitle,
  isNoiseTitleCandidate,
  resolveSessionTitle
} from '../src/adapters/common.ts'
import { parseGeminiFile, scanGeminiSessions } from '../src/adapters/gemini.ts'
import { clearHermesFileCaches, scanHermesSessions } from '../src/adapters/hermes.ts'
import { collectAllSessions } from '../src/adapters/index.ts'
import { scanOpenCodeSessions } from '../src/adapters/opencode.ts'
import { clearPiCache, parsePiFile, scanPiSessions } from '../src/adapters/pi.ts'
import { annotateCacheExpiryTurns, computeCacheHealth } from '../src/cache-health.ts'
import {
  ALL_COLLAPSIBLE_SECTIONS,
  DEFAULT_STATUS_BAR_SECTIONS,
  STATUS_BAR_TEXT_MAX_LEN,
  STATUS_BAR_TOOLTIP_MAX_LEN,
  formatStatusBarText,
  normalizeCollapsedSections,
  type MetricsStatePayload,
  type PluginConfig,
  type SessionMetrics,
  type TurnMetric
} from '../src/protocol.ts'
import { buildStatusBarTooltip } from '../src/i18n.ts'
import { pickActiveSession } from '../src/selection.ts'
import activate, { deactivate } from '../src/worker.ts'

const req = createRequire(import.meta.url)
const CJK_RE = /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/

function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-turn-metrics-v18-'))
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      fs.rmSync(dir, { recursive: true, force: true })
    })
}

function makeDefaultConfig(overrides: Partial<PluginConfig> = {}): PluginConfig {
  return {
    clickOpenMode: 'sidebar',
    defaultPanelTab: 'live',
    popoverAutoClose: true,
    tokenScope: 'session',
    statusBarPreset: 'full',
    statusBarSections: [...DEFAULT_STATUS_BAR_SECTIONS],
    panelTheme: 'dark',
    language: 'en',
    showAgentPrefix: false,
    pollIntervalSec: 3,
    enableCacheExpiryWarning: true,
    cacheTtlMinutes: 0,
    compactRecommendK: 120,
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
    },
    ...overrides
  }
}

function writeCodexSessionFile(
  dir: string,
  uuid: string,
  tsMs: number,
  userMsg: string,
  extra?: { cwd?: string; contextWindow?: number }
): string {
  const file = path.join(dir, `rollout-2026-12-10T10-00-00-${uuid}.jsonl`)
  const iso = (ms: number) => new Date(ms).toISOString()
  const info: Record<string, unknown> = {
    last_token_usage: { input_tokens: 12_000, cached_input_tokens: 9_000, output_tokens: 400 },
    total_token_usage: { total_tokens: 12_400 }
  }
  if (extra?.contextWindow) info.model_context_window = extra.contextWindow
  const lines = [
    JSON.stringify({
      type: 'session_meta',
      timestamp: iso(tsMs - 4000),
      payload: { id: uuid, cwd: extra?.cwd || '/repo/demo' }
    }),
    JSON.stringify({
      type: 'event_msg',
      timestamp: iso(tsMs - 3500),
      payload: { type: 'user_message', message: userMsg }
    }),
    JSON.stringify({
      type: 'turn_context',
      timestamp: iso(tsMs - 3000),
      payload: { model: 'gpt-5-codex', cwd: extra?.cwd || '/repo/demo' }
    }),
    JSON.stringify({
      type: 'response_item',
      timestamp: iso(tsMs - 2000),
      payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] }
    }),
    JSON.stringify({
      type: 'event_msg',
      timestamp: iso(tsMs),
      payload: { type: 'token_count', info }
    })
  ]
  fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8')
  const sec = tsMs / 1000
  fs.utimesSync(file, sec, sec)
  return file
}

function writeClaudeSessionFile(
  dir: string,
  sessionId: string,
  tsMs: number,
  userMsg: string,
  cwd = '/repo/claude-demo'
): string {
  const file = path.join(dir, `${sessionId}.jsonl`)
  const iso = (ms: number) => new Date(ms).toISOString()
  const lines = [
    JSON.stringify({
      type: 'user',
      timestamp: iso(tsMs - 3000),
      sessionId,
      cwd,
      message: { role: 'user', content: userMsg }
    }),
    JSON.stringify({
      type: 'assistant',
      timestamp: iso(tsMs),
      sessionId,
      cwd,
      message: {
        id: `msg-${sessionId}`,
        model: 'claude-sonnet-4-5',
        usage: {
          input_tokens: 1500,
          cache_read_input_tokens: 8000,
          cache_creation_input_tokens: 500,
          output_tokens: 300
        }
      }
    })
  ]
  fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8')
  const sec = tsMs / 1000
  fs.utimesSync(file, sec, sec)
  return file
}

test('All-agent targeted lookup finds rank #25+ focused/pinned sessions across all 7 adapters', async () => {
  await withTempDir((homeDir) => {
    clearAntigravityCache()
    clearClaudeCache()
    clearCodexCache()
    clearPiCache()
    clearHermesFileCaches()

    const now = Date.now()
    const totalCount = 28 // older target will be rank #28 (outside top-24)

    // 1. Codex: 28 sessions
    const codexDir = path.join(homeDir, '.codex', 'sessions', '2026', '12', '10')
    fs.mkdirSync(codexDir, { recursive: true })
    const oldCodexId = 'aaaaaaaa-1111-2222-3333-444444444444'
    writeCodexSessionFile(codexDir, oldCodexId, now - 45 * 86_400_000, 'Old pinned Codex session')
    for (let i = 1; i < totalCount; i++) {
      const hex = i.toString(16).padStart(12, '0')
      writeCodexSessionFile(
        codexDir,
        `bbbbbbbb-1111-2222-3333-${hex}`,
        now - i * 60_000,
        `Recent Codex ${i}`
      )
    }

    // 2. Claude: 28 sessions
    const claudeDir = path.join(homeDir, '.claude', 'projects', 'demo')
    fs.mkdirSync(claudeDir, { recursive: true })
    const oldClaudeId = 'claude-old-session-28'
    writeClaudeSessionFile(claudeDir, oldClaudeId, now - 40 * 86_400_000, 'Old focused Claude session')
    for (let i = 1; i < totalCount; i++) {
      writeClaudeSessionFile(claudeDir, `claude-recent-${i}`, now - i * 60_000, `Recent Claude ${i}`)
    }

    // 3. OpenCode SQLite DB: 28 sessions
    const ocDbPath = path.join(homeDir, 'opencode.db')
    const { DatabaseSync } = req('node:sqlite') as { DatabaseSync: new (p: string) => any }
    const ocDb = new DatabaseSync(ocDbPath)
    try {
      ocDb.exec(`
        CREATE TABLE session (
          id TEXT PRIMARY KEY,
          directory TEXT,
          title TEXT,
          model TEXT,
          time_updated INTEGER,
          time_busy INTEGER,
          time_idle INTEGER
        );
        CREATE TABLE message (
          id TEXT PRIMARY KEY,
          session_id TEXT,
          type TEXT,
          time_created INTEGER,
          time_updated INTEGER,
          data TEXT
        );
      `)
      const insSess = ocDb.prepare(
        'INSERT INTO session (id, directory, title, model, time_updated) VALUES (?, ?, ?, ?, ?)'
      )
      const insMsg = ocDb.prepare(
        'INSERT INTO message (id, session_id, type, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)'
      )
      const addOc = (id: string, ts: number, title: string) => {
        insSess.run(id, '/repo/oc', title, 'claude-sonnet-4-5', ts)
        insMsg.run(`u-${id}`, id, 'user', ts - 2000, ts - 2000, JSON.stringify({ role: 'user', content: title }))
        insMsg.run(
          `a-${id}`,
          id,
          'assistant',
          ts - 1500,
          ts,
          JSON.stringify({
            role: 'assistant',
            modelID: 'claude-sonnet-4-5',
            time: { created: ts - 1500, completed: ts },
            tokens: { input: 1000, output: 200, reasoning: 0, cache: { read: 5000, write: 0 } }
          })
        )
      }
      const oldOcId = 'ses_old_opencode_00028'
      addOc(oldOcId, now - 40 * 86_400_000, 'Old focused OpenCode session')
      for (let i = 1; i < totalCount; i++) {
        addOc(`ses_recent_${i}`, now - i * 60_000, `Recent OC ${i}`)
      }
    } finally {
      ocDb.close()
    }

    // 4. Gemini CLI: 28 sessions (filename uses 8-char prefix of full sessionId)
    const gemDir = path.join(homeDir, '.gemini', 'tmp', 'proj1', 'chats')
    fs.mkdirSync(gemDir, { recursive: true })
    const oldGemId = 'deadbeef-1234-5678-90ab-cdef12345678'
    const writeGem = (fileBase: string, sid: string, ts: number, msg: string) => {
      const f = path.join(gemDir, `${fileBase}.json`)
      fs.writeFileSync(
        f,
        JSON.stringify({
          sessionId: sid,
          startTime: new Date(ts - 3000).toISOString(),
          messages: [
            { type: 'user', timestamp: new Date(ts - 2500).toISOString(), content: msg },
            {
              type: 'gemini',
              timestamp: new Date(ts).toISOString(),
              model: 'gemini-2.5-pro',
              tokens: { input: 3000, cached: 2000, output: 300, thoughts: 0 }
            }
          ]
        }),
        'utf8'
      )
      fs.utimesSync(f, ts / 1000, ts / 1000)
    }
    writeGem('session-2026-10-01T10-00-deadbeef', oldGemId, now - 45 * 86_400_000, 'Old Gemini session')
    for (let i = 1; i < totalCount; i++) {
      writeGem(`session-2026-12-10T10-00-0000${String(i).padStart(4, '0')}`, `gem-rec-${i}`, now - i * 60_000, `Recent Gem ${i}`)
    }

    // 5. pi: 28 sessions
    const piDir = path.join(homeDir, 'pi-sessions')
    fs.mkdirSync(piDir, { recursive: true })
    const oldPiId = '2026-10-01_pi-old-session-28'
    const writePi = (sid: string, ts: number, msg: string) => {
      const f = path.join(piDir, `${sid}.jsonl`)
      fs.writeFileSync(
        f,
        [
          JSON.stringify({ type: 'session', cwd: '/repo/pi' }),
          JSON.stringify({ type: 'message', timestamp: new Date(ts - 2000).toISOString(), message: { role: 'user', content: msg, timestamp: ts - 2000 } }),
          JSON.stringify({
            type: 'message',
            timestamp: new Date(ts).toISOString(),
            message: { role: 'assistant', model: 'claude-sonnet-4-5', timestamp: ts, durationMs: 1000, usage: { input: 1000, cacheRead: 4000, output: 200, reasoning: 0 } }
          })
        ].join('\n') + '\n',
        'utf8'
      )
      fs.utimesSync(f, ts / 1000, ts / 1000)
    }
    writePi(oldPiId, now - 45 * 86_400_000, 'Old pi session')
    for (let i = 1; i < totalCount; i++) {
      writePi(`2026-12-10_pi-recent-${i}`, now - i * 60_000, `Recent pi ${i}`)
    }

    // 6. Hermes SQLite DB: 28 sessions
    const hermesDbPath = path.join(homeDir, 'hermes-state.db')
    const hDb = new DatabaseSync(hermesDbPath)
    try {
      hDb.exec(`
        CREATE TABLE sessions (
          id TEXT PRIMARY KEY,
          title TEXT,
          model TEXT,
          cwd TEXT,
          started_at INTEGER,
          ended_at INTEGER,
          updated_at INTEGER,
          input_tokens INTEGER,
          output_tokens INTEGER,
          cache_read_tokens INTEGER
        );
      `)
      const insH = hDb.prepare(
        'INSERT INTO sessions (id, title, model, cwd, started_at, ended_at, updated_at, input_tokens, output_tokens, cache_read_tokens) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      )
      insH.run('hermes_old_session_28', 'Old Hermes session', 'gpt-5-codex', '/repo/h', now - 45 * 86_400_000, now - 45 * 86_400_000 + 2000, now - 45 * 86_400_000 + 2000, 1000, 200, 3000)
      for (let i = 1; i < totalCount; i++) {
        const ts = now - i * 60_000
        insH.run(`hermes_recent_${i}`, `Recent Hermes ${i}`, 'gpt-5-codex', '/repo/h', ts - 2000, ts, ts, 1000, 200, 3000)
      }
    } finally {
      hDb.close()
    }

    // 7. Antigravity: 28 sessions
    const agyBrainRoot = path.join(homeDir, '.gemini', 'antigravity-cli', 'brain')
    const oldAgyId = 'agy-old-session-00028'
    const writeAgy = (convId: string, ts: number, msg: string) => {
      const logsDir = path.join(agyBrainRoot, convId, '.system_generated', 'logs')
      fs.mkdirSync(logsDir, { recursive: true })
      const f = path.join(logsDir, 'transcript.jsonl')
      fs.writeFileSync(
        f,
        [
          JSON.stringify({ type: 'USER_INPUT', step_index: 1, created_at: new Date(ts - 2000).toISOString(), content: `<USER_REQUEST>${msg}</USER_REQUEST>` }),
          JSON.stringify({ type: 'MODEL_RESPONSE', step_index: 2, created_at: new Date(ts).toISOString(), model: 'gemini-2.5-pro', input_tokens: 1000, cache_read_tokens: 4000, output_tokens: 200 })
        ].join('\n') + '\n',
        'utf8'
      )
      fs.utimesSync(f, ts / 1000, ts / 1000)
    }
    writeAgy(oldAgyId, now - 45 * 86_400_000, 'Old AGY session')
    for (let i = 1; i < totalCount; i++) {
      writeAgy(`agy-recent-${i}`, now - i * 60_000, `Recent AGY ${i}`)
    }

    // Without priorityIds: none of the #28 old sessions appear in top-24
    assert.equal(scanCodexSessions(homeDir, 24).some((s) => s.sessionId === oldCodexId), false)
    assert.equal(scanClaudeSessions(homeDir, 24).some((s) => s.sessionId === oldClaudeId), false)
    assert.equal(scanOpenCodeSessions(homeDir, ocDbPath, 24).some((s) => s.sessionId === 'ses_old_opencode_00028'), false)
    assert.equal(scanGeminiSessions(homeDir, 24).some((s) => s.sessionId === oldGemId), false)
    assert.equal(scanPiSessions(homeDir, piDir, 24).some((s) => s.sessionId === oldPiId), false)
    assert.equal(scanHermesSessions(homeDir, hermesDbPath, 24).some((s) => s.sessionId === 'hermes_old_session_28'), false)
    assert.equal(scanAntigravitySessions(homeDir, 24).some((s) => s.sessionId === oldAgyId), false)

    // With priorityIds via collectAllSessions: ALL 7 #28 sessions are found cleanly!
    const cfg = makeDefaultConfig({
      opencodeDbPath: ocDbPath,
      piSessionsPath: piDir,
      hermesStatePath: hermesDbPath
    })
    const allWithPrio = collectAllSessions(cfg, homeDir, 24, [
      oldCodexId,
      oldClaudeId,
      'ses_old_opencode_00028',
      oldGemId,
      oldPiId,
      'hermes_old_session_28',
      oldAgyId
    ])

    for (const [source, expectedId] of [
      ['codex', oldCodexId],
      ['claude', oldClaudeId],
      ['opencode', 'ses_old_opencode_00028'],
      ['gemini', oldGemId],
      ['pi', oldPiId],
      ['hermes', 'hermes_old_session_28'],
      ['antigravity', oldAgyId]
    ] as const) {
      const found = allWithPrio.find((s) => s.source === source && s.sessionId === expectedId)
      assert.ok(found, `Expected ${source} priority session ${expectedId} to be found`)

      // Verify pickActiveSession resolves to focused-session (NOT empty-chat)
      const pickedFocused = pickActiveSession(allWithPrio, {
        pinnedKey: null,
        hasFocusedWorkspace: true,
        workspaceSessionPrefixes: new Set(),
        focusedHint: { surface: 'chat', providerSessionId: expectedId, agent: source }
      })
      assert.equal(pickedFocused.followMode, 'focused-session', `${source} focused #28 must not fall back to empty-chat`)
      assert.equal(pickedFocused.session?.sessionId, expectedId)

      // Verify pinned resolution
      const pickedPinned = pickActiveSession(allWithPrio, {
        pinnedKey: `${source}:${expectedId}`,
        hasFocusedWorkspace: true,
        workspaceSessionPrefixes: new Set()
      })
      assert.equal(pickedPinned.followMode, 'pinned')
      assert.equal(pickedPinned.session?.sessionId, expectedId)
    }
  })
})

test('Worker resolves focused and pinned rank #25+ OpenCode session instead of empty-chat and keeps display list <= 24', async () => {
  await withTempDir(async (tmpDir) => {
    const ocDbPath = path.join(tmpDir, 'opencode.db')
    const { DatabaseSync } = req('node:sqlite') as { DatabaseSync: new (p: string) => any }
    const db = new DatabaseSync(ocDbPath)
    const now = Date.now()
    const targetId = 'ses_old_focused_rank28'
    try {
      db.exec(`
        CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, model TEXT, time_updated INTEGER, time_busy INTEGER, time_idle INTEGER);
        CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
      `)
      const insS = db.prepare('INSERT INTO session (id, directory, title, model, time_updated) VALUES (?, ?, ?, ?, ?)')
      const insM = db.prepare('INSERT INTO message (id, session_id, type, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)')
      const insertOne = (id: string, ts: number, title: string) => {
        insS.run(id, tmpDir, title, 'gpt-5-codex', ts)
        insM.run(`u-${id}`, id, 'user', ts - 2000, ts - 2000, JSON.stringify({ role: 'user', content: title }))
        insM.run(
          `a-${id}`,
          id,
          'assistant',
          ts - 1000,
          ts,
          JSON.stringify({
            role: 'assistant',
            modelID: 'gpt-5-codex',
            time: { created: ts - 1000, completed: ts },
            tokens: { input: 2000, output: 300, reasoning: 0, cache: { read: 8000, write: 0 } }
          })
        )
      }
      insertOne(targetId, now - 40 * 86_400_000, 'Deep history focused session')
      for (let i = 1; i <= 27; i++) {
        insertOne(`ses_recent_${i}`, now - i * 60_000, `Recent session ${i}`)
      }
    } finally {
      db.close()
    }

    let focusedProviderId: string | null = targetId
    const rpcHandlers = new Map<string, (input: unknown) => Promise<unknown>>()
    const settingsStore: Record<string, unknown> = {
      language: 'en',
      opencodeDbPath: ocDbPath,
      enableAntigravity: false,
      enableClaude: false,
      enableCodex: false,
      enableOpenCode: true,
      enableGemini: false,
      enablePi: false,
      enableHermes: false
    }
    const mockOrca: any = {
      api: { major: 1, minor: 10 },
      settings: {
        get: async () => ({ ...settingsStore }),
        set: async (k: string, v: unknown) => {
          settingsStore[k] = v
        },
        onDidChange: () => ({ dispose() {} })
      },
      storage: {
        get: async () => null,
        set: async () => undefined,
        onDidChange: () => ({ dispose() {} })
      },
      panels: {
        handle: (name: string, fn: (input: unknown) => Promise<unknown>) => {
          rpcHandlers.set(name, fn)
          return { dispose() {} }
        },
        post: () => undefined
      },
      commands: { register: () => ({ dispose() {} }) },
      events: { on: () => ({ dispose() {} }) },
      host: {
        has: (m: string) => m === 'statusBar.update' || m === 'workspace.readContext',
        call: async (m: string) => {
          if (m === 'workspace.readContext') {
            return {
              workspaceId: 'ws-rank28',
              displayName: 'Rank28 Repo',
              branch: 'main',
              activeAgent: focusedProviderId
                ? { surface: 'chat', agent: 'opencode', providerSessionId: focusedProviderId }
                : undefined
            }
          }
          return { ok: true }
        }
      },
      log: () => undefined
    }

    activate(mockOrca)
    try {
      const refresh = rpcHandlers.get('refresh')!
      const pinSession = rpcHandlers.get('pinSession')!

      // Focused #28 resolves to focused-session (NOT empty-chat) and is present in the 24-item display list
      const sFocused = (await refresh(undefined)) as MetricsStatePayload
      assert.equal(sFocused.followMode, 'focused-session')
      assert.equal(sFocused.active?.sessionId, targetId)
      assert.ok(sFocused.sessions.length <= 24)
      assert.ok(sFocused.sessions.some((s) => s.sessionId === targetId))

      // Remove focus hint, pin #28 directly -> resolves to pinned and stays in 24-item display list
      focusedProviderId = null
      const sPinned = (await pinSession({ key: `opencode:${targetId}` })) as MetricsStatePayload
      assert.equal(sPinned.followMode, 'pinned')
      assert.equal(sPinned.active?.sessionId, targetId)
      assert.ok(sPinned.sessions.length <= 24)
      assert.ok(sPinned.sessions.some((s) => s.sessionId === targetId))
    } finally {
      deactivate()
    }
  })
})

test('Session title denoising rejects real Orca/agent wrapper noise and preserves ZH/EN prompts', () => {
  // Pure punctuation / symbol delimiters
  assert.equal(isNoiseTitleCandidate('>>>'), true)
  assert.equal(isNoiseTitleCandidate('<<<'), true)
  assert.equal(isNoiseTitleCandidate('---'), true)
  assert.equal(isNoiseTitleCandidate('────'), true)
  assert.equal(extractCleanSessionTitle('>>>'), null)
  assert.equal(extractCleanSessionTitle('<<<\n---\n>>>'), null)

  // Orca bootstrap & worker system prompts
  assert.equal(
    extractCleanSessionTitle('Orca: you were just created. Start your first-run onboarding now.'),
    null
  )
  assert.equal(
    extractCleanSessionTitle('Your owner gave no goal for it yet. Run no commands and wait.'),
    null
  )
  assert.equal(
    extractCleanSessionTitle('You are working inside Orca, a multi-agent IDE. You are a dispatched worker.'),
    null
  )
  assert.equal(extractCleanSessionTitle('[Orca rules update: check policy]'), null)
  assert.equal(extractCleanSessionTitle('<CONTEXT_SUMMARY>Long previous summary...</CONTEXT_SUMMARY>'), null)
  assert.equal(extractCleanSessionTitle('──── From: coordinator\n>>>'), null)

  // Unwrapping <USER_REQUEST> & stripping leading wrapper blocks
  assert.equal(
    extractCleanSessionTitle('<USER_REQUEST>[Orca: workspace context]\nFix login redirect bug</USER_REQUEST>'),
    'Fix login redirect bug'
  )
  assert.equal(
    extractCleanSessionTitle('[Your SOUL.md was updated]\n[Image #1] 排查缓存命中率骤降的原因'),
    '排查缓存命中率骤降的原因'
  )
  assert.equal(
    extractCleanSessionTitle('<USER_REQUEST>\n[Your MEMORY.md was refreshed]\n>>>\nAdd collapsible sections\n</USER_REQUEST>'),
    'Add collapsible sections'
  )
  assert.equal(
    extractCleanSessionTitle('<SYSTEM_MESSAGE>hook notice</SYSTEM_MESSAGE>\n[Orca: note] Optimize SQLite WAL cache'),
    'Optimize SQLite WAL cache'
  )

  // Normal ZH & EN prompts stay crisp
  assert.equal(extractCleanSessionTitle('帮我把 v1.8.0 的测试补全'), '帮我把 v1.8.0 的测试补全')
  assert.equal(extractCleanSessionTitle('Refactor status bar formatting'), 'Refactor status bar formatting')

  // Fallback uses workspace basename (skipping internal scratch paths) or fallback label
  assert.equal(resolveSessionTitle('>>>', '/Users/dev/orca-turn-metrics', 'Claude abcd1234'), 'orca-turn-metrics')
  assert.equal(
    resolveSessionTitle('>>>', 'C:\\Users\\ASUS\\AppData\\Roaming\\orca\\chat-scratch\\2487998', 'Antigravity 12345678'),
    'Antigravity 12345678'
  )
  assert.equal(resolveSessionTitle('>>>', undefined, 'Codex 87654321'), 'Codex 87654321')
})

test('Adapters skip noisy Turn 1 prompts in favor of Turn 2 human message and fall back cleanly', async () => {
  await withTempDir((dir) => {
    clearAntigravityCache()
    clearClaudeCache()
    clearCodexCache()
    clearPiCache()
    clearHermesFileCaches()
    const now = Date.now()
    const iso = (ms: number) => new Date(ms).toISOString()

    // Claude: Turn 1 is ">>>", Turn 2 has "[Orca: ...] 修复分页问题"
    const claudeFile = path.join(dir, 'claude-noise.jsonl')
    fs.writeFileSync(
      claudeFile,
      [
        JSON.stringify({ type: 'user', timestamp: iso(now - 5000), sessionId: 'c-noise', cwd: '/repo/app', message: { role: 'user', content: '>>>' } }),
        JSON.stringify({ type: 'assistant', timestamp: iso(now - 4000), sessionId: 'c-noise', message: { id: 'm1', model: 'claude-sonnet-4-5', usage: { input_tokens: 1000, output_tokens: 100 } } }),
        JSON.stringify({ type: 'user', timestamp: iso(now - 3000), sessionId: 'c-noise', cwd: '/repo/app', message: { role: 'user', content: '[Orca: active tab]\n修复分页问题' } }),
        JSON.stringify({ type: 'assistant', timestamp: iso(now - 2000), sessionId: 'c-noise', message: { id: 'm2', model: 'claude-sonnet-4-5', usage: { input_tokens: 1200, cache_read_input_tokens: 1000, output_tokens: 120 } } })
      ].join('\n') + '\n',
      'utf8'
    )
    const cParsed = parseClaudeFile(claudeFile, now)
    assert.ok(cParsed)
    assert.equal(cParsed.title, '修复分页问题')
    assert.equal(cParsed.turnCount, 2)

    // Codex: Turn 1 is Orca bootstrap, Turn 2 is real prompt
    const codexFile = path.join(dir, 'rollout-11111111-1111-1111-1111-111111111119.jsonl')
    fs.writeFileSync(
      codexFile,
      [
        JSON.stringify({ type: 'session_meta', timestamp: iso(now - 6000), payload: { id: '11111111-1111-1111-1111-111111111119', cwd: '/repo/codex-proj' } }),
        JSON.stringify({ type: 'event_msg', timestamp: iso(now - 5500), payload: { type: 'user_message', message: 'Orca: you were just created. Start your first-run.' } }),
        JSON.stringify({ type: 'event_msg', timestamp: iso(now - 4000), payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 2000, cached_input_tokens: 0, output_tokens: 100 }, total_token_usage: { total_tokens: 2100 } } } }),
        JSON.stringify({ type: 'event_msg', timestamp: iso(now - 3000), payload: { type: 'user_message', message: '[Your SOUL.md was updated]\nClean up CSS tokens' } }),
        JSON.stringify({ type: 'event_msg', timestamp: iso(now - 1000), payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 2500, cached_input_tokens: 1800, output_tokens: 150 }, total_token_usage: { total_tokens: 4750 } } } })
      ].join('\n') + '\n',
      'utf8'
    )
    const cdxParsed = parseCodexFile(codexFile, now)
    assert.ok(cdxParsed)
    assert.equal(cdxParsed.title, 'Clean up CSS tokens')

    // Antigravity: Turn 1 has <USER_REQUEST> with >>> only, Turn 2 has real prompt
    const agyLogs = path.join(dir, 'brain', 'agy-noise-1', '.system_generated', 'logs')
    fs.mkdirSync(agyLogs, { recursive: true })
    const agyFile = path.join(agyLogs, 'transcript.jsonl')
    fs.writeFileSync(
      agyFile,
      [
        JSON.stringify({ type: 'USER_INPUT', step_index: 1, created_at: iso(now - 5000), content: '<USER_REQUEST>>>></USER_REQUEST>' }),
        JSON.stringify({ type: 'MODEL_RESPONSE', step_index: 2, created_at: iso(now - 4000), model: 'gemini-2.5-pro', input_tokens: 1000, output_tokens: 100 }),
        JSON.stringify({ type: 'USER_INPUT', step_index: 3, created_at: iso(now - 3000), content: '<USER_REQUEST>[Orca: ctx]\nAudit SQLite query latency</USER_REQUEST>' }),
        JSON.stringify({ type: 'MODEL_RESPONSE', step_index: 4, created_at: iso(now - 2000), model: 'gemini-2.5-pro', input_tokens: 1000, cache_read_tokens: 1000, output_tokens: 120 })
      ].join('\n') + '\n',
      'utf8'
    )
    const agyParsed = parseAntigravityFile(agyFile, now)
    assert.ok(agyParsed)
    assert.equal(agyParsed.title, 'Audit SQLite query latency')

    // Gemini & pi pure-system session falls back cleanly to workspace basename instead of ">>>"
    const piFile = path.join(dir, 'pi-system-only.jsonl')
    fs.writeFileSync(
      piFile,
      [
        JSON.stringify({ type: 'session', cwd: '/repo/my-cool-app' }),
        JSON.stringify({ type: 'message', timestamp: iso(now - 3000), message: { role: 'user', content: 'Your owner gave no goal for it yet. Run no commands.', timestamp: now - 3000 } }),
        JSON.stringify({ type: 'message', timestamp: iso(now - 1000), message: { role: 'assistant', model: 'claude-sonnet-4-5', timestamp: now - 1000, durationMs: 1000, usage: { input: 1000, cacheRead: 0, output: 100, reasoning: 0 } } })
      ].join('\n') + '\n',
      'utf8'
    )
    const piParsed = parsePiFile(piFile, now)
    assert.ok(piParsed)
    assert.equal(piParsed.title, 'my-cool-app')

    const gemChats = path.join(dir, 'gem-proj', 'chats')
    fs.mkdirSync(gemChats, { recursive: true })
    fs.writeFileSync(path.join(dir, 'gem-proj', '.project_root'), '/repo/gem-service', 'utf8')
    const gemFile = path.join(gemChats, 'session-noise.json')
    fs.writeFileSync(
      gemFile,
      JSON.stringify({
        sessionId: 'gem-noise-1',
        startTime: iso(now - 4000),
        messages: [
          { type: 'user', timestamp: iso(now - 3500), content: '>>>' },
          { type: 'gemini', timestamp: iso(now - 2500), model: 'gemini-2.5-pro', tokens: { input: 1000, cached: 0, output: 100 } },
          { type: 'user', timestamp: iso(now - 2000), content: 'Refactor auth middleware' },
          { type: 'gemini', timestamp: iso(now - 1000), model: 'gemini-2.5-pro', tokens: { input: 1500, cached: 1000, output: 150 } }
        ]
      }),
      'utf8'
    )
    const gemParsed = parseGeminiFile(gemFile, now)
    assert.ok(gemParsed)
    assert.equal(gemParsed.title, 'Refactor auth middleware')
  })
})

test('Adjacent-turn net context delta and cross-model cache-miss false positive guard work accurately', () => {
  const makeTurn = (turnIndex: number, overrides: Partial<TurnMetric>): TurnMetric => ({
    turnIndex,
    startedAt: turnIndex * 10_000,
    endedAt: turnIndex * 10_000 + 1000,
    input: 0,
    cached: 0,
    cacheWrite: 0,
    output: 500,
    reasoning: 0,
    ttftMs: 500,
    genMs: 500,
    durMs: 1000,
    tps: 50,
    live: false,
    ...overrides
  })

  // 1. Cross-model switch MUST NOT trigger cacheExpiredTokens, while same-model (even with vendor/date suffix) MUST
  const turns = annotateCacheExpiryTurns([
    makeTurn(1, { model: 'anthropic/claude-sonnet-4-5-20250929', input: 59_500, cached: 0, output: 500, endContextTokens: 60_000 }),
    // Switch to gpt-5-codex: 0 cached on 61k prompt -> MUST NOT flag cacheExpiredTokens!
    makeTurn(2, { model: 'gpt-5-codex', input: 61_000, cached: 0, output: 500, endContextTokens: 61_500 }),
    // Same model (different provider/date wrapper): 0 cached on 62k prompt -> MUST flag!
    makeTurn(3, { model: 'openai/gpt-5-codex-2026-01-01', input: 62_000, cached: 0, output: 500, endContextTokens: 62_500 })
  ])
  assert.equal(turns[1].cacheExpiredTokens, undefined, 'Cross-model switch must not be flagged as cache expiry')
  assert.equal(turns[2].cacheExpiredTokens, 61_500, 'Same normalized model cache drop must still be caught')

  // 2. Context net delta: growth (+12.4k), surge (+38.5k), /compact drop (-48.2k), cross-model skipped
  const deltaTurns = annotateTurnContextDeltas([
    makeTurn(1, { model: 'gpt-5-codex', endContextTokens: 20_000 }),
    makeTurn(2, { model: 'gpt-5-codex', endContextTokens: 32_400 }), // +12,400
    makeTurn(3, { model: 'gpt-5-codex', endContextTokens: 70_900 }), // +38,500
    makeTurn(4, { model: 'gpt-5-codex', endContextTokens: 22_700 }), // -48,200 (/compact)
    makeTurn(5, { model: 'claude-sonnet-4-5', endContextTokens: 28_000 }) // cross-model -> undefined
  ])
  assert.equal(deltaTurns[0].contextDeltaTokens, undefined)
  assert.equal(deltaTurns[1].contextDeltaTokens, 12_400)
  assert.equal(deltaTurns[2].contextDeltaTokens, 38_500)
  assert.equal(deltaTurns[3].contextDeltaTokens, -48_200)
  assert.equal(deltaTurns[4].contextDeltaTokens, undefined)

  // 3. Synthetic turns (skipCacheExpiryDetection: true) must NOT fabricate contextDeltaTokens
  const synthetic = buildSessionMetrics({
    source: 'hermes',
    sessionId: 'synth-1',
    title: 'Synthetic',
    updatedAt: 100_000,
    turnCount: 2,
    skipCacheExpiryDetection: true,
    steps: [
      { turnIndex: 1, startedAt: 1000, endedAt: 2000, model: 'gpt-5-codex', input: 10_000, cached: 0, cacheWrite: 0, output: 500, reasoning: 0 },
      { turnIndex: 2, startedAt: 3000, endedAt: 4000, model: 'gpt-5-codex', input: 50_000, cached: 0, cacheWrite: 0, output: 500, reasoning: 0 }
    ]
  })
  assert.ok(synthetic)
  assert.equal(synthetic.turns[0].contextDeltaTokens, undefined)
  assert.equal(synthetic.turns[1].contextDeltaTokens, undefined)
})

test('Logged-only context window limit parses explicit Codex model_context_window and never guesses on unlogged sessions', async () => {
  await withTempDir((dir) => {
    clearCodexCache()
    clearClaudeCache()
    const now = Date.now()

    const withLimit = writeCodexSessionFile(dir, '11111111-2222-3333-4444-555555555555', now, 'With window', {
      contextWindow: 200_000
    })
    const parsedWith = parseCodexFile(withLimit, now)
    assert.ok(parsedWith)
    assert.equal(parsedWith.contextWindowTokens, 200_000)

    const withoutLimit = writeCodexSessionFile(dir, '11111111-2222-3333-4444-666666666666', now, 'Without window')
    const parsedWithout = parseCodexFile(withoutLimit, now)
    assert.ok(parsedWithout)
    assert.equal(parsedWithout.contextWindowTokens, undefined, 'Never guess context window when not logged')

    const claudeFile = writeClaudeSessionFile(dir, 'claude-no-limit', now, 'Claude normal')
    const parsedClaude = parseClaudeFile(claudeFile, now)
    assert.ok(parsedClaude)
    assert.equal(parsedClaude.contextWindowTokens, undefined, 'Claude logs have no window limit -> must remain undefined')
  })
})

function createLivePanelHarness(opts: {
  initialLocalStorage?: Record<string, string>
  rpcHandler?: (name: string, input: unknown) => Promise<unknown>
} = {}) {
  const repoDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const i18nCode = fs.readFileSync(path.join(repoDir, 'panel', 'i18n.js'), 'utf8')
  const appCode = fs.readFileSync(path.join(repoDir, 'panel', 'app.js'), 'utf8')

  const makeNode = (id = '') => {
    const classes = new Set<string>()
    const attrs = new Map<string, string>()
    const listeners = new Map<string, Array<(ev: any) => unknown>>()
    const node: any = {
      id,
      textContent: '',
      innerHTML: '',
      title: '',
      checked: false,
      style: { setProperty: () => undefined },
      dataset: {},
      children: [] as any[],
      className: '',
      parentNode: null as any,
      classList: {
        add: (...c: string[]) => c.forEach((x) => classes.add(x)),
        remove: (...c: string[]) => c.forEach((x) => classes.delete(x)),
        toggle: (c: string, force?: boolean) => {
          const on = force === undefined ? !classes.has(c) : Boolean(force)
          if (on) classes.add(c)
          else classes.delete(c)
          return on
        },
        contains: (c: string) => classes.has(c)
      },
      setAttribute: (k: string, v: string) => attrs.set(k, String(v)),
      getAttribute: (k: string) => attrs.get(k) ?? null,
      removeAttribute: (k: string) => attrs.delete(k),
      addEventListener: (ev: string, fn: (e: any) => unknown) => {
        const list = listeners.get(ev) || []
        list.push(fn)
        listeners.set(ev, list)
      },
      removeEventListener: () => undefined,
      dispatch: async (ev: string, payload: any = {}) => {
        for (const fn of listeners.get(ev) || []) {
          await fn(payload)
        }
      },
      querySelectorAll: () => [],
      querySelector: (sel: string) => {
        if (sel === '.collapse-chevron') {
          if (!node._chevron) node._chevron = makeNode(`${id}-chev`)
          return node._chevron
        }
        return null
      },
      appendChild: (c: any) => {
        c.parentNode = node
        node.children.push(c)
        return c
      },
      insertBefore: (c: any, ref: any) => {
        c.parentNode = node
        const idx = ref ? node.children.indexOf(ref) : -1
        if (idx >= 0) node.children.splice(idx, 0, c)
        else node.children.push(c)
        return c
      },
      remove: () => undefined
    }
    return node
  }

  const elements = new Map<string, any>()
  const getEl = (id: string) => {
    let n = elements.get(id)
    if (!n) {
      n = makeNode(id)
      elements.set(id, n)
    }
    return n
  }
  const docEl = makeNode('html')
  const ls = new Map<string, string>(Object.entries(opts.initialLocalStorage || {}))

  const sandbox: any = {
    URLSearchParams,
    console,
    Date,
    Math,
    Number,
    String,
    Array,
    Object,
    Map,
    Set,
    Promise,
    JSON,
    Intl,
    encodeURIComponent,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => undefined,
    performance: { now: () => 0 },
    matchMedia: () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }),
    navigator: { language: 'en-US', languages: ['en-US'] },
    localStorage: {
      getItem: (k: string) => ls.get(k) ?? null,
      setItem: (k: string, v: string) => ls.set(k, String(v))
    },
    getComputedStyle: () => ({ getPropertyValue: () => '', visibility: 'visible', color: 'rgb(0,0,0)' }),
    document: {
      documentElement: docEl,
      title: '',
      hidden: false,
      visibilityState: 'visible',
      body: makeNode('body'),
      getElementById: getEl,
      querySelectorAll: () => [],
      createElement: () => makeNode(),
      addEventListener: () => undefined,
      removeEventListener: () => undefined
    },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    location: { search: '' },
    innerWidth: 340,
    innerHeight: 680
  }
  if (opts.rpcHandler) {
    sandbox.orca = {
      locale: 'en-US',
      on: () => ({ dispose() {} }),
      plugin: {
        on: () => ({ dispose() {} }),
        request: (name: string, input: unknown) => opts.rpcHandler!(name, input)
      }
    }
  }
  sandbox.window = sandbox
  sandbox.globalThis = sandbox

  vm.runInNewContext(i18nCode, sandbox, { filename: 'panel/i18n.js' })
  vm.runInNewContext(appCode, sandbox, { filename: 'panel/app.js' })

  return { ui: sandbox.TurnMetricsUI, getEl, ls }
}

test('Live Session UI renders turn context delta pills, logged-only context window bar, and honest miss wording in EN & ZH', () => {
  const { ui, getEl } = createLivePanelHarness()
  try {
    const t0 = 1_700_000_000_000
    const sess: SessionMetrics = {
      key: 'codex:s-delta',
      source: 'codex',
      sessionId: 's-delta',
      title: 'Context delta & window test',
      model: 'gpt-5-codex',
      updatedAt: t0,
      running: false,
      turnCount: 4,
      contextWindowTokens: 200_000,
      totals: {
        input: 50_000,
        cached: 150_000,
        cacheWrite: 0,
        output: 4_000,
        reasoning: 0,
        totalTokens: 204_000,
        cachePct: 75
      },
      latestTurn: {
        turnIndex: 4,
        startedAt: t0 - 3000,
        endedAt: t0,
        model: 'gpt-5-codex',
        input: 1000,
        cached: 79_000,
        cacheWrite: 0,
        output: 500,
        reasoning: 0,
        ttftMs: 900,
        genMs: 1500,
        durMs: 2400,
        tps: 80,
        live: false,
        endContextTokens: 80_500,
        contextDeltaTokens: -48_200
      },
      latestContext: {
        input: 1000,
        cached: 79_000,
        cacheWrite: 0,
        output: 500,
        reasoning: 0,
        totalTokens: 80_500,
        cachePct: 99
      },
      avgTps: 80,
      avgTtftMs: 900,
      turns: [
        {
          turnIndex: 4,
          startedAt: t0 - 3000,
          endedAt: t0,
          input: 1000,
          cached: 79_000,
          cacheWrite: 0,
          output: 500,
          reasoning: 0,
          ttftMs: 900,
          genMs: 1500,
          durMs: 2400,
          tps: 80,
          live: false,
          endContextTokens: 80_500,
          contextDeltaTokens: -48_200
        },
        {
          turnIndex: 3,
          startedAt: t0 - 20_000,
          endedAt: t0 - 17_000,
          input: 45_000,
          cached: 2000,
          cacheWrite: 0,
          output: 500,
          reasoning: 0,
          ttftMs: 1100,
          genMs: 1500,
          durMs: 2600,
          tps: 75,
          live: false,
          endContextTokens: 128_700,
          contextDeltaTokens: 38_500,
          cacheExpiredTokens: 45_000
        },
        {
          turnIndex: 2,
          startedAt: t0 - 40_000,
          endedAt: t0 - 37_000,
          input: 12_400,
          cached: 77_000,
          cacheWrite: 0,
          output: 800,
          reasoning: 0,
          ttftMs: 800,
          genMs: 1200,
          durMs: 2000,
          tps: 85,
          live: false,
          endContextTokens: 90_200,
          contextDeltaTokens: 12_400
        },
        {
          turnIndex: 1,
          startedAt: t0 - 60_000,
          endedAt: t0 - 57_000,
          input: 5_000,
          cached: 72_000,
          cacheWrite: 0,
          output: 800,
          reasoning: 0,
          ttftMs: 700,
          genMs: 1200,
          durMs: 1900,
          tps: 85,
          live: false,
          endContextTokens: 77_800,
          contextDeltaTokens: 3_200 // < 10k -> hidden pill, surfaced in tooltip
        }
      ]
    }
    const health = computeCacheHealth(sess, { nowMs: t0 + 60_000, cacheTtlMinutes: 5, compactRecommendK: 120 })
    const makePayload = (lang: 'en' | 'zh', s: SessionMetrics | null): MetricsStatePayload => ({
      updatedAt: t0 + 60_000,
      focusedWorkspace: null,
      config: makeDefaultConfig({ language: lang }),
      resolvedLanguage: lang,
      selectedKey: s?.key || null,
      pinnedKey: null,
      followMode: 'workspace-recent',
      active: s,
      cacheHealth: health,
      sessions: s ? [s] : [],
      collapsedSections: [],
      statusBarText: formatStatusBarText(s, 'session', false, lang, health),
      statusBarTone: 'accent'
    })

    // EN mode
    ui.render(makePayload('en', sess), { immediate: true })
    const rows = getEl('turnList').children
    assert.equal(rows.length, 4)

    // Turn 4: -48.2k compact shrink pill
    assert.equal(rows[0]._refs.deltaBadge.style.display, 'inline-flex')
    assert.equal(rows[0]._refs.deltaBadge.textContent, '-48.2k')
    assert.equal(rows[0]._refs.deltaBadge.className, 'turn-delta-badge is-shrink')
    assert.match(rows[0]._refs.deltaBadge.title, /Net context change -48\.2k tokens/)
    assert.doesNotMatch(rows[0]._refs.deltaBadge.title, CJK_RE)

    // Turn 3: +38.5k warning surge pill + honest "Likely miss" badge
    assert.equal(rows[1]._refs.deltaBadge.style.display, 'inline-flex')
    assert.equal(rows[1]._refs.deltaBadge.textContent, '+38.5k')
    assert.equal(rows[1]._refs.deltaBadge.className, 'turn-delta-badge is-surge')
    assert.equal(rows[1]._refs.coldBadge.textContent, 'Likely miss 45.0k')
    assert.match(rows[1]._refs.coldBadge.title, /Inferred from a sharp drop/)
    assert.doesNotMatch(rows[1]._refs.coldBadge.title, CJK_RE)

    // Turn 2: +12.4k subtle growth pill
    assert.equal(rows[2]._refs.deltaBadge.style.display, 'inline-flex')
    assert.equal(rows[2]._refs.deltaBadge.textContent, '+12.4k')
    assert.equal(rows[2]._refs.deltaBadge.className, 'turn-delta-badge is-grow')

    // Turn 1: +3.2k (< 10k) hidden pill, tooltip preserved on tokWrap
    assert.equal(rows[3]._refs.deltaBadge.style.display, 'none')
    assert.match(rows[3]._refs.tokWrap.title, /Net context change \+3\.2k tokens/)

    // Logged-only Context Window bar: 80.5k / 200.0k (40%) -> normal tint
    assert.equal(getEl('contextWindowRow').style.display, 'flex')
    assert.equal(getEl('contextWindowRow').className, 'ctx-window-row')
    assert.equal(getEl('contextWindowVal').textContent, '80.5k / 200.0k (40%)')
    assert.equal(getEl('contextWindowFill').style.width, '40%')
    assert.doesNotMatch(getEl('contextWindowRow').title, CJK_RE)

    // >= 75% warning tint, >= 85% danger tint
    ui.render(
      makePayload('en', {
        ...sess,
        latestTurn: { ...sess.latestTurn!, endContextTokens: 156_000 }
      }),
      { immediate: true }
    )
    assert.equal(getEl('contextWindowRow').className, 'ctx-window-row is-warn')
    assert.equal(getEl('contextWindowVal').textContent, '156.0k / 200.0k (78%)')

    ui.render(
      makePayload('en', {
        ...sess,
        latestTurn: { ...sess.latestTurn!, endContextTokens: 180_000 }
      }),
      { immediate: true }
    )
    assert.equal(getEl('contextWindowRow').className, 'ctx-window-row is-danger')
    assert.equal(getEl('contextWindowVal').textContent, '180.0k / 200.0k (90%)')

    // ZH mode copy
    ui.render(makePayload('zh', sess), { immediate: true })
    assert.equal(rows[1]._refs.coldBadge.textContent, '疑似未命中 45.0k')
    assert.match(rows[1]._refs.coldBadge.title, /推断/)
    assert.match(rows[1]._refs.deltaBadge.title, /本轮上下文净增 \+38\.5k/)
    assert.match(rows[0]._refs.deltaBadge.title, /本轮上下文净减 -48\.2k/)
    assert.match(getEl('contextWindowRow').title, /会话日志上报/)

    // Session without logged contextWindowTokens -> hides contextWindowRow completely
    const noWindow = { ...sess }
    delete noWindow.contextWindowTokens
    ui.render(makePayload('en', noWindow), { immediate: true })
    assert.equal(getEl('contextWindowRow').style.display, 'none')
  } finally {
    ui.disposePanel()
  }
})

test('Collapsible panel sections persist via orca.storage, sync via onDidChange, and survive cacheHealth re-renders', async () => {
  assert.deepEqual(normalizeCollapsedSections(['sessions', 'invalid', 'controls', 'sessions']), [
    'controls',
    'sessions'
  ])
  assert.deepEqual(ALL_COLLAPSIBLE_SECTIONS, ['controls', 'cacheHealth', 'turns', 'sessions'])

  // 1. Worker storage persistence + broadcast + onDidChange sync
  const storageMap = new Map<string, unknown>([['ui.collapsedSections', ['controls']]])
  const storageListeners: Array<(change: { key: string }) => void> = []
  const rpcHandlers = new Map<string, (input: unknown) => Promise<unknown>>()
  const postedStates: MetricsStatePayload[] = []

  const settingsStore: Record<string, unknown> = {
    language: 'en',
    enableAntigravity: false,
    enableClaude: false,
    enableCodex: false,
    enableOpenCode: false,
    enableGemini: false,
    enablePi: false,
    enableHermes: false
  }
  const mockOrca: any = {
    api: { major: 1, minor: 10 },
    settings: {
      get: async () => ({ ...settingsStore }),
      set: async (k: string, v: unknown) => {
        settingsStore[k] = v
      },
      onDidChange: () => ({ dispose() {} })
    },
    storage: {
      get: async (k: string) => (storageMap.has(k) ? storageMap.get(k) : null),
      set: async (k: string, v: unknown) => {
        storageMap.set(k, v)
      },
      onDidChange: (fn: (change: { key: string }) => void) => {
        storageListeners.push(fn)
        return { dispose() {} }
      }
    },
    panels: {
      handle: (name: string, fn: (input: unknown) => Promise<unknown>) => {
        rpcHandlers.set(name, fn)
        return { dispose() {} }
      },
      post: (event: string, payload: unknown) => {
        if (event === 'metrics.updated') postedStates.push(payload as MetricsStatePayload)
      }
    },
    commands: { register: () => ({ dispose() {} }) },
    events: { on: () => ({ dispose() {} }) },
    host: {
      has: (m: string) => m === 'statusBar.update',
      call: async () => ({ ok: true })
    },
    log: () => undefined
  }

  activate(mockOrca)
  try {
    const getState = rpcHandlers.get('getState')!
    const setCollapsed = rpcHandlers.get('setCollapsedSections')!
    assert.ok(setCollapsed)

    const initial = (await getState(undefined)) as MetricsStatePayload
    assert.deepEqual(initial.collapsedSections, ['controls'])

    const updated = (await setCollapsed({
      collapsedSections: ['cacheHealth', 'turns', 'bogus']
    })) as MetricsStatePayload
    assert.deepEqual(updated.collapsedSections, ['cacheHealth', 'turns'])
    assert.deepEqual(storageMap.get('ui.collapsedSections'), ['cacheHealth', 'turns'])

    // External storage change (e.g. another surface) triggers reload & broadcast
    storageMap.set('ui.collapsedSections', ['sessions'])
    for (const fn of storageListeners) fn({ key: 'ui.collapsedSections' })
    await new Promise((r) => setTimeout(r, 25))
    const lastBroadcast = postedStates[postedStates.length - 1]
    assert.deepEqual(lastBroadcast?.collapsedSections, ['sessions'])
  } finally {
    deactivate()
  }

  // 2. Panel UI collapse interactions, aria-expanded, chevron swap, auto-expand on chConfigBtn, and cacheHealth tick preservation
  const rpcCalls: Array<{ name: string; input: unknown }> = []
  const t0 = 1_700_000_000_000
  const sess: SessionMetrics = {
    key: 'claude:c1',
    source: 'claude',
    sessionId: 'c1',
    title: 'Collapse test',
    model: 'claude-sonnet-4-5',
    updatedAt: t0,
    running: false,
    turnCount: 2,
    totals: { input: 2000, cached: 58_000, cacheWrite: 0, output: 1000, reasoning: 0, totalTokens: 61_000, cachePct: 97 },
    latestTurn: {
      turnIndex: 2,
      startedAt: t0 - 2000,
      endedAt: t0,
      input: 1000,
      cached: 58_000,
      cacheWrite: 0,
      output: 1000,
      reasoning: 0,
      ttftMs: 800,
      genMs: 1200,
      durMs: 2000,
      tps: 80,
      live: false
    },
    latestContext: { input: 1000, cached: 58_000, cacheWrite: 0, output: 1000, reasoning: 0, totalTokens: 60_000, cachePct: 98 },
    avgTps: 80,
    avgTtftMs: 800,
    turns: []
  }
  const health = computeCacheHealth(sess, { nowMs: t0 + 60_000, cacheTtlMinutes: 5, compactRecommendK: 120 })
  let savedCollapsed: string[] = []
  const makeState = (): MetricsStatePayload => ({
    updatedAt: t0 + 60_000,
    focusedWorkspace: null,
    config: makeDefaultConfig(),
    resolvedLanguage: 'en',
    selectedKey: sess.key,
    pinnedKey: null,
    followMode: 'workspace-recent',
    active: sess,
    cacheHealth: health,
    sessions: [sess],
    collapsedSections: [...savedCollapsed] as any,
    statusBarText: formatStatusBarText(sess, 'session', false, 'en', health),
    statusBarTone: 'accent'
  })

  const { ui, getEl, ls } = createLivePanelHarness({
    rpcHandler: async (name, input: any) => {
      rpcCalls.push({ name, input })
      if (name === 'getState') return makeState()
      if (name === 'setCollapsedSections') {
        savedCollapsed = normalizeCollapsedSections(input?.collapsedSections)
        return makeState()
      }
      return { ok: true }
    }
  })

  try {
    await new Promise((r) => setTimeout(r, 20))
    // Default: all 4 sections expanded
    assert.deepEqual([...ui.getCollapsedSections()], [])
    assert.equal(getEl('turnsCollapseBtn').getAttribute('aria-expanded'), 'true')
    assert.equal(getEl('turnsCollapseBtn')._chevron.textContent, '▾')

    // Click to collapse cacheHealth & turns
    await getEl('cacheHealthCollapseBtn').dispatch('click')
    await getEl('turnsCollapseBtn').dispatch('click')
    assert.deepEqual([...ui.getCollapsedSections()], ['cacheHealth', 'turns'])
    assert.equal(getEl('cacheHealthCard').classList.contains('is-collapsed'), true)
    assert.equal(getEl('cacheHealthCollapseBtn').getAttribute('aria-expanded'), 'false')
    assert.equal(getEl('cacheHealthCollapseBtn')._chevron.textContent, '▸')
    assert.equal(getEl('turnsSection').classList.contains('is-collapsed'), true)
    assert.equal(JSON.parse(ls.get('orca-turn-metrics:collapsedSections') || '[]').join(','), 'cacheHealth,turns')

    // Live 1s cacheHealth re-render MUST preserve is-collapsed on cacheHealthCard!
    ui.renderCacheHealth(health, t0 + 90_000)
    assert.equal(
      getEl('cacheHealthCard').className.includes('is-collapsed'),
      true,
      'renderCacheHealth must preserve is-collapsed class'
    )

    // Clicking chConfigBtn while cacheHealth is collapsed auto-expands cacheHealth so editor is visible
    await getEl('chConfigBtn').dispatch('click')
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(ui.getCollapsedSections().includes('cacheHealth'), false)
    assert.equal(getEl('chConfigEditor').style.display, 'flex')

    // Verify setCollapsedSections RPC was called
    assert.ok(rpcCalls.some((c) => c.name === 'setCollapsedSections'))
  } finally {
    ui.disposePanel()
  }
})

test('v1.8.0 manifest keeps strictly unchanged read-only capabilities and status bar stays within 64/256 limits', () => {
  const repoDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const manifest = JSON.parse(fs.readFileSync(path.join(repoDir, 'orca-plugin.json'), 'utf8'))
  const pkg = JSON.parse(fs.readFileSync(path.join(repoDir, 'package.json'), 'utf8'))

  assert.equal(manifest.version, '1.8.0')
  assert.equal(pkg.version, '1.8.0')
  const capKinds = (manifest.capabilities || []).map((c: any) => c.kind).sort()
  assert.deepEqual(capKinds, [
    'agent:read',
    'history:read',
    'settings:own',
    'storage:own',
    'workspace:read'
  ])

  const sample: SessionMetrics = {
    key: 'codex:s-bar',
    source: 'codex',
    sessionId: 's-bar',
    title: 'Bar check',
    model: 'gpt-5-codex',
    updatedAt: Date.now(),
    running: false,
    turnCount: 12,
    contextWindowTokens: 200_000,
    totals: { input: 20_000, cached: 180_000, cacheWrite: 0, output: 10_000, reasoning: 4_000, totalTokens: 210_000, cachePct: 90 },
    latestTurn: {
      turnIndex: 12,
      startedAt: Date.now() - 4000,
      endedAt: Date.now(),
      input: 1000,
      cached: 79_000,
      cacheWrite: 0,
      output: 1200,
      reasoning: 600,
      ttftMs: 1400,
      genMs: 2000,
      durMs: 3400,
      tps: 112.5,
      live: false,
      endContextTokens: 80_600,
      contextDeltaTokens: 32_000
    },
    latestContext: { input: 1000, cached: 79_000, cacheWrite: 0, output: 1200, reasoning: 600, totalTokens: 81_200, cachePct: 99 },
    avgTps: 112.5,
    avgTtftMs: 1400,
    turns: []
  }

  for (const preset of ['minimal', 'standard', 'full', 'custom'] as const) {
    for (const lang of ['en', 'zh'] as const) {
      const text = formatStatusBarText(sample, 'session', true, lang, null, preset, DEFAULT_STATUS_BAR_SECTIONS)
      assert.ok(text.length <= STATUS_BAR_TEXT_MAX_LEN, `Status bar > 64: ${text}`)
      if (lang === 'en') assert.doesNotMatch(text, CJK_RE)

      const tip = buildStatusBarTooltip(sample, 'session', 'focused-session', 'sidebar', 'demo', lang, null)
      assert.ok(tip.length <= STATUS_BAR_TOOLTIP_MAX_LEN, `Tooltip > 256: ${tip}`)
      if (lang === 'en') assert.doesNotMatch(tip, CJK_RE)
    }
  }
})
