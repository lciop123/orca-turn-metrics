import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import {
  clearAntigravityCache,
  scanAntigravitySessions
} from '../src/adapters/antigravity.ts'
import { clearClaudeCache, parseClaudeFile } from '../src/adapters/claude.ts'
import { clearCodexCache, parseCodexFile } from '../src/adapters/codex.ts'
import {
  IncrementalJsonlCache,
  parseItemsCooperatively
} from '../src/adapters/common.ts'
import { clearDshCache } from '../src/adapters/dsh.ts'
import {
  clearExtraAgentsCache,
  parseKimiStateFile
} from '../src/adapters/extra-agents.ts'
import { collectAllSessionsAsync } from '../src/adapters/index.ts'
import { clearOpenCodeCache, scanOpenCodeSessions } from '../src/adapters/opencode.ts'
import { clearZcodeCache, scanZcodeSessions } from '../src/adapters/zcode.ts'
import { createPopoverController } from '../src/popover.ts'
import type { MetricsStatePayload, PluginConfig, SessionMetrics } from '../src/protocol.ts'
import {
  MAX_CACHE_CHUNKS,
  MAX_STORAGE_CHUNK_BYTES,
  MAX_STORAGE_TOTAL_BYTES,
  PERSISTENT_SESSION_CACHE_META_KEY,
  PERSISTENT_SESSION_CACHE_STORAGE_KEY,
  PERSISTENT_SESSION_CACHE_VERSION,
  PersistentSessionCache,
  getPersistentSessionCacheChunkKey,
  persistentSessionCache
} from '../src/session-cache.ts'
import activate, { deactivate } from '../src/worker.ts'

const req = createRequire(import.meta.url)
const REPO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CJK_RE = /[\u3400-\u9FFF\uF900-\uFAFF]/

async function withTempDir(fn: (dir: string) => Promise<void> | void): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-tm-v113-'))
  try {
    await fn(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

function makeAllDisabledSettings(enable: string[] = []): Record<string, unknown> {
  const map: Record<string, unknown> = {
    enableAntigravity: false,
    enableClaude: false,
    enableCodex: false,
    enableOpenCode: false,
    enableGemini: false,
    enablePi: false,
    enableHermes: false,
    enableDsh: false,
    enableZcode: false,
    enableCopilot: false,
    enableOmp: false,
    enablePrimeAgent: false,
    enableOpenClaw: false,
    enableQoder: false,
    enableKimi: false,
    enableMuse: false,
    enableDevin: false,
    enableJcode: false,
    enableDroid: false,
    enableQwenCode: false
  }
  for (const key of enable) map[key] = true
  return map
}

function makeSampleConfig(enabled: Partial<PluginConfig['enabledSources']> = {}): PluginConfig {
  return {
    clickOpenMode: 'sidebar',
    defaultPanelTab: 'history',
    popoverAutoClose: true,
    tokenScope: 'session',
    statusBarPreset: 'full',
    statusBarSections: ['tokens', 'cache', 'reasoning', 'turns', 'ttft', 'speed', 'duration'],
    panelTheme: 'auto',
    language: 'en',
    showAgentPrefix: false,
    pollIntervalSec: 3,
    enableCacheExpiryWarning: true,
    cacheTtlMinutes: 0,
    compactRecommendK: 120,
    opencodeDbPath: '',
    piSessionsPath: '',
    hermesStatePath: '',
    dshSessionsPath: '',
    zcodeDbPath: '',
    customModelRates: '',
    enabledSources: {
      antigravity: false,
      claude: false,
      codex: false,
      opencode: false,
      gemini: false,
      pi: false,
      hermes: false,
      dsh: false,
      zcode: false,
      copilot: false,
      omp: false,
      'prime-agent': false,
      openclaw: false,
      qoder: false,
      kimi: false,
      muse: false,
      devin: false,
      jcode: false,
      droid: false,
      'qwen-code': false,
      ...enabled
    }
  }
}

function makeClaudeTranscriptLines(sessionId: string, turns: number, startMs: number): string {
  const lines: string[] = []
  for (let i = 1; i <= turns; i++) {
    const tUser = new Date(startMs + i * 20_000).toISOString()
    const tAsst = new Date(startMs + i * 20_000 + 3_000).toISOString()
    lines.push(
      JSON.stringify({
        type: 'user',
        sessionId,
        cwd: '/tmp/proj-v113',
        timestamp: tUser,
        message: { role: 'user', content: `Turn ${i} prompt` }
      })
    )
    lines.push(
      JSON.stringify({
        type: 'assistant',
        sessionId,
        cwd: '/tmp/proj-v113',
        timestamp: tAsst,
        requestId: `req-${i}`,
        message: {
          id: `msg-${i}`,
          model: 'claude-sonnet-4-5',
          stop_reason: 'end_turn',
          usage: {
            input_tokens: 1000,
            cache_read_input_tokens: 4000,
            cache_creation_input_tokens: 200,
            output_tokens: 300
          }
        }
      })
    )
  }
  return lines.join('\n') + '\n'
}

/* ============================================================================
 * P0 #1: Antigravity Direct 2-Level Discovery
 * ========================================================================== */

test('v1.13.0 P0 #1: Antigravity 2-level discovery finds transcripts, ignores deep steps/scratch, and detects new convs & appends', async () => {
  await withTempDir((homeDir) => {
    clearAntigravityCache()
    persistentSessionCache.clear()

    const brainDir = path.join(homeDir, '.gemini', 'antigravity-cli', 'brain')
    const conv1Logs = path.join(brainDir, 'conv-1', '.system_generated', 'logs')
    const conv2Logs = path.join(brainDir, 'conv-2', '.system_generated', 'logs')
    const deepNoise = path.join(brainDir, 'conv-1', '.system_generated', 'steps', '999', 'nested')
    const scratchNoise = path.join(brainDir, 'conv-1', 'scratch', 'repo', 'deep')
    fs.mkdirSync(conv1Logs, { recursive: true })
    fs.mkdirSync(conv2Logs, { recursive: true })
    fs.mkdirSync(deepNoise, { recursive: true })
    fs.mkdirSync(scratchNoise, { recursive: true })

    const nowIso = new Date(Date.now() - 30_000).toISOString()
    const line1 =
      JSON.stringify({ type: 'USER_INPUT', created_at: nowIso, content: 'Fix startup perf' }) +
      '\n' +
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: nowIso,
        model: 'gemini-3-pro',
        input_tokens: 1200,
        cache_read_tokens: 8000,
        output_tokens: 450
      }) +
      '\n'

    // conv-1 has BOTH transcript_full.jsonl (preferred) and transcript.jsonl
    fs.writeFileSync(path.join(conv1Logs, 'transcript.jsonl'), line1)
    fs.writeFileSync(path.join(conv1Logs, 'transcript_full.jsonl'), line1)
    // conv-2 has only transcript.jsonl
    fs.writeFileSync(path.join(conv2Logs, 'transcript.jsonl'), line1)
    // Deep decoy transcripts inside steps/ and scratch/ must NEVER be read or walked
    fs.writeFileSync(path.join(deepNoise, 'transcript_full.jsonl'), line1)
    fs.writeFileSync(path.join(scratchNoise, 'transcript_full.jsonl'), line1)

    const readdirPaths: string[] = []
    const origReaddir = fs.readdirSync
    ;(fs as any).readdirSync = function (p: fs.PathLike, ...rest: unknown[]) {
      readdirPaths.push(String(p))
      return (origReaddir as any).call(this, p, ...rest)
    }
    try {
      const first = scanAntigravitySessions(homeDir, 24)
      assert.equal(first.length, 2)
      assert.deepEqual(
        first.map((s) => s.sessionId).sort(),
        ['conv-1', 'conv-2']
      )
      // Must NOT recurse into .system_generated/steps or scratch!
      assert.equal(
        readdirPaths.some((p) => p.includes('steps') || p.includes('scratch')),
        false,
        `Antigravity 2-level scanner must not walk deep subdirs, walked: ${readdirPaths.join(', ')}`
      )

      // Warm scan: zero readdir calls on brainDir when unchanged
      readdirPaths.length = 0
      const warm = scanAntigravitySessions(homeDir, 24)
      assert.equal(warm.length, 2)
      assert.equal(readdirPaths.length, 0, 'Warm 2-level scan should perform 0 readdirSync when brainDir unchanged')

      // Live append to conv-1 transcript_full.jsonl must be detected immediately on warm poll
      const extraIso = new Date(Date.now() - 5_000).toISOString()
      fs.appendFileSync(
        path.join(conv1Logs, 'transcript_full.jsonl'),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: extraIso,
          model: 'gemini-3-pro',
          input_tokens: 300,
          cache_read_tokens: 2000,
          output_tokens: 150
        }) + '\n'
      )
      const afterAppend = scanAntigravitySessions(homeDir, 24)
      const c1 = afterAppend.find((s) => s.sessionId === 'conv-1')
      assert.ok(c1)
      assert.equal(c1.totals.output, 600)

      // Brand-new conv-3 created empty first, then transcript arrives later (pendingConvDirs path)
      const conv3Dir = path.join(brainDir, 'conv-3')
      fs.mkdirSync(conv3Dir, { recursive: true })
      const whilePending = scanAntigravitySessions(homeDir, 24)
      assert.equal(whilePending.length, 2)

      const conv3Logs = path.join(conv3Dir, '.system_generated', 'logs')
      fs.mkdirSync(conv3Logs, { recursive: true })
      fs.writeFileSync(path.join(conv3Logs, 'transcript_full.jsonl'), line1)
      const afterConv3Ready = scanAntigravitySessions(homeDir, 24)
      assert.equal(afterConv3Ready.length, 3)
      assert.ok(afterConv3Ready.some((s) => s.sessionId === 'conv-3'))
    } finally {
      ;(fs as any).readdirSync = origReaddir
      clearAntigravityCache()
    }
  })
})

/* ============================================================================
 * P0 #2 & P1 #6: 512 LRU Cap, 64 Hot-State Pool & Large-File Boundary Fingerprint
 * ========================================================================== */

test('v1.13.0 P0 #2 & P1 #6: IncrementalJsonlCache keeps 512 results, caps hot state at 64, and verifies >64KB files via O(1) boundary fingerprint', async () => {
  await withTempDir((dir) => {
    let readCalls = 0
    let bytesReadTotal = 0
    const trackedReadSync: typeof fs.readSync = ((fd: number, buf: any, off: number, len: number, pos: number | null) => {
      readCalls++
      const n = fs.readSync(fd, buf, off, len, pos)
      bytesReadTotal += Math.max(0, n)
      return n
    }) as typeof fs.readSync

    const cache = new IncrementalJsonlCache<{ lines: number }, { lines: number }>({
      maxEntries: 512,
      maxHotStateEntries: 64,
      createState: () => ({ lines: 0 }),
      cloneState: (s) => ({ lines: s.lines }),
      feedLine: (s) => {
        s.lines += 1
      },
      buildResult: (s) => ({ lines: s.lines }),
      readSync: trackedReadSync
    })

    // Create 180 small files (> old 150 cap, > 64 hot-state cap)
    const files: string[] = []
    for (let i = 0; i < 180; i++) {
      const f = path.join(dir, `f-${i}.jsonl`)
      fs.writeFileSync(f, `{"i":${i}}\n`)
      files.push(f)
      const st = fs.statSync(f)
      const res = cache.parse(f, st.mtimeMs)
      assert.equal(res?.lines, 1)
    }

    assert.equal(cache.size, 180, 'All 180 files must remain cached under 512 cap (no thrashing)')
    assert.equal(cache.getHotStateCount(), 64, 'Mutable parse state must be bounded to 64 hottest files')

    // Re-parsing all 180 unchanged files must be 100% hit with 0 disk reads
    readCalls = 0
    for (const f of files) {
      const st = fs.statSync(f)
      const res = cache.parse(f, st.mtimeMs)
      assert.equal(res?.lines, 1)
      assert.equal(cache.getLastReadMode(f), 'hit')
    }
    assert.equal(readCalls, 0)

    // Appending to a demoted cold file (f-0) falls back cleanly to full parse & re-promotes
    fs.appendFileSync(files[0], '{"i":999}\n')
    const st0 = fs.statSync(files[0])
    const res0 = cache.parse(files[0], st0.mtimeMs)
    assert.equal(res0?.lines, 2)
    assert.equal(cache.getLastReadMode(files[0]), 'full')

    // Large file (> 64 KB) uses O(1) head+tail boundary fingerprint on append
    const bigFile = path.join(dir, 'big.jsonl')
    const pad = 'x'.repeat(2000)
    let bigContent = ''
    for (let i = 0; i < 60; i++) {
      bigContent += JSON.stringify({ i, pad }) + '\n' // ~122 KB total
    }
    fs.writeFileSync(bigFile, bigContent)
    const bigSt1 = fs.statSync(bigFile)
    assert.ok(bigSt1.size > 100_000)
    const bigRes1 = cache.parse(bigFile, bigSt1.mtimeMs)
    assert.equal(bigRes1?.lines, 60)

    // Append 1 small line -> incremental mode must read ONLY boundary (32 KB) + delta (~2 KB), NOT 122 KB!
    readCalls = 0
    bytesReadTotal = 0
    fs.appendFileSync(bigFile, JSON.stringify({ i: 60, pad: 'delta' }) + '\n')
    const bigSt2 = fs.statSync(bigFile)
    const bigRes2 = cache.parse(bigFile, bigSt2.mtimeMs)
    assert.equal(bigRes2?.lines, 61)
    assert.equal(cache.getLastReadMode(bigFile), 'incremental')
    assert.ok(
      bytesReadTotal < 60_000,
      `Expected O(1) boundary read (<60KB) on 122KB append, got ${bytesReadTotal} bytes`
    )

    // Tamper with head bytes while growing file -> must detect mismatch and fall back to 'full'
    const buf = fs.readFileSync(bigFile)
    buf[10] = buf[10] === 0x58 ? 0x59 : 0x58
    fs.writeFileSync(bigFile, Buffer.concat([buf, Buffer.from('{"i":61}\n')]))
    const bigSt3 = fs.statSync(bigFile)
    const bigRes3 = cache.parse(bigFile, bigSt3.mtimeMs)
    assert.equal(bigRes3?.lines, 62)
    assert.equal(cache.getLastReadMode(bigFile), 'full')
  })
})

/* ============================================================================
 * P0 #3: Versioned Persistent Summary Cache + On-Demand Compaction Hydration
 * ========================================================================== */

test('v1.13.0 P0 #3: PersistentSessionCache validates version/sig/corruption and hydrates compacted turns on focus/pin', async () => {
  await withTempDir(async (dir) => {
    clearClaudeCache()
    persistentSessionCache.clear()

    // 1. Unit-level validation: version mismatch, corrupt payload, minAgeMs guard, compaction round-trip
    const localCache = new PersistentSessionCache({ minAgeMs: 10_000 })
    assert.equal(localCache.loadFromStorage(null), false)
    assert.equal(localCache.loadFromStorage({ version: 999, entries: [] }), false)
    assert.equal(localCache.loadFromStorage('corrupt-string'), false)

    const projectDir = path.join(dir, '.claude', 'projects', 'demo')
    fs.mkdirSync(projectDir, { recursive: true })
    const oldFile = path.join(projectDir, 'sess-old-turns.jsonl')
    const oldTs = Date.now() - 3 * 86_400_000
    fs.writeFileSync(oldFile, makeClaudeTranscriptLines('sess-old-turns', 6, oldTs))
    // Backdate mtime by 1 hour so it qualifies as immutable (>=10s old)
    const pastDate = new Date(Date.now() - 3_600_000)
    fs.utimesSync(oldFile, pastDate, pastDate)

    const st = fs.statSync(oldFile)
    const fullParsed = parseClaudeFile(oldFile, st.mtimeMs)
    assert.ok(fullParsed)
    assert.equal(fullParsed.turnCount, 6)
    assert.equal(fullParsed.turns.length, 6)

    // Serialize WITHOUT sess-old-turns in keepFullTurnsKeys -> compacted to 1 turn
    const blob = persistentSessionCache.serializeForStorage(new Set())
    assert.equal(blob.version, PERSISTENT_SESSION_CACHE_VERSION)
    const serializedEntry = blob.entries.find((e) => e.session?.sessionId === 'sess-old-turns')
    assert.ok(serializedEntry)
    assert.equal(serializedEntry.compacted, true)
    assert.equal(serializedEntry.session?.turns.length, 1)
    assert.equal(serializedEntry.session?.turnCount, 6)
    assert.equal(serializedEntry.session?.totals.totalTokens, fullParsed.totals.totalTokens)
    assert.deepEqual(serializedEntry.session?.usageBuckets, fullParsed.usageBuckets)

    // Fresh worker startup with this persisted blob in orca.storage:
    // Focusing sess-old-turns MUST automatically hydrate all 6 turns on demand!
    clearClaudeCache()
    persistentSessionCache.clear()

    const prevHome = process.env.HOME
    const prevUserProfile = process.env.USERPROFILE
    process.env.HOME = dir
    process.env.USERPROFILE = dir
    const storageMap = new Map<string, unknown>([
      [PERSISTENT_SESSION_CACHE_STORAGE_KEY, blob]
    ])
    const rpcHandlers = new Map<string, (input?: unknown) => Promise<unknown>>()
    try {
      activate({
        settings: {
          get: async () => makeAllDisabledSettings(['enableClaude']),
          set: async () => {},
          onDidChange: () => ({ dispose() {} })
        },
        storage: {
          get: async (k: string) => storageMap.get(k),
          set: async (k: string, v: unknown) => {
            storageMap.set(k, v)
          },
          onDidChange: () => ({ dispose() {} })
        },
        panels: {
          handle: (n: string, fn: any) => {
            rpcHandlers.set(n, fn)
            return { dispose() {} }
          },
          post: () => {}
        },
        commands: { register: () => ({ dispose() {} }) },
        events: { on: () => ({ dispose() {} }) },
        host: {
          has: (m: string) => m === 'statusBar.update',
          call: async () => null
        },
        log: () => {}
      } as any)

      const state = (await rpcHandlers.get('getState')!()) as MetricsStatePayload
      assert.ok(state.active)
      assert.equal(state.active.sessionId, 'sess-old-turns')
      assert.equal(
        state.active.turns.length,
        6,
        'Compacted cached session MUST re-hydrate full 6 turns on demand when focused in Live Session'
      )
      assert.equal(state.active.totals.totalTokens, fullParsed.totals.totalTokens)
    } finally {
      deactivate()
      clearClaudeCache()
      if (prevHome === undefined) delete process.env.HOME
      else process.env.HOME = prevHome
      if (prevUserProfile === undefined) delete process.env.USERPROFILE
      else process.env.USERPROFILE = prevUserProfile
    }
  })
})

/* ============================================================================
 * P0 #4: Cooperative Yielding, Abort on Cancelled & Instant Idle Popover Close
 * ========================================================================== */

test('v1.13.0 P0 #4: Cooperative async loops yield/abort immediately and idle popover.close/dispose takes <40ms', async () => {
  // 1. parseItemsCooperatively yields to event loop & aborts cleanly when cancelled
  let cancelled = false
  let processed = 0
  let timerFiredMidLoop = false
  setImmediate(() => {
    timerFiredMidLoop = true
  })

  const items = Array.from({ length: 200 }, (_, i) => i)
  const out = await parseItemsCooperatively(
    items,
    (n) => {
      processed++
      // Busy burn ~1ms per item to trigger 4ms slice yield
      const end = Date.now() + 1
      while (Date.now() < end) {
        /* spin */
      }
      if (processed === 15) cancelled = true
      return n
    },
    { isCancelled: () => cancelled, yieldEveryMs: 4 }
  )
  assert.equal(timerFiredMidLoop, true, 'Cooperative loop must yield to event loop')
  assert.ok(out.length < 50, `Expected immediate abort after cancel, processed ${out.length}`)

  // 2. collectAllSessionsAsync aborts immediately when isCancelled is true
  const aborted = await collectAllSessionsAsync(makeSampleConfig({ antigravity: true }), os.tmpdir(), 24, [], 86400000, {
    isCancelled: () => true
  })
  assert.deepEqual(aborted, [])

  // 3. popover.close() and popover.dispose() have zero 120ms wait when idle (no SSE clients)
  const pop = createPopoverController({
    panelDir: path.join(REPO_DIR, 'panel'),
    rpc: async () => ({})
  })
  const t0 = Date.now()
  await pop.close()
  await pop.dispose()
  const elapsed = Date.now() - t0
  assert.ok(elapsed < 50, `Idle popover close+dispose should be instant (<50ms), took ${elapsed}ms`)
})

/* ============================================================================
 * P1 #5: Parallel Host RPCs & Two-Stage Focused Cold Start
 * ========================================================================== */

test('v1.13.0 P1 #5: resolveHostContext runs host RPCs in parallel and Stage 1 paints focused session before Stage 2', async () => {
  await withTempDir(async (dir) => {
    clearClaudeCache()
    clearCodexCache()
    persistentSessionCache.clear()

    // Create 1 focused Claude session and 1 background Codex session
    const claudeDir = path.join(dir, '.claude', 'projects', 'ws-a')
    const codexDir = path.join(dir, '.codex', 'sessions', '2026', '12', '22')
    fs.mkdirSync(claudeDir, { recursive: true })
    fs.mkdirSync(codexDir, { recursive: true })

    const nowMs = Date.now() - 60_000
    fs.writeFileSync(
      path.join(claudeDir, 'cc-focused-1.jsonl'),
      makeClaudeTranscriptLines('cc-focused-1', 2, nowMs)
    )
    const cdxIso = new Date(nowMs - 30_000).toISOString()
    fs.writeFileSync(
      path.join(codexDir, 'rollout-2026-12-22T10-00-00-11111111-1111-4111-8111-111111111111.jsonl'),
      [
        JSON.stringify({
          type: 'session_meta',
          timestamp: cdxIso,
          payload: { session_id: '11111111-1111-4111-8111-111111111111', cwd: '/tmp/other' }
        }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: cdxIso,
          payload: { type: 'task_started' }
        }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: cdxIso,
          payload: {
            type: 'token_count',
            info: {
              last_token_usage: { input_tokens: 500, cached_input_tokens: 100, output_tokens: 200 },
              total_token_usage: { total_tokens: 700 }
            }
          }
        })
      ].join('\n') + '\n'
    )

    let concurrentInFlight = 0
    let maxConcurrentRpc = 0
    const statusUpdates: string[] = []
    const broadcasts: MetricsStatePayload[] = []

    const prevHome = process.env.HOME
    const prevUserProfile = process.env.USERPROFILE
    process.env.HOME = dir
    process.env.USERPROFILE = dir
    const rpcHandlers = new Map<string, (input?: unknown) => Promise<unknown>>()
    try {
      activate({
        settings: {
          get: async () => makeAllDisabledSettings(['enableClaude', 'enableCodex']),
          set: async () => {},
          onDidChange: () => ({ dispose() {} })
        },
        storage: {
          get: async () => undefined,
          set: async () => {},
          onDidChange: () => ({ dispose() {} })
        },
        panels: {
          handle: (n: string, fn: any) => {
            rpcHandlers.set(n, fn)
            return { dispose() {} }
          },
          post: (ev: string, payload: any) => {
            if (ev === 'metrics.updated') broadcasts.push(payload)
          }
        },
        commands: { register: () => ({ dispose() {} }) },
        events: { on: () => ({ dispose() {} }) },
        host: {
          has: (m: string) =>
            ['workspace.readContext', 'workspace.list', 'agents.list', 'agent.listSessions', 'statusBar.update'].includes(
              m
            ),
          call: async (m: string, arg: any) => {
            if (m === 'statusBar.update') {
              statusUpdates.push(String(arg?.text || ''))
              return null
            }
            if (m === 'workspace.readContext') {
              return {
                workspaceId: 'ws-a',
                displayName: 'ws-a',
                activeAgent: 'claude',
                activeSessionId: 'cc-focused-1'
              }
            }
            if (m === 'workspace.list' || m === 'agents.list' || m === 'agent.listSessions') {
              concurrentInFlight++
              if (concurrentInFlight > maxConcurrentRpc) maxConcurrentRpc = concurrentInFlight
              await new Promise((r) => setTimeout(r, 25))
              concurrentInFlight--
              if (m === 'workspace.list') {
                return { workspaces: [{ id: 'ws-a', name: 'ws-a', path: '/tmp/proj-v113' }] }
              }
              return m === 'agents.list' ? { agents: [] } : { sessions: [] }
            }
            return null
          }
        },
        log: () => {}
      } as any)

      // Stage 1 resolves immediately with focused Claude session
      const stage1 = (await rpcHandlers.get('getState')!()) as MetricsStatePayload
      assert.ok(maxConcurrentRpc >= 2, `Host RPCs must run in parallel, saw maxConcurrent=${maxConcurrentRpc}`)
      assert.equal(stage1.active?.source, 'claude')
      assert.equal(stage1.active?.sessionId, 'cc-focused-1')
      assert.ok(statusUpdates.length >= 1, 'Stage 1 must push statusBar.update immediately')

      // Wait briefly for Stage 2 hydration to include background Codex session
      await new Promise((r) => setTimeout(r, 120))
      const afterStage2 = (await rpcHandlers.get('getState')!()) as MetricsStatePayload
      assert.equal(afterStage2.active?.sessionId, 'cc-focused-1')
      assert.ok(
        afterStage2.sessions.some((s) => s.source === 'codex'),
        'Stage 2 must asynchronously hydrate background adapters into sessions list'
      )
    } finally {
      deactivate()
      clearClaudeCache()
      clearCodexCache()
      if (prevHome === undefined) delete process.env.HOME
      else process.env.HOME = prevHome
      if (prevUserProfile === undefined) delete process.env.USERPROFILE
      else process.env.USERPROFILE = prevUserProfile
    }
  })
})

/* ============================================================================
 * P1 #6: Codex Head Pre-Filter Exact Equivalence
 * ========================================================================== */

test('v1.13.0 P1 #6: Codex O(1) head pre-filter preserves exact timestamps, tokens, TTFT, tok/s & wallMs', async () => {
  await withTempDir((dir) => {
    clearCodexCache()
    persistentSessionCache.clear()
    const file = path.join(dir, 'rollout-2026-12-22T10-00-00-22222222-2222-4222-8222-222222222222.jsonl')
    const base = Date.parse('2026-12-22T02:00:00.000Z')
    const iso = (deltaMs: number) => new Date(base + deltaMs).toISOString()
    const hugeOutput = 'A'.repeat(20_000)

    const lines = [
      JSON.stringify({
        type: 'session_meta',
        timestamp: iso(0),
        payload: { session_id: '22222222-2222-4222-8222-222222222222', cwd: '/tmp/cdx' }
      }),
      JSON.stringify({
        type: 'turn_context',
        timestamp: iso(100),
        payload: { model: 'gpt-5.3-codex', cwd: '/tmp/cdx' }
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: iso(200),
        payload: { type: 'task_started' }
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: iso(300),
        payload: { type: 'user_message', message: 'Optimize parser' }
      }),
      // Giant ignored item_completed line
      JSON.stringify({
        type: 'event_msg',
        timestamp: iso(800),
        payload: { type: 'item_completed', blob: hugeOutput }
      }),
      // Giant tool_call_output line whose timestamp MUST still advance lastCallStartTs!
      JSON.stringify({
        type: 'response_item',
        timestamp: iso(1_000),
        payload: { type: 'custom_tool_call_output', output: hugeOutput }
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: iso(1_500),
        payload: { type: 'agent_message', message: 'Done!' }
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: iso(3_000),
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: {
              input_tokens: 10_000,
              cached_input_tokens: 8_000,
              output_tokens: 400,
              reasoning_output_tokens: 100
            },
            total_token_usage: { total_tokens: 10_400 },
            model_context_window: 272_000
          }
        }
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: iso(3_100),
        payload: { type: 'task_complete' }
      })
    ]
    fs.writeFileSync(file, lines.join('\n') + '\n')
    const st = fs.statSync(file)
    const parsed = parseCodexFile(file, st.mtimeMs)
    assert.ok(parsed)
    assert.equal(parsed.turnCount, 1)
    assert.equal(parsed.totals.input, 2000)
    assert.equal(parsed.totals.cached, 8000)
    assert.equal(parsed.totals.output, 400)
    assert.equal(parsed.totals.reasoning, 100)
    assert.equal(parsed.contextWindowTokens, 272_000)
    // TTFT = 1500 - 1000 = 500ms (proving custom_tool_call_output updated lastCallStartTs to 1000!)
    assert.equal(parsed.latestTurn?.ttftMs, 500)
    // Wall = task_complete(3100) - task_started(200) = 2900ms
    assert.equal(parsed.latestTurn?.wallMs, 2900)
    clearCodexCache()
  })
})

/* ============================================================================
 * P1 #7: OpenCode/ZCode Per-Session SQLite Cache & Kimi Stat-Before-Read Cache
 * ========================================================================== */

test('v1.13.0 P1 #7: OpenCode & ZCode reuse unchanged per-session cache entries and Kimi does 0 readFileSync on warm hit', async () => {
  const { DatabaseSync } = req('node:sqlite') as { DatabaseSync: new (p: string, o?: object) => any }
  await withTempDir((dir) => {
    clearOpenCodeCache()
    clearZcodeCache()
    clearExtraAgentsCache()
    persistentSessionCache.clear()

    // 1. OpenCode per-session cache survives DB WAL update & priorityIds changes
    const ocDbPath = path.join(dir, 'opencode.db')
    const ocDb = new DatabaseSync(ocDbPath)
    ocDb.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, model TEXT, time_updated INTEGER, time_busy INTEGER, time_idle INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
    `)
    const oldMs = Date.now() - 600_000
    ocDb
      .prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('ses-1', '/tmp/oc1', 'First', 'gpt-5', oldMs, null, oldMs)
    ocDb
      .prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('ses-2', '/tmp/oc2', 'Second', 'gpt-5', oldMs + 1000, null, oldMs + 1000)
    const msgJson = JSON.stringify({
      role: 'assistant',
      modelID: 'gpt-5',
      tokens: { input: 1000, output: 200, cache: { read: 500, write: 0 }, reasoning: 0 },
      time: { created: oldMs, completed: oldMs + 2000 }
    })
    ocDb.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?, ?)').run('m1', 'ses-1', 'assistant', oldMs, oldMs + 2000, msgJson)
    ocDb.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?, ?)').run('m2', 'ses-2', 'assistant', oldMs + 1000, oldMs + 3000, msgJson)

    const firstOc = scanOpenCodeSessions(dir, ocDbPath, 24, 30 * 86_400_000)
    assert.equal(firstOc.length, 2)

    // Update ONLY ses-2 -> ses-1 should remain cached and accurate, ses-2 updates cleanly
    const msgJson2 = JSON.stringify({
      role: 'assistant',
      modelID: 'gpt-5',
      tokens: { input: 2000, output: 500, cache: { read: 1000, write: 0 }, reasoning: 0 },
      time: { created: oldMs + 4000, completed: oldMs + 6000 }
    })
    ocDb.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?, ?)').run('m3', 'ses-2', 'assistant', oldMs + 4000, oldMs + 6000, msgJson2)
    ocDb.prepare('UPDATE session SET time_updated = ?, time_idle = ? WHERE id = ?').run(oldMs + 6000, oldMs + 6000, 'ses-2')
    ocDb.close()

    const secondOc = scanOpenCodeSessions(dir, ocDbPath, 24, 30 * 86_400_000, ['ses-1'])
    assert.equal(secondOc.length, 2)
    assert.equal(secondOc.find((s) => s.sessionId === 'ses-1')?.totals.output, 200)
    assert.equal(secondOc.find((s) => s.sessionId === 'ses-2')?.totals.output, 700)

    // 2. ZCode per-session cache handles unchanged + updated sessions cleanly
    const zcDbPath = path.join(dir, 'zcode.sqlite')
    const zcDb = new DatabaseSync(zcDbPath)
    zcDb.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER, parent_id TEXT, time_deleted INTEGER);
      CREATE TABLE model_usage (
        session_id TEXT, turn_id TEXT, provider_id TEXT, model_id TEXT, status TEXT,
        started_at INTEGER, first_token_at INTEGER, completed_at INTEGER,
        duration_ms INTEGER, time_to_first_token_ms INTEGER,
        input_tokens INTEGER, output_tokens INTEGER, reasoning_tokens INTEGER,
        cache_creation_input_tokens INTEGER, cache_read_input_tokens INTEGER, computed_total_tokens INTEGER
      );
    `)
    zcDb.prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?, NULL, NULL)').run('zc-1', '/tmp/z1', 'Z1', oldMs, oldMs)
    zcDb
      .prepare('INSERT INTO model_usage VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run('zc-1', 't1', 'openai', 'gpt-5', 'completed', oldMs, oldMs + 300, oldMs + 2000, 2000, 300, 1500, 300, 0, 0, 500, 1800)
    zcDb.close()

    const zc1 = scanZcodeSessions(dir, zcDbPath, 16, 30 * 86_400_000)
    const zc2 = scanZcodeSessions(dir, zcDbPath, 16, 30 * 86_400_000, ['zc-1'])
    assert.equal(zc1.length, 1)
    assert.equal(zc2.length, 1)
    assert.equal(zc2[0].totals.output, 300)

    // 3. Kimi stat-before-read cache: warm hit performs 0 readFileSync calls
    const kimiSessDir = path.join(dir, '.kimi-code', 'sessions', 'hash1', 'session_k1')
    const kimiWireDir = path.join(kimiSessDir, 'agents', 'main')
    fs.mkdirSync(kimiWireDir, { recursive: true })
    const statePath = path.join(kimiSessDir, 'state.json')
    const wirePath = path.join(kimiWireDir, 'wire.jsonl')
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        workDir: '/tmp/kimi',
        title: 'Kimi perf check',
        model: 'kimi-k2',
        createdAt: oldMs,
        updatedAt: oldMs + 2000,
        agents: { main: { type: 'main', parentAgentId: null } }
      })
    )
    fs.writeFileSync(
      wirePath,
      JSON.stringify({
        type: 'usage.record',
        timestamp: oldMs + 2000,
        model: 'kimi-k2',
        usage: { inputOther: 500, inputCacheRead: 1000, output: 200 }
      }) + '\n'
    )

    const kSt = fs.statSync(statePath)
    const k1 = parseKimiStateFile(statePath, kSt.mtimeMs)
    assert.ok(k1)
    assert.equal(k1.totals.output, 200)

    let readFileCalls = 0
    const origReadFile = fs.readFileSync
    ;(fs as any).readFileSync = function (...args: unknown[]) {
      readFileCalls++
      return (origReadFile as any).apply(this, args)
    }
    try {
      const k2 = parseKimiStateFile(statePath, kSt.mtimeMs)
      assert.ok(k2)
      assert.equal(k2.totals.output, 200)
      assert.equal(readFileCalls, 0, 'Warm Kimi cache hit must perform 0 fs.readFileSync calls')
    } finally {
      ;(fs as any).readFileSync = origReadFile
    }
    clearOpenCodeCache()
    clearZcodeCache()
    clearExtraAgentsCache()
  })
})

/* ============================================================================
 * P1 #8: Hidden-Pane Render Gating + Flush on Tab Switch + Worker Broadcast Dedup
 * ========================================================================== */

test('v1.13.0 P1 #8: Panel gates hidden liveView renders on History tab, flushes on tab switch, and worker deduplicates unchanged broadcasts', async () => {
  // Part A: Panel hidden-pane render gating via real metrics.updated bridge push
  const i18nCode = fs.readFileSync(path.join(REPO_DIR, 'panel', 'i18n.js'), 'utf8')
  const appCode = fs.readFileSync(path.join(REPO_DIR, 'panel', 'app.js'), 'utf8')
  const elements = new Map<string, any>()
  let liveTitleWrites = 0

  const makeEl = (id = '', tag = 'div'): any => {
    let textContentVal = ''
    const classSet = new Set<string>()
    const attrs = new Map<string, string>()
    const listeners = new Map<string, Array<(ev: any) => void>>()
    const node: any = {
      id,
      tagName: tag.toUpperCase(),
      style: { setProperty() {} },
      dataset: {},
      children: [] as any[],
      title: '',
      value: '',
      checked: false,
      disabled: false,
      className: '',
      classList: {
        add: (...cs: string[]) => cs.forEach((c) => classSet.add(c)),
        remove: (...cs: string[]) => cs.forEach((c) => classSet.delete(c)),
        toggle: (c: string, force?: boolean) => {
          if (force === undefined) {
            if (classSet.has(c)) {
              classSet.delete(c)
              return false
            }
            classSet.add(c)
            return true
          }
          if (force) classSet.add(c)
          else classSet.delete(c)
          return Boolean(force)
        },
        contains: (c: string) => classSet.has(c)
      },
      get textContent() {
        return textContentVal
      },
      set textContent(v: string) {
        textContentVal = String(v ?? '')
        if (id === 'sessionTitle') liveTitleWrites++
      },
      setAttribute: (k: string, v: string) => attrs.set(k, String(v)),
      getAttribute: (k: string) => attrs.get(k) ?? null,
      removeAttribute: (k: string) => attrs.delete(k),
      removeAttribute: (k: string) => attrs.delete(k),
      appendChild: (ch: any) => {
        ch.parentNode = node
        node.children.push(ch)
        return ch
      },
      insertBefore: (ch: any, ref: any) => {
        const curIdx = node.children.indexOf(ch)
        if (curIdx >= 0) node.children.splice(curIdx, 1)
        const refIdx = ref ? node.children.indexOf(ref) : -1
        ch.parentNode = node
        if (refIdx >= 0) node.children.splice(refIdx, 0, ch)
        else node.children.push(ch)
        return ch
      },
      remove: () => {
        if (node.parentNode) {
          const i = node.parentNode.children.indexOf(node)
          if (i >= 0) node.parentNode.children.splice(i, 1)
          node.parentNode = null
        }
      },
      addEventListener: (ev: string, fn: (e: any) => void) => {
        const list = listeners.get(ev) || []
        list.push(fn)
        listeners.set(ev, list)
      },
      removeEventListener: () => {},
      querySelector: () => null,
      querySelectorAll: () => [],
      closest: () => null,
      contains: () => false
    }
    return node
  }
  const getEl = (id: string) => {
    if (!elements.has(id)) elements.set(id, makeEl(id))
    return elements.get(id)
  }

  let metricsHandler: ((payload: any) => void) | null = null
  const makeState = (seq: number, title: string, totalTokens: number): MetricsStatePayload => ({
    updatedAt: Date.now(),
    workerGeneration: 'gen-1',
    stateSeq: seq,
    focusedWorkspace: null,
    config: makeSampleConfig({ claude: true }),
    resolvedLanguage: 'en',
    selectedKey: 'claude:s1',
    pinnedKey: null,
    followMode: 'workspace-recent',
    active: {
      key: 'claude:s1',
      source: 'claude',
      sessionId: 's1',
      title,
      model: 'claude-sonnet-4-5',
      updatedAt: Date.now() - 30_000,
      running: false,
      turnCount: 2,
      totals: {
        input: 1000,
        cached: totalTokens - 1500,
        cacheWrite: 0,
        output: 500,
        reasoning: 0,
        totalTokens,
        cachePct: 80
      },
      latestTurn: null,
      latestContext: null,
      avgTps: 100,
      avgTtftMs: 500,
      turns: [],
      usageBuckets: []
    },
    activeCost: null,
    liveRuntime: null,
    cacheHealth: null,
    sessions: [],
    statusBarText: '',
    statusBarTone: 'neutral'
  })

  const docEl = makeEl('html', 'html')
  const sandbox: any = {
    console,
    URLSearchParams,
    performance,
    MutationObserver: class { observe() {} disconnect() {} },
    getComputedStyle: () => ({ getPropertyValue: () => '', backgroundColor: '', color: '' }),
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    setTimeout,
    clearTimeout,
    URLSearchParams,
    Date,
    Math,
    Intl,
    navigator: { language: 'en-US' },
    localStorage: { getItem: () => null, setItem: () => {} },
    getComputedStyle: () => ({ getPropertyValue: () => '', visibility: 'visible' }),
    document: {
      documentElement: docEl,
      body: makeEl('body', 'body'),
      hidden: false,
      visibilityState: 'visible',
      title: '',
      getElementById: getEl,
      createElement: (tag: string) => makeEl('', tag),
      createDocumentFragment: () => makeEl('', 'frag'),
      querySelectorAll: () => [],
      addEventListener: () => {},
      removeEventListener: () => {}
    },
    orca: {
      locale: 'en-US',
      plugin: {
        on: (ev: string, fn: any) => {
          if (ev === 'metrics.updated') metricsHandler = fn
          return { dispose() {} }
        },
        request: async (name: string) => {
          if (name === 'getState') return makeState(1, 'Hidden Title 1', 10_000)
          if (name === 'getHistory') {
            return {
              range: '365d',
              agentFilter: 'all',
              sessionCount: 0,
              turnCount: 0,
              inputTokens: 0,
              cachedTokens: 0,
              cacheWriteTokens: 0,
              outputTokens: 0,
              reasoningTokens: 0,
              totalTokens: 0,
              cachePct: 0,
              cacheSavedTokens: 0,
              activeDays: 0,
              currentStreakDays: 0,
              longestStreakDays: 0,
              estimatedCostUsd: null,
              heatmapDays: [],
              projects: [],
              models: [],
              agents: [],
              availableAgents: []
            }
          }
          return { ok: true }
        }
      }
    },
    addEventListener: () => {},
    removeEventListener: () => {},
    location: { search: '' },
    innerWidth: 400,
    innerHeight: 600
  }
  sandbox.window = sandbox
  sandbox.globalThis = sandbox

  vm.runInNewContext(i18nCode, sandbox, { filename: 'panel/i18n.js' })
  vm.runInNewContext(appCode, sandbox, { filename: 'panel/app.js' })
  await new Promise((r) => setTimeout(r, 30))

  // Panel opened on defaultPanelTab='history' -> heroBar updated, liveView gated (livePaneDirty = true)
  assert.equal(sandbox.TurnMetricsUI.isLivePaneDirty(), true)
  assert.equal(getEl('mTokens').textContent, '10.0k tokens')
  const writesWhileHidden = liveTitleWrites

  // Background metrics.updated push while on History tab updates heroBar ONLY, skips hidden #sessionTitle!
  assert.ok(metricsHandler)
  metricsHandler!(makeState(2, 'Updated Hidden Title 2', 25_000))
  assert.equal(getEl('mTokens').textContent, '25.0k tokens')
  assert.equal(liveTitleWrites, writesWhileHidden, 'Hidden #sessionTitle must not churn while on History tab')
  assert.equal(sandbox.TurnMetricsUI.isLivePaneDirty(), true)

  // Switching to Live tab flushes the deferred render immediately!
  sandbox.TurnMetricsUI.setMainTab('live')
  assert.equal(sandbox.TurnMetricsUI.isLivePaneDirty(), false)
  assert.equal(getEl('sessionTitle').textContent, 'Updated Hidden Title 2')
  sandbox.TurnMetricsUI.disposePanel()

  // Part B: Worker broadcast deduplication on unchanged refresh
  await withTempDir(async (dir) => {
    clearClaudeCache()
    persistentSessionCache.clear()
    const cDir = path.join(dir, '.claude', 'projects', 'dedup')
    fs.mkdirSync(cDir, { recursive: true })
    const oldMs = Date.now() - 120_000
    fs.writeFileSync(path.join(cDir, 'dedup-1.jsonl'), makeClaudeTranscriptLines('dedup-1', 1, oldMs))

    const prevHome = process.env.HOME
    const prevUserProfile = process.env.USERPROFILE
    process.env.HOME = dir
    process.env.USERPROFILE = dir
    const rpcHandlers = new Map<string, (input?: unknown) => Promise<unknown>>()
    let broadcastCount = 0
    try {
      activate({
        settings: {
          get: async () => makeAllDisabledSettings(['enableClaude']),
          set: async () => {},
          onDidChange: () => ({ dispose() {} })
        },
        storage: {
          get: async () => undefined,
          set: async () => {},
          onDidChange: () => ({ dispose() {} })
        },
        panels: {
          handle: (n: string, fn: any) => {
            rpcHandlers.set(n, fn)
            return { dispose() {} }
          },
          post: (ev: string) => {
            if (ev === 'metrics.updated') broadcastCount++
          }
        },
        commands: { register: () => ({ dispose() {} }) },
        events: { on: () => ({ dispose() {} }) },
        host: {
          has: (m: string) => m === 'statusBar.update',
          call: async () => null
        },
        log: () => {}
      } as any)

      await rpcHandlers.get('getState')!()
      const afterFirst = broadcastCount
      assert.equal(afterFirst, 1)

      // Unchanged refresh must NOT emit a redundant metrics.updated broadcast
      await rpcHandlers.get('refresh')!()
      assert.equal(broadcastCount, afterFirst, 'Unchanged refresh must skip duplicate metrics.updated broadcast')

      // Modifying file content MUST trigger a new broadcast
      fs.appendFileSync(
        path.join(cDir, 'dedup-1.jsonl'),
        makeClaudeTranscriptLines('dedup-1', 1, oldMs + 40_000)
      )
      await rpcHandlers.get('refresh')!()
      assert.equal(broadcastCount, afterFirst + 1, 'Changed session data must emit a fresh metrics.updated broadcast')
    } finally {
      deactivate()
      clearClaudeCache()
      if (prevHome === undefined) delete process.env.HOME
      else process.env.HOME = prevHome
      if (prevUserProfile === undefined) delete process.env.USERPROFILE
      else process.env.USERPROFILE = prevUserProfile
    }
  })
})

/* ============================================================================
 * Manifest v1.13.0, Capabilities Byte-Identical Gate & EN README Hygiene
 * ========================================================================== */

test('v1.13.0 Manifest hygiene: version 1.13.0, capabilities byte-identical to origin/main, zero CJK in EN README', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_DIR, 'package.json'), 'utf8'))
  const manifest = JSON.parse(fs.readFileSync(path.join(REPO_DIR, 'orca-plugin.json'), 'utf8'))
  assert.equal(pkg.version, '1.13.0')
  assert.equal(manifest.version, '1.13.0')

  const mainManifestRaw = execFileSync('git', ['show', 'origin/main:orca-plugin.json'], {
    cwd: REPO_DIR,
    encoding: 'utf8'
  })
  const mainManifest = JSON.parse(mainManifestRaw)
  assert.equal(
    JSON.stringify(manifest.capabilities),
    JSON.stringify(mainManifest.capabilities),
    'orca-plugin.json capabilities MUST remain byte-identical to origin/main'
  )

  const readmeEn = fs.readFileSync(path.join(REPO_DIR, 'README.md'), 'utf8')
  const readmeEnWithoutLangNames = readmeEn
    .replace('[简体中文](./README.zh-CN.md)', '')
    .replace(/中文/g, '')
  assert.doesNotMatch(
    readmeEnWithoutLangNames,
    CJK_RE,
    'English README.md must contain zero stray CJK characters'
  )
})

test('v1.13.0 Heatmap CSS: zero scale/transform/mask blur on hover, focus, and selection', () => {
  const css = fs.readFileSync(path.join(REPO_DIR, 'panel', 'style.css'), 'utf8')

  const hoverRule = css.match(
    /\.heatmap-grid\s+\.hm-cell:hover[\s\S]*?\{([^}]*)\}/
  )
  assert.ok(hoverRule, 'Expected .heatmap-grid .hm-cell:hover rule in panel/style.css')
  const hoverBody = hoverRule![1]
  assert.doesNotMatch(
    hoverBody,
    /transform\s*:\s*scale\s*\(/i,
    'Hovered/selected heatmap cells must never apply transform: scale(...) (causes Chromium DPI blur and neighbor overlap)'
  )
  assert.match(hoverBody, /transform\s*:\s*none\b/i, 'Hovered/selected heatmap cells must explicitly set transform: none')
  assert.match(hoverBody, /outline\s*:\s*1px\s+solid\s+var\(--hm-outline\)/i, 'Hovered/selected heatmap cells must use crisp 1px integer outline')
  assert.match(hoverBody, /outline-offset\s*:\s*1px\b/i, 'Hovered/selected heatmap cells must use crisp 1px integer outline-offset')
  assert.doesNotMatch(hoverBody, /z-index\s*:/i, 'Hovered/selected heatmap cells should not promote a z-index layer on hover')

  const selRule = css.match(/\.heatmap-grid\s+\.hm-cell\.sel\s*\{([^}]*)\}/)
  assert.ok(selRule, 'Expected .heatmap-grid .hm-cell.sel rule in panel/style.css')
  assert.doesNotMatch(selRule![1], /transform\s*:\s*scale\s*\(/i)
  assert.match(selRule![1], /transform\s*:\s*none\b/i)

  const floatTipRule = css.match(/\.heatmap-float-tip\s*\{([^}]*)\}/)
  assert.ok(floatTipRule, 'Expected .heatmap-float-tip rule in panel/style.css')
  assert.match(floatTipRule![1], /position\s*:\s*fixed\b/i, 'Hover tooltip must use position: fixed to guarantee 0px layout shift')
  assert.match(floatTipRule![1], /pointer-events\s*:\s*none\b/i, 'Hover tooltip must use pointer-events: none')

  const wrapRule = css.match(/\.heatmap-wrap\s*\{([^}]*)\}/)
  assert.ok(wrapRule, 'Expected .heatmap-wrap rule in panel/style.css')
  assert.match(wrapRule![1], /overflow-anchor\s*:\s*none\b/i, '.heatmap-wrap should disable scroll anchoring')

  const baseCellRule = css.match(/(?:^|\n)\.hm-cell\s*\{([^}]*)\}/)
  assert.ok(baseCellRule, 'Expected base .hm-cell rule in panel/style.css')
  assert.doesNotMatch(
    baseCellRule![1],
    /transition\s*:[^;]*\btransform\b/i,
    '.hm-cell must not animate transform on hover'
  )
  assert.match(baseCellRule![1], /border-radius\s*:\s*2px\b/i, '.hm-cell should use integer 2px border-radius')

  const revealRule = css.match(/@keyframes\s+hmColReveal\s*\{([\s\S]*?)\n\}/)
  assert.ok(revealRule, 'Expected @keyframes hmColReveal in panel/style.css')
  assert.doesNotMatch(
    revealRule![1],
    /scale\s*\(/i,
    '@keyframes hmColReveal must not scale heatmap cells'
  )

  assert.doesNotMatch(
    css,
    /\.heatmap-scroll[^\{]*\{[^}]*mask-image/i,
    '.heatmap-scroll must not use mask-image (offscreen mask surface causes Chromium DPI blur on hover/scroll)'
  )
})

test('v1.13.0 Heatmap Hover Isolation: mouseover uses floating fixed tooltip without mutating inline day models; click pins selected day', async () => {
  const i18nCode = fs.readFileSync(path.join(REPO_DIR, 'panel', 'i18n.js'), 'utf8')
  const appCode = fs.readFileSync(path.join(REPO_DIR, 'panel', 'app.js'), 'utf8')
  const elements = new Map<string, any>()
  const makeNode = (id = '', tag = 'div'): any => {
    const attrs = new Map<string, string>()
    const listeners = new Map<string, Array<(ev: any) => void>>()
    const classes = new Set<string>()
    const node: any = {
      id,
      tagName: tag.toUpperCase(),
      style: { setProperty: () => {} },
      dataset: {},
      children: [] as any[],
      hidden: id === 'heatmapFloatTip',
      _text: '',
      get textContent() { return this._text },
      set textContent(v: string) { this._text = String(v) },
      innerHTML: '',
      classList: {
        add: (...c: string[]) => c.forEach((x) => classes.add(x)),
        remove: (...c: string[]) => c.forEach((x) => classes.delete(x)),
        toggle: (x: string, f?: boolean) => (f === undefined ? (classes.has(x) ? (classes.delete(x), false) : (classes.add(x), true)) : (f ? classes.add(x) : classes.delete(x), f)),
        contains: (x: string) => classes.has(x)
      },
      get className() { return [...classes].join(' ') },
      set className(v: string) { classes.clear(); String(v).split(/\s+/).filter(Boolean).forEach((x) => classes.add(x)) },
      setAttribute: (k: string, v: string) => attrs.set(k, String(v)),
      getAttribute: (k: string) => attrs.get(k) ?? null,
      removeAttribute: (k: string) => attrs.delete(k),
      addEventListener: (t: string, fn: (ev: any) => void) => {
        const arr = listeners.get(t) || []
        arr.push(fn)
        listeners.set(t, arr)
      },
      removeEventListener: () => {},
      dispatch: (t: string, ev: any = {}) => {
        for (const fn of listeners.get(t) || []) fn(ev)
      },
      closest: (sel: string) => (sel === '.hm-cell[data-date]' && node.dataset?.date ? node : null),
      getBoundingClientRect: () =>
        id === 'heatmapFloatTip'
          ? { left: 0, top: 0, width: 180, height: 34, right: 180, bottom: 34 }
          : { left: 100.4, top: 220.6, width: 11, height: 11, right: 111.4, bottom: 231.6 },
      querySelectorAll: () => [],
      querySelector: () => null,
      appendChild: (c: any) => {
        if (c?._isFrag) {
          for (const ch of c.children) node.children.push(ch)
          c.children.length = 0
          return c
        }
        node.children.push(c)
        return c
      },
      removeChild: (c: any) => { const idx = node.children.indexOf(c); if (idx >= 0) node.children.splice(idx, 1); return c },
      focus: () => {}
    }
    return node
  }
  const getEl = (id: string) => {
    if (!elements.has(id)) elements.set(id, makeNode(id))
    return elements.get(id)
  }

  const days = [
    {
      date: '2026-12-20',
      totalTokens: 0,
      sessions: 0,
      turns: 0,
      cachePct: 0,
      level: 0,
      models: [],
      modelBreakdown: []
    },
    {
      date: '2026-12-21',
      totalTokens: 1_200_000,
      sessions: 3,
      turns: 12,
      cachePct: 80,
      level: 4,
      models: ['claude-opus-4-6', 'gemini-3.1-pro', 'gpt-5.3-codex'],
      modelBreakdown: [
        { model: 'claude-opus-4-6', totalTokens: 600_000, estimatedCostUsd: 1.2, hasOfficialRate: true },
        { model: 'gemini-3.1-pro', totalTokens: 400_000, estimatedCostUsd: 0.6, hasOfficialRate: true },
        { model: 'gpt-5.3-codex', totalTokens: 200_000, estimatedCostUsd: 0.3, hasOfficialRate: true }
      ],
      estimatedCostUsd: 2.1,
      pricingCoverage: { coveragePct: 100, pricedTokens: 1_200_000, unpricedTokens: 0, unpricedModelCount: 0 }
    },
    {
      date: '2026-12-22',
      totalTokens: 500_000,
      sessions: 2,
      turns: 6,
      cachePct: 75,
      level: 2,
      models: ['claude-sonnet-4-5'],
      modelBreakdown: [
        { model: 'claude-sonnet-4-5', totalTokens: 500_000, estimatedCostUsd: 0.8, hasOfficialRate: true }
      ],
      estimatedCostUsd: 0.8,
      pricingCoverage: { coveragePct: 100, pricedTokens: 500_000, unpricedTokens: 0, unpricedModelCount: 0 }
    }
  ]

  const sandbox: any = {
    console,
    URLSearchParams,
    performance,
    MutationObserver: class { observe() {} disconnect() {} },
    getComputedStyle: () => ({ getPropertyValue: () => '', backgroundColor: '', color: '' }),
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: (fn: any) => fn(Date.now()),
    cancelAnimationFrame: () => {},
    Date,
    Math,
    Intl,
    navigator: { language: 'en-US' },
    document: {
      documentElement: makeNode('html'),
      body: makeNode('body'),
      hidden: false,
      visibilityState: 'visible',
      getElementById: getEl,
      querySelectorAll: () => [],
      querySelector: () => null,
      createElement: (tag: string) => makeNode('', tag),
      createDocumentFragment: () => {
        const frag: any = { _isFrag: true, children: [] as any[], appendChild: (c: any) => { frag.children.push(c); return c } }
        return frag
      },
      addEventListener: () => {},
      removeEventListener: () => {}
    },
    orca: {
      panels: {
        on: () => ({ dispose() {} }),
        request: async (name: string) => {
          if (name === 'getHistory') {
            return {
              range: '365d',
              agentFilter: 'all',
              sessionCount: 5,
              turnCount: 18,
              totalTokens: 1_700_000,
              activeDays: 2,
              currentStreakDays: 2,
              longestStreakDays: 2,
              heatmapDays: days,
              projects: [],
              models: [],
              agents: [],
              availableAgents: ['antigravity']
            }
          }
          return {
            updatedAt: Date.now(),
            workerGeneration: 'hm-hover-1',
            stateSeq: 1,
            config: { defaultPanelTab: 'history', language: 'en', panelTheme: 'dark' },
            resolvedLanguage: 'en',
            active: null,
            sessions: []
          }
        }
      }
    },
    addEventListener: () => {},
    removeEventListener: () => {},
    location: { search: '' },
    innerWidth: 320,
    innerHeight: 520
  }
  sandbox.window = sandbox
  sandbox.globalThis = sandbox

  vm.runInNewContext(i18nCode, sandbox, { filename: 'panel/i18n.js' })
  vm.runInNewContext(appCode, sandbox, { filename: 'panel/app.js' })
  await new Promise((r) => setTimeout(r, 30))

  sandbox.TurnMetricsUI.renderHistory(
    {
      range: '365d',
      agentFilter: 'all',
      sessionCount: 5,
      turnCount: 18,
      totalTokens: 1_700_000,
      activeDays: 2,
      currentStreakDays: 2,
      longestStreakDays: 2,
      heatmapDays: days,
      projects: [],
      models: [],
      agents: [],
      availableAgents: ['antigravity']
    },
    { immediate: true }
  )

  const grid = getEl('heatmapGrid')
  const cells = grid.children.filter((c: any) => c.dataset?.date)
  assert.equal(cells.length, 3)

  const emptyCell = cells[0]
  const multiModelCell = cells[1]
  const latestCell = cells[2]

  // Initial pinned day is latestActive (2026-12-22)
  const initialInlineTip = getEl('heatmapTip').textContent
  const initialDayModelsDisplay = getEl('heatmapDayModels').style.display
  assert.match(initialInlineTip, /2026-12-22/)
  assert.equal(initialDayModelsDisplay, 'flex')
  assert.equal(latestCell.classList.contains('sel'), true)

  // Hovering empty cell MUST NOT mutate inline #heatmapTip or #heatmapDayModels (0px layout shift!)
  grid.dispatch('mouseover', { target: emptyCell })
  assert.equal(getEl('heatmapTip').textContent, initialInlineTip, 'Hovering empty cell must not mutate inline #heatmapTip')
  assert.equal(getEl('heatmapDayModels').style.display, 'flex', 'Hovering empty cell must not hide inline #heatmapDayModels')
  assert.equal(getEl('heatmapFloatTip').hidden, false, 'Hovering cell must show fixed floating tooltip')
  assert.match(getEl('heatmapFloatTip')._mainLine.textContent, /2026-12-20/)
  assert.match(getEl('heatmapFloatTip').style.left, /^\d+px$/, 'Floating tooltip left must be integer px')
  assert.match(getEl('heatmapFloatTip').style.top, /^\d+px$/, 'Floating tooltip top must be integer px')

  // Hovering 3-model cell updates floating tooltip with model summary, still without touching inline detail
  grid.dispatch('mouseover', { target: multiModelCell })
  assert.equal(getEl('heatmapTip').textContent, initialInlineTip)
  assert.match(getEl('heatmapFloatTip')._mainLine.textContent, /2026-12-21/)
  assert.match(getEl('heatmapFloatTip')._modelLine.textContent, /\+1/)

  // Leaving heatmap hides floating tooltip
  grid.dispatch('mouseleave', {})
  assert.equal(getEl('heatmapFloatTip').hidden, true)

  // Clicking 3-model cell pins it cleanly and renders full 3-model breakdown below
  grid.dispatch('click', { target: multiModelCell })
  assert.equal(multiModelCell.classList.contains('sel'), true)
  assert.equal(latestCell.classList.contains('sel'), false)
  assert.match(getEl('heatmapTip').textContent, /2026-12-21/)
  assert.equal(getEl('heatmapDayModels').style.display, 'flex')
  assert.equal(getEl('heatmapDayModels')._barEl.children.length, 3)

  sandbox.TurnMetricsUI.disposePanel()
})

/* ============================================================================
 * GPT-6.3 Astra Review Regressions (#1 Hydration, #2 Agy Rank-25+, #3 Child-Only Inserts)
 * ========================================================================== */

test('v1.13.0 Review #1: Pinning compacted OpenCode (12 turns) and ZCode (6 turns) sessions preserves full turns across subsequent refreshes', async () => {
  const { DatabaseSync } = req('node:sqlite') as { DatabaseSync: new (p: string, o?: object) => any }
  await withTempDir(async (dir) => {
    clearOpenCodeCache()
    clearZcodeCache()
    persistentSessionCache.clear()

    const nowMs = Date.now()
    const oldBase = nowMs - 86_400_000 * 3

    // Build OpenCode DB with 26 sessions; oldest 'oc-target' has 12 turns
    const ocDbPath = path.join(dir, 'opencode.db')
    const ocDb = new DatabaseSync(ocDbPath)
    ocDb.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, model TEXT, time_updated INTEGER, time_busy INTEGER, time_idle INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
    `)
    const insOcSess = ocDb.prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?, ?, ?)')
    const insOcMsg = ocDb.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?, ?)')
    for (let i = 0; i < 25; i++) {
      const id = `oc-recent-${i}`
      const t = nowMs - (i + 1) * 60_000
      insOcSess.run(id, '/tmp/oc', `Recent ${i}`, 'gpt-5', t, null, t)
      insOcMsg.run(`m-u-${i}`, id, 'user', t - 2000, t - 2000, JSON.stringify({ role: 'user', text: `hi ${i}` }))
      insOcMsg.run(
        `m-a-${i}`,
        id,
        'assistant',
        t - 1000,
        t,
        JSON.stringify({
          role: 'assistant',
          modelID: 'gpt-5',
          tokens: { input: 500, output: 100, cache: { read: 200, write: 0 }, reasoning: 0 },
          time: { created: t - 1000, completed: t }
        })
      )
    }
    insOcSess.run('oc-target', '/tmp/oc-old', 'Older 12-turn OC', 'gpt-5', oldBase, null, oldBase)
    for (let k = 0; k < 12; k++) {
      const mt = oldBase - (12 - k) * 5000
      insOcMsg.run(`oc-t-u-${k}`, 'oc-target', 'user', mt, mt, JSON.stringify({ role: 'user', text: `turn ${k}` }))
      insOcMsg.run(
        `oc-t-a-${k}`,
        'oc-target',
        'assistant',
        mt + 500,
        mt + 1500,
        JSON.stringify({
          role: 'assistant',
          modelID: 'gpt-5',
          tokens: { input: 300, output: 80, cache: { read: 100, write: 0 }, reasoning: 0 },
          time: { created: mt + 500, completed: mt + 1500 }
        })
      )
    }
    ocDb.close()

    // Build ZCode DB with 26 sessions; oldest 'zc-target' has 6 turns
    const zcDbPath = path.join(dir, 'zcode.sqlite')
    const zcDb = new DatabaseSync(zcDbPath)
    zcDb.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER, parent_id TEXT, time_deleted INTEGER);
      CREATE TABLE model_usage (
        session_id TEXT, turn_id TEXT, provider_id TEXT, model_id TEXT, status TEXT,
        started_at INTEGER, first_token_at INTEGER, completed_at INTEGER,
        duration_ms INTEGER, time_to_first_token_ms INTEGER,
        input_tokens INTEGER, output_tokens INTEGER, reasoning_tokens INTEGER,
        cache_creation_input_tokens INTEGER, cache_read_input_tokens INTEGER, computed_total_tokens INTEGER
      );
    `)
    const insZcSess = zcDb.prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?, NULL, NULL)')
    const insZcUsage = zcDb.prepare('INSERT INTO model_usage VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    for (let i = 0; i < 25; i++) {
      const id = `zc-recent-${i}`
      const t = nowMs - (i + 1) * 60_000
      insZcSess.run(id, '/tmp/zc', `ZRecent ${i}`, t - 2000, t)
      insZcUsage.run(id, `zt-${i}`, 'openai', 'gpt-5', 'completed', t - 2000, t - 1500, t, 2000, 500, 600, 120, 0, 0, 200, 720)
    }
    insZcSess.run('zc-target', '/tmp/zc-old', 'Older 6-turn ZC', oldBase - 60_000, oldBase)
    for (let k = 0; k < 6; k++) {
      const mt = oldBase - (6 - k) * 5000
      insZcUsage.run('zc-target', `zct-${k}`, 'openai', 'gpt-5', 'completed', mt, mt + 300, mt + 1500, 1500, 300, 500, 90, 0, 0, 100, 590)
    }
    zcDb.close()

    // Warm persistent cache via full scan, then serialize with top24 excluding oc-target & zc-target so both compact to 1 turn
    const ocAll = scanOpenCodeSessions(dir, ocDbPath, 50, 365 * 86_400_000)
    const zcAll = scanZcodeSessions(dir, zcDbPath, 50, 365 * 86_400_000)
    assert.equal(ocAll.find((s) => s.sessionId === 'oc-target')?.turns.length, 12)
    assert.equal(zcAll.find((s) => s.sessionId === 'zc-target')?.turns.length, 6)

    const liveKeepKeys = new Set<string>([
      ...ocAll.filter((s) => s.sessionId !== 'oc-target').slice(0, 24).map((s) => s.key),
      ...zcAll.filter((s) => s.sessionId !== 'zc-target').slice(0, 24).map((s) => s.key)
    ])
    const serialized = persistentSessionCache.serializeForStorage(liveKeepKeys)

    // Simulate fresh worker boot with persisted compacted cache
    clearOpenCodeCache()
    clearZcodeCache()
    persistentSessionCache.clear()

    const prevHome = process.env.HOME
    const prevUserProfile = process.env.USERPROFILE
    process.env.HOME = dir
    process.env.USERPROFILE = dir
    const storageMap = new Map<string, unknown>([[PERSISTENT_SESSION_CACHE_STORAGE_KEY, serialized]])
    const rpcHandlers = new Map<string, (input?: unknown) => Promise<unknown>>()
    try {
      activate({
        settings: {
          get: async () => ({
            ...makeAllDisabledSettings(['enableOpenCode', 'enableZcode']),
            opencodeDbPath: ocDbPath,
            zcodeDbPath: zcDbPath
          }),
          set: async () => {},
          onDidChange: () => ({ dispose() {} })
        },
        storage: {
          get: async (k: string) => storageMap.get(k),
          set: async (k: string, v: unknown) => { storageMap.set(k, v) },
          onDidChange: () => ({ dispose() {} })
        },
        panels: {
          handle: (n: string, fn: any) => {
            rpcHandlers.set(n, fn)
            return { dispose() {} }
          },
          post: () => {}
        },
        commands: { register: () => ({ dispose() {} }) },
        events: { on: () => ({ dispose() {} }) },
        host: {
          has: (m: string) => m === 'statusBar.update',
          call: async () => null
        },
        log: () => {}
      } as any)

      await rpcHandlers.get('getState')!()
      assert.equal(persistentSessionCache.isSessionCompacted('opencode:oc-target'), true)
      assert.equal(persistentSessionCache.isSessionCompacted('zcode:zc-target'), true)

      // Pin compacted OpenCode session (12 turns) -> MUST hydrate to 12 turns AND stay 12 turns across refreshes!
      const ocPinned = (await rpcHandlers.get('pinSession')!({ key: 'opencode:oc-target' })) as MetricsStatePayload
      assert.equal(ocPinned.active?.key, 'opencode:oc-target')
      assert.equal(ocPinned.active?.turns.length, 12, 'Initial OpenCode pin must hydrate all 12 turns')

      const ocRef1 = (await rpcHandlers.get('refresh')!()) as MetricsStatePayload
      assert.equal(ocRef1.active?.turns.length, 12, '1st refresh after OpenCode pin must preserve all 12 turns (not collapse to 1)')
      const ocRef2 = (await rpcHandlers.get('refresh')!()) as MetricsStatePayload
      assert.equal(ocRef2.active?.turns.length, 12, '2nd refresh after OpenCode pin must preserve all 12 turns')

      // Pin compacted ZCode session (6 turns) -> MUST hydrate to 6 turns AND stay 6 turns across refreshes!
      const zcPinned = (await rpcHandlers.get('pinSession')!({ key: 'zcode:zc-target' })) as MetricsStatePayload
      assert.equal(zcPinned.active?.key, 'zcode:zc-target')
      assert.equal(zcPinned.active?.turns.length, 6, 'Initial ZCode pin must hydrate all 6 turns')

      const zcRef1 = (await rpcHandlers.get('refresh')!()) as MetricsStatePayload
      assert.equal(zcRef1.active?.turns.length, 6, '1st refresh after ZCode pin must preserve all 6 turns (not collapse to 1)')
      const zcRef2 = (await rpcHandlers.get('refresh')!()) as MetricsStatePayload
      assert.equal(zcRef2.active?.turns.length, 6, '2nd refresh after ZCode pin must preserve all 6 turns')
    } finally {
      deactivate()
      clearOpenCodeCache()
      clearZcodeCache()
      persistentSessionCache.clear()
      if (prevHome === undefined) delete process.env.HOME
      else process.env.HOME = prevHome
      if (prevUserProfile === undefined) delete process.env.USERPROFILE
      else process.env.USERPROFILE = prevUserProfile
    }
  })
})

test('v1.13.0 Review #2: Resumed rank-25+ Antigravity transcript surfaces in unprioritized Live after History and after 10s periodic re-stat', async () => {
  await withTempDir((dir) => {
    clearAntigravityCache()
    persistentSessionCache.clear()

    const brainDir = path.join(dir, '.gemini', 'antigravity-cli', 'brain')
    const baseMs = Date.now() - 3_600_000
    const files: string[] = []

    const makeAgyLines = (outTok: number, tsMs: number) =>
      [
        JSON.stringify({
          type: 'USER_INPUT',
          created_at: new Date(tsMs).toISOString(),
          content: 'Work item'
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: new Date(tsMs + 1000).toISOString(),
          model: 'gemini-3-pro',
          input_tokens: 1000,
          cache_read_tokens: 500,
          output_tokens: outTok
        })
      ].join('\n') + '\n'

    // Create 30 Antigravity conversations ordered newest (0) to oldest (29)
    for (let i = 0; i < 30; i++) {
      const convId = `conv-rank-${String(i).padStart(2, '0')}`
      const logsDir = path.join(brainDir, convId, '.system_generated', 'logs')
      fs.mkdirSync(logsDir, { recursive: true })
      const f = path.join(logsDir, 'transcript_full.jsonl')
      const t = baseMs + (30 - i) * 60_000
      fs.writeFileSync(f, makeAgyLines(100, t))
      fs.utimesSync(f, new Date(t), new Date(t))
      files.push(f)
    }

    // Prime 2-level cache via unprioritized Live scan (limit=24) -> indices 24..29 are outside top 24
    const initialLive = scanAntigravitySessions(dir, 24)
    assert.equal(initialLive.length, 24)
    assert.equal(initialLive.some((s) => s.sessionId === 'conv-rank-27'), false)
    assert.equal(initialLive.some((s) => s.sessionId === 'conv-rank-28'), false)

    // Case A: Append to rank-28 (index 27) WITHOUT changing brainDir mtime, then run History (limit=400) -> Live (limit=24)
    const now1 = Date.now()
    fs.appendFileSync(files[27], makeAgyLines(800, now1 - 2000))
    const histRes = scanAntigravitySessions(dir, 400, [], 365 * 86_400_000)
    const histHit = histRes.find((s) => s.sessionId === 'conv-rank-27')
    assert.ok(histHit, 'History scan must detect resumed rank-28 transcript')
    assert.equal(histHit!.totals.output, 900)

    const liveAfterHist = scanAntigravitySessions(dir, 24)
    const liveHitA = liveAfterHist.find((s) => s.sessionId === 'conv-rank-27')
    assert.ok(liveHitA, 'Unprioritized Live after History must include promoted rank-28 transcript')
    assert.equal(liveHitA!.totals.output, 900)

    // Case B: Append to rank-29 (index 28) WITHOUT changing brainDir mtime and WITHOUT History,
    // advance clock by 11s -> periodic 10s flat re-stat in unprioritized Live MUST surface it!
    const realDateNow = Date.now
    try {
      const futureMs = realDateNow() + 11_000
      fs.appendFileSync(files[28], makeAgyLines(800, futureMs - 2000))
      fs.utimesSync(files[28], new Date(futureMs), new Date(futureMs))
      Date.now = () => futureMs

      const liveAfterPeriodic = scanAntigravitySessions(dir, 24)
      const liveHitB = liveAfterPeriodic.find((s) => s.sessionId === 'conv-rank-28')
      assert.ok(liveHitB, 'Unprioritized Live after 10s periodic re-stat must surface resumed rank-29 transcript')
      assert.equal(liveHitB!.totals.output, 900)
    } finally {
      Date.now = realDateNow
      clearAntigravityCache()
    }
  })
})

test('v1.13.0 Review #3: Child-only message/usage inserts on idle OpenCode & ZCode sessions invalidate cache and update output 200 -> 700', async () => {
  const { DatabaseSync } = req('node:sqlite') as { DatabaseSync: new (p: string, o?: object) => any }
  await withTempDir((dir) => {
    clearOpenCodeCache()
    clearZcodeCache()
    persistentSessionCache.clear()

    const oldMs = Date.now() - 600_000

    // 1. OpenCode: insert child message row WITHOUT bumping session.time_updated
    const ocDbPath = path.join(dir, 'opencode-child.db')
    const ocDb = new DatabaseSync(ocDbPath)
    ocDb.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, model TEXT, time_updated INTEGER, time_busy INTEGER, time_idle INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
    `)
    ocDb
      .prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('oc-idle', '/tmp/oc-idle', 'Idle OC', 'gpt-5', oldMs, null, oldMs)
    ocDb
      .prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?, ?)')
      .run(
        'm1',
        'oc-idle',
        'assistant',
        oldMs - 2000,
        oldMs,
        JSON.stringify({
          role: 'assistant',
          modelID: 'gpt-5',
          tokens: { input: 1000, output: 200, cache: { read: 400, write: 0 }, reasoning: 0 },
          time: { created: oldMs - 2000, completed: oldMs }
        })
      )

    const ocFirst = scanOpenCodeSessions(dir, ocDbPath, 24, 30 * 86_400_000)
    assert.equal(ocFirst.find((s) => s.sessionId === 'oc-idle')?.totals.output, 200)

    // Child-only insert (+500 output) WITHOUT touching session.time_updated!
    ocDb
      .prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?, ?)')
      .run(
        'm2',
        'oc-idle',
        'assistant',
        oldMs + 1000,
        oldMs + 3000,
        JSON.stringify({
          role: 'assistant',
          modelID: 'gpt-5',
          tokens: { input: 1500, output: 500, cache: { read: 600, write: 0 }, reasoning: 0 },
          time: { created: oldMs + 1000, completed: oldMs + 3000 }
        })
      )
    ocDb.close()

    const ocAfterChild = scanOpenCodeSessions(dir, ocDbPath, 24, 30 * 86_400_000)
    assert.equal(
      ocAfterChild.find((s) => s.sessionId === 'oc-idle')?.totals.output,
      700,
      'OpenCode child-only insert without parent session.time_updated bump must refresh output 200 -> 700'
    )

    // Also confirm persistentSessionCache does not serve stale 200 after memory cache clear
    clearOpenCodeCache()
    const ocAfterRestart = scanOpenCodeSessions(dir, ocDbPath, 24, 30 * 86_400_000)
    assert.equal(ocAfterRestart.find((s) => s.sessionId === 'oc-idle')?.totals.output, 700)

    // 2. ZCode: insert child model_usage row WITHOUT bumping session.time_updated
    const zcDbPath = path.join(dir, 'zcode-child.sqlite')
    const zcDb = new DatabaseSync(zcDbPath)
    zcDb.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER, parent_id TEXT, time_deleted INTEGER);
      CREATE TABLE model_usage (
        session_id TEXT, turn_id TEXT, provider_id TEXT, model_id TEXT, status TEXT,
        started_at INTEGER, first_token_at INTEGER, completed_at INTEGER,
        duration_ms INTEGER, time_to_first_token_ms INTEGER,
        input_tokens INTEGER, output_tokens INTEGER, reasoning_tokens INTEGER,
        cache_creation_input_tokens INTEGER, cache_read_input_tokens INTEGER, computed_total_tokens INTEGER
      );
    `)
    zcDb
      .prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?, NULL, NULL)')
      .run('zc-idle', '/tmp/zc-idle', 'Idle ZC', oldMs - 5000, oldMs)
    zcDb
      .prepare('INSERT INTO model_usage VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run('zc-idle', 't1', 'openai', 'gpt-5', 'completed', oldMs - 3000, oldMs - 2500, oldMs, 3000, 500, 1000, 200, 0, 0, 400, 1200)

    const zcFirst = scanZcodeSessions(dir, zcDbPath, 16, 30 * 86_400_000)
    assert.equal(zcFirst.find((s) => s.sessionId === 'zc-idle')?.totals.output, 200)

    // Child-only insert (+500 output) WITHOUT touching session.time_updated!
    zcDb
      .prepare('INSERT INTO model_usage VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run('zc-idle', 't2', 'openai', 'gpt-5', 'completed', oldMs + 1000, oldMs + 1500, oldMs + 3000, 2000, 500, 1500, 500, 0, 0, 600, 2000)
    zcDb.close()

    const zcAfterChild = scanZcodeSessions(dir, zcDbPath, 16, 30 * 86_400_000)
    assert.equal(
      zcAfterChild.find((s) => s.sessionId === 'zc-idle')?.totals.output,
      700,
      'ZCode child-only insert without parent session.time_updated bump must refresh output 200 -> 700'
    )

    // Also confirm persistentSessionCache does not serve stale 200 after memory cache clear
    clearZcodeCache()
    const zcAfterRestart = scanZcodeSessions(dir, zcDbPath, 16, 30 * 86_400_000)
    assert.equal(zcAfterRestart.find((s) => s.sessionId === 'zc-idle')?.totals.output, 700)

    clearOpenCodeCache()
    clearZcodeCache()
    persistentSessionCache.clear()
  })
})

/* ============================================================================
 * v1.13.0 Storage Sharding Fix (Orca 256 KiB single-key / 5 MiB total limits)
 * ========================================================================== */

const ORCA_MAX_SINGLE_VALUE_BYTES = 262_144
const ORCA_MAX_TOTAL_STORAGE_BYTES = 5_242_880
const ORCA_MAX_STORAGE_KEY_LEN = 256
const ORCA_MAX_STORAGE_KEYS = 1024
const ORCA_RESERVED_STORAGE_KEYS = new Set(['__proto__', 'prototype', 'constructor'])

/**
 * Mirrors Orca 1.4.0's runtime Zod `z.strictObject({ key, value: z.json() })` validator:
 * strictly rejects `undefined` own properties, non-finite numbers (`NaN`/`Infinity`),
 * non-plain objects, symbols/bigints/functions, and reserved/oversized keys BEFORE JSON serialization.
 */
function assertStrictOrcaJsonValue(value: unknown, path = 'value', seen = new Set<unknown>()): void {
  if (value === null) return
  const t = typeof value
  if (t === 'string' || t === 'boolean') return
  if (t === 'number') {
    if (!Number.isFinite(value)) {
      const e = new Error(`${path}: Invalid input`) as Error & { code?: string }
      e.code = 'invalid_params'
      throw e
    }
    return
  }
  if (t !== 'object') {
    const e = new Error(`${path}: Invalid input`) as Error & { code?: string }
    e.code = 'invalid_params'
    throw e
  }
  if (seen.has(value)) {
    const e = new Error(`${path}: Invalid input`) as Error & { code?: string }
    e.code = 'invalid_params'
    throw e
  }
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        assertStrictOrcaJsonValue(value[i], `${path}[${i}]`, seen)
      }
      return
    }
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) {
      const e = new Error(`${path}: Invalid input`) as Error & { code?: string }
      e.code = 'invalid_params'
      throw e
    }
    for (const key of Object.keys(value as Record<string, unknown>)) {
      assertStrictOrcaJsonValue((value as Record<string, unknown>)[key], `${path}.${key}`, seen)
    }
  } finally {
    seen.delete(value)
  }
}

function createStrictOrcaStorageMock(opts?: {
  initial?: Iterable<[string, unknown]>
  failOnSet?: (key: string, value: unknown, callIndex: number) => Error | null
  setDelayMs?: number
  omitDelete?: boolean
  omitKeys?: boolean
}) {
  const store = new Map<string, unknown>(opts?.initial)
  let setCalls = 0
  const setOrder: string[] = []
  const deletedKeys: string[] = []

  const totalBytes = (): number => {
    let sum = 0
    for (const val of store.values()) {
      sum += Buffer.byteLength(JSON.stringify(val), 'utf8')
    }
    return sum
  }

  const prettyFileBytes = (candidateKey?: string, candidateValue?: unknown): number => {
    const obj: Record<string, unknown> = {}
    for (const [k, v] of store.entries()) {
      obj[k] = v
    }
    if (candidateKey !== undefined) {
      obj[candidateKey] = candidateValue
    }
    return Buffer.byteLength(JSON.stringify(obj, null, 2), 'utf8')
  }

  const storage: any = {
    get: async (key: string) => (store.has(key) ? JSON.parse(JSON.stringify(store.get(key))) : null),
    set: async (key: string, value: unknown) => {
      const idx = ++setCalls
      if (opts?.setDelayMs) {
        await new Promise((r) => setTimeout(r, opts.setDelayMs))
      }
      if (
        typeof key !== 'string' ||
        key.length < 1 ||
        key.length > ORCA_MAX_STORAGE_KEY_LEN ||
        ORCA_RESERVED_STORAGE_KEYS.has(key)
      ) {
        const e = new Error('key: Invalid input') as Error & { code?: string }
        e.code = 'invalid_params'
        throw e
      }
      // Enforce Orca's strict Zod z.json() BEFORE JSON.stringify (catches undefined props & NaN/Infinity!)
      assertStrictOrcaJsonValue(value, 'value')
      const err = opts?.failOnSet?.(key, value, idx)
      if (err) throw err
      const encoded = JSON.stringify(value)
      const valBytes = Buffer.byteLength(encoded, 'utf8')
      if (valBytes > ORCA_MAX_SINGLE_VALUE_BYTES) {
        const e = new Error(
          `storage.set(${key}) value too large: ${valBytes} > ${ORCA_MAX_SINGLE_VALUE_BYTES}`
        ) as Error & { code?: string }
        e.code = 'too_large'
        throw e
      }
      if (!store.has(key) && store.size + 1 > ORCA_MAX_STORAGE_KEYS) {
        const e = new Error(`storage key limit exceeded: > ${ORCA_MAX_STORAGE_KEYS}`) as Error & {
          code?: string
        }
        e.code = 'too_large'
        throw e
      }
      const parsed = JSON.parse(encoded)
      const nextPrettyTotal = prettyFileBytes(key, parsed)
      if (nextPrettyTotal > ORCA_MAX_TOTAL_STORAGE_BYTES) {
        const e = new Error(
          `storage pretty-printed file too large: ${nextPrettyTotal} > ${ORCA_MAX_TOTAL_STORAGE_BYTES}`
        ) as Error & { code?: string }
        e.code = 'too_large'
        throw e
      }
      store.set(key, parsed)
      setOrder.push(key)
    },
    onDidChange: () => ({ dispose() {} })
  }

  if (!opts?.omitDelete) {
    storage.delete = async (key: string) => {
      deletedKeys.push(key)
      store.delete(key)
    }
  }
  if (!opts?.omitKeys) {
    storage.keys = async () => [...store.keys()]
  }

  return { store, storage, setOrder, deletedKeys, totalBytes, prettyFileBytes }
}

function makeSyntheticSession(index: number, nowMs: number, payloadPad = ''): SessionMetrics {
  const updatedAt = nowMs - (index + 1) * 60_000
  const id = `sess-shard-${String(index).padStart(4, '0')}`
  const padText = payloadPad || `Synthetic session ${index} ${'x'.repeat(450)}`
  return {
    key: `claude:${id}`,
    source: 'claude',
    sessionId: id,
    title: `Session #${index} — ${padText.slice(0, 64)}`,
    model: 'claude-sonnet-4-5',
    cwd: `/tmp/workspace/project-${index % 12}`,
    updatedAt,
    running: false,
    hasLogRunningSignal: false,
    turnCount: 4,
    totals: {
      input: 4000 + index,
      cached: 12000 + index,
      cacheWrite: 500,
      output: 1200 + index,
      reasoning: 200,
      totalTokens: 17700 + index * 3,
      cacheHitRate: 0.75
    },
    usageBuckets: [
      {
        day: '2026-12-20',
        model: 'claude-sonnet-4-5',
        turns: 4,
        input: 4000 + index,
        cached: 12000 + index,
        cacheWrite: 500,
        output: 1200 + index,
        reasoning: 200,
        totalTokens: 17700 + index * 3
      }
    ],
    latestTurn: {
      index: 4,
      startedAt: updatedAt - 5000,
      completedAt: updatedAt,
      model: 'claude-sonnet-4-5',
      prompt: padText,
      input: 1000,
      cached: 3000,
      cacheWrite: 100,
      output: 300,
      reasoning: 50,
      totalTokens: 4400,
      cacheHitRate: 0.75,
      ttftMs: 420,
      durationMs: 2500,
      wallMs: 5000,
      tps: 120,
      live: false
    },
    turns: [
      {
        index: 4,
        startedAt: updatedAt - 5000,
        completedAt: updatedAt,
        model: 'claude-sonnet-4-5',
        prompt: padText,
        input: 1000,
        cached: 3000,
        cacheWrite: 100,
        output: 300,
        reasoning: 50,
        totalTokens: 4400,
        cacheHitRate: 0.75,
        ttftMs: 420,
        durationMs: 2500,
        wallMs: 5000,
        tps: 120,
        live: false
      }
    ]
  }
}

test('v1.13.0 Storage Sharding #1: Persists >1.4 MB / 750-entry cache under strict Orca 256 KiB / 5 MiB limits and restores 100% on reload', async () => {
  const { store, storage, totalBytes } = createStrictOrcaStorageMock()
  const writer = new PersistentSessionCache({ minAgeMs: 0 })
  const nowMs = Date.now()
  const entryCount = 750

  for (let i = 0; i < entryCount; i++) {
    const sess = makeSyntheticSession(i, nowMs)
    const ok = writer.set(
      'claude',
      `/tmp/claude/proj/${sess.sessionId}.jsonl`,
      10_000 + i,
      sess.updatedAt,
      `sig-${i}`,
      sess,
      nowMs
    )
    assert.equal(ok, true)
  }
  assert.equal(writer.size, entryCount)
  assert.equal(writer.isDirty(), true)

  // Confirm single-blob would have exceeded 1.4 MB (> Orca's 256 KiB single-key limit!)
  const unshardedBytes = Buffer.byteLength(JSON.stringify(writer.serializeForStorage()), 'utf8')
  assert.ok(
    unshardedBytes > 1_400_000,
    `Expected unsharded 750-entry payload > 1.4 MB, got ${unshardedBytes} bytes`
  )

  const saved = await writer.saveShardedToStorage(storage)
  assert.equal(writer.isDirty(), false, 'Cache must be marked clean after sharded save succeeds')
  assert.equal(saved.meta.version, PERSISTENT_SESSION_CACHE_VERSION)
  assert.equal(saved.meta.entryCount, entryCount)
  assert.ok(saved.meta.chunkCount >= 8 && saved.meta.chunkCount <= MAX_CACHE_CHUNKS)
  assert.equal(store.has(PERSISTENT_SESSION_CACHE_META_KEY), true)

  // Verify every single written key is strictly <= MAX_STORAGE_CHUNK_BYTES (196,608 B) and total < 2.5 MB
  for (const [k, v] of store.entries()) {
    const bytes = Buffer.byteLength(JSON.stringify(v), 'utf8')
    assert.ok(
      bytes <= MAX_STORAGE_CHUNK_BYTES,
      `Key ${k} exceeded MAX_STORAGE_CHUNK_BYTES: ${bytes} > ${MAX_STORAGE_CHUNK_BYTES}`
    )
  }
  const storedTotal = totalBytes()
  assert.ok(
    storedTotal <= MAX_STORAGE_TOTAL_BYTES,
    `Total compact stored bytes must stay <= MAX_STORAGE_TOTAL_BYTES (${MAX_STORAGE_TOTAL_BYTES}), got ${storedTotal}`
  )

  // Reload into a brand-new PersistentSessionCache and verify 100% of 750 entries restore cleanly
  const reader = new PersistentSessionCache({ minAgeMs: 0 })
  const loaded = await reader.loadShardedFromStorage(storage)
  assert.equal(loaded, true)
  assert.equal(reader.size, entryCount)
  assert.equal(reader.isDirty(), false)

  for (let i = 0; i < entryCount; i++) {
    const sess = makeSyntheticSession(i, nowMs)
    const hit = reader.get(
      'claude',
      `/tmp/claude/proj/${sess.sessionId}.jsonl`,
      10_000 + i,
      sess.updatedAt,
      `sig-${i}`
    )
    assert.equal(hit.hit, true, `Expected cache hit for entry ${i}`)
    if (hit.hit) {
      assert.equal(hit.session?.sessionId, sess.sessionId)
      assert.equal(hit.session?.totals.totalTokens, sess.totals.totalTokens)
    }
  }
})

test('v1.13.0 Storage Sharding #2: Shrinking cache from 8+ chunks to 2 chunks deletes obsolete chunks and legacy key', async () => {
  const { store, storage } = createStrictOrcaStorageMock({
    initial: [
      [
        PERSISTENT_SESSION_CACHE_STORAGE_KEY,
        { version: PERSISTENT_SESSION_CACHE_VERSION, savedAt: Date.now(), entries: [] }
      ]
    ]
  })
  const cache = new PersistentSessionCache({ minAgeMs: 0 })
  const nowMs = Date.now()

  // Populate 750 entries (~8+ chunks)
  for (let i = 0; i < 750; i++) {
    const sess = makeSyntheticSession(i, nowMs)
    cache.set('claude', `/tmp/shrink/${sess.sessionId}.jsonl`, 5000 + i, sess.updatedAt, '', sess, nowMs)
  }
  const first = await cache.saveShardedToStorage(storage)
  assert.ok(first.meta.chunkCount >= 8, `Expected >=8 chunks initially, got ${first.meta.chunkCount}`)
  assert.equal(store.has(PERSISTENT_SESSION_CACHE_STORAGE_KEY), false, 'Legacy single key must be cleaned up')

  // Shrink cache to ~120 entries (~2 chunks) by invalidating the rest
  for (let i = 120; i < 750; i++) {
    const id = `sess-shard-${String(i).padStart(4, '0')}`
    cache.invalidate('claude', `/tmp/shrink/${id}.jsonl`)
  }
  assert.equal(cache.size, 120)
  assert.equal(cache.isDirty(), true)

  const second = await cache.saveShardedToStorage(storage)
  assert.equal(second.meta.chunkCount, 2, `Expected 2 chunks after shrink, got ${second.meta.chunkCount}`)
  assert.equal(store.has(getPersistentSessionCacheChunkKey(0)), true)
  assert.equal(store.has(getPersistentSessionCacheChunkKey(1)), true)
  for (let i = 2; i < first.meta.chunkCount; i++) {
    assert.equal(
      store.has(getPersistentSessionCacheChunkKey(i)),
      false,
      `Obsolete chunk p${i} must be deleted after shrinking to 2 chunks`
    )
  }

  // Also test fallback cleanup when storage.delete & storage.keys are unavailable (sets null)
  const fallbackMock = createStrictOrcaStorageMock({ omitDelete: true, omitKeys: true })
  const fbCache = new PersistentSessionCache({ minAgeMs: 0 })
  for (let i = 0; i < 400; i++) {
    const sess = makeSyntheticSession(i, nowMs)
    fbCache.set('claude', `/tmp/fb/${sess.sessionId}.jsonl`, 5000 + i, sess.updatedAt, '', sess, nowMs)
  }
  const fb1 = await fbCache.saveShardedToStorage(fallbackMock.storage)
  assert.ok(fb1.meta.chunkCount >= 4)
  for (let i = 60; i < 400; i++) {
    fbCache.invalidate('claude', `/tmp/fb/sess-shard-${String(i).padStart(4, '0')}.jsonl`)
  }
  const fb2 = await fbCache.saveShardedToStorage(fallbackMock.storage)
  assert.ok(fb2.meta.chunkCount < fb1.meta.chunkCount)
  for (let i = fb2.meta.chunkCount; i < fb1.meta.chunkCount; i++) {
    assert.equal(
      fallbackMock.store.get(getPersistentSessionCacheChunkKey(i)),
      null,
      `Fallback without storage.delete must clear stale chunk p${i} to null`
    )
  }
})

test('v1.13.0 Storage Sharding #3: Mid-flush chunk write error keeps isDirty=true, preserves manifest, and mid-flush mutation keeps isDirty=true', async () => {
  const nowMs = Date.now()
  let failChunk1 = true
  const { store, storage, setOrder } = createStrictOrcaStorageMock({
    failOnSet: (key) => {
      if (failChunk1 && key === getPersistentSessionCacheChunkKey(1)) {
        return new Error('simulated mid-flush IPC failure on p1')
      }
      return null
    }
  })

  // Seed an initial valid 1-chunk manifest in storage
  const seed = new PersistentSessionCache({ minAgeMs: 0 })
  for (let i = 0; i < 10; i++) {
    const s = makeSyntheticSession(i, nowMs)
    seed.set('claude', `/tmp/err/${s.sessionId}.jsonl`, 1000 + i, s.updatedAt, '', s, nowMs)
  }
  await seed.saveShardedToStorage(storage)
  const originalMeta = JSON.parse(JSON.stringify(store.get(PERSISTENT_SESSION_CACHE_META_KEY)))
  assert.equal(originalMeta.chunkCount, 1)
  assert.equal(originalMeta.entryCount, 10)

  // Add enough entries to require >=3 chunks and trigger failure on chunk p1
  for (let i = 10; i < 250; i++) {
    const s = makeSyntheticSession(i, nowMs)
    seed.set('claude', `/tmp/err/${s.sessionId}.jsonl`, 1000 + i, s.updatedAt, '', s, nowMs)
  }
  assert.equal(seed.isDirty(), true)

  setOrder.length = 0
  await assert.rejects(() => seed.saveShardedToStorage(storage), /simulated mid-flush IPC failure/)
  assert.equal(seed.isDirty(), true, 'isDirty() MUST stay true when a chunk write fails')
  assert.equal(
    setOrder.includes(PERSISTENT_SESSION_CACHE_META_KEY),
    false,
    'Manifest .meta MUST NOT be written when any chunk write fails'
  )
  assert.deepEqual(
    store.get(PERSISTENT_SESSION_CACHE_META_KEY),
    originalMeta,
    'Previous valid manifest must remain completely untouched after mid-flush failure'
  )

  // Retry succeeds once error clears
  failChunk1 = false
  await seed.saveShardedToStorage(storage)
  assert.equal(seed.isDirty(), false)
  assert.equal((store.get(PERSISTENT_SESSION_CACHE_META_KEY) as any).entryCount, 250)

  // Mid-flush mutation guard: mutating cache while async save is in flight must keep isDirty=true
  const slowMock = createStrictOrcaStorageMock({ setDelayMs: 15 })
  const sNew = makeSyntheticSession(900, nowMs)
  seed.set('claude', `/tmp/err/${sNew.sessionId}.jsonl`, 2000, sNew.updatedAt, '', sNew, nowMs)
  const inFlight = seed.saveShardedToStorage(slowMock.storage)
  // Mutate mid-flush before writes complete
  const sMid = makeSyntheticSession(901, nowMs)
  seed.set('claude', `/tmp/err/${sMid.sessionId}.jsonl`, 2001, sMid.updatedAt, '', sMid, nowMs)
  await inFlight
  assert.equal(seed.isDirty(), true, 'Mid-flush mutation must prevent markClean() from clearing dirty flag')
})

test('v1.13.0 Storage Sharding #4: Oversized single entry is compacted/dropped safely and corrupt/partial chunks degrade cleanly', async () => {
  const { store, storage } = createStrictOrcaStorageMock()
  const cache = new PersistentSessionCache({ minAgeMs: 0 })
  const nowMs = Date.now()

  // Normal entries + one gigantic entry whose single JSON exceeds MAX_STORAGE_CHUNK_BYTES (210 KB)
  const normal1 = makeSyntheticSession(1, nowMs, 'small-1')
  const normal2 = makeSyntheticSession(2, nowMs, 'small-2')
  const huge = makeSyntheticSession(3, nowMs, 'Z'.repeat(210_000))
  cache.set('claude', '/tmp/ov/1.jsonl', 100, normal1.updatedAt, '', normal1, nowMs)
  cache.set('claude', '/tmp/ov/2.jsonl', 100, normal2.updatedAt, '', normal2, nowMs)
  cache.set('claude', '/tmp/ov/huge.jsonl', 999_999, huge.updatedAt, '', huge, nowMs)

  const saved = await cache.saveShardedToStorage(storage)
  assert.equal(saved.meta.entryCount, 2, 'Oversized single entry must be dropped rather than breaking flush')
  assert.equal(saved.meta.chunkCount, 1)

  // Corrupt chunk p1 in a 3-chunk store -> loadShardedFromStorage skips p1 and restores p0 & p2 without throwing
  const partialMock = createStrictOrcaStorageMock()
  const multi = new PersistentSessionCache({ minAgeMs: 0 })
  for (let i = 0; i < 250; i++) {
    const s = makeSyntheticSession(i, nowMs)
    multi.set('claude', `/tmp/partial/${s.sessionId}.jsonl`, 1000 + i, s.updatedAt, '', s, nowMs)
  }
  const multiSaved = await multi.saveShardedToStorage(partialMock.storage)
  assert.ok(multiSaved.meta.chunkCount >= 3)
  partialMock.store.set(getPersistentSessionCacheChunkKey(1), { version: 999, entries: 'corrupt' })

  const partialReader = new PersistentSessionCache({ minAgeMs: 0 })
  const ok = await partialReader.loadShardedFromStorage(partialMock.storage)
  assert.equal(ok, true)
  assert.ok(partialReader.size > 0 && partialReader.size < 250, 'Valid chunks must still load when one chunk is corrupt')
})

test('v1.13.0 Storage Sharding #5: Worker deactivate() flushes dirty cache cleanly within <150ms under strict Orca storage limits', async () => {
  await withTempDir(async (dir) => {
    clearClaudeCache()
    persistentSessionCache.clear()

    // Create 12 immutable Claude sessions (mtime 1 hour ago so they qualify for persistent cache)
    const projectDir = path.join(dir, '.claude', 'projects', 'shutdown-test')
    fs.mkdirSync(projectDir, { recursive: true })
    const oldMs = Date.now() - 3_600_000
    const pastDate = new Date(oldMs)
    for (let i = 0; i < 12; i++) {
      const f = path.join(projectDir, `shut-sess-${i}.jsonl`)
      fs.writeFileSync(f, makeClaudeTranscriptLines(`shut-sess-${i}`, 3, oldMs - i * 60_000))
      fs.utimesSync(f, pastDate, pastDate)
    }

    const { store, storage } = createStrictOrcaStorageMock()
    const prevHome = process.env.HOME
    const prevUserProfile = process.env.USERPROFILE
    process.env.HOME = dir
    process.env.USERPROFILE = dir
    const rpcHandlers = new Map<string, (input?: unknown) => Promise<unknown>>()

    try {
      activate({
        settings: {
          get: async () => makeAllDisabledSettings(['enableClaude']),
          set: async () => {},
          onDidChange: () => ({ dispose() {} })
        },
        storage,
        panels: {
          handle: (n: string, fn: any) => {
            rpcHandlers.set(n, fn)
            return { dispose() {} }
          },
          post: () => {}
        },
        commands: { register: () => ({ dispose() {} }) },
        events: { on: () => ({ dispose() {} }) },
        host: {
          has: (m: string) => m === 'statusBar.update',
          call: async () => null
        },
        log: () => {}
      } as any)

      // Run getHistory(365d) to populate dirty cache; debounce timer has NOT fired yet
      await rpcHandlers.get('getHistory')!({ range: '365d', force: true })
      assert.equal(persistentSessionCache.isDirty(), true, 'Cache should be dirty right after History scan before debounce fires')
      assert.equal(store.has(PERSISTENT_SESSION_CACHE_META_KEY), false, 'Debounce should not have written yet')

      // Deactivate immediately -> must flush dirty cache cleanly within <150ms!
      const t0 = Date.now()
      await deactivate()
      const elapsedMs = Date.now() - t0
      assert.ok(elapsedMs < 150, `deactivate() flush must complete within <150ms, took ${elapsedMs}ms`)

      assert.equal(store.has(PERSISTENT_SESSION_CACHE_META_KEY), true, 'deactivate() must flush .meta to storage')
      const meta = store.get(PERSISTENT_SESSION_CACHE_META_KEY) as any
      assert.equal(meta.version, PERSISTENT_SESSION_CACHE_VERSION)
      assert.ok(meta.chunkCount >= 1)
      assert.equal(meta.entryCount, 12)

      // Fresh PersistentSessionCache reloads all 12 sessions cleanly from storage
      const reloaded = new PersistentSessionCache()
      assert.equal(await reloaded.loadShardedFromStorage(storage), true)
      assert.equal(reloaded.size, 12)

      // Also verify bounded timeout: even if storage.set hangs (500ms), deactivate() returns in <=180ms without hanging!
      const slowMock = createStrictOrcaStorageMock({ setDelayMs: 500 })
      clearClaudeCache()
      persistentSessionCache.clear()
      activate({
        settings: {
          get: async () => makeAllDisabledSettings(['enableClaude']),
          set: async () => {},
          onDidChange: () => ({ dispose() {} })
        },
        storage: slowMock.storage,
        panels: {
          handle: (n: string, fn: any) => {
            rpcHandlers.set(n, fn)
            return { dispose() {} }
          },
          post: () => {}
        },
        commands: { register: () => ({ dispose() {} }) },
        events: { on: () => ({ dispose() {} }) },
        host: {
          has: (m: string) => m === 'statusBar.update',
          call: async () => null
        },
        log: () => {}
      } as any)
      await rpcHandlers.get('getHistory')!({ range: '365d', force: true })
      const tSlow0 = Date.now()
      await deactivate()
      const slowElapsedMs = Date.now() - tSlow0
      assert.ok(
        slowElapsedMs < 250,
        `deactivate() must enforce bounded shutdown budget even when storage.set hangs, took ${slowElapsedMs}ms`
      )
    } finally {
      await deactivate()
      clearClaudeCache()
      persistentSessionCache.clear()
      if (prevHome === undefined) delete process.env.HOME
      else process.env.HOME = prevHome
      if (prevUserProfile === undefined) delete process.env.USERPROFILE
      else process.env.USERPROFILE = prevUserProfile
    }
  })
})

test('v1.13.0 Storage Sharding #6: Consecutive multi-flush clears in-flight guard so Flush #1 (103 live) followed by Flush #2 (732 history) persists all 732 entries', async () => {
  await withTempDir(async (dir) => {
    clearClaudeCache()
    persistentSessionCache.clear()

    const { store, storage, prettyFileBytes } = createStrictOrcaStorageMock()
    const prevHome = process.env.HOME
    const prevUserProfile = process.env.USERPROFILE
    process.env.HOME = dir
    process.env.USERPROFILE = dir
    const rpcHandlers = new Map<string, (input?: unknown) => Promise<unknown>>()

    const nowMs = Date.now()
    const seedEntries = (startIdx: number, count: number) => {
      for (let i = startIdx; i < startIdx + count; i++) {
        const sess = makeSyntheticSession(i, nowMs)
        const ok = persistentSessionCache.set(
          'claude',
          `/tmp/multi-flush/${sess.sessionId}.jsonl`,
          10_000 + i,
          sess.updatedAt,
          `mf-${i}`,
          sess,
          nowMs
        )
        assert.equal(ok, true)
      }
    }

    try {
      activate({
        settings: {
          get: async () => makeAllDisabledSettings(['enableClaude']),
          set: async () => {},
          onDidChange: () => ({ dispose() {} })
        },
        storage,
        panels: {
          handle: (n: string, fn: any) => {
            rpcHandlers.set(n, fn)
            return { dispose() {} }
          },
          post: () => {}
        },
        commands: { register: () => ({ dispose() {} }) },
        events: { on: () => ({ dispose() {} }) },
        host: {
          has: (m: string) => m === 'statusBar.update',
          call: async () => null
        },
        log: () => {}
      } as any)

      await rpcHandlers.get('getState')!()

      // Flush #1: seed 103 live entries and trigger post-getHistory 500ms flush
      seedEntries(0, 103)
      assert.equal(persistentSessionCache.size, 103)
      assert.equal(persistentSessionCache.isDirty(), true)
      await rpcHandlers.get('getHistory')!({ range: '365d', force: true })

      // Wait for Flush #1 (500ms debounce) to complete
      const deadline1 = Date.now() + 2_000
      while (
        Date.now() < deadline1 &&
        ((store.get(PERSISTENT_SESSION_CACHE_META_KEY) as any)?.entryCount ?? 0) !== 103
      ) {
        await new Promise((r) => setTimeout(r, 40))
      }
      const meta1 = store.get(PERSISTENT_SESSION_CACHE_META_KEY) as any
      assert.ok(meta1, 'Flush #1 must write .meta')
      assert.equal(meta1.entryCount, 103, 'Flush #1 must persist all 103 live entries')
      assert.equal(persistentSessionCache.isDirty(), false)

      // Flush #2: add 629 more history entries (total 732) and run getHistory -> 500ms flush MUST run!
      seedEntries(103, 629)
      assert.equal(persistentSessionCache.size, 732)
      assert.equal(persistentSessionCache.isDirty(), true)
      await rpcHandlers.get('getHistory')!({ range: '365d', force: true })

      const deadline2 = Date.now() + 2_500
      while (
        Date.now() < deadline2 &&
        ((store.get(PERSISTENT_SESSION_CACHE_META_KEY) as any)?.entryCount ?? 0) !== 732
      ) {
        await new Promise((r) => setTimeout(r, 40))
      }
      const meta2 = store.get(PERSISTENT_SESSION_CACHE_META_KEY) as any
      assert.ok(meta2, 'Flush #2 must write updated .meta')
      assert.equal(
        meta2.entryCount,
        732,
        'Flush #2 MUST clear in-flight guard and persist all 732 entries (not stay stuck at 103)'
      )
      assert.notEqual(meta2.snapshotId, meta1.snapshotId, 'Flush #2 must stamp a fresh snapshotId')
      assert.equal(persistentSessionCache.isDirty(), false)
      assert.ok(
        prettyFileBytes() <= ORCA_MAX_TOTAL_STORAGE_BYTES,
        `Pretty-printed storage.json must fit within 5 MiB, got ${prettyFileBytes()} B`
      )

      // Reload into a fresh cache and verify all 732 entries restore cleanly
      const reloaded = new PersistentSessionCache({ minAgeMs: 0 })
      assert.equal(await reloaded.loadShardedFromStorage(storage), true)
      assert.equal(reloaded.size, 732)
    } finally {
      await deactivate()
      clearClaudeCache()
      persistentSessionCache.clear()
      if (prevHome === undefined) delete process.env.HOME
      else process.env.HOME = prevHome
      if (prevUserProfile === undefined) delete process.env.USERPROFILE
      else process.env.USERPROFILE = prevUserProfile
    }
  })
})

test('v1.13.0 Storage Sharding #7: Worker Flush #1 chunk p1 failure clears in-flight guard, keeps isDirty=true, and automatic retry commits all entries', async () => {
  await withTempDir(async (dir) => {
    clearClaudeCache()
    persistentSessionCache.clear()

    let injectFailure = true
    let failedAttempts = 0
    const { store, storage } = createStrictOrcaStorageMock({
      failOnSet: (key) => {
        if (injectFailure && key === getPersistentSessionCacheChunkKey(1)) {
          failedAttempts++
          return new Error('simulated transient chunk p1 write failure')
        }
        return null
      }
    })

    const prevHome = process.env.HOME
    const prevUserProfile = process.env.USERPROFILE
    process.env.HOME = dir
    process.env.USERPROFILE = dir
    const rpcHandlers = new Map<string, (input?: unknown) => Promise<unknown>>()
    const origWarn = console.warn
    const warnings: string[] = []
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(' '))
    }

    try {
      activate({
        settings: {
          get: async () => makeAllDisabledSettings(['enableClaude']),
          set: async () => {},
          onDidChange: () => ({ dispose() {} })
        },
        storage,
        panels: {
          handle: (n: string, fn: any) => {
            rpcHandlers.set(n, fn)
            return { dispose() {} }
          },
          post: () => {}
        },
        commands: { register: () => ({ dispose() {} }) },
        events: { on: () => ({ dispose() {} }) },
        host: {
          has: (m: string) => m === 'statusBar.update',
          call: async () => null
        },
        log: () => {}
      } as any)

      await rpcHandlers.get('getState')!()

      // Seed 220 entries (>=3 chunks) so chunk p1 is written during Flush #1
      const nowMs = Date.now()
      for (let i = 0; i < 220; i++) {
        const sess = makeSyntheticSession(i, nowMs)
        persistentSessionCache.set(
          'claude',
          `/tmp/retry/${sess.sessionId}.jsonl`,
          8_000 + i,
          sess.updatedAt,
          `rt-${i}`,
          sess,
          nowMs
        )
      }
      await rpcHandlers.get('getHistory')!({ range: '365d', force: true })

      // Wait for Flush #1 to hit the injected p1 failure
      const failDeadline = Date.now() + 2_000
      while (Date.now() < failDeadline && failedAttempts === 0) {
        await new Promise((r) => setTimeout(r, 40))
      }
      assert.ok(failedAttempts >= 1, 'Flush #1 must attempt chunk p1 and hit injected failure')
      // Allow rejection microtasks & .finally() cleanup to settle
      await new Promise((r) => setTimeout(r, 80))
      assert.equal(persistentSessionCache.isDirty(), true, 'isDirty() must remain true after failed flush')
      assert.equal(store.has(PERSISTENT_SESSION_CACHE_META_KEY), false, '.meta must not be committed on chunk failure')
      assert.ok(
        warnings.some((w) => w.includes('persistent session cache flush failed')),
        'Flush failure must emit a concise console.warn'
      )

      // Clear failure and wait for automatic backoff retry to succeed (proves in-flight guard cleared!)
      injectFailure = false
      const retryDeadline = Date.now() + 3_500
      while (
        Date.now() < retryDeadline &&
        ((store.get(PERSISTENT_SESSION_CACHE_META_KEY) as any)?.entryCount ?? 0) !== 220
      ) {
        await new Promise((r) => setTimeout(r, 50))
      }

      const meta = store.get(PERSISTENT_SESSION_CACHE_META_KEY) as any
      assert.ok(meta, 'Automatic retry must commit .meta once failure clears')
      assert.equal(meta.entryCount, 220)
      assert.equal(persistentSessionCache.isDirty(), false, 'Cache must be marked clean after retry succeeds')

      const reloaded = new PersistentSessionCache({ minAgeMs: 0 })
      assert.equal(await reloaded.loadShardedFromStorage(storage), true)
      assert.equal(reloaded.size, 220)
    } finally {
      console.warn = origWarn
      await deactivate()
      clearClaudeCache()
      persistentSessionCache.clear()
      if (prevHome === undefined) delete process.env.HOME
      else process.env.HOME = prevHome
      if (prevUserProfile === undefined) delete process.env.USERPROFILE
      else process.env.USERPROFILE = prevUserProfile
    }
  })
})

test('v1.13.0 Storage Sharding #8: Mixed-generation p0 overwrite on Flush #2 chunk p1 failure is rejected cleanly on reload via snapshotId', async () => {
  const nowMs = Date.now()
  let failFlush2P1 = false
  const { store, storage } = createStrictOrcaStorageMock({
    failOnSet: (key) => {
      if (failFlush2P1 && key === getPersistentSessionCacheChunkKey(1)) {
        return new Error('simulated Flush #2 failure on p1 after p0 overwrite')
      }
      return null
    }
  })

  // Flush #1: commit 250 older entries across >=3 chunks (generation 1)
  const writer = new PersistentSessionCache({ minAgeMs: 0 })
  for (let i = 100; i < 350; i++) {
    const sess = makeSyntheticSession(i, nowMs)
    writer.set('claude', `/tmp/mix/${sess.sessionId}.jsonl`, 5000 + i, sess.updatedAt, `g1-${i}`, sess, nowMs)
  }
  const flush1 = await writer.saveShardedToStorage(storage)
  assert.ok(flush1.meta.chunkCount >= 3)
  const gen1SnapshotId = flush1.meta.snapshotId
  assert.ok(gen1SnapshotId)

  // Flush #2: add 60 brand-new (most recent) entries (0..59) so p0 shifts completely to gen-2,
  // then fail chunk p1 AFTER p0 was overwritten!
  for (let i = 0; i < 60; i++) {
    const sess = makeSyntheticSession(i, nowMs)
    writer.set('claude', `/tmp/mix/${sess.sessionId}.jsonl`, 9000 + i, sess.updatedAt, `g2-${i}`, sess, nowMs)
  }
  failFlush2P1 = true
  await assert.rejects(() => writer.saveShardedToStorage(storage), /simulated Flush #2 failure on p1/)

  // Confirm p0 was overwritten with gen-2 snapshotId while .meta stayed at gen-1 snapshotId
  const metaAfterFail = store.get(PERSISTENT_SESSION_CACHE_META_KEY) as any
  const p0AfterFail = store.get(getPersistentSessionCacheChunkKey(0)) as any
  assert.equal(metaAfterFail.snapshotId, gen1SnapshotId, '.meta must stay on gen-1 snapshotId')
  assert.notEqual(
    p0AfterFail.snapshotId,
    gen1SnapshotId,
    'p0 was overwritten with gen-2 snapshotId before p1 failed'
  )

  let expectedMatchingGen1Entries = 0
  for (let c = 0; c < flush1.meta.chunkCount; c++) {
    const ch = store.get(getPersistentSessionCacheChunkKey(c)) as any
    if (ch?.snapshotId === gen1SnapshotId) expectedMatchingGen1Entries += ch.entries.length
  }
  assert.ok(expectedMatchingGen1Entries > 0 && expectedMatchingGen1Entries < 250)

  // Reload into a fresh PersistentSessionCache -> MUST reject mismatched-generation chunks cleanly!
  const reader = new PersistentSessionCache({ minAgeMs: 0 })
  const loaded = await reader.loadShardedFromStorage(storage)
  assert.equal(loaded, true)
  // Must NOT mix gen-2 chunks into gen-1 load, and MUST contain zero entries from mismatched gen-2 chunks!
  assert.equal(
    reader.size,
    expectedMatchingGen1Entries,
    'Reload must reject mismatched-generation chunks (including p0) and load only matching gen-1 chunks'
  )
  for (let i = 0; i < 60; i++) {
    const sess = makeSyntheticSession(i, nowMs)
    const hit = reader.get('claude', `/tmp/mix/${sess.sessionId}.jsonl`, 9000 + i, sess.updatedAt, `g2-${i}`)
    assert.equal(hit.hit, false, `Gen-2 entry ${i} from failed Flush #2 must NEVER leak into gen-1 load`)
  }

  // Also verify if ALL chunks are overwritten with gen-2 and .meta still has gen-1, reload degrades cleanly to 0 entries
  for (let c = 0; c < flush1.meta.chunkCount; c++) {
    const ch = store.get(getPersistentSessionCacheChunkKey(c)) as any
    store.set(getPersistentSessionCacheChunkKey(c), { ...ch, snapshotId: 'stale-other-gen' })
  }
  const readerAllMismatch = new PersistentSessionCache({ minAgeMs: 0 })
  const loadedAllMismatch = await readerAllMismatch.loadShardedFromStorage(storage)
  assert.equal(loadedAllMismatch, false)
  assert.equal(readerAllMismatch.size, 0)
})

test('v1.13.0 Storage Sharding #9: Sanitizes undefined/non-finite fields for Orca Zod z.json() validation and supports string-encoded shard reload', async () => {
  const { store, storage } = createStrictOrcaStorageMock()

  // 1. Confirm the strict mock reproduces Orca 1.4.0's exact Zod z.json() rejections
  await assert.rejects(
    () => storage.set('test.undef', { version: 1, branch: undefined }),
    /Invalid input/
  )
  await assert.rejects(
    () => storage.set('test.nan', { version: 1, badNum: Number.NaN }),
    /Invalid input/
  )
  await assert.rejects(
    () => storage.set('test.inf', { version: 1, badNum: Number.POSITIVE_INFINITY }),
    /Invalid input/
  )

  // 2. Seed SessionMetrics with explicit undefined optional properties (as produced by adapters/cloneSessionMetrics)
  const writer = new PersistentSessionCache({ minAgeMs: 0 })
  const nowMs = Date.now()
  for (let i = 0; i < 20; i++) {
    const sess = makeSyntheticSession(i, nowMs)
    // Explicitly set own properties to undefined (mirrors real adapter objects)
    ;(sess as any).branch = undefined
    ;(sess as any).cwd = undefined
    ;(sess as any).model = undefined
    if (sess.latestTurn) (sess.latestTurn as any).model = undefined
    if (sess.turns[0]) (sess.turns[0] as any).model = undefined
    writer.set('claude', `/tmp/zod/${sess.sessionId}.jsonl`, 4000 + i, sess.updatedAt, '', sess, nowMs)
  }

  // Must succeed cleanly under strict Orca Zod z.json() mock with zero 'value: Invalid input'
  const saved = await writer.saveShardedToStorage(storage)
  assert.equal(saved.meta.entryCount, 20)
  assert.equal(writer.isDirty(), false)

  // Reload and verify all 20 entries restored cleanly
  const readerObj = new PersistentSessionCache({ minAgeMs: 0 })
  assert.equal(await readerObj.loadShardedFromStorage(storage), true)
  assert.equal(readerObj.size, 20)

  // 3. Backward-compatible string-encoded meta & chunk reload (and graceful degradation on corrupt string)
  const stringStore = new Map<string, unknown>()
  stringStore.set(
    PERSISTENT_SESSION_CACHE_META_KEY,
    JSON.stringify(store.get(PERSISTENT_SESSION_CACHE_META_KEY))
  )
  for (let c = 0; c < saved.meta.chunkCount; c++) {
    const key = getPersistentSessionCacheChunkKey(c)
    stringStore.set(key, JSON.stringify(store.get(key)))
  }
  const stringStorage = createStrictOrcaStorageMock({ initial: stringStore }).storage
  const readerStr = new PersistentSessionCache({ minAgeMs: 0 })
  assert.equal(await readerStr.loadShardedFromStorage(stringStorage), true)
  assert.equal(readerStr.size, 20)

  // Corrupt string chunk degrades cleanly without throwing
  const corruptStrStorage = createStrictOrcaStorageMock({
    initial: [
      [PERSISTENT_SESSION_CACHE_META_KEY, JSON.stringify(store.get(PERSISTENT_SESSION_CACHE_META_KEY))],
      [getPersistentSessionCacheChunkKey(0), '{not valid json']
    ]
  }).storage
  const readerCorrupt = new PersistentSessionCache({ minAgeMs: 0 })
  assert.equal(await readerCorrupt.loadShardedFromStorage(corruptStrStorage), false)
  assert.equal(readerCorrupt.size, 0)
})
