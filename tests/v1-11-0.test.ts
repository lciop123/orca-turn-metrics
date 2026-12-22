import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { DatabaseSync } from 'node:sqlite'
import { clearAntigravityCache, parseAntigravityFile } from '../src/adapters/antigravity.ts'
import { clearClaudeCache, parseClaudeFile } from '../src/adapters/claude.ts'
import { clearCodexCache, parseCodexFile } from '../src/adapters/codex.ts'
import { buildSessionMetrics, type RawStep } from '../src/adapters/common.ts'
import { clearCopilotCache, parseCopilotFile } from '../src/adapters/copilot.ts'
import { clearDshCache, parseDshFile } from '../src/adapters/dsh.ts'
import {
  clearExtraAgentsCache,
  parseDevinFile,
  parseDroidFile,
  parseJcodeFile,
  parseKimiStateFile
} from '../src/adapters/extra-agents.ts'
import { clearOpenCodeCache, scanOpenCodeSessions } from '../src/adapters/opencode.ts'
import {
  clearPiCache,
  parseOmpFile,
  parseOpenClawFile,
  parsePiFile,
  parsePrimeAgentFile,
  scanPiSessions
} from '../src/adapters/pi.ts'
import { clearZcodeCache, scanZcodeSessions } from '../src/adapters/zcode.ts'
import {
  CACHE_DORMANT_AFTER_EXPIRY_MS,
  computeCacheHealth
} from '../src/cache-health.ts'
import { buildUsageHistory, normalizeHistoryAgentFilter } from '../src/history.ts'
import { buildStatusBarTooltip } from '../src/i18n.ts'
import {
  computeSessionCostSummary,
  estimateColdVsWarmCost,
  estimateCostUsd,
  lookupModelPrice,
  lookupModelPriceDetail,
  parseCustomModelRates
} from '../src/pricing.ts'
import {
  ALL_STATUS_BAR_SECTIONS,
  PRESET_STATUS_BAR_SECTIONS,
  STATUS_BAR_TEXT_MAX_LEN,
  STATUS_BAR_TOOLTIP_MAX_LEN,
  fmtRuntimeStatusBar,
  formatStatusBarText,
  toLocalDateKey,
  type LiveRuntimeInfo,
  type MetricsStatePayload,
  type SessionMetrics
} from '../src/protocol.ts'
import { ActiveRuntimeTracker, mergeTimeIntervalsMs } from '../src/runtime.ts'
import {
  isSessionInFocusedWorkspace,
  orderSessionsForDisplay,
  pickActiveSession
} from '../src/selection.ts'
import activate, { deactivate } from '../src/worker.ts'

const REPO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CJK_RE = /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/

function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-tm-v111-'))
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      fs.rmSync(dir, { recursive: true, force: true })
    })
}

function parseCsvRows(csvText: string): string[][] {
  const text = csvText.replace(/^\uFEFF/, '')
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let inQuotes = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"'
        i++
      } else if (ch === '"') {
        inQuotes = false
      } else {
        cell += ch
      }
    } else if (ch === '"') {
      inQuotes = true
    } else if (ch === ',') {
      row.push(cell)
      cell = ''
    } else if (ch === '\r' && text[i + 1] === '\n') {
      row.push(cell)
      rows.push(row)
      row = []
      cell = ''
      i++
    } else if (ch === '\n') {
      row.push(cell)
      rows.push(row)
      row = []
      cell = ''
    } else {
      cell += ch
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell)
    rows.push(row)
  }
  return rows
}

function createPanelHarness(opts: {
  lang?: 'en' | 'zh'
  rpcHandler?: (name: string, input: any) => Promise<any>
  saveAs?: (params: any) => Promise<any>
  nowMono?: () => number
} = {}) {
  const i18nCode = fs.readFileSync(path.join(REPO_DIR, 'panel', 'i18n.js'), 'utf8')
  const appCode = fs.readFileSync(path.join(REPO_DIR, 'panel', 'app.js'), 'utf8')

  const makeNode = (id = '', tag = 'div') => {
    const attrs = new Map<string, string>()
    const listeners = new Map<string, Array<(ev: any) => unknown>>()
    const classes = new Set<string>()
    const node: any = {
      id,
      tagName: tag.toUpperCase(),
      textContent: '',
      innerHTML: '',
      title: '',
      href: '',
      download: '',
      disabled: false,
      checked: false,
      hidden: false,
      style: {},
      dataset: {},
      children: [],
      className: '',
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
      setAttribute: (k: string, v: string) => {
        attrs.set(k, String(v))
        if (k === 'lang') node.lang = String(v)
      },
      getAttribute: (k: string) => attrs.get(k) ?? null,
      removeAttribute: (k: string) => attrs.delete(k),
      addEventListener: (ev: string, fn: (e: any) => unknown) => {
        const list = listeners.get(ev) || []
        list.push(fn)
        listeners.set(ev, list)
      },
      dispatch: async (ev: string, payload: any = {}) => {
        for (const fn of listeners.get(ev) || []) {
          await fn(payload)
        }
      },
      click: () => undefined,
      querySelectorAll: (sel: string) => {
        if (sel.startsWith('button')) {
          return node.children.filter((c: any) => c.tagName === 'BUTTON')
        }
        return []
      },
      querySelector: () => makeNode(),
      appendChild: (c: any) => {
        c.parentNode = node
        node.children.push(c)
        return c
      },
      insertBefore: (c: any, ref: any) => {
        const idx = node.children.indexOf(c)
        if (idx >= 0) node.children.splice(idx, 1)
        const refIdx = ref ? node.children.indexOf(ref) : -1
        c.parentNode = node
        if (refIdx >= 0) node.children.splice(refIdx, 0, c)
        else node.children.push(c)
        return c
      },
      remove: () => {
        if (node.parentNode && Array.isArray(node.parentNode.children)) {
          const idx = node.parentNode.children.indexOf(node)
          if (idx >= 0) node.parentNode.children.splice(idx, 1)
        }
      }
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
  const docEl = makeNode('html', 'html')
  docEl.lang = opts.lang || 'en'
  const storage = new Map<string, string>()

  const win: any = {
    location: { search: '' },
    URLSearchParams,
    navigator: { language: opts.lang === 'zh' ? 'zh-CN' : 'en-US' },
    document: {
      hidden: false,
      visibilityState: 'visible',
      documentElement: docEl,
      body: makeNode('body', 'body'),
      getElementById: getEl,
      querySelectorAll: () => [],
      createElement: (tag: string) => makeNode('', tag),
      addEventListener: () => undefined,
      removeEventListener: () => undefined
    },
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storage.set(k, String(v))
      }
    },
    URL: {
      createObjectURL: () => 'blob:mock',
      revokeObjectURL: () => undefined
    },
    Blob: class MockBlob {
      parts: any[]
      opts: any
      constructor(parts: any[], o: any) {
        this.parts = parts
        this.opts = o
      }
    },
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    matchMedia: () => ({ matches: false, addEventListener: () => undefined }),
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    requestAnimationFrame: (cb: () => void) => {
      cb()
      return 1
    },
    cancelAnimationFrame: () => undefined,
    setTimeout,
    clearTimeout,
    performance: { now: opts.nowMono || (() => Date.now()) },
    orca: {
      locale: opts.lang === 'zh' ? 'zh-CN' : 'en-US',
      plugin: {
        request: opts.rpcHandler || (async () => ({})),
        on: () => ({ dispose: () => undefined })
      },
      ...(opts.saveAs ? { files: { saveAs: opts.saveAs } } : {})
    }
  }
  win.window = win
  win.globalThis = win
  win.self = win

  const context = vm.createContext(win)
  vm.runInContext(i18nCode, context)
  vm.runInContext(appCode, context)
  return {
    win,
    ui: win.TurnMetricsUI,
    i18n: win.TurnMetricsI18n,
    getEl,
    dispose: () => win.TurnMetricsUI.disposePanel()
  }
}

/* ============================================================================
 * Deliverable 1: Issue #12 OMP TTFT & tok/s + Adapter Timing Audit
 * ========================================================================== */

test('v1.11.0 Issue #12: OMP msg.duration & msg.ttft, entry.timestamp flush ordering, fallback chain, toolResult wait exclusion & active multi-step turn', async () => {
  clearPiCache()
  await withTempDir((tmpDir) => {
    const now = Date.now()
    const ompFile = path.join(tmpDir, 'omp-issue12.jsonl')
    const t0 = now - 90_000

    const lines = [
      JSON.stringify({ type: 'session', id: 'omp-iss12-id', cwd: '/proj/omp-app', timestamp: new Date(t0).toISOString() }),
      // Turn 1: OMP explicit `duration` + `ttft` across a 2-step tool-calling turn with a 45s tool execution gap
      JSON.stringify({
        type: 'message',
        timestamp: new Date(t0 + 1000).toISOString(),
        message: { role: 'user', content: 'Fix OMP speed and TTFT reporting', timestamp: t0 + 1000 }
      }),
      JSON.stringify({
        type: 'message',
        timestamp: new Date(t0 + 5500).toISOString(),
        message: {
          role: 'assistant',
          provider: 'anthropic',
          model: 'claude-sonnet-4-5',
          timestamp: t0 + 1100,
          duration: 4400, // 400ms TTFT + 4000ms gen -> 200 output / 4s = 50 tok/s
          ttft: 400,
          stopReason: 'toolUse',
          usage: { input: 1000, cacheRead: 9000, cacheWrite: 0, output: 150, reasoning: 50 }
        }
      }),
      // Long 45-second tool execution!
      JSON.stringify({
        type: 'message',
        timestamp: new Date(t0 + 50_500).toISOString(),
        message: { role: 'toolResult', toolName: 'bash', timestamp: t0 + 50_500 }
      }),
      // Step 2: no explicit duration; uses entryTs - msgTs = 3000ms (with explicit ttftMs: 500 -> gen 2500ms, output 150 -> 60 tok/s)
      JSON.stringify({
        type: 'message',
        timestamp: new Date(t0 + 53_600).toISOString(),
        message: {
          role: 'assistant',
          provider: 'anthropic',
          model: 'claude-sonnet-4-5',
          timestamp: t0 + 50_600,
          ttftMs: 500,
          stopReason: 'stop',
          usage: { input: 1200, cacheRead: 9500, cacheWrite: 0, output: 150, reasoning: 0 }
        }
      }),
      // Turn 2: completedAt - msgTs fallback (no explicit duration) + entryTs == msgTs fallback via endTs - prevStepTs
      JSON.stringify({
        type: 'message',
        timestamp: new Date(t0 + 60_000).toISOString(),
        message: { role: 'user', content: 'Run verification tests', timestamp: t0 + 60_000 }
      }),
      JSON.stringify({
        type: 'message',
        timestamp: new Date(t0 + 62_500).toISOString(),
        message: {
          role: 'assistant',
          provider: 'anthropic',
          model: 'claude-sonnet-4-5',
          timestamp: t0 + 60_100,
          completedAt: t0 + 62_100, // completedAt - msgTs = 2000ms -> 100 / 2s = 50 tok/s
          stopReason: 'toolUse',
          usage: { input: 1300, cacheRead: 10000, cacheWrite: 0, output: 100, reasoning: 0 }
        }
      }),
      // Tool runs 12s, ends at t0 + 74_500
      JSON.stringify({
        type: 'message',
        timestamp: new Date(t0 + 74_500).toISOString(),
        message: { role: 'toolResult', toolName: 'test', timestamp: t0 + 74_500 }
      }),
      // Step 2 of Turn 2: only entryTs === msgTs (no duration/completedAt) -> falls back to endTs - prevStepTs = 4000ms (NOT including 12s tool wait!)
      // And stopReason: 'toolUse' -> actively running multi-step turn!
      JSON.stringify({
        type: 'message',
        timestamp: new Date(t0 + 78_500).toISOString(),
        message: {
          role: 'assistant',
          provider: 'anthropic',
          model: 'claude-sonnet-4-5',
          timestamp: t0 + 78_500,
          stopReason: 'toolUse',
          usage: { input: 1400, cacheRead: 11000, cacheWrite: 0, output: 200, reasoning: 0 }
        }
      })
    ]

    fs.writeFileSync(ompFile, lines.join('\n') + '\n', 'utf8')
    const sess = parseOmpFile(ompFile, now)!
    assert.ok(sess)
    assert.equal(sess.source, 'omp')
    assert.equal(sess.turnCount, 2)
    assert.equal(sess.turns.length, 2)

    // Turn 1 (turns[1] since newest-first):
    // Step 1: ttft 400ms, dur 4400ms -> gen 4000ms, output 200 (150+50)
    // Step 2: ttftMs 500ms, entryTs-msgTs 3000ms -> gen 2500ms, output 150
    // Combined Turn 1: ttftMs = 400 (first step), genMs = 6500ms, output = 350 -> 350 / 6.5 = 53.846 tok/s
    const turn1 = sess.turns[1]
    assert.equal(turn1.turnIndex, 1)
    assert.equal(turn1.ttftMs, 400)
    assert.equal(turn1.endedAt, t0 + 53_600, 'endedAt must use completion flush entryTs > msgTs')
    assert.ok(turn1.tps != null && Math.abs(turn1.tps - 350 / 6.5) < 0.05, `unexpected turn1 tps: ${turn1.tps}`)
    assert.equal(turn1.live, false)

    // Turn 2 (turns[0] newest-first, currently active multi-step tool turn at t0 + 78_500 = now - 11.5s):
    // Step 1: completedAt - msgTs = 2000ms, output 100
    // Step 2: endTs - prevStepTs (toolResult) = 4000ms, output 200
    // Combined Turn 2: genMs = 6000ms, output = 300 -> 50.0 tok/s, running=true, live=true
    const turn2 = sess.turns[0]
    assert.equal(turn2.turnIndex, 2)
    assert.equal(turn2.ttftMs, null)
    assert.ok(turn2.tps != null && Math.abs(turn2.tps - 50) < 0.05, `unexpected turn2 tps: ${turn2.tps}`)
    assert.equal(sess.running, true, 'open toolUse turn within 120s must remain running=true past 8s')
    assert.equal(turn2.live, true, 'active multi-step turn must be marked live=true')

    // Session Average: (350 + 300) / (6.5 + 6.0) = 650 / 12.5 = 52.0 tok/s, avgTtft = 400ms
    assert.equal(sess.avgTtftMs, 400)
    assert.ok(sess.avgTps != null && Math.abs(sess.avgTps - 52) < 0.05, `unexpected avgTps: ${sess.avgTps}`)

    // Status bar reflects active turn ~50.0 tok/s cleanly
    const barEn = formatStatusBarText(sess, 'session', true, 'en')
    assert.match(barEn, /\[OMP\]/)
    assert.match(barEn, /~50\.0 (tok\/s|t\/s)/)
    assert.ok(barEn.length <= STATUS_BAR_TEXT_MAX_LEN)

    // Cache hit past 120s staleness flips running=false and latestTurn.live=false cleanly
    const origNow = Date.now
    try {
      Date.now = () => now + 180_000
      const stale = parseOmpFile(ompFile, now)!
      assert.equal(stale.running, false)
      assert.equal(stale.latestTurn?.live, false)
    } finally {
      Date.now = origNow
    }

    // Same parser works for pi, prime-agent, and openclaw
    assert.equal(parsePiFile(ompFile, now)?.avgTtftMs, 400)
    assert.equal(parsePrimeAgentFile(ompFile, now)?.source, 'prime-agent')
    assert.equal(parseOpenClawFile(ompFile, now)?.source, 'openclaw')
  })
})

test('v1.11.0 Issue #12: real local ~/.pi sessions (when present) report realistic tok/s and valid completion timestamps', () => {
  const realPiRoot = path.join(os.homedir(), '.pi', 'agent', 'sessions')
  if (!fs.existsSync(realPiRoot)) return
  clearPiCache()
  const sessions = scanPiSessions(os.homedir(), undefined, 50, 365 * 86_400_000)
  assert.ok(sessions.length > 0, 'expected local ~/.pi sessions')
  const withEnoughOut = sessions.filter((s) => s.turns.some((t) => t.output >= 16))
  const withTps = withEnoughOut.filter((s) => s.avgTps != null && s.avgTps > 0 && s.avgTps <= 1500)
  assert.ok(withTps.length > 0, 'real local ~/.pi sessions with output >= 16 must produce valid avgTps')
  for (const s of withTps) {
    assert.ok(s.updatedAt > 0)
    for (const t of s.turns) {
      if (t.startedAt > 0 && t.endedAt > 0) {
        assert.ok(t.endedAt >= t.startedAt, `turn ${t.turnIndex} endedAt must be >= startedAt`)
      }
    }
  }
})

test('v1.11.0 Adapter timing audit: Copilot durationMs & tool wait exclusion + Kimi/Devin/Jcode tool timestamp advancement', async () => {
  clearCopilotCache()
  clearExtraAgentsCache()
  await withTempDir((tmpDir) => {
    const now = Date.now()
    const t0 = now - 60_000

    // 1. Copilot: durationMs alias + tool.execution_complete resets step start so 30s tool wait isn't counted
    const cplFile = path.join(tmpDir, 'cpl-1', 'events.jsonl')
    fs.mkdirSync(path.dirname(cplFile), { recursive: true })
    fs.writeFileSync(
      cplFile,
      [
        JSON.stringify({ type: 'session.start', timestamp: new Date(t0).toISOString(), data: { sessionId: 'cpl-1', selectedModel: 'gpt-5.4' } }),
        JSON.stringify({ type: 'user.message', timestamp: new Date(t0 + 1000).toISOString(), data: { content: 'Audit adapters' } }),
        JSON.stringify({ type: 'assistant.usage', timestamp: new Date(t0 + 3000).toISOString(), data: { model: 'gpt-5.4', inputTokens: 1000, outputTokens: 100, durationMs: 2000 } }),
        JSON.stringify({ type: 'tool.execution_complete', timestamp: new Date(t0 + 33_000).toISOString(), data: { tool: 'shell' } }),
        JSON.stringify({ type: 'assistant.usage', timestamp: new Date(t0 + 35_000).toISOString(), data: { model: 'gpt-5.4', inputTokens: 1200, outputTokens: 100 } })
      ].join('\n'),
      'utf8'
    )
    const cpl = parseCopilotFile(cplFile, now)!
    assert.ok(cpl)
    // Total output 200 over 2000ms + 2000ms = 4000ms -> 50 tok/s (NOT 200 / 36s = 5.5 tok/s!)
    assert.ok(cpl.latestTurn?.tps != null && Math.abs(cpl.latestTurn.tps - 50) < 0.1)

    // 2. Kimi: tool message advances prevTs so 20s tool wait isn't counted
    const kimiSessDir = path.join(tmpDir, 'kimi-root', 'h1', 'session_k1')
    fs.mkdirSync(path.join(kimiSessDir, 'agents', 'main'), { recursive: true })
    const kimiState = path.join(kimiSessDir, 'state.json')
    fs.writeFileSync(kimiState, JSON.stringify({ title: 'Kimi tool test', createdAt: t0, updatedAt: t0 + 26_000 }))
    fs.writeFileSync(
      path.join(kimiSessDir, 'agents', 'main', 'wire.jsonl'),
      [
        JSON.stringify({ type: 'turn.prompt', timestamp: t0 + 1000, input: 'Check tool timing' }),
        JSON.stringify({ type: 'usage.record', usageScope: 'call', model: 'kimi-k2.5', timestamp: t0 + 3000, usage: { inputOther: 500, output: 100 } }),
        JSON.stringify({ type: 'context.append_message', timestamp: t0 + 23_000, message: { role: 'tool', content: 'ok' } }),
        JSON.stringify({ type: 'usage.record', usageScope: 'call', model: 'kimi-k2.5', timestamp: t0 + 25_000, usage: { inputOther: 600, output: 100 } })
      ].join('\n')
    )
    const kimi = parseKimiStateFile(kimiState, now)!
    assert.ok(kimi.latestTurn?.tps != null && Math.abs(kimi.latestTurn.tps - 50) < 0.1)

    // 3. Devin: observation step advances prevTs
    const devinFile = path.join(tmpDir, 'devin-1.json')
    fs.writeFileSync(
      devinFile,
      JSON.stringify({
        session_id: 'devin-1',
        working_directory: '/proj/devin',
        steps: [
          { source: 'user', message: 'Check devin', timestamp: t0 + 1000 },
          { source: 'agent', model_name: 'claude-sonnet-4-5', timestamp: t0 + 3000, metrics: { input_tokens: 500, output_tokens: 100 } },
          { source: 'observation', timestamp: t0 + 23_000 },
          { source: 'agent', model_name: 'claude-sonnet-4-5', timestamp: t0 + 25_000, metrics: { input_tokens: 600, output_tokens: 100 } }
        ]
      })
    )
    const devin = parseDevinFile(devinFile, now)!
    assert.ok(devin.latestTurn?.tps != null && Math.abs(devin.latestTurn.tps - 50) < 0.1)

    // 4. Jcode: tool message advances prevTs
    const jcodeFile = path.join(tmpDir, 'session_jc1.json')
    fs.writeFileSync(
      jcodeFile,
      JSON.stringify({
        id: 'jc1',
        model: 'gpt-5.4',
        created_at: t0,
        updated_at: t0 + 25_000,
        messages: [
          { role: 'user', content: 'Check jcode', timestamp: t0 + 1000 },
          { role: 'assistant', timestamp: t0 + 3000, token_usage: { input_tokens: 500, output_tokens: 100 } },
          { role: 'tool', content: 'done', timestamp: t0 + 23_000 },
          { role: 'assistant', timestamp: t0 + 25_000, token_usage: { input_tokens: 600, output_tokens: 100 } }
        ]
      })
    )
    const jcode = parseJcodeFile(jcodeFile, now)!
    assert.ok(jcode.latestTurn?.tps != null && Math.abs(jcode.latestTurn.tps - 50) < 0.1)
  })
})

/* ============================================================================
 * Deliverable 2: Per-Agent Filter (Usage History, Recent Sessions & 5-Scope CSV)
 * ========================================================================== */

test('v1.11.0 Per-Agent Filter: Usage History, multi-agent project reconciliation, Recent Sessions UI & all 5 CSV scopes', async () => {
  const now = new Date(2026, 11, 17, 15, 0, 0).getTime()
  const day0 = toLocalDateKey(now)
  const day1 = toLocalDateKey(now - 86_400_000)

  const makeSess = (
    source: SessionMetrics['source'],
    id: string,
    cwd: string,
    model: string,
    date: string,
    input: number,
    cached: number,
    output: number,
    turns: number
  ): SessionMetrics => ({
    key: `${source}:${id}`,
    source,
    sessionId: id,
    title: `${source} task`,
    cwd,
    model,
    updatedAt: now - (date === day0 ? 1000 : 86_400_000),
    running: false,
    turnCount: turns,
    totals: {
      input,
      cached,
      cacheWrite: 0,
      output,
      reasoning: 0,
      totalTokens: input + cached + output,
      cachePct: Math.round((cached / Math.max(1, input + cached)) * 100)
    },
    latestTurn: null,
    latestContext: null,
    avgTps: 60,
    avgTtftMs: 500,
    turns: [],
    usageBuckets: [
      {
        date,
        model,
        input,
        cached,
        cacheWrite: 0,
        output,
        reasoning: 0,
        totalTokens: input + cached + output,
        turns,
        calls: turns
      }
    ]
  })

  // Shared multi-agent project `/proj/orca` used by BOTH codex & claude, plus `/proj/dsh` used by dsh
  const sessions: SessionMetrics[] = [
    makeSess('codex', 'cdx-1', '/proj/orca', 'gpt-5.4', day0, 100_000, 300_000, 20_000, 4),
    makeSess('claude', 'cc-1', '/proj/orca', 'claude-sonnet-4-5', day1, 50_000, 200_000, 10_000, 3),
    makeSess('dsh', 'dsh-1', '/proj/dsh', 'deepseek-flash', day0, 40_000, 500_000, 30_000, 5)
  ]

  assert.equal(normalizeHistoryAgentFilter('dsh'), 'dsh')
  assert.equal(normalizeHistoryAgentFilter('unknown-cli'), 'all')
  assert.equal(normalizeHistoryAgentFilter(undefined), 'all')

  const histAll = buildUsageHistory(sessions, '30d', now)
  const histCodex = buildUsageHistory(sessions, '30d', now, undefined, { agentFilter: 'codex' })
  const histDsh = buildUsageHistory(sessions, '30d', now, undefined, { agentFilter: 'dsh' })

  // Zero-clutter availableAgents lists ONLY the 3 agents with data (never 20!)
  assert.deepEqual([...(histAll.availableAgents || [])].sort(), ['claude', 'codex', 'dsh'])
  assert.deepEqual([...(histCodex.availableAgents || [])].sort(), ['claude', 'codex', 'dsh'])
  assert.equal(histAll.agentFilter, 'all')
  assert.equal(histCodex.agentFilter, 'codex')
  assert.equal(histDsh.agentFilter, 'dsh')

  // Multi-agent project `/proj/orca` reconciles cleanly under `all` vs `codex`
  const orcaAll = histAll.projects.find((p) => p.projectName === 'orca')!
  assert.equal(orcaAll.sessionCount, 2)
  assert.equal(orcaAll.turnCount, 7)
  assert.equal(orcaAll.totalTokens, 420_000 + 260_000)
  assert.deepEqual([...orcaAll.sources].sort(), ['claude', 'codex'])

  assert.equal(histCodex.sessionCount, 1)
  assert.equal(histCodex.turnCount, 4)
  assert.equal(histCodex.totalTokens, 420_000)
  assert.equal(histCodex.activeDays, 1)
  assert.equal(histCodex.projects.length, 1)
  assert.equal(histCodex.projects[0].projectName, 'orca')
  assert.equal(histCodex.projects[0].sessionCount, 1)
  assert.equal(histCodex.projects[0].totalTokens, 420_000)
  assert.deepEqual(histCodex.projects[0].sources, ['codex'])
  assert.equal(histCodex.models.length, 1)
  assert.equal(histCodex.models[0].model, 'gpt-5.4')
  const codexDay0 = histCodex.heatmapDays.find((d) => d.date === day0)!
  const codexDay1 = histCodex.heatmapDays.find((d) => d.date === day1)!
  assert.equal(codexDay0.totalTokens, 420_000)
  assert.equal(codexDay0.modelBreakdown?.length, 1)
  assert.equal(codexDay0.modelBreakdown?.[0].model, 'gpt-5.4')
  assert.equal(codexDay1.totalTokens, 0)

  // Panel UI harness: Usage History filter pills + Recent Sessions filter pills + all 5 CSV scopes
  const rpcCalls: Array<{ name: string; input: any }> = []
  const savedFiles: Array<{ suggestedName: string; data: string }> = []
  const h = createPanelHarness({
    lang: 'en',
    rpcHandler: async (name, input) => {
      rpcCalls.push({ name, input })
      if (name === 'getHistory') {
        return buildUsageHistory(sessions, input?.range || '30d', now, undefined, {
          agentFilter: input?.agent || 'all'
        })
      }
      return {}
    },
    saveAs: async (p) => {
      savedFiles.push({ suggestedName: p.suggestedName, data: p.data })
      return { status: 'saved' }
    }
  })

  try {
    // Let initial init() microtasks settle before injecting deterministic history snapshots
    await new Promise((r) => setTimeout(r, 10))
    rpcCalls.length = 0

    h.ui.renderHistory(histAll, { immediate: true })
    const histFilterBar = h.getEl('historyAgentFilter')
    assert.equal(histFilterBar.style.display, 'flex')
    // Only All + 3 present agents = 4 buttons (never 20!)
    assert.equal(histFilterBar.children.length, 4)
    assert.equal(histFilterBar.children[0].dataset.agent, 'all')

    // Switching agent via UI triggers getHistory RPC with active agent filter
    h.ui.setHistoryAgentFilter('codex')
    await new Promise((r) => setTimeout(r, 10))
    assert.ok(rpcCalls.some((c) => c.name === 'getHistory' && c.input?.agent === 'codex'))

    // Render deterministic 30d codex history snapshot
    h.ui.renderHistory(histCodex, { immediate: true })
    assert.equal(h.ui.getHistoryAgentFilter(), 'codex')
    assert.match(h.getEl('historyScopeNote').textContent, /Scope: Codex/)
    assert.doesNotMatch(h.getEl('historyScopeNote').textContent, CJK_RE)

    // Export all 5 CSV scopes with active `codex` filter & assert strict reconciliation
    for (const scope of ['all', 'overview', 'daily', 'projects', 'models'] as const) {
      const res = await h.ui.exportHistoryCsv(scope)
      assert.equal(res.status, 'saved')
      assert.equal(res.suggestedName, `turn-metrics-codex-30d-${scope}-${day0}.csv`)
    }
    const ovRows = parseCsvRows(h.ui.buildHistoryCsv(histCodex, { scope: 'overview', valueDisplayMode: 'api-value', lang: 'en' }))
    assert.equal(ovRows[1][ovRows[0].indexOf('agent_filter')], 'codex')
    assert.equal(Number(ovRows[1][ovRows[0].indexOf('total_tokens')]), 420_000)

    const dailyRows = parseCsvRows(h.ui.buildHistoryCsv(histCodex, { scope: 'daily', valueDisplayMode: 'api-value', lang: 'en' }))
    const dailySum = dailyRows.slice(1).reduce((s, r) => s + Number(r[dailyRows[0].indexOf('total_tokens')] || 0), 0)
    assert.equal(dailySum, 420_000)

    const projRows = parseCsvRows(h.ui.buildHistoryCsv(histCodex, { scope: 'projects', valueDisplayMode: 'api-value', lang: 'en' }))
    assert.equal(projRows.length, 2)
    assert.equal(Number(projRows[1][projRows[0].indexOf('total_tokens')]), 420_000)

    const modRows = parseCsvRows(h.ui.buildHistoryCsv(histCodex, { scope: 'models', valueDisplayMode: 'api-value', lang: 'en' }))
    assert.equal(modRows.length, 2)
    assert.equal(modRows[1][modRows[0].indexOf('model')], 'gpt-5.4')
    assert.equal(Number(modRows[1][modRows[0].indexOf('total_tokens')]), 420_000)

    const allCsv = h.ui.buildHistoryCsv(histCodex, { scope: 'all', valueDisplayMode: 'api-value', lang: 'en' })
    assert.ok(allCsv.includes('section,Overview,range,30d,value_mode,api-value,agent_filter,codex'))

    // Unfiltered export keeps original clean filename without `-all`
    h.ui.renderHistory(histAll, { immediate: true })
    const resAll = await h.ui.exportHistoryCsv('overview')
    assert.equal(resAll.suggestedName, `turn-metrics-30d-overview-${day0}.csv`)

    // Recent Sessions filter in Live Session
    const liveState: MetricsStatePayload = {
      updatedAt: now,
      stateSeq: 1,
      focusedWorkspace: null,
      config: {
        clickOpenMode: 'sidebar',
        defaultPanelTab: 'live',
        popoverAutoClose: true,
        tokenScope: 'session',
        statusBarPreset: 'full',
        statusBarSections: ['tokens', 'cache', 'reasoning', 'turns', 'ttft', 'speed'],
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
        enabledSources: {}
      },
      resolvedLanguage: 'en',
      selectedKey: sessions[0].key,
      pinnedKey: null,
      followMode: 'workspace-recent',
      active: sessions[0],
      activeCost: computeSessionCostSummary(sessions[0]),
      cacheHealth: computeCacheHealth(sessions[0], { nowMs: now, cacheTtlMinutes: 0, compactRecommendK: 120 }),
      sessions,
      statusBarText: '',
      statusBarTone: 'neutral'
    }
    h.ui.render(liveState, { immediate: true })
    const sessFilterBar = h.getEl('sessionsAgentFilter')
    assert.equal(sessFilterBar.style.display, 'flex')
    assert.equal(sessFilterBar.children.length, 4) // All + codex + claude + dsh
    assert.equal(h.getEl('sessList').children.length, 3)
    assert.equal(h.getEl('sessionCount').textContent, '3 sessions')

    h.ui.setSessionsAgentFilter('dsh')
    assert.equal(h.ui.getSessionsAgentFilter(), 'dsh')
    assert.equal(h.getEl('sessList').children.length, 1)
    assert.equal(h.getEl('sessionCount').textContent, '1 session')

    // Graceful reset when filtered agent leaves session list
    h.ui.render({ ...liveState, stateSeq: 2, sessions: [sessions[0]] }, { immediate: true })
    assert.equal(h.ui.getSessionsAgentFilter(), 'all')
    assert.equal(h.getEl('sessList').children.length, 1)
  } finally {
    h.dispose()
  }
})

/* ============================================================================
 * Deliverable 3: Calm Neutral Dormant Cache Status for Long-Dormant Sessions
 * ========================================================================== */

test('v1.11.0 Dormant Cache Health: warm -> expiring -> cold (red alert) -> dormant (calm neutral, status bar suppressed) in EN & ZH', () => {
  const t0 = Date.UTC(2026, 11, 16, 10, 0, 0)
  const sess: SessionMetrics = {
    key: 'claude:dormant-test',
    source: 'claude',
    sessionId: 'dormant-test',
    title: 'Yesterday debugging session',
    model: 'claude-sonnet-4-5',
    updatedAt: t0,
    running: false,
    turnCount: 6,
    totals: { input: 20_000, cached: 140_000, cacheWrite: 0, output: 8_000, reasoning: 0, totalTokens: 168_000, cachePct: 88 },
    latestTurn: {
      turnIndex: 6,
      startedAt: t0 - 5000,
      endedAt: t0,
      model: 'claude-sonnet-4-5',
      input: 4_000,
      cached: 130_000,
      cacheWrite: 0,
      output: 2_000,
      reasoning: 0,
      ttftMs: 700,
      genMs: 2500,
      durMs: 3200,
      tps: 80,
      live: false,
      endContextTokens: 136_000
    },
    latestContext: { input: 4_000, cached: 130_000, cacheWrite: 0, output: 2_000, reasoning: 0, totalTokens: 136_000, cachePct: 97 },
    avgTps: 80,
    avgTtftMs: 700,
    turns: []
  }

  // 1. Recently expired (idle 30m, within 6h grace past 5m TTL) -> `cold` red alert!
  const recentExpired = computeCacheHealth(sess, { nowMs: t0 + 30 * 60_000, cacheTtlMinutes: 0, compactRecommendK: 120 })
  assert.equal(recentExpired.status, 'cold')
  assert.equal(recentExpired.suggestCompact, true)
  const barColdEn = formatStatusBarText(sess, 'session', false, 'en', recentExpired)
  const barColdZh = formatStatusBarText(sess, 'session', false, 'zh', recentExpired)
  assert.match(barColdEn, /⚠Cold/)
  assert.match(barColdZh, /⚠(缓存已过|已过期)/)

  // 2. Just before dormant boundary (5m TTL + 5h59m) -> still `cold`
  const almostDormant = computeCacheHealth(sess, {
    nowMs: t0 + 5 * 60_000 + CACHE_DORMANT_AFTER_EXPIRY_MS - 60_000,
    cacheTtlMinutes: 0,
    compactRecommendK: 120
  })
  assert.equal(almostDormant.status, 'cold')

  // 3. Long-dormant expired (1 day ago >= 5m TTL + 6h) -> `dormant`!
  const dormant = computeCacheHealth(sess, { nowMs: t0 + 25 * 3_600_000, cacheTtlMinutes: 0, compactRecommendK: 120 })
  assert.equal(dormant.status, 'dormant')
  assert.equal(dormant.suggestCompact, true, 'dormant still keeps honest /compact hint when over threshold')
  assert.ok(dormant.coldCostUsd != null && dormant.coldCostUsd > 0)

  // Status bar MUST suppress bright red ⚠Cold / ⚠缓存已过 on dormant sessions!
  const barDormantEn = formatStatusBarText(sess, 'session', false, 'en', dormant)
  const barDormantZh = formatStatusBarText(sess, 'session', false, 'zh', dormant)
  assert.doesNotMatch(barDormantEn, /⚠Cold/)
  assert.doesNotMatch(barDormantEn, CJK_RE)
  assert.match(barDormantEn, /88% cache/)
  assert.doesNotMatch(barDormantZh, /⚠(缓存已过|已过期)/)
  assert.match(barDormantZh, /88% 缓存/)

  // Tooltip uses calm wording in both EN and ZH (0 CJK in EN)
  const tipEn = buildStatusBarTooltip(sess, 'session', 'workspace-recent', 'sidebar', 'demo', 'en', dormant)
  const tipZh = buildStatusBarTooltip(sess, 'session', 'workspace-recent', 'sidebar', 'demo', 'zh', dormant)
  assert.doesNotMatch(tipEn, CJK_RE)
  assert.match(tipEn, /Cache cold \(1d idle/)
  assert.match(tipZh, /缓存已失效\(已间隔1天/)
  assert.ok(tipEn.length <= STATUS_BAR_TOOLTIP_MAX_LEN)
  assert.ok(tipZh.length <= STATUS_BAR_TOOLTIP_MAX_LEN)

  // 4. enableCacheExpiryWarning: false disables both cold & dormant
  const disabled = computeCacheHealth(sess, {
    nowMs: t0 + 25 * 3_600_000,
    enableCacheExpiryWarning: false,
    cacheTtlMinutes: 0,
    compactRecommendK: 120
  })
  assert.equal(disabled.status, 'disabled')
  assert.equal(disabled.enabled, false)

  // 5. Panel UI client-side tick transitions cold -> dormant cleanly, removing heroBar .is-cold
  const h = createPanelHarness({ lang: 'en' })
  try {
    h.ui.renderCacheHealth(recentExpired, t0 + 30 * 60_000)
    assert.equal(h.getEl('heroBar').classList.contains('is-cold'), true)
    assert.equal(h.getEl('cacheHealthCard').className.includes('state-cold'), true)
    assert.equal(h.getEl('mCache').textContent, '⚠Cold')

    // Advance to 1d idle -> calm dormant!
    const liveDormant = h.ui.renderCacheHealth(recentExpired, t0 + 25 * 3_600_000)
    assert.equal(liveDormant.status, 'dormant')
    assert.equal(h.getEl('heroBar').classList.contains('is-cold'), false)
    assert.equal(h.getEl('cacheHealthCard').className.includes('state-dormant'), true)
    assert.equal(h.getEl('chStatusPill').className.includes('state-dormant'), true)
    assert.equal(h.getEl('chAdviceBanner').className.includes('state-dormant'), true)
    assert.equal(h.getEl('chStatusText').textContent, 'Cache cold · 1d idle')
    assert.doesNotMatch(h.getEl('chStatusText').textContent, CJK_RE)
    assert.doesNotMatch(h.getEl('chResendText').textContent, CJK_RE)

    // Switch to ZH
    h.ui.applyPanelLanguage('zh', 'zh')
    h.ui.renderCacheHealth(dormant, t0 + 25 * 3_600_000)
    assert.equal(h.getEl('chStatusText').textContent, '缓存已失效 · 已间隔 1天')
    assert.match(h.getEl('chResendText').textContent, /若继续对话预计重算/)
  } finally {
    h.dispose()
  }
})

/* ============================================================================
 * Deliverable 4: Offline Custom Model API Rate Overrides (customModelRates)
 * ========================================================================== */

test('v1.11.0 Offline customModelRates: JSON & shorthand parsing, malformed resilience, override & unpriced pricing across Live, Cache Health, History & CSV', () => {
  // 1. JSON format (override existing model + price brand-new & private alias + ignore invalid entries safely)
  const jsonRates = parseCustomModelRates(
    JSON.stringify({
      'gpt-6.5': { input: 2.5, cacheRead: 0.25, output: 15 },
      'claude-sonnet-4-5': { input: 4, cached: 0.4, cacheWrite: 5, output: 20 },
      'group/nyro-gpt': [1.5, 0.15, 7.5],
      'bad-negative': { input: -1, output: 5 },
      'bad-missing-out': { input: 2 },
      'bad-nan': { input: 'abc', output: 10 }
    })
  )
  assert.equal(lookupModelPriceDetail('gpt-6.5', jsonRates)?.isCustom, true)
  assert.deepEqual(lookupModelPrice('gpt-6.5', jsonRates), { input: 2.5, cached: 0.25, cacheWrite: 2.5, output: 15 })
  assert.deepEqual(lookupModelPrice('openai/gpt-6.5-2026-12-01', jsonRates), { input: 2.5, cached: 0.25, cacheWrite: 2.5, output: 15 })
  assert.deepEqual(lookupModelPrice('claude-sonnet-4-5', jsonRates), { input: 4, cached: 0.4, cacheWrite: 5, output: 20 })
  assert.deepEqual(lookupModelPrice('group/nyro-gpt', jsonRates), { input: 1.5, cached: 0.15, cacheWrite: 1.5, output: 7.5 })
  // Built-in rates remain intact for untouched models
  assert.equal(lookupModelPriceDetail('gpt-5.4', jsonRates)?.isCustom, false)
  assert.deepEqual(lookupModelPrice('gpt-5.4', jsonRates), lookupModelPrice('gpt-5.4'))
  // Bad entries ignored cleanly
  assert.equal(lookupModelPrice('bad-negative', jsonRates), null)
  assert.equal(lookupModelPrice('bad-missing-out', jsonRates), null)
  assert.equal(lookupModelPrice('bad-nan', jsonRates), null)

  // 2. Shorthand format (lines + semicolons + 3-tuple + 4-tuple + comments + garbage resilience)
  const shortRates = parseCustomModelRates(`
    # comment line
    my-model=2.5,0.25,15; other-model = 1.0, 0.1, 1.25, 5.0
    broken-line-without-equals
    bad-nums=1,2
    bad-neg=1,-0.5,3
    // another comment
    custom/local-coder=0.5, 0.05, 2.0
  `)
  assert.deepEqual(lookupModelPrice('my-model', shortRates), { input: 2.5, cached: 0.25, cacheWrite: 2.5, output: 15 })
  assert.deepEqual(lookupModelPrice('other-model', shortRates), { input: 1, cached: 0.1, cacheWrite: 1.25, output: 5 })
  assert.deepEqual(lookupModelPrice('custom/local-coder', shortRates), { input: 0.5, cached: 0.05, cacheWrite: 0.5, output: 2 })
  assert.equal(lookupModelPrice('bad-nums', shortRates), null)
  assert.equal(lookupModelPrice('bad-neg', shortRates), null)

  // Malformed JSON never throws
  assert.equal(parseCustomModelRates('{broken json').size, 0)
  assert.equal(parseCustomModelRates('').size, 0)

  // 3. End-to-end parity across Live Session cost, Cache Health, Usage History & CSV Models export
  const now = new Date(2026, 11, 17, 16, 0, 0).getTime()
  const day = toLocalDateKey(now)
  const sess: SessionMetrics = {
    key: 'omp:custom-rate-1',
    source: 'omp',
    sessionId: 'custom-rate-1',
    title: 'Testing custom model rate',
    cwd: '/proj/custom',
    model: 'my-model',
    updatedAt: now - 10 * 60_000,
    running: false,
    turnCount: 2,
    totals: { input: 1_000_000, cached: 1_000_000, cacheWrite: 0, output: 100_000, reasoning: 0, totalTokens: 2_100_000, cachePct: 50 },
    latestTurn: {
      turnIndex: 2,
      startedAt: now - 10 * 60_000 - 2000,
      endedAt: now - 10 * 60_000,
      model: 'my-model',
      input: 100_000,
      cached: 100_000,
      cacheWrite: 0,
      output: 10_000,
      reasoning: 0,
      ttftMs: 300,
      genMs: 1000,
      durMs: 1300,
      tps: 10,
      live: false,
      endContextTokens: 210_000
    },
    latestContext: { input: 100_000, cached: 100_000, cacheWrite: 0, output: 10_000, reasoning: 0, totalTokens: 210_000, cachePct: 50 },
    avgTps: 10,
    avgTtftMs: 300,
    turns: [],
    usageBuckets: [
      {
        date: day,
        model: 'my-model',
        input: 1_000_000,
        cached: 1_000_000,
        cacheWrite: 0,
        output: 100_000,
        reasoning: 0,
        totalTokens: 2_100_000,
        turns: 2,
        calls: 2
      }
    ]
  }

  // Without customRates: unpriced everywhere
  assert.equal(computeSessionCostSummary(sess)?.estimatedCostUsd, null)
  assert.equal(computeCacheHealth(sess, { nowMs: now, cacheTtlMinutes: 5, compactRecommendK: 120 }).coldCostUsd, null)
  assert.equal(buildUsageHistory([sess], '30d', now).estimatedCostUsd, null)

  // With customRates (`my-model=2.5,0.25,15`):
  // Expected total cost = 1M*2.5 + 1M*0.25 + 0.1M*15 = $4.25
  const liveCost = computeSessionCostSummary(sess, shortRates)!
  const cacheHealth = computeCacheHealth(sess, { nowMs: now, cacheTtlMinutes: 5, compactRecommendK: 120, customRates: shortRates })
  const hist = buildUsageHistory([sess], '30d', now, undefined, { customRates: shortRates })
  assert.ok(Math.abs((liveCost.estimatedCostUsd || 0) - 4.25) < 1e-9)
  assert.equal(liveCost.hasCustomRates, true)
  assert.equal(liveCost.primaryRateIsCustom, true)
  assert.equal(liveCost.pricingCoverage.coveragePct, 100)

  const expectedCold = estimateColdVsWarmCost('my-model', 210_000, shortRates)!
  assert.ok(cacheHealth.coldCostUsd != null && Math.abs(cacheHealth.coldCostUsd - expectedCold.coldCostUsd) < 1e-9)

  assert.ok(hist.estimatedCostUsd != null && Math.abs(hist.estimatedCostUsd - 4.25) < 1e-9)
  assert.equal(hist.hasCustomRates, true)
  assert.equal(hist.pricingCoverage.coveragePct, 100)
  assert.equal(hist.models[0].isCustomRate, true)
  assert.equal(hist.heatmapDays.find((d) => d.date === day)?.modelBreakdown?.[0].isCustomRate, true)

  // Panel UI & CSV transparency (`Custom rate` / `自定义单价` & `pricing_status = custom`)
  const h = createPanelHarness({ lang: 'en' })
  try {
    h.ui.renderHistory(hist, { immediate: true })
    const modRows = parseCsvRows(h.ui.buildHistoryCsv(hist, { scope: 'models', valueDisplayMode: 'api-value', lang: 'en' }))
    assert.equal(modRows[1][modRows[0].indexOf('official_input_usd_per_1m')], '2.5')
    assert.equal(modRows[1][modRows[0].indexOf('official_cached_usd_per_1m')], '0.25')
    assert.equal(modRows[1][modRows[0].indexOf('official_output_usd_per_1m')], '15')
    assert.equal(modRows[1][modRows[0].indexOf('est_api_value_usd')], '4.2500')
    assert.equal(modRows[1][modRows[0].indexOf('pricing_status')], 'custom')

    const enTip = h.i18n.formatLiveCostTooltip(liveCost, (n: number) => `${n}`, (u: number) => `$${u.toFixed(2)}`, 'en')
    const zhTip = h.i18n.formatLiveCostTooltip(liveCost, (n: number) => `${n}`, (u: number) => `$${u.toFixed(2)}`, 'zh')
    assert.match(enTip, /Custom rate/)
    assert.doesNotMatch(enTip, CJK_RE)
    assert.match(zhTip, /自定义单价/)
  } finally {
    h.dispose()
  }
})

test('v1.11.0 Worker end-to-end: customModelRates + getHistory agent filter + dormant status bar tone', async () => {
  clearPiCache()
  await withTempDir(async (tmpDir) => {
    const now = Date.now()
    const piDir = path.join(tmpDir, 'pi-sessions')
    fs.mkdirSync(piDir, { recursive: true })
    const piFile = path.join(piDir, 'sess-dormant-custom.jsonl')
    const oldTs = now - 26 * 3_600_000
    fs.writeFileSync(
      piFile,
      [
        JSON.stringify({ type: 'session', id: 'sess-dormant-custom', cwd: tmpDir, timestamp: new Date(oldTs - 5000).toISOString() }),
        JSON.stringify({ type: 'message', timestamp: new Date(oldTs - 4000).toISOString(), message: { role: 'user', content: 'Old custom model session', timestamp: oldTs - 4000 } }),
        JSON.stringify({
          type: 'message',
          timestamp: new Date(oldTs).toISOString(),
          message: {
            role: 'assistant',
            model: 'my-future-model',
            timestamp: oldTs - 2000,
            duration: 2000,
            ttft: 300,
            stopReason: 'stop',
            usage: { input: 200_000, cacheRead: 200_000, cacheWrite: 0, output: 20_000, reasoning: 0 }
          }
        })
      ].join('\n') + '\n',
      'utf8'
    )

    const rpcHandlers = new Map<string, (input: any) => Promise<any>>()
    let settingsListener: (() => void) | null = null
    const settingsObj: Record<string, unknown> = {
      language: 'en',
      piSessionsPath: piDir,
      customModelRates: '',
      enableAntigravity: false,
      enableClaude: false,
      enableCodex: false,
      enableOpenCode: false,
      enableGemini: false,
      enablePi: true,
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

    const fakeOrca: any = {
      settings: {
        get: async () => ({ ...settingsObj }),
        set: async (k: string, v: unknown) => {
          settingsObj[k] = v
        },
        onDidChange: (fn: () => void) => {
          settingsListener = fn
          return { dispose: () => undefined }
        }
      },
      storage: {
        get: async () => undefined,
        set: async () => undefined,
        onDidChange: () => ({ dispose: () => undefined })
      },
      host: {
        has: (m: string) => m === 'statusBar.update',
        call: async () => ({})
      },
      panels: {
        handle: (name: string, fn: (input: any) => Promise<any>) => {
          rpcHandlers.set(name, fn)
          return { dispose: () => undefined }
        },
        post: () => undefined
      },
      commands: { register: () => ({ dispose: () => undefined }) },
      events: { on: () => ({ dispose: () => undefined }) },
      log: () => undefined
    }

    activate(fakeOrca)
    try {
      const getState = rpcHandlers.get('getState')!
      const getHistory = rpcHandlers.get('getHistory')!

      const st1 = (await getState(undefined)) as MetricsStatePayload
      assert.equal(st1.active?.sessionId, 'sess-dormant-custom')
      // Dormant session: calm neutral status bar without ⚠Cold and neutral tone!
      assert.equal(st1.cacheHealth.status, 'dormant')
      assert.equal(st1.statusBarTone, 'neutral')
      assert.doesNotMatch(st1.statusBarText, /⚠Cold/)
      assert.equal(st1.activeCost?.estimatedCostUsd, null)

      // Update customModelRates via settings.onDidChange
      settingsObj.customModelRates = 'my-future-model=5,0.5,25'
      settingsListener?.()
      await new Promise((r) => setTimeout(r, 40))

      const st2 = (await getState(undefined)) as MetricsStatePayload
      // Expected: 0.2M*5 + 0.2M*0.5 + 0.02M*25 = 1.0 + 0.1 + 0.5 = $1.60
      assert.ok(st2.activeCost?.estimatedCostUsd != null && Math.abs(st2.activeCost.estimatedCostUsd - 1.6) < 1e-6)
      assert.equal(st2.activeCost?.hasCustomRates, true)
      assert.ok(st2.cacheHealth.coldCostUsd != null && st2.cacheHealth.coldCostUsd > 0)

      // History RPC honors both customModelRates & agent filter
      const histPi = await getHistory({ range: '30d', agent: 'pi', force: true })
      assert.equal(histPi.agentFilter, 'pi')
      assert.deepEqual(histPi.availableAgents, ['pi'])
      assert.ok(histPi.estimatedCostUsd != null && Math.abs(histPi.estimatedCostUsd - 1.6) < 1e-6)
      assert.equal(histPi.models[0].isCustomRate, true)

      const histEmptyOther = await getHistory({ range: '30d', agent: 'codex', force: false })
      assert.equal(histEmptyOther.agentFilter, 'codex')
      assert.equal(histEmptyOther.sessionCount, 0)
      assert.equal(histEmptyOther.totalTokens, 0)
      assert.ok(histEmptyOther.availableAgents.includes('pi'))
    } finally {
      deactivate()
    }
  })
})

/* ============================================================================
 * Review Regression Tests (4 Concrete Fixes from Review of c34a2cc)
 * ========================================================================== */

test('v1.11.0 Review Fix #1: pi.ts does not double-count inclusive reasoning tokens (6374 in + 1381 out = 7755 total, 1374 reasoning, 60113 ms -> 22.97 tok/s)', async () => {
  clearPiCache()
  await withTempDir((dir) => {
    const t0 = Date.UTC(2026, 9, 10, 3, 47, 37)
    const inclusiveFile = path.join(dir, 'pi-inclusive-reasoning.jsonl')
    fs.writeFileSync(
      inclusiveFile,
      [
        JSON.stringify({ type: 'session', id: 'pi-inc-1', cwd: '/proj/pi', timestamp: new Date(t0 - 1000).toISOString() }),
        JSON.stringify({
          type: 'message',
          timestamp: new Date(t0).toISOString(),
          message: { role: 'user', content: 'Explain inclusive reasoning tokens', timestamp: t0 }
        }),
        JSON.stringify({
          type: 'message',
          timestamp: new Date(t0 + 60113).toISOString(),
          message: {
            role: 'assistant',
            model: 'gpt-5.4',
            timestamp: t0,
            duration: 60113,
            stopReason: 'stop',
            usage: {
              input: 6374,
              output: 1381,
              cacheRead: 0,
              cacheWrite: 0,
              reasoning: 1374,
              totalTokens: 7755
            }
          }
        })
      ].join('\n') + '\n',
      'utf8'
    )

    const inc = parsePiFile(inclusiveFile, t0 + 120_000)
    assert.ok(inc)
    assert.equal(inc.turnCount, 1)
    assert.equal(inc.totals.input, 6374)
    assert.equal(inc.totals.output, 1381, 'inclusive output must NOT add reasoning a second time')
    assert.equal(inc.totals.reasoning, 1374, 'reasoning tokens remain tracked for reasoning share')
    assert.equal(inc.totals.totalTokens, 7755)
    assert.ok(inc.latestTurn?.tps != null)
    assert.equal(Number(inc.latestTurn.tps.toFixed(2)), 22.97, '60113 ms / 1381 out must yield 22.97 tok/s, not 45.83')

    // Explicit additive totalTokens schema (totalTokens = input + output + reasoning) still adds cleanly
    const additiveFile = path.join(dir, 'pi-additive-reasoning.jsonl')
    fs.writeFileSync(
      additiveFile,
      [
        JSON.stringify({ type: 'session', id: 'pi-add-1', cwd: '/proj/pi', timestamp: new Date(t0 - 1000).toISOString() }),
        JSON.stringify({
          type: 'message',
          timestamp: new Date(t0).toISOString(),
          message: { role: 'user', content: 'Explicit additive schema', timestamp: t0 }
        }),
        JSON.stringify({
          type: 'message',
          timestamp: new Date(t0 + 2000).toISOString(),
          message: {
            role: 'assistant',
            model: 'claude-sonnet-4-5',
            timestamp: t0,
            duration: 2000,
            stopReason: 'stop',
            usage: {
              input: 500,
              output: 120,
              cacheRead: 1000,
              cacheWrite: 0,
              reasoning: 80,
              totalTokens: 1700
            }
          }
        })
      ].join('\n') + '\n',
      'utf8'
    )
    const add = parsePiFile(additiveFile, t0 + 120_000)
    assert.ok(add)
    assert.equal(add.totals.output, 200)
    assert.equal(add.totals.reasoning, 80)
    assert.equal(add.totals.totalTokens, 1700)
    assert.equal(Math.round(add.latestTurn?.tps || 0), 100)
  })
})

test('v1.11.0 Review Fix #2: blocks stale CSV export while Agent filter is pending, drops out-of-order replies, and auto-refreshes History + CSV on customModelRates change', async () => {
  const now = new Date(2026, 11, 17, 16, 0, 0).getTime()
  const day = toLocalDateKey(now)
  const makeSess = (source: 'dsh' | 'codex' | 'omp', id: string, model: string, input: number, cached: number, output: number): SessionMetrics => ({
    key: `${source}:${id}`,
    source,
    sessionId: id,
    title: `${source} task`,
    cwd: '/proj/app',
    model,
    updatedAt: now - 60_000,
    running: false,
    turnCount: 1,
    totals: { input, cached, cacheWrite: 0, output, reasoning: 0, totalTokens: input + cached + output, cachePct: 0 },
    latestTurn: {
      turnIndex: 1,
      startedAt: now - 62_000,
      endedAt: now - 60_000,
      model,
      input,
      cached,
      cacheWrite: 0,
      output,
      reasoning: 0,
      ttftMs: 200,
      genMs: 1000,
      durMs: 1200,
      tps: 50,
      live: false
    },
    latestContext: { input, cached, cacheWrite: 0, output, reasoning: 0, totalTokens: input + cached + output, cachePct: 0 },
    avgTps: 50,
    avgTtftMs: 200,
    turns: [],
    usageBuckets: [
      {
        date: day,
        model,
        input,
        cached,
        cacheWrite: 0,
        output,
        reasoning: 0,
        totalTokens: input + cached + output,
        turns: 1,
        calls: 1
      }
    ]
  })

  // Pricing fixture: 300k input + 20k cached + 10k output on 'custom-x'
  // Rate A (`custom-x=2,0.2,33.95`): 0.3*2 + 0.02*0.2 + 0.01*33.95 = 0.6 + 0.004 + 0.3395 = $0.9435
  // Rate B (`custom-x=10,0.2,33.95`): 0.3*10 + 0.02*0.2 + 0.01*33.95 = 3.0 + 0.004 + 0.3395 = $3.3435
  const codexSess = makeSess('codex', 'c1', 'custom-x', 300_000, 20_000, 10_000)
  const dshSess = makeSess('dsh', 'd1', 'deepseek-chat', 100_000, 0, 5_000)
  const ompSess = makeSess('omp', 'o1', 'claude-sonnet-4-5', 80_000, 0, 4_000)
  const allSessions = [codexSess, dshSess, ompSess]

  let currentRatesStr = 'custom-x=2,0.2,33.95'
  const pendingHistoryResolvers: Array<{ agent: string; rates: string; resolve: () => void }> = []
  let holdHistoryRequests = false
  const savedExports: Array<{ suggestedName: string; data: string }> = []

  const buildState = (): MetricsStatePayload => {
    const customRates = parseCustomModelRates(currentRatesStr)
    return {
      updatedAt: now,
      config: {
        clickOpenMode: 'sidebar',
        defaultPanelTab: 'history',
        popoverAutoClose: true,
        tokenScope: 'session',
        statusBarPreset: 'full',
        statusBarSections: ['tokens', 'cache', 'reasoning', 'turns', 'ttft', 'speed'],
        panelTheme: 'dark',
        language: 'en',
        showAgentPrefix: false,
        pollIntervalSec: 3,
        enableCacheExpiryWarning: true,
        cacheTtlMinutes: 5,
        compactRecommendK: 120,
        opencodeDbPath: '',
        piSessionsPath: '',
        hermesStatePath: '',
        customModelRates: currentRatesStr,
        enabledSources: {}
      },
      resolvedLanguage: 'en',
      selectedKey: codexSess.key,
      pinnedKey: null,
      followMode: 'workspace-recent',
      active: codexSess,
      activeCost: computeSessionCostSummary(codexSess, customRates),
      cacheHealth: computeCacheHealth(codexSess, {
        nowMs: now,
        cacheTtlMinutes: 5,
        compactRecommendK: 120,
        customRates
      }),
      sessions: allSessions,
      statusBarText: '330k',
      statusBarTone: 'neutral'
    }
  }

  const h = createPanelHarness({
    lang: 'en',
    rpcHandler: async (name, input) => {
      if (name === 'getState') return buildState()
      if (name === 'getHistory') {
        const agent = input?.agent || 'all'
        const range = input?.range || '365d'
        const ratesSnapshot = currentRatesStr
        if (holdHistoryRequests) {
          await new Promise<void>((resolve) => {
            pendingHistoryResolvers.push({ agent, rates: ratesSnapshot, resolve })
          })
        }
        return buildUsageHistory(allSessions, range, now, undefined, {
          agentFilter: agent,
          customRates: parseCustomModelRates(ratesSnapshot)
        })
      }
      return {}
    }
  })

  // Attach host saveAs capture to inspect real exported CSV payloads
  h.win.orca.files = {
    saveAs: async (payload: { suggestedName: string; data: string }) => {
      savedExports.push(payload)
      return { status: 'saved' }
    }
  }

  try {
    // Allow initial init() -> getState + getHistory to settle
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(h.ui.isHistoryAlignedForExport(), true)
    assert.equal(h.getEl('exportCsvBtn').disabled, false)

    // 1. Switch Agent filter All -> Codex while getHistory is pending: must block stale CSV export!
    holdHistoryRequests = true
    h.ui.setHistoryAgentFilter('codex')
    assert.equal(h.ui.isHistoryAlignedForExport(), false, 'must be unaligned while codex history is pending')
    assert.equal(h.getEl('exportCsvBtn').disabled, true, 'export button must be disabled while agent filter is pending')

    const staleAttempt = await h.ui.exportHistoryCsv('all')
    assert.equal(staleAttempt.status, 'stale', 'must refuse exporting previous All history while Codex is pending')
    assert.equal(savedExports.length, 0, 'must NOT leak DSH/OMP via stale export')

    // 2. Out-of-order responses: switch Codex -> DSH, resolve DSH first, then slow Codex -> DSH must win!
    h.ui.setHistoryAgentFilter('dsh')
    assert.equal(pendingHistoryResolvers.length, 2)
    // Resolve DSH (index 1) first
    pendingHistoryResolvers[1].resolve()
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(h.ui.isHistoryAlignedForExport(), true)
    assert.equal(h.ui.getHistoryAgentFilter(), 'dsh')

    // Now resolve stale Codex (index 0): must be dropped!
    pendingHistoryResolvers[0].resolve()
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(h.ui.getHistoryAgentFilter(), 'dsh', 'stale out-of-order Codex response must be dropped')

    const dshExport = await h.ui.exportHistoryCsv('all')
    assert.equal(dshExport.status, 'saved')
    assert.match(savedExports[0].suggestedName, /-dsh-/)
    assert.ok(savedExports[0].data.includes('deepseek-chat'))
    assert.ok(!savedExports[0].data.includes('custom-x'), 'DSH export must not include Codex rows')
    assert.ok(!savedExports[0].data.includes('claude-sonnet-4-5'), 'DSH export must not include OMP rows')

    // 3. Switch to Codex cleanly (unheld) and verify initial custom rate ($0.9435) matches Live & History
    holdHistoryRequests = false
    pendingHistoryResolvers.length = 0
    h.ui.setHistoryAgentFilter('codex')
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(h.ui.isHistoryAlignedForExport(), true)
    const expBefore = await h.ui.exportHistoryCsv('overview')
    assert.equal(expBefore.status, 'saved')
    assert.ok(savedExports[1].data.includes('0.9435'), `Expected initial rate 0.9435 in CSV:\n${savedExports[1].data}`)

    // 4. Update customModelRates (input 2 -> 10): Live updates to $3.3435, History + CSV auto-refresh to $3.3435!
    holdHistoryRequests = true
    currentRatesStr = 'custom-x=10,0.2,33.95'
    const updatedState = buildState()
    assert.equal(Number(updatedState.activeCost?.estimatedCostUsd?.toFixed(4)), 3.3435)
    h.ui.render(updatedState, { immediate: true })

    // While auto-refresh getHistory is still pending, stale $0.9435 CSV export MUST be blocked!
    assert.equal(h.ui.isHistoryAlignedForExport(), false, 'must block stale CSV export after customModelRates update until history reloads')
    assert.equal(h.getEl('exportCsvBtn').disabled, true)
    const staleRateAttempt = await h.ui.exportHistoryCsv('overview')
    assert.equal(staleRateAttempt.status, 'stale')

    // Resolve the auto-triggered history reload
    assert.equal(pendingHistoryResolvers.length, 1, 'render(state) must auto-trigger getHistory on customModelRates change')
    pendingHistoryResolvers[0].resolve()
    await new Promise((r) => setTimeout(r, 20))

    assert.equal(h.ui.isHistoryAlignedForExport(), true)
    assert.equal(h.getEl('exportCsvBtn').disabled, false)
    const expAfter = await h.ui.exportHistoryCsv('overview')
    assert.equal(expAfter.status, 'saved')
    assert.ok(savedExports[2].data.includes('3.3435'), `Expected updated rate 3.3435 in CSV:\n${savedExports[2].data}`)
    assert.ok(!savedExports[2].data.includes('0.9435'), 'Old stale $0.9435 must be gone from CSV')
  } finally {
    h.dispose()
  }
})

test('v1.11.0 Review Fix #3: customModelRates shorthand strictly rejects empty segments like gpt-5.4=2,,3,15 without shifting columns', () => {
  const rates = parseCustomModelRates(`
    gpt-5.4=2,,3,15
    empty-leading=,0.2,10
    empty-trailing=2,0.2,10,
    empty-middle=2,,10
    too-many=2,0.2,3,15,99
    valid-model=4,0.4,5,20
  `)
  // Malformed shorthand entries must NOT be registered or shifted
  assert.equal(rates.has('gpt-5.4'), false, 'gpt-5.4=2,,3,15 must be rejected instead of shifting cacheRead=3, cacheWrite=2')
  assert.equal(lookupModelPriceDetail('gpt-5.4', rates)?.isCustom, false, 'gpt-5.4 must fall back to built-in official rate')
  assert.deepEqual(lookupModelPrice('gpt-5.4', rates), lookupModelPrice('gpt-5.4'))
  assert.equal(lookupModelPrice('empty-leading', rates), null)
  assert.equal(lookupModelPrice('empty-trailing', rates), null)
  assert.equal(lookupModelPrice('empty-middle', rates), null)
  assert.equal(lookupModelPrice('too-many', rates), null)

  // Valid entry on another line still parses cleanly
  assert.equal(lookupModelPriceDetail('valid-model', rates)?.isCustom, true)
  assert.deepEqual(lookupModelPrice('valid-model', rates), { input: 4, cached: 0.4, cacheWrite: 5, output: 20 })
})

test('v1.11.0 Review Fix #4: honest custom-only vs mixed vs official copy across Live, History, Cache Health, Heatmap & CSV in EN and ZH', () => {
  const now = new Date(2026, 11, 17, 16, 0, 0).getTime()
  const day = toLocalDateKey(now)
  const customRates = parseCustomModelRates('my-private-model=5,0.5,25')

  const customOnlySess: SessionMetrics = {
    key: 'pi:custom-only',
    source: 'pi',
    sessionId: 'custom-only',
    title: 'Custom only',
    cwd: '/proj/custom',
    model: 'my-private-model',
    updatedAt: now - 10 * 60_000,
    running: false,
    turnCount: 1,
    totals: { input: 100_000, cached: 100_000, cacheWrite: 0, output: 10_000, reasoning: 0, totalTokens: 210_000, cachePct: 50 },
    latestTurn: {
      turnIndex: 1,
      startedAt: now - 10 * 60_000 - 2000,
      endedAt: now - 10 * 60_000,
      model: 'my-private-model',
      input: 100_000,
      cached: 100_000,
      cacheWrite: 0,
      output: 10_000,
      reasoning: 0,
      ttftMs: 250,
      genMs: 1000,
      durMs: 1250,
      tps: 10,
      live: false,
      endContextTokens: 210_000
    },
    latestContext: { input: 100_000, cached: 100_000, cacheWrite: 0, output: 10_000, reasoning: 0, totalTokens: 210_000, cachePct: 50 },
    avgTps: 10,
    avgTtftMs: 250,
    turns: [],
    usageBuckets: [
      { date: day, model: 'my-private-model', input: 100_000, cached: 100_000, cacheWrite: 0, output: 10_000, reasoning: 0, totalTokens: 210_000, turns: 1, calls: 1 }
    ]
  }

  const officialSess: SessionMetrics = {
    ...customOnlySess,
    key: 'codex:official-only',
    source: 'codex',
    sessionId: 'official-only',
    model: 'gpt-5.4',
    latestTurn: { ...customOnlySess.latestTurn!, model: 'gpt-5.4' },
    usageBuckets: [
      { date: day, model: 'gpt-5.4', input: 100_000, cached: 100_000, cacheWrite: 0, output: 10_000, reasoning: 0, totalTokens: 210_000, turns: 1, calls: 1 }
    ]
  }

  const customLiveCost = computeSessionCostSummary(customOnlySess, customRates)!
  const customCacheHealth = computeCacheHealth(customOnlySess, {
    nowMs: now,
    cacheTtlMinutes: 5,
    compactRecommendK: 120,
    customRates
  })
  const customHist = buildUsageHistory([customOnlySess], '30d', now, undefined, { customRates })
  const mixedHist = buildUsageHistory([customOnlySess, officialSess], '30d', now, undefined, { customRates })

  assert.equal(customLiveCost.pricingRateSource, 'custom')
  assert.equal(customCacheHealth.isCustomRate, true)
  assert.equal(customHist.pricingRateSource, 'custom')
  assert.equal(mixedHist.pricingRateSource, 'mixed')

  for (const lang of ['en', 'zh'] as const) {
    const h = createPanelHarness({ lang })
    try {
      // 1. Custom-only Live Session strip & tooltip
      h.ui.renderLiveCostStrip(customOnlySess, customLiveCost, { immediate: true })
      const liveLabel = h.getEl('liveCostLabel').textContent
      const liveTip = h.getEl('liveCostStrip').title
      if (lang === 'en') {
        assert.match(liveLabel, /Custom/i)
        assert.match(liveTip, /user-supplied offline custom rates/i)
        assert.doesNotMatch(liveTip, /Estimated using official vendor API list prices/i)
        assert.doesNotMatch(liveTip, CJK_RE)
      } else {
        assert.match(liveLabel, /自定义单价估值/)
        assert.match(liveTip, /按用户离线自定义单价估算/)
        assert.doesNotMatch(liveTip, /按官方公开 API 刊例价估算/)
      }

      // 2. Custom-only Cache Health cost tooltip
      h.ui.renderCacheHealth(customCacheHealth, now)
      const chCostTitle = h.getEl('chCostText').title
      if (lang === 'en') {
        assert.match(chCostTitle, /user-supplied custom rates/i)
        assert.doesNotMatch(chCostTitle, /public model pricing/i)
        assert.doesNotMatch(chCostTitle, CJK_RE)
      } else {
        assert.match(chCostTitle, /用户离线自定义单价/)
        assert.doesNotMatch(chCostTitle, /模型公开单价/)
      }

      // 3. Custom-only Usage History KPI tile & Heatmap & CSV Overview
      h.ui.renderHistory(customHist, { immediate: true })
      const kpiLabelCustom = h.getEl('kpiCostLabel').textContent
      const kpiSubCustom = h.getEl('hCostSub').textContent
      const kpiTitleCustom = h.getEl('kpiCostTile').title
      const hmDayCustom = customHist.heatmapDays.find((d) => d.date === day)!
      const hmTipCustom = h.i18n.formatHeatmapDayTip(hmDayCustom, '210k', lang, { showValue: true, fmtCost: (u: number) => `$${u.toFixed(2)}` })
      if (lang === 'en') {
        assert.match(kpiLabelCustom, /Custom Value/)
        assert.match(kpiSubCustom, /Custom rates/)
        assert.match(kpiTitleCustom, /user-supplied offline custom rates/i)
        assert.doesNotMatch(kpiTitleCustom, /matched official vendor API list prices/i)
        assert.match(hmTipCustom, /custom rate/i)
        assert.doesNotMatch(kpiTitleCustom, CJK_RE)
        assert.doesNotMatch(hmTipCustom, CJK_RE)
      } else {
        assert.match(kpiLabelCustom, /自定义估值/)
        assert.match(kpiSubCustom, /自定义单价/)
        assert.match(kpiTitleCustom, /用户离线自定义单价/)
        assert.doesNotMatch(kpiTitleCustom, /均已匹配官方公开 API 刊例价/)
        assert.match(hmTipCustom, /自定义单价/)
      }

      const ovCustom = parseCsvRows(h.ui.buildHistoryCsv(customHist, { scope: 'overview', valueDisplayMode: 'api-value', lang }))
      assert.equal(ovCustom[1][ovCustom[0].indexOf('pricing_rate_source')], 'custom')

      // 4. Mixed official + custom History KPI tile & Heatmap & CSV Overview
      h.ui.renderHistory(mixedHist, { immediate: true })
      const kpiSubMixed = h.getEl('hCostSub').textContent
      const kpiTitleMixed = h.getEl('kpiCostTile').title
      const hmDayMixed = mixedHist.heatmapDays.find((d) => d.date === day)!
      const hmTipMixed = h.i18n.formatHeatmapDayTip(hmDayMixed, '420k', lang, { showValue: true, fmtCost: (u: number) => `$${u.toFixed(2)}` })
      if (lang === 'en') {
        assert.match(kpiSubMixed, /Official \+ custom/i)
        assert.match(kpiTitleMixed, /mix of official vendor API list prices and user custom rates/i)
        assert.match(hmTipMixed, /incl\. custom/i)
        assert.doesNotMatch(kpiTitleMixed, CJK_RE)
        assert.doesNotMatch(hmTipMixed, CJK_RE)
      } else {
        assert.match(kpiSubMixed, /官方 \+ 自定义单价/)
        assert.match(kpiTitleMixed, /官方公开 API 刊例价与用户离线自定义单价/)
        assert.match(hmTipMixed, /含自定义单价/)
      }

      const ovMixed = parseCsvRows(h.ui.buildHistoryCsv(mixedHist, { scope: 'overview', valueDisplayMode: 'api-value', lang }))
      assert.equal(ovMixed[1][ovMixed[0].indexOf('pricing_rate_source')], 'mixed')
    } finally {
      h.dispose()
    }
  }
})

test('v1.11.0 Review Fix #5: display-only re-render (Tokens Only / API Value / language) never resets pending Agent filter or re-enables stale CSV export', async () => {
  const now = new Date(2026, 11, 17, 16, 0, 0).getTime()
  const day = toLocalDateKey(now)
  const makeSess = (
    source: 'dsh' | 'codex' | 'omp',
    id: string,
    model: string,
    input: number,
    cached: number,
    output: number
  ): SessionMetrics => ({
    key: `${source}:${id}`,
    source,
    sessionId: id,
    title: `${source} task`,
    cwd: '/proj/app',
    model,
    updatedAt: now - 60_000,
    running: false,
    turnCount: 1,
    totals: { input, cached, cacheWrite: 0, output, reasoning: 0, totalTokens: input + cached + output, cachePct: 0 },
    latestTurn: {
      turnIndex: 1,
      startedAt: now - 62_000,
      endedAt: now - 60_000,
      model,
      input,
      cached,
      cacheWrite: 0,
      output,
      reasoning: 0,
      ttftMs: 200,
      genMs: 1000,
      durMs: 1200,
      tps: 50,
      live: false
    },
    latestContext: { input, cached, cacheWrite: 0, output, reasoning: 0, totalTokens: input + cached + output, cachePct: 0 },
    avgTps: 50,
    avgTtftMs: 200,
    turns: [],
    usageBuckets: [
      {
        date: day,
        model,
        input,
        cached,
        cacheWrite: 0,
        output,
        reasoning: 0,
        totalTokens: input + cached + output,
        turns: 1,
        calls: 1
      }
    ]
  })

  const codexSess = makeSess('codex', 'c1', 'custom-x', 300_000, 20_000, 10_000)
  const dshSess = makeSess('dsh', 'd1', 'deepseek-chat', 100_000, 0, 5_000)
  const ompSess = makeSess('omp', 'o1', 'claude-sonnet-4-5', 80_000, 0, 4_000)
  const allSessions = [codexSess, dshSess, ompSess]

  let currentRatesStr = 'custom-x=2,0.2,33.95'
  let currentValueMode: 'api-value' | 'tokens-only' = 'api-value'
  let holdHistoryRequests = false
  const historyRequests: Array<{ agent: string; range: string; rates: string }> = []
  const pendingResolvers: Array<() => void> = []
  const savedExports: Array<{ suggestedName: string; data: string }> = []

  const buildState = (): MetricsStatePayload => {
    const customRates = parseCustomModelRates(currentRatesStr)
    return {
      updatedAt: now,
      config: {
        clickOpenMode: 'sidebar',
        defaultPanelTab: 'history',
        popoverAutoClose: true,
        tokenScope: 'session',
        statusBarPreset: 'full',
        statusBarSections: ['tokens', 'cache', 'reasoning', 'turns', 'ttft', 'speed'],
        panelTheme: 'dark',
        language: 'en',
        showAgentPrefix: false,
        pollIntervalSec: 3,
        enableCacheExpiryWarning: true,
        cacheTtlMinutes: 5,
        compactRecommendK: 120,
        opencodeDbPath: '',
        piSessionsPath: '',
        hermesStatePath: '',
        customModelRates: currentRatesStr,
        enabledSources: {}
      },
      resolvedLanguage: 'en',
      selectedKey: codexSess.key,
      pinnedKey: null,
      followMode: 'workspace-recent',
      active: codexSess,
      activeCost: computeSessionCostSummary(codexSess, customRates),
      cacheHealth: computeCacheHealth(codexSess, {
        nowMs: now,
        cacheTtlMinutes: 5,
        compactRecommendK: 120,
        customRates
      }),
      sessions: allSessions,
      valueDisplayMode: currentValueMode,
      statusBarText: '330k',
      statusBarTone: 'neutral'
    }
  }

  const h = createPanelHarness({
    lang: 'en',
    saveAs: async (payload: { suggestedName: string; data: string }) => {
      savedExports.push(payload)
      return { status: 'saved' }
    },
    rpcHandler: async (name, input) => {
      if (name === 'getState') return buildState()
      if (name === 'setValueDisplayMode') {
        currentValueMode = input?.mode === 'tokens-only' ? 'tokens-only' : 'api-value'
        return buildState()
      }
      if (name === 'getHistory') {
        const agent = input?.agent || 'all'
        const range = input?.range || '365d'
        const ratesSnapshot = currentRatesStr
        historyRequests.push({ agent, range, rates: ratesSnapshot })
        if (holdHistoryRequests) {
          await new Promise<void>((resolve) => pendingResolvers.push(resolve))
        }
        return buildUsageHistory(allSessions, range, now, undefined, {
          agentFilter: agent,
          customRates: parseCustomModelRates(ratesSnapshot)
        })
      }
      return {}
    }
  })

  try {
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(h.ui.isHistoryAlignedForExport(), true)
    assert.equal(h.ui.getHistoryAgentFilter(), 'all')

    // Case 1: Select Codex while getHistory is in-flight, then toggle Tokens Only & language
    holdHistoryRequests = true
    historyRequests.length = 0
    pendingResolvers.length = 0

    h.ui.setHistoryAgentFilter('codex')
    assert.equal(historyRequests.length, 1)
    assert.equal(historyRequests[0].agent, 'codex')
    assert.equal(h.ui.isHistoryAlignedForExport(), false)
    assert.equal(h.getEl('exportCsvBtn').disabled, true)

    await h.ui.setValueDisplayMode('tokens-only')
    // Must NOT reset active filter back to 'all' or re-enable stale CSV export!
    assert.equal(h.ui.getHistoryAgentFilter(), 'codex', 'Tokens Only toggle must preserve pending Codex filter')
    assert.equal(h.ui.isHistoryAlignedForExport(), false, 'display-only re-render must keep export unaligned')
    assert.equal(h.getEl('exportCsvBtn').disabled, true, 'export button must remain disabled while Codex is pending')

    const staleAgentAttempt = await h.ui.exportHistoryCsv('all')
    assert.equal(staleAgentAttempt.status, 'stale', 'must NOT export stale All (DSH/OMP) history')
    assert.equal(savedExports.length, 0)

    // Resolving pending Codex request must settle cleanly to Codex with NO spurious 'all' refetch
    pendingResolvers.shift()!()
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(historyRequests.length, 1, 'must NOT trigger a spurious All refetch when Codex resolves')
    assert.equal(h.ui.getHistoryAgentFilter(), 'codex')
    assert.equal(h.ui.isHistoryAlignedForExport(), true)
    assert.equal(h.getEl('exportCsvBtn').disabled, false)

    // Case 2: Update customModelRates (2 -> 10) while pending, then toggle Tokens Only -> API Value
    historyRequests.length = 0
    pendingResolvers.length = 0
    currentRatesStr = 'custom-x=10,0.2,33.95'
    h.ui.render(buildState(), { immediate: true })
    assert.equal(historyRequests.length, 1)
    assert.equal(h.ui.isHistoryAlignedForExport(), false)
    assert.equal(h.getEl('exportCsvBtn').disabled, true)

    // Toggling Tokens Only -> API Value while new custom rates are still pending must NOT re-enable stale $0.9435 CSV!
    await h.ui.setValueDisplayMode('api-value')
    assert.equal(h.ui.isHistoryAlignedForExport(), false, 'API Value toggle must NOT overwrite loaded custom-rate signature')
    assert.equal(h.getEl('exportCsvBtn').disabled, true)
    const staleRateAttempt = await h.ui.exportHistoryCsv('overview')
    assert.equal(staleRateAttempt.status, 'stale', 'must refuse saving stale $0.9435 while Live is $3.3435')
    assert.equal(savedExports.length, 0)

    // Resolve pending updated-rate history -> now aligned and saves $3.3435!
    pendingResolvers.shift()!()
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(h.ui.isHistoryAlignedForExport(), true)
    assert.equal(h.getEl('exportCsvBtn').disabled, false)
    const freshExport = await h.ui.exportHistoryCsv('overview')
    assert.equal(freshExport.status, 'saved')
    assert.equal(savedExports.length, 1)
    assert.ok(savedExports[0].data.includes('3.3435'), `Expected $3.3435 in CSV:\n${savedExports[0].data}`)
    assert.ok(!savedExports[0].data.includes('0.9435'), 'Must not contain stale $0.9435')
  } finally {
    h.dispose()
  }
})

/* ============================================================================
 * Session & Per-Turn Runtime Timer + Toggleable Status Bar Runtime (v1.11.0)
 * ========================================================================== */

test('v1.11.0 Runtime: aggregates activeRuntimeMs across 35 turns BEFORE 30-turn display truncation, excludes overnight idle gaps, and merges overlaps', () => {
  const base = Date.UTC(2026, 11, 16, 9, 0, 0)
  const steps: RawStep[] = []
  for (let i = 1; i <= 35; i++) {
    // 10-hour overnight gap between turn 15 and turn 16!
    const dayShift = i > 15 ? 10 * 3_600_000 : 0
    // 15-minute idle gap between each turn
    const start = base + dayShift + (i - 1) * 15 * 60_000
    const wall = 20_000 // 20s wall time per turn
    steps.push({
      turnIndex: i,
      startedAt: start,
      endedAt: start + wall,
      wallStartedAt: start,
      wallEndedAt: start + wall,
      model: 'gpt-5.4',
      input: 1000,
      cached: 500,
      cacheWrite: 0,
      output: 200,
      reasoning: 0,
      ttftMs: 500,
      durMs: 2000,
      genMs: 1500
    })
  }
  // Add an overlapping parallel step inside turn 20 (starts 5s into turn 20, ends 25s after turn 20 start -> extends turn 20 by +5s, NOT +20s)
  const t20Start = base + 10 * 3_600_000 + 19 * 15 * 60_000
  steps.push({
    turnIndex: 20,
    startedAt: t20Start + 5_000,
    endedAt: t20Start + 25_000,
    wallStartedAt: t20Start + 5_000,
    wallEndedAt: t20Start + 25_000,
    model: 'gpt-5.4',
    input: 200,
    cached: 0,
    cacheWrite: 0,
    output: 100,
    reasoning: 0,
    ttftMs: null,
    durMs: 1000,
    genMs: 1000
  })

  const sess = buildSessionMetrics({
    key: 'codex:runtime-35',
    source: 'codex',
    sessionId: 'runtime-35',
    title: 'Long 35-turn session',
    cwd: '/proj/app',
    updatedAt: base + 20 * 3_600_000,
    running: false,
    turnCount: 35,
    steps
  })

  // Display list is truncated to latest 30 turns
  assert.equal(sess.turnCount, 35)
  assert.equal(sess.turns.length, 30)
  // Full 35 turns aggregated BEFORE truncation: 34 × 20s + 1 × 25s = 705_000 ms (overnight 10h gap strictly excluded!)
  assert.equal(sess.activeRuntimeMs, 34 * 20_000 + 25_000)
  assert.equal(sess.timedTurnCount, 35)
  assert.equal(sess.runtimeTurnCount, 35)
  // Turn 20 wallMs is 25s (merged overlap), other turns 20s
  const turn20 = sess.turns.find((t) => t.turnIndex === 20)!
  assert.equal(turn20.wallMs, 25_000)
  const turn35 = sess.turns.find((t) => t.turnIndex === 35)!
  assert.equal(turn35.wallMs, 20_000)

  // Standalone mergeTimeIntervalsMs verification
  assert.equal(
    mergeTimeIntervalsMs([
      [1000, 5000],
      [3000, 8000],
      [20000, 25000],
      [22000, 24000]
    ]),
    7000 + 5000
  )
})

test('v1.11.0 Runtime: tool-wait wallMs stays strictly separate from pure generation tok/s (DSH explicit turn bounds + Claude multi-step)', async () => {
  await withTempDir((dir) => {
    // 1. DSH with explicit turn/start .. turn/end spanning 45s (including 43s tool wait) while model generation is 2s
    const dshFile = path.join(dir, 'dsh-tool-wait.jsonl')
    const t0 = Date.UTC(2026, 11, 17, 10, 0, 0)
    const lines = [
      JSON.stringify({
        type: 'session',
        id: 'dsh-tool-1',
        cwd: '/proj/dsh',
        time: new Date(t0).toISOString()
      }),
      JSON.stringify({
        type: 'turn/start',
        time: new Date(t0 + 1_000).toISOString(),
        data: { turn: 1 }
      }),
      JSON.stringify({
        type: 'step/start',
        time: new Date(t0 + 1_000).toISOString(),
        data: { turn: 1, step: 1 }
      }),
      JSON.stringify({
        type: 'assistant/message',
        time: new Date(t0 + 3_000).toISOString(),
        data: {
          turn: 1,
          step: 1,
          message: { source: { provider: 'deepseek', model: 'deepseek-reasoner' } },
          usage: { inputTokens: 2000, cacheReadTokens: 2000, outputTokens: 400, totalTokens: 4400 },
          stream: {
            startTime: new Date(t0 + 1_000).toISOString(),
            firstTokenTime: new Date(t0 + 1_400).toISOString(),
            endTime: new Date(t0 + 3_000).toISOString()
          }
        }
      }),
      // 43s later, tool finishes and turn ends
      JSON.stringify({
        type: 'turn/end',
        time: new Date(t0 + 46_000).toISOString(),
        data: { turn: 1 }
      })
    ]
    fs.writeFileSync(dshFile, lines.join('\n') + '\n', 'utf8')
    clearDshCache()
    const dshSess = parseDshFile(dshFile, t0 + 46_000)!
    assert.ok(dshSess)
    assert.equal(dshSess.turns.length, 1)
    assert.equal(dshSess.turns[0].wallMs, 45_000, 'wallMs must reflect full turn/start -> turn/end span including tool wait')
    assert.equal(dshSess.activeRuntimeMs, 45_000)
    // Pure generation tok/s MUST remain based on 2000ms (400 / 2.0 = 200 tok/s), NOT diluted by 45s tool wait!
    assert.equal(dshSess.turns[0].genMs, 2000)
    assert.equal(Math.round(dshSess.turns[0].tps!), 200)

    // 2. Claude multi-step tool-calling turn (user -> step 1 -> 30s tool -> step 2)
    const claudeFile = path.join(dir, 'claude-tool.jsonl')
    const claudeLines = [
      JSON.stringify({
        type: 'user',
        sessionId: 'cl-tool-1',
        cwd: '/proj/cl',
        timestamp: new Date(t0).toISOString(),
        message: { role: 'user', content: 'Inspect logs' }
      }),
      JSON.stringify({
        type: 'assistant',
        sessionId: 'cl-tool-1',
        timestamp: new Date(t0 + 4_000).toISOString(),
        message: {
          id: 'm1',
          model: 'claude-sonnet-4-5',
          usage: { input_tokens: 2000, cache_read_input_tokens: 1000, output_tokens: 200 }
        }
      }),
      JSON.stringify({
        type: 'user',
        sessionId: 'cl-tool-1',
        timestamp: new Date(t0 + 34_000).toISOString(),
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ok' }] }
      }),
      JSON.stringify({
        type: 'assistant',
        sessionId: 'cl-tool-1',
        timestamp: new Date(t0 + 38_000).toISOString(),
        message: {
          id: 'm2',
          model: 'claude-sonnet-4-5',
          usage: { input_tokens: 2500, cache_read_input_tokens: 1000, output_tokens: 200 }
        }
      })
    ]
    fs.writeFileSync(claudeFile, claudeLines.join('\n') + '\n', 'utf8')
    clearClaudeCache()
    const clSess = parseClaudeFile(claudeFile, t0 + 38_000)!
    assert.ok(clSess)
    assert.equal(clSess.turns.length, 1)
    assert.equal(clSess.turns[0].wallMs, 38_000)
    assert.equal(clSess.activeRuntimeMs, 38_000)
    // Pure generation time excludes the 30s tool wait: 4s + 4s = 8s
    assert.equal(clSess.turns[0].durMs, 8_000)
  })
})

test('v1.11.0 Runtime: synthetic, unfinished, and missing-timestamp adapters yield null wallMs (no fabricated numbers) and honest partial coverage', async () => {
  await withTempDir((dir) => {
    const t0 = Date.UTC(2026, 11, 17, 11, 0, 0)

    // 1. Droid synthetic session summary -> wallMs: null, activeRuntimeMs: null
    const droidJsonl = path.join(dir, 'droid-1.jsonl')
    const droidSettings = path.join(dir, 'droid-1.settings.json')
    fs.writeFileSync(
      droidJsonl,
      [
        JSON.stringify({ type: 'session_start', id: 'droid-1', title: 'Droid run', cwd: '/proj/d' }),
        JSON.stringify({ type: 'message', timestamp: new Date(t0).toISOString(), message: { role: 'user', content: 'Hi' } }),
        JSON.stringify({ type: 'message', timestamp: new Date(t0 + 5_000).toISOString(), message: { role: 'assistant', content: 'Done' } })
      ].join('\n') + '\n',
      'utf8'
    )
    fs.writeFileSync(
      droidSettings,
      JSON.stringify({
        model: 'claude-sonnet-4-5',
        tokenUsage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 500, cacheCreationTokens: 0 }
      }),
      'utf8'
    )
    const droidMtime = new Date(t0 + 5_000)
    fs.utimesSync(droidJsonl, droidMtime, droidMtime)
    fs.utimesSync(droidSettings, droidMtime, droidMtime)
    clearExtraAgentsCache()
    const droidSess = parseDroidFile(droidJsonl, t0 + 5_000)!
    assert.ok(droidSess)
    assert.equal(droidSess.activeRuntimeMs, null)
    assert.equal(droidSess.turns[0].wallMs, null)

    // 2. Copilot shutdown-only summary -> wallMs: null, activeRuntimeMs: null
    const cplFile = path.join(dir, 'events.jsonl')
    fs.writeFileSync(
      cplFile,
      [
        JSON.stringify({ type: 'session.start', timestamp: new Date(t0).toISOString(), data: { sessionId: 'cpl-1', cwd: '/proj/c' } }),
        JSON.stringify({ type: 'user.message', timestamp: new Date(t0 + 1000).toISOString(), data: { content: 'Help' } }),
        JSON.stringify({
          type: 'session.shutdown',
          timestamp: new Date(t0 + 10_000).toISOString(),
          data: {
            modelMetrics: {
              'gpt-5.4': { requests: { count: 2 }, usage: { inputTokens: 2000, outputTokens: 300, cacheReadTokens: 1000 } }
            }
          }
        })
      ].join('\n') + '\n',
      'utf8'
    )
    clearCopilotCache()
    const cplSess = parseCopilotFile(cplFile, t0 + 10_000)!
    assert.ok(cplSess)
    assert.equal(cplSess.activeRuntimeMs, null)
    assert.equal(cplSess.turns[0].wallMs, null)

    // 3. Antigravity unfinished step (DB startMs without endMs) -> wallMs: null, hasLogRunningSignal: true
    const encodeVarint = (n: number): number[] => {
      const out: number[] = []
      let v = BigInt(n)
      do {
        let b = Number(v & 0x7fn)
        v >>= 7n
        if (v > 0n) b |= 0x80
        out.push(b)
      } while (v > 0n)
      return out
    }
    const encodeTsMsg = (ms: number): Buffer => {
      const sec = Math.floor(ms / 1000)
      const nanos = Math.round((ms - sec * 1000) * 1e6)
      return Buffer.from([
        (1 << 3) | 0,
        ...encodeVarint(sec),
        ...(nanos > 0 ? [(2 << 3) | 0, ...encodeVarint(nanos)] : [])
      ])
    }
    const convId = 'agy-unfin-runtime-1'
    const agyLogsDir = path.join(dir, 'brain', convId, '.system_generated', 'logs')
    const agyConvDir = path.join(dir, 'conversations')
    fs.mkdirSync(agyLogsDir, { recursive: true })
    fs.mkdirSync(agyConvDir, { recursive: true })
    const agyNow = Date.now()
    const agyStart = agyNow - 15_000
    const agyFile = path.join(agyLogsDir, 'transcript_full.jsonl')
    fs.writeFileSync(
      agyFile,
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: new Date(agyStart - 1000).toISOString() }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          model: 'gemini-3-pro',
          input_tokens: 5000,
          cache_read_tokens: 2000,
          output_tokens: 300,
          created_at: new Date(agyStart).toISOString()
        })
      ].join('\n') + '\n',
      'utf8'
    )
    const agyDb = new DatabaseSync(path.join(agyConvDir, `${convId}.db`))
    agyDb.exec(`
      CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);
    `)
    const subTs = encodeTsMsg(agyStart)
    agyDb.prepare('INSERT INTO steps VALUES (?, ?)').run(1, Buffer.concat([Buffer.from([(1 << 3) | 2, ...encodeVarint(subTs.length)]), subTs]))
    agyDb.close()
    clearAntigravityCache()
    const agySess = parseAntigravityFile(agyFile, agyNow)!
    assert.ok(agySess)
    assert.equal(agySess.turns[0].wallMs, null, 'unfinished Antigravity step must NOT fabricate wallMs')
    assert.equal(agySess.hasLogRunningSignal, true)
    assert.equal(agySess.openTurnStartedAt, agyStart - 1000)

    // 4. OpenCode unfinished message (completed missing) -> must NOT fall back to session time_updated
    const recentNow = Date.now()
    const ocStart = recentNow - 20_000
    const ocDbPath = path.join(dir, 'opencode.db')
    const ocDb = new DatabaseSync(ocDbPath)
    ocDb.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, model TEXT, time_created INTEGER, time_updated INTEGER, time_busy INTEGER, time_idle INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, time_created INTEGER, data TEXT);
    `)
    ocDb.prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('oc-unfin', '/proj/oc', 'OC test', 'gpt-5.4', ocStart, recentNow, ocStart, null)
    ocDb.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?, ?)').run(
      'u1',
      'oc-unfin',
      'user',
      ocStart,
      ocStart,
      JSON.stringify({ role: 'user', time: { created: ocStart } })
    )
    ocDb.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?, ?)').run(
      'a1',
      'oc-unfin',
      'assistant',
      ocStart + 500,
      recentNow,
      JSON.stringify({
        role: 'assistant',
        parentID: 'u1',
        modelID: 'gpt-5.4',
        time: { created: ocStart + 500 }, // completed omitted!
        tokens: { input: 2000, output: 100, cache: { read: 500, write: 0 } }
      })
    )
    ocDb.close()
    clearOpenCodeCache()
    const ocSessions = scanOpenCodeSessions(dir, ocDbPath)
    assert.equal(ocSessions.length, 1)
    assert.equal(ocSessions[0].turns[0].wallMs, null, 'OpenCode missing completed must NOT use session time_updated')
    assert.equal(ocSessions[0].hasLogRunningSignal, true)

    // 5. ZCode running message (completed_at NULL) -> wallMs: null, openTurnStartedAt set
    const zcStart = recentNow - 15_000
    const zcDbPath = path.join(dir, 'zcode.sqlite')
    const zcDb = new DatabaseSync(zcDbPath)
    zcDb.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER, time_deleted INTEGER, parent_id TEXT);
      CREATE TABLE model_usage (
        session_id TEXT, turn_id TEXT, provider_id TEXT, model_id TEXT, status TEXT,
        started_at INTEGER, first_token_at INTEGER, completed_at INTEGER,
        duration_ms INTEGER, time_to_first_token_ms INTEGER,
        input_tokens INTEGER, output_tokens INTEGER, reasoning_tokens INTEGER,
        cache_creation_input_tokens INTEGER, cache_read_input_tokens INTEGER, computed_total_tokens INTEGER
      );
    `)
    zcDb.prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?, NULL, NULL)').run('zc-run', '/proj/zc', 'ZCode run', zcStart, recentNow)
    zcDb.prepare('INSERT INTO model_usage VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'zc-run', 't1', 'anthropic', 'claude-sonnet-4-5', 'running',
      zcStart, zcStart + 300, null,
      null, 300,
      2000, 150, 0,
      0, 500, 2650
    )
    zcDb.close()
    clearZcodeCache()
    const zcSessions = scanZcodeSessions(dir, zcDbPath)
    assert.equal(zcSessions.length, 1)
    assert.equal(zcSessions[0].turns[0].wallMs, null, 'running ZCode step must NOT fabricate completed wallMs')
    assert.equal(zcSessions[0].hasLogRunningSignal, true)
    assert.equal(zcSessions[0].openTurnStartedAt, zcStart)

    // 6. Partial coverage: 2 timed turns + 1 untimed turn -> timedTurnCount === 2, runtimeTurnCount === 3
    const partialSess = buildSessionMetrics({
      key: 'codex:partial-cov',
      source: 'codex',
      sessionId: 'partial-cov',
      title: 'Partial coverage',
      cwd: '/proj/p',
      updatedAt: t0 + 60_000,
      running: false,
      steps: [
        {
          turnIndex: 1,
          startedAt: t0,
          endedAt: t0 + 10_000,
          wallStartedAt: t0,
          wallEndedAt: t0 + 10_000,
          model: 'gpt-5.4',
          input: 1000,
          cached: 0,
          cacheWrite: 0,
          output: 100,
          reasoning: 0,
          ttftMs: 200,
          durMs: 1000,
          genMs: 800
        },
        {
          turnIndex: 2,
          startedAt: t0 + 20_000,
          endedAt: t0 + 20_000,
          unreliableWallTime: true,
          model: 'gpt-5.4',
          input: 1000,
          cached: 0,
          cacheWrite: 0,
          output: 100,
          reasoning: 0,
          ttftMs: null,
          durMs: null,
          genMs: null
        },
        {
          turnIndex: 3,
          startedAt: t0 + 40_000,
          endedAt: t0 + 55_000,
          wallStartedAt: t0 + 40_000,
          wallEndedAt: t0 + 55_000,
          model: 'gpt-5.4',
          input: 1000,
          cached: 0,
          cacheWrite: 0,
          output: 100,
          reasoning: 0,
          ttftMs: 200,
          durMs: 1000,
          genMs: 800
        }
      ]
    })
    assert.equal(partialSess.activeRuntimeMs, 25_000)
    assert.equal(partialSess.timedTurnCount, 2)
    assert.equal(partialSess.runtimeTurnCount, 3)
    assert.equal(partialSess.turns.find((t) => t.turnIndex === 2)!.wallMs, null)
  })
})

test('v1.11.0 Runtime: ActiveRuntimeTracker handles delayed log flush (observed), reload, 8s mtime tail ignore, session isolation, immediate stop, and anti-double-count', () => {
  const tracker = new ActiveRuntimeTracker()
  const t0 = Date.UTC(2026, 11, 17, 12, 0, 0)

  const makeSess = (overrides: Partial<SessionMetrics> = {}): SessionMetrics => ({
    key: 'codex:sess-a',
    source: 'codex',
    sessionId: 'sess-a',
    title: 'Session A',
    cwd: '/proj/a',
    model: 'gpt-5.4',
    updatedAt: t0 - 60_000,
    running: false,
    turnCount: 2,
    totals: { input: 2000, cached: 1000, cacheWrite: 0, output: 300, reasoning: 0, totalTokens: 3300, cachePct: 33 },
    latestTurn: {
      turnIndex: 2,
      startedAt: t0 - 80_000,
      endedAt: t0 - 60_000,
      model: 'gpt-5.4',
      input: 1000,
      cached: 500,
      cacheWrite: 0,
      output: 150,
      reasoning: 0,
      ttftMs: 300,
      genMs: 1500,
      durMs: 1800,
      wallMs: 20_000,
      tps: 100,
      live: false
    },
    latestContext: { input: 1000, cached: 500, cacheWrite: 0, output: 150, reasoning: 0, totalTokens: 1650, cachePct: 33 },
    avgTps: 100,
    avgTtftMs: 300,
    activeRuntimeMs: 50_000,
    priorActiveRuntimeMs: 30_000,
    timedTurnCount: 2,
    runtimeTurnCount: 2,
    turns: [],
    ...overrides
  })

  // 1. Post-completion 8s mtime tail (running: true, hasLogRunningSignal: false, hostWorking: false) MUST NOT start stopwatch!
  const tailSess = makeSess({ key: 'antigravity:tail-1', source: 'antigravity', running: true, hasLogRunningSignal: false })
  const tailInfo = tracker.resolve(tailSess, { hostWorking: false, nowMs: t0 })
  assert.equal(tailInfo.active, false, '8s recent-mtime tail without hostWorking or log running signal must NOT start stopwatch')
  assert.equal(tailInfo.activeTurnElapsedMs, null)
  assert.equal(tailInfo.sessionActiveRuntimeMs, 50_000)

  // 2. Host reports working BEFORE new turn flushes to log -> observed anchor, turnIndex = 3, NEVER inherits turn 2 startedAt!
  const sessA = makeSess({ key: 'codex:sess-a', turnCount: 2, activeRuntimeMs: 50_000 })
  const obs1 = tracker.resolve(sessA, { hostWorking: true, nowMs: t0 })
  assert.equal(obs1.active, true)
  assert.equal(obs1.source, 'observed')
  assert.equal(obs1.turnIndex, 3)
  assert.equal(obs1.startedAt, t0, 'must anchor at observation time, NOT previous completed turn startedAt')
  assert.equal(obs1.activeTurnElapsedMs, 0)
  assert.equal(obs1.sessionActiveRuntimeMs, 50_000)

  // 15s later still flushing -> elapsed 15s, total 65s
  const obs2 = tracker.resolve(sessA, { hostWorking: true, nowMs: t0 + 15_000 })
  assert.equal(obs2.active, true)
  assert.equal(obs2.source, 'observed')
  assert.equal(obs2.activeTurnElapsedMs, 15_000)
  assert.equal(obs2.sessionActiveRuntimeMs, 65_000)

  // 3. Mid-turn partial step flushes into session.turns (turnCount=3, openTurnStartedAt=t0-2000, activeRuntimeMs=60s, priorActiveRuntimeMs=50s)
  //    MUST upgrade cleanly to source='log' and use priorActiveRuntimeMs (50s) + activeTurnElapsedMs (22s) = 72s (ZERO double-counting!)
  const sessAFlushed = makeSess({
    key: 'codex:sess-a',
    turnCount: 3,
    activeRuntimeMs: 60_000,
    priorActiveRuntimeMs: 50_000,
    timedTurnCount: 3,
    runtimeTurnCount: 3,
    hasLogRunningSignal: true,
    openTurnStartedAt: t0 - 2_000,
    openTurnIndex: 3,
    latestTurn: { ...sessA.latestTurn!, turnIndex: 3, startedAt: t0 - 2_000, endedAt: t0 + 8_000, wallMs: 10_000 }
  })
  const logLive = tracker.resolve(sessAFlushed, { hostWorking: true, nowMs: t0 + 20_000 })
  assert.equal(logLive.active, true)
  assert.equal(logLive.source, 'log')
  assert.equal(logLive.turnIndex, 3)
  assert.equal(logLive.startedAt, t0 - 2_000)
  assert.equal(logLive.activeTurnElapsedMs, 22_000)
  assert.equal(logLive.completedRuntimeMs, 50_000)
  assert.equal(logLive.sessionActiveRuntimeMs, 72_000, 'must NOT double-count active turn already in session.turns')

  // 4. Session switch isolation: Session B (idle) has completely independent runtime
  const sessB = makeSess({ key: 'claude:sess-b', source: 'claude', activeRuntimeMs: 120_000, priorActiveRuntimeMs: 90_000 })
  const bIdle = tracker.resolve(sessB, { hostWorking: false, nowMs: t0 + 25_000 })
  assert.equal(bIdle.active, false)
  assert.equal(bIdle.sessionActiveRuntimeMs, 120_000)

  // 5. Immediate stop on completion/cancel
  const sessADone = makeSess({
    key: 'codex:sess-a',
    turnCount: 3,
    activeRuntimeMs: 75_000,
    priorActiveRuntimeMs: 50_000,
    hasLogRunningSignal: false,
    openTurnStartedAt: null,
    openTurnIndex: null
  })
  const stopped = tracker.resolve(sessADone, { hostWorking: false, nowMs: t0 + 26_000 })
  assert.equal(stopped.active, false)
  assert.equal(stopped.activeTurnElapsedMs, null)
  assert.equal(stopped.sessionActiveRuntimeMs, 75_000)

  // 6. Plugin reload (brand-new tracker instance) without log start -> anchors cleanly to reload observation time
  const reloadedTracker = new ActiveRuntimeTracker()
  const reloadedObs = reloadedTracker.resolve(sessA, { hostWorking: true, nowMs: t0 + 100_000 })
  assert.equal(reloadedObs.active, true)
  assert.equal(reloadedObs.source, 'observed')
  assert.equal(reloadedObs.startedAt, t0 + 100_000)
  assert.equal(reloadedObs.activeTurnElapsedMs, 0)
})

test('v1.11.0 Runtime Status Bar: duration pill toggle, scope switching, presets, 64-char budget, tooltip coverage & worker persistence', async () => {
  assert.ok(ALL_STATUS_BAR_SECTIONS.includes('duration'))
  assert.ok(PRESET_STATUS_BAR_SECTIONS.full.includes('duration'))
  assert.equal(PRESET_STATUS_BAR_SECTIONS.standard.includes('duration'), false)
  assert.equal(PRESET_STATUS_BAR_SECTIONS.minimal.includes('duration'), false)

  assert.equal(fmtRuntimeStatusBar(42_000), '42s')
  assert.equal(fmtRuntimeStatusBar(84_000), '1m24s')
  assert.equal(fmtRuntimeStatusBar(3_900_000), '1h05m')
  assert.equal(fmtRuntimeStatusBar(null), '--')

  const now = Date.UTC(2026, 11, 17, 14, 0, 0)
  const sess: SessionMetrics = {
    key: 'codex:sb-dur',
    source: 'codex',
    sessionId: 'sb-dur',
    title: 'Runtime status bar test',
    cwd: '/proj/runtime-test',
    model: 'gpt-5.4-codex',
    updatedAt: now - 10 * 60_000,
    running: true,
    turnCount: 12,
    totals: { input: 240_000, cached: 640_000, cacheWrite: 0, output: 18_500, reasoning: 6_000, totalTokens: 898_500, cachePct: 73 },
    latestTurn: {
      turnIndex: 12,
      startedAt: now - 84_000,
      endedAt: now,
      model: 'gpt-5.4-codex',
      input: 40_000,
      cached: 120_000,
      cacheWrite: 0,
      output: 2_500,
      reasoning: 800,
      ttftMs: 1_800,
      genMs: 12_500,
      durMs: 14_300,
      wallMs: 84_000,
      tps: 200.4,
      live: true
    },
    latestContext: { input: 40_000, cached: 120_000, cacheWrite: 0, output: 2_500, reasoning: 800, totalTokens: 162_500, cachePct: 75 },
    avgTps: 187.3,
    avgTtftMs: 1_400,
    activeRuntimeMs: 754_000, // 12m34s
    priorActiveRuntimeMs: 670_000,
    timedTurnCount: 12,
    runtimeTurnCount: 12,
    turns: []
  }

  const liveObserved: LiveRuntimeInfo = {
    active: true,
    source: 'observed',
    turnIndex: 12,
    startedAt: now - 84_000,
    activeTurnElapsedMs: 84_000, // 1m24s
    latestTurnWallMs: 84_000,
    completedRuntimeMs: 670_000,
    sessionActiveRuntimeMs: 754_000, // 12m34s
    timedTurnCount: 12,
    totalTurnCount: 12
  }

  // 1. Scope switching: session & context -> 12m34s; turn -> 1m24s
  const sbSession = formatStatusBarText(sess, 'session', false, 'en', null, 'custom', ['tokens', 'speed', 'duration'], null, liveObserved)
  const sbContext = formatStatusBarText(sess, 'context', false, 'en', null, 'custom', ['tokens', 'speed', 'duration'], null, liveObserved)
  const sbTurn = formatStatusBarText(sess, 'turn', false, 'en', null, 'custom', ['tokens', 'speed', 'duration'], null, liveObserved)
  assert.ok(sbSession.includes('12m34s'), `session scope expected 12m34s, got: ${sbSession}`)
  assert.ok(sbContext.includes('12m34s'), `context scope expected 12m34s, got: ${sbContext}`)
  assert.ok(sbTurn.includes('1m24s'), `turn scope expected 1m24s, got: ${sbTurn}`)

  // 2. Toggle duration OFF removes it cleanly
  const sbOff = formatStatusBarText(sess, 'session', false, 'en', null, 'custom', ['tokens', 'speed'], null, liveObserved)
  assert.ok(!sbOff.includes('12m34s'), `Expected 12m34s omitted when duration OFF, got: ${sbOff}`)

  // 3. All 7 sections + agent prefix + cold alert stays <= 64 chars AND preserves speed in both EN and ZH!
  const coldHealth = computeCacheHealth(sess, { nowMs: now, cacheTtlMinutes: 5, compactRecommendK: 120 })
  for (const lang of ['en', 'zh'] as const) {
    const sbAll7 = formatStatusBarText(
      sess,
      'session',
      true,
      lang,
      coldHealth,
      'custom',
      [...ALL_STATUS_BAR_SECTIONS],
      null,
      liveObserved
    )
    assert.ok(sbAll7.length <= STATUS_BAR_TEXT_MAX_LEN, `${lang} 7-section status bar exceeded 64 chars (${sbAll7.length}): ${sbAll7}`)
    assert.match(sbAll7, /tok\/s|t\/s/, `${lang} 7-section status bar must preserve speed: ${sbAll7}`)
    if (lang === 'en') assert.doesNotMatch(sbAll7, CJK_RE)

    // 4. Hover tooltip ALWAYS includes runtime + Observed caveat even when status bar preset is 'minimal' (duration OFF)
    const tip = buildStatusBarTooltip(
      sess,
      'session',
      'workspace-recent',
      'sidebar',
      undefined,
      lang,
      coldHealth,
      false,
      null,
      liveObserved
    )
    assert.ok(tip.length <= STATUS_BAR_TOOLTIP_MAX_LEN, `${lang} tooltip exceeded 256 chars (${tip.length}): ${tip}`)
    assert.ok(tip.includes('12m34s') && tip.includes('1m24s'), `${lang} tooltip must include session + turn runtime: ${tip}`)
    if (lang === 'en') {
      assert.match(tip, /Active 12m34s/)
      assert.match(tip, /This turn 1m24s/)
      assert.match(tip, /Observed/i)
      assert.doesNotMatch(tip, CJK_RE)
    } else {
      assert.match(tip, /累计 12m34s/)
      assert.match(tip, /本轮 1m24s/)
      assert.match(tip, /已观察/)
    }
  }

  // 5. Worker RPC toggling duration ON/OFF updates settings & statusBar immediately
  const settingsStore: Record<string, unknown> = {
    language: 'en',
    statusBarPreset: 'full',
    statusBarSections: 'tokens,cache,reasoning,turns,ttft,speed,duration',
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
  const rpcHandlers = new Map<string, (input: any) => Promise<any>>()
  const mockOrca: any = {
    api: { major: 1, minor: 10 },
    settings: {
      get: async () => ({ ...settingsStore }),
      set: async (k: string, v: unknown) => {
        settingsStore[k] = v
      },
      onDidChange: () => ({ dispose() {} })
    },
    panels: {
      handle: (name: string, fn: (input: any) => Promise<any>) => {
        rpcHandlers.set(name, fn)
        return { dispose() {} }
      },
      post: () => undefined
    },
    commands: { register: () => ({ dispose() {} }) },
    events: { on: () => ({ dispose() {} }) },
    host: { has: () => false, call: async () => ({}) },
    log: () => undefined
  }
  activate(mockOrca)
  try {
    const getState = rpcHandlers.get('getState')!
    const setSections = rpcHandlers.get('setStatusBarSections')!
    const initial = (await getState(undefined)) as MetricsStatePayload
    assert.ok(initial.config.statusBarSections.includes('duration'))

    const toggledOff = (await setSections({
      preset: 'custom',
      sections: ['tokens', 'cache', 'speed']
    })) as MetricsStatePayload
    assert.equal(toggledOff.config.statusBarSections.includes('duration'), false)
    assert.equal(settingsStore.statusBarSections, 'tokens,cache,speed')

    const toggledOn = (await setSections({
      preset: 'custom',
      sections: ['tokens', 'cache', 'speed', 'duration']
    })) as MetricsStatePayload
    assert.equal(toggledOn.config.statusBarSections.includes('duration'), true)
    assert.equal(settingsStore.statusBarSections, 'tokens,cache,speed,duration')
  } finally {
    deactivate()
  }
})

test('v1.11.0 Runtime UI: renders live ticking header, session active runtime with partial coverage, per-turn wallMs & pending live row in EN and ZH', async () => {
  const now = Date.now()
  const sess: SessionMetrics = {
    key: 'codex:ui-runtime',
    source: 'codex',
    sessionId: 'ui-runtime',
    title: 'Runtime UI check',
    cwd: '/proj/ui',
    model: 'gpt-5.4',
    updatedAt: now - 10_000,
    running: true,
    turnCount: 3,
    totals: { input: 50_000, cached: 120_000, cacheWrite: 0, output: 4_000, reasoning: 0, totalTokens: 174_000, cachePct: 71 },
    latestTurn: {
      turnIndex: 3,
      startedAt: now - 135_000,
      endedAt: now - 10_000,
      model: 'gpt-5.4',
      input: 20_000,
      cached: 50_000,
      cacheWrite: 0,
      output: 1_500,
      reasoning: 0,
      ttftMs: 1_100,
      genMs: 10_000,
      durMs: 11_100,
      wallMs: 135_000, // 2m 15s
      tps: 150,
      live: false
    },
    latestContext: { input: 20_000, cached: 50_000, cacheWrite: 0, output: 1_500, reasoning: 0, totalTokens: 71_500, cachePct: 71 },
    avgTps: 150,
    avgTtftMs: 1_100,
    activeRuntimeMs: 187_500, // 3m 07s
    priorActiveRuntimeMs: 52_500,
    timedTurnCount: 2,
    runtimeTurnCount: 3,
    turns: [
      {
        turnIndex: 3,
        startedAt: now - 145_000,
        endedAt: now - 10_000,
        model: 'gpt-5.4',
        input: 20_000,
        cached: 50_000,
        cacheWrite: 0,
        output: 1_500,
        reasoning: 0,
        ttftMs: 1_100,
        genMs: 10_000,
        durMs: 11_100,
        wallMs: 135_000, // 2m 15s
        tps: 150,
        live: false
      },
      {
        turnIndex: 2,
        startedAt: now - 300_000,
        endedAt: now - 300_000,
        model: 'gpt-5.4',
        input: 15_000,
        cached: 40_000,
        cacheWrite: 0,
        output: 1_200,
        reasoning: 0,
        ttftMs: null,
        genMs: null,
        durMs: null,
        wallMs: null, // unavailable -> '—'
        tps: null,
        live: false
      },
      {
        turnIndex: 1,
        startedAt: now - 500_000,
        endedAt: now - 447_500,
        model: 'gpt-5.4',
        input: 15_000,
        cached: 30_000,
        cacheWrite: 0,
        output: 1_300,
        reasoning: 0,
        ttftMs: 900,
        genMs: 8_000,
        durMs: 8_900,
        wallMs: 52_500, // 52.5s
        tps: 162.5,
        live: false
      }
    ]
  }

  for (const lang of ['en', 'zh'] as const) {
    const h = createPanelHarness({ lang })
    try {
      const liveState: MetricsStatePayload = {
        updatedAt: now,
        config: {
          clickOpenMode: 'sidebar',
          defaultPanelTab: 'live',
          popoverAutoClose: true,
          tokenScope: 'session',
          statusBarPreset: 'full',
          statusBarSections: [...ALL_STATUS_BAR_SECTIONS],
          panelTheme: 'dark',
          language: lang,
          showAgentPrefix: false,
          pollIntervalSec: 3,
          enableCacheExpiryWarning: true,
          cacheTtlMinutes: 5,
          compactRecommendK: 120,
          opencodeDbPath: '',
          piSessionsPath: '',
          hermesStatePath: '',
          customModelRates: '',
          enabledSources: {}
        },
        resolvedLanguage: lang,
        selectedKey: sess.key,
        pinnedKey: null,
        followMode: 'workspace-recent',
        active: sess,
        liveRuntime: {
          active: true,
          source: 'observed',
          turnIndex: 4, // pending live turn #4 (not yet flushed to sess.turns!)
          startedAt: now - 84_000,
          activeTurnElapsedMs: 84_000, // 01:24
          latestTurnWallMs: 135_000,
          completedRuntimeMs: 187_500,
          sessionActiveRuntimeMs: 271_500, // 4m 31s
          timedTurnCount: 2,
          totalTurnCount: 3
        },
        sessions: [sess],
        statusBarText: '174k',
        statusBarTone: 'neutral'
      }

      h.ui.render(liveState, { immediate: true })

      // 1. Live top-right header shows live turn stopwatch + Observed caveat
      const updatedText = h.getEl('updatedAt').textContent
      assert.equal(h.getEl('updatedAt').classList.contains('is-live-timer'), true)
      assert.ok(updatedText.includes('01:24'), `Expected 01:24 in header, got: ${updatedText}`)
      if (lang === 'en') {
        assert.match(updatedText, /This turn 01:24.*Observed/)
        assert.doesNotMatch(updatedText, CJK_RE)
      } else {
        assert.match(updatedText, /本轮 01:24.*已观察/)
      }

      // 2. Session subtitle shows cumulative active runtime + partial coverage (3/4 including live turn #4)
      const sessRuntimeText = h.getEl('sessionRuntime').textContent
      const sessRuntimeTitle = h.getEl('sessionRuntime').title
      assert.equal(h.getEl('sessionRuntime').style.display, 'block')
      assert.ok(sessRuntimeText.includes('4m 31s'), `Expected 4m 31s in subtitle, got: ${sessRuntimeText}`)
      assert.ok(sessRuntimeText.includes('3/4'), `Expected partial coverage 3/4, got: ${sessRuntimeText}`)
      if (lang === 'en') {
        assert.match(sessRuntimeText, /Active 4m 31s/)
        assert.doesNotMatch(sessRuntimeText, CJK_RE)
        assert.doesNotMatch(sessRuntimeTitle, CJK_RE)
      } else {
        assert.match(sessRuntimeText, /累计 4m 31s/)
      }

      // 3. Hero bar duration metric visible when duration section is active
      assert.equal(h.getEl('mDuration').style.display, 'inline-block')
      assert.equal(h.getEl('mDuration').textContent, '4m31s')

      // 4. Turn list has 4 rows: pending live #4 + #3 (2m 15s) + #2 (—) + #1 (52.5s)
      const rows = h.getEl('turnList').children
      assert.equal(rows.length, 4)
      assert.equal(rows[0]._refs.idxText.textContent, '#4')
      assert.equal(rows[0]._refs.wallSpan.textContent, '1m 24s')
      assert.equal(rows[1]._refs.idxText.textContent, '#3')
      assert.equal(rows[1]._refs.wallSpan.textContent, '2m 15s')
      assert.equal(rows[2]._refs.idxText.textContent, '#2')
      assert.equal(rows[2]._refs.wallSpan.textContent, '—')
      assert.equal(rows[3]._refs.idxText.textContent, '#1')
      assert.equal(rows[3]._refs.wallSpan.textContent, '52.5s')
      if (lang === 'en') {
        for (const r of rows) {
          assert.doesNotMatch(r._refs.wallSpan.title || '', CJK_RE)
          assert.doesNotMatch(r._refs.tokVal.textContent || '', CJK_RE)
          assert.doesNotMatch(r._refs.cacheSpan.textContent || '', CJK_RE)
        }
      }

      // 5. Stop immediately when finished -> #updatedAt drops is-live-timer, pending row #4 disappears
      const doneState: MetricsStatePayload = {
        ...liveState,
        active: { ...sess, running: false },
        liveRuntime: {
          active: false,
          source: null,
          turnIndex: 3,
          startedAt: null,
          activeTurnElapsedMs: null,
          latestTurnWallMs: 135_000,
          completedRuntimeMs: 187_500,
          sessionActiveRuntimeMs: 187_500,
          timedTurnCount: 2,
          totalTurnCount: 3
        }
      }
      h.ui.render(doneState, { immediate: true })
      assert.equal(h.getEl('updatedAt').classList.contains('is-live-timer'), false)
      assert.equal(h.getEl('turnList').children.length, 3)
      assert.equal(h.getEl('mDuration').textContent, '3m08s')
    } finally {
      h.dispose()
    }
  }
})

/* ============================================================================
 * Runtime Accuracy Regressions (6 Real-Format Fixes on Top of e51f116)
 * ========================================================================== */

test('v1.11.0 Runtime Fix #1: pi live first-turn tool flush never double-counts elapsed time in cumulative runtime', async () => {
  await withTempDir((dir) => {
    const now = Date.now()
    const t0 = now - 31_555
    const tFlush = now - 5_000 // 26,555 ms after turn start; still within 120s open-turn window
    const piFile = path.join(dir, 'pi-tool-flush-dedup.jsonl')
    fs.writeFileSync(
      piFile,
      [
        JSON.stringify({ type: 'session', id: 'pi-tool-dedup-1', cwd: '/proj/pi' }),
        JSON.stringify({
          type: 'message',
          timestamp: new Date(t0).toISOString(),
          message: { role: 'user', content: 'Inspect files', timestamp: t0 }
        }),
        JSON.stringify({
          type: 'message',
          timestamp: new Date(tFlush).toISOString(),
          message: {
            role: 'assistant',
            model: 'claude-sonnet-4-5',
            stopReason: 'toolUse',
            timestamp: t0 + 1_000,
            duration: 25_555,
            usage: { input: 3000, cacheRead: 1000, output: 300, totalTokens: 4300 }
          }
        })
      ].join('\n') + '\n',
      'utf8'
    )
    clearPiCache()
    const sess = parsePiFile(piFile, tFlush)!
    assert.ok(sess)
    assert.equal(sess.hasLogRunningSignal, true)
    assert.equal(sess.openTurnStartedAt, t0)
    assert.equal(sess.openTurnIndex, 1)
    assert.equal(sess.latestTurn?.live, true)
    assert.equal(sess.latestTurn?.wallMs, 26_555)

    const tracker = new ActiveRuntimeTracker()
    const live = tracker.resolve(sess, { hostWorking: false, nowMs: now })
    assert.equal(live.active, true)
    assert.equal(live.source, 'log')
    assert.equal(live.turnIndex, 1)
    assert.equal(live.activeTurnElapsedMs, 31_555)
    assert.equal(live.completedRuntimeMs, null, 'first live turn must NOT be counted as prior completed runtime')
    assert.equal(
      live.sessionActiveRuntimeMs,
      31_555,
      'must equal 31,555 ms (NOT 58,110 ms double-counted!)'
    )
  })
})

test('v1.11.0 Runtime Fix #2: Claude keeps open turn alive across tool_use and tool_result until final end_turn', async () => {
  await withTempDir((dir) => {
    const now = Date.now()
    const t0 = now - 15_952
    const tToolUse = t0 + 4_500
    const tToolRes = t0 + 11_000
    const claudeFile = path.join(dir, 'claude-tool-use-open.jsonl')
    const baseLines = [
      JSON.stringify({
        type: 'user',
        sessionId: 'cl-open-1',
        cwd: '/proj/cl',
        timestamp: new Date(t0).toISOString(),
        message: { role: 'user', content: 'Run full diagnostics' }
      }),
      JSON.stringify({
        type: 'assistant',
        sessionId: 'cl-open-1',
        timestamp: new Date(tToolUse).toISOString(),
        message: {
          id: 'msg-tool-1',
          model: 'claude-sonnet-4-5',
          stop_reason: 'tool_use',
          content: [{ type: 'tool_use', id: 'tu-1', name: 'bash', input: { cmd: 'npm test' } }],
          usage: { input_tokens: 2000, cache_read_input_tokens: 4000, output_tokens: 180 }
        }
      })
    ]
    fs.writeFileSync(claudeFile, baseLines.join('\n') + '\n', 'utf8')
    clearClaudeCache()
    const midTool = parseClaudeFile(claudeFile, tToolUse)!
    assert.ok(midTool)
    assert.equal(midTool.hasLogRunningSignal, true, 'Claude turn MUST remain open after tool_use')
    assert.equal(midTool.openTurnStartedAt, t0)
    assert.equal(midTool.openTurnIndex, 1)

    const tracker = new ActiveRuntimeTracker()
    const liveMid = tracker.resolve(midTool, { hostWorking: true, nowMs: now })
    assert.equal(liveMid.active, true)
    assert.equal(liveMid.source, 'log', 'must stay log-anchored on turn 1 instead of resetting to Observed turn 2 at 0s')
    assert.equal(liveMid.turnIndex, 1)
    assert.equal(liveMid.activeTurnElapsedMs, 15_952)
    assert.equal(liveMid.sessionActiveRuntimeMs, 15_952)

    // Tool result arrives: turn 1 stays open and anchored at t0
    fs.appendFileSync(
      claudeFile,
      JSON.stringify({
        type: 'user',
        sessionId: 'cl-open-1',
        timestamp: new Date(tToolRes).toISOString(),
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'all ok' }] }
      }) + '\n',
      'utf8'
    )
    const afterRes = parseClaudeFile(claudeFile, tToolRes)!
    assert.equal(afterRes.hasLogRunningSignal, true)
    assert.equal(afterRes.openTurnStartedAt, t0)
    assert.equal(afterRes.openTurnIndex, 1)

    // Final assistant reply closes the turn cleanly
    const tFinal = now + 2_000
    fs.appendFileSync(
      claudeFile,
      JSON.stringify({
        type: 'assistant',
        sessionId: 'cl-open-1',
        timestamp: new Date(tFinal).toISOString(),
        message: {
          id: 'msg-final-2',
          model: 'claude-sonnet-4-5',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'Diagnostics passed.' }],
          usage: { input_tokens: 2400, cache_read_input_tokens: 4000, output_tokens: 220 }
        }
      }) + '\n',
      'utf8'
    )
    const done = parseClaudeFile(claudeFile, tFinal)!
    assert.equal(done.hasLogRunningSignal, false)
    assert.equal(done.turns[0].wallMs, tFinal - t0)
    assert.equal(done.activeRuntimeMs, tFinal - t0)
  })
})

test('v1.11.0 Runtime Fix #3: DSH ages open turns by latest step activity so >140s multi-step turns stay alive', async () => {
  await withTempDir((dir) => {
    const now = Date.now()
    const t0 = now - 143_592 // > 120s since turn/start!
    const tStep2 = now - 6_000 // fresh step activity 6s ago
    const dshFile = path.join(dir, 'dsh-long-open.jsonl')
    fs.writeFileSync(
      dshFile,
      [
        JSON.stringify({ type: 'session', id: 'dsh-long-1', cwd: '/proj/dsh', time: new Date(t0 - 1000).toISOString() }),
        JSON.stringify({ type: 'turn/start', time: new Date(t0).toISOString(), data: { turn: 1 } }),
        JSON.stringify({ type: 'step/start', time: new Date(t0 + 2_000).toISOString(), data: { turn: 1, step: 1 } }),
        JSON.stringify({
          type: 'assistant/message',
          time: new Date(t0 + 15_000).toISOString(),
          data: {
            turn: 1,
            step: 1,
            message: { source: { provider: 'deepseek', model: 'deepseek-reasoner' } },
            usage: { inputTokens: 1500, cacheReadTokens: 1000, outputTokens: 200, totalTokens: 2700 }
          }
        }),
        JSON.stringify({ type: 'step/start', time: new Date(tStep2).toISOString(), data: { turn: 1, step: 2 } })
      ].join('\n') + '\n',
      'utf8'
    )
    clearDshCache()

    // Fresh parse AND cache hit must both keep turn 1 open at 143,592 ms!
    for (const pass of ['fresh', 'cached'] as const) {
      const sess = parseDshFile(dshFile, tStep2)!
      assert.ok(sess, `${pass} parse must succeed`)
      assert.equal(sess.hasLogRunningSignal, true, `${pass}: active DSH turn at 143.6s with fresh step must stay open`)
      assert.equal(sess.openTurnStartedAt, t0)
      assert.equal(sess.openTurnIndex, 1)

      const tracker = new ActiveRuntimeTracker()
      const live = tracker.resolve(sess, { hostWorking: true, nowMs: now })
      assert.equal(live.active, true)
      assert.equal(live.source, 'log')
      assert.equal(live.turnIndex, 1, `${pass}: must NOT reset to turn 2 at 0s`)
      assert.equal(live.activeTurnElapsedMs, 143_592)
      assert.equal(live.sessionActiveRuntimeMs, 143_592)
    }
  })
})

test('v1.11.0 Runtime Fix #4: worker honors host-confirmed working for Observed live timer at 60s, 121s, and 300s idle (without faking when idle)', async () => {
  await withTempDir(async (dir) => {
    const piDir = path.join(dir, 'pi-sessions')
    fs.mkdirSync(piDir, { recursive: true })
    const sessId = 'pinned-idle-resume-1'
    const piFile = path.join(piDir, `${sessId}.jsonl`)

    for (const idleSec of [60, 121, 300]) {
      const now = Date.now()
      const lastTurnEnd = now - idleSec * 1000
      fs.writeFileSync(
        piFile,
        [
          JSON.stringify({ type: 'session', id: sessId, cwd: '/proj/pinned' }),
          JSON.stringify({
            type: 'message',
            timestamp: new Date(lastTurnEnd - 5_000).toISOString(),
            message: { role: 'user', content: 'Previous turn', timestamp: lastTurnEnd - 5_000 }
          }),
          JSON.stringify({
            type: 'message',
            timestamp: new Date(lastTurnEnd).toISOString(),
            message: {
              role: 'assistant',
              model: 'claude-sonnet-4-5',
              stopReason: 'stop',
              timestamp: lastTurnEnd - 4_000,
              duration: 4_000,
              usage: { input: 1000, cacheRead: 2000, output: 150, totalTokens: 3150 }
            }
          })
        ].join('\n') + '\n',
        'utf8'
      )
      fs.utimesSync(piFile, lastTurnEnd / 1000, lastTurnEnd / 1000)
      clearPiCache()

      let hostAgentState: 'working' | 'waiting' = 'working'
      const rpcHandlers = new Map<string, (input: any) => Promise<any>>()
      const mockOrca: any = {
        api: { major: 1, minor: 10 },
        settings: {
          get: async () => ({
            language: 'en',
            piSessionsPath: piDir,
            enableAntigravity: false,
            enableClaude: false,
            enableCodex: false,
            enableOpenCode: false,
            enableGemini: false,
            enablePi: true,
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
          }),
          set: async () => undefined,
          onDidChange: () => ({ dispose() {} })
        },
        panels: {
          handle: (name: string, fn: (input: any) => Promise<any>) => {
            rpcHandlers.set(name, fn)
            return { dispose() {} }
          },
          post: () => undefined
        },
        commands: { register: () => ({ dispose() {} }) },
        events: { on: () => ({ dispose() {} }) },
        host: {
          has: (m: string) =>
            m === 'workspace.readContext' || m === 'agents.list' || m === 'statusBar.update',
          call: async (method: string) => {
            if (method === 'workspace.readContext') {
              return { workspaceId: 'ws-pin', displayName: 'pinned' }
            }
            if (method === 'agents.list') {
              return {
                agents: [
                  { sessionId: sessId, workspaceId: 'ws-pin', agent: 'pi', state: hostAgentState }
                ]
              }
            }
            return { ok: true }
          }
        },
        log: () => undefined
      }

      activate(mockOrca)
      try {
        const pinSession = rpcHandlers.get('pinSession')!
        const refresh = rpcHandlers.get('refresh')!
        await refresh(undefined)
        await pinSession({ key: `pi:${sessId}` })
        const stWorking = (await refresh(undefined)) as MetricsStatePayload
        assert.equal(stWorking.active?.key, `pi:${sessId}`)
        assert.equal(
          stWorking.liveRuntime?.active,
          true,
          `host-confirmed working MUST track Observed timer after ${idleSec}s idle`
        )
        assert.equal(stWorking.liveRuntime?.source, 'observed')
        assert.equal(stWorking.liveRuntime?.turnIndex, 2)

        // When host transitions back to waiting, stopwatch MUST stop immediately
        hostAgentState = 'waiting'
        const stWaiting = (await refresh(undefined)) as MetricsStatePayload
        assert.equal(stWaiting.liveRuntime?.active, false, `must stop immediately when host is waiting (${idleSec}s)`)
      } finally {
        deactivate()
      }
    }
  })
})

test('v1.11.0 Runtime Fix #5: explicit Codex task_started -> task_complete intervals count toward activeRuntimeMs even without token_count usage', async () => {
  await withTempDir((dir) => {
    const t0 = Date.UTC(2026, 11, 17, 13, 0, 0)
    const codexFile = path.join(dir, 'codex-zero-usage-bounds.jsonl')
    fs.writeFileSync(
      codexFile,
      [
        JSON.stringify({ type: 'session_meta', timestamp: new Date(t0).toISOString(), payload: { id: 'cdx-bounds-1', cwd: '/proj/cdx' } }),
        // Turn 1: has token_count usage, wall = 10,000 ms
        JSON.stringify({ type: 'event_msg', timestamp: new Date(t0 + 1_000).toISOString(), payload: { type: 'task_started' } }),
        JSON.stringify({ type: 'event_msg', timestamp: new Date(t0 + 1_050).toISOString(), payload: { type: 'user_message', message: 'Turn 1' } }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: new Date(t0 + 6_000).toISOString(),
          payload: {
            type: 'token_count',
            info: {
              last_token_usage: { input_tokens: 2000, cached_input_tokens: 1000, output_tokens: 200, reasoning_output_tokens: 0 },
              total_token_usage: { input_tokens: 2000, cached_input_tokens: 1000, output_tokens: 200, reasoning_output_tokens: 0 }
            }
          }
        }),
        JSON.stringify({ type: 'event_msg', timestamp: new Date(t0 + 11_000).toISOString(), payload: { type: 'task_complete' } }),
        // Turn 2: explicit task_started -> task_complete WITHOUT any token_count event! wall = 25,000 ms
        JSON.stringify({ type: 'event_msg', timestamp: new Date(t0 + 60_000).toISOString(), payload: { type: 'task_started' } }),
        JSON.stringify({ type: 'event_msg', timestamp: new Date(t0 + 85_000).toISOString(), payload: { type: 'task_complete' } }),
        // Turn 3: has token_count usage, wall = 15,000 ms
        JSON.stringify({ type: 'event_msg', timestamp: new Date(t0 + 120_000).toISOString(), payload: { type: 'task_started' } }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: new Date(t0 + 130_000).toISOString(),
          payload: {
            type: 'token_count',
            info: {
              last_token_usage: { input_tokens: 2500, cached_input_tokens: 1200, output_tokens: 300, reasoning_output_tokens: 0 },
              total_token_usage: { input_tokens: 4500, cached_input_tokens: 2200, output_tokens: 500, reasoning_output_tokens: 0 }
            }
          }
        }),
        JSON.stringify({ type: 'event_msg', timestamp: new Date(t0 + 135_000).toISOString(), payload: { type: 'task_complete' } })
      ].join('\n') + '\n',
      'utf8'
    )
    clearCodexCache()
    const sess = parseCodexFile(codexFile, t0 + 135_000)!
    assert.ok(sess)
    assert.equal(sess.turnCount, 3)
    // Active runtime MUST include Turn 1 (10s) + Turn 2 (25s, zero-usage) + Turn 3 (15s) = 50,000 ms!
    assert.equal(sess.activeRuntimeMs, 50_000)
    assert.equal(sess.timedTurnCount, 3)
    assert.equal(sess.runtimeTurnCount, 3)
    // Token totals & tok/s math remain strictly unchanged (only turns with real usage!)
    assert.equal(sess.totals.output, 500)
    assert.equal(sess.turns.length, 2)
  })
})

test('v1.11.0 Runtime Fix #6: pi retains terminal aborted timestamp before usage gate so 440,281 ms turn is not truncated to 9,122 ms', async () => {
  await withTempDir((dir) => {
    const t0 = Date.UTC(2026, 11, 17, 14, 0, 0)
    const piFile = path.join(dir, 'pi-aborted-terminal.jsonl')
    fs.writeFileSync(
      piFile,
      [
        JSON.stringify({ type: 'session', id: 'pi-abort-1', cwd: '/proj/pi' }),
        JSON.stringify({
          type: 'message',
          timestamp: new Date(t0).toISOString(),
          message: { role: 'user', content: 'Long refactor', timestamp: t0 }
        }),
        JSON.stringify({
          type: 'message',
          timestamp: new Date(t0 + 9_122).toISOString(),
          message: {
            role: 'assistant',
            model: 'claude-sonnet-4-5',
            stopReason: 'toolUse',
            timestamp: t0 + 1_122,
            duration: 8_000,
            usage: { input: 2000, cacheRead: 1000, output: 200, totalTokens: 3200 }
          }
        }),
        // Terminal aborted entry 440,281 ms after turn start with ZERO token usage!
        JSON.stringify({
          type: 'message',
          timestamp: new Date(t0 + 440_281).toISOString(),
          message: {
            role: 'assistant',
            model: 'claude-sonnet-4-5',
            stopReason: 'aborted',
            timestamp: t0 + 10_000,
            usage: { input: 0, cacheRead: 0, output: 0, totalTokens: 0 }
          }
        })
      ].join('\n') + '\n',
      'utf8'
    )
    clearPiCache()
    const sess = parsePiFile(piFile, t0 + 440_281)!
    assert.ok(sess)
    assert.equal(sess.turns.length, 1)
    assert.equal(sess.turns[0].wallMs, 440_281, 'aborted terminal timestamp before usage gate must yield 440,281 ms')
    assert.equal(sess.activeRuntimeMs, 440_281)
    assert.equal(sess.hasLogRunningSignal, false)
    // Pure token & generation speed math MUST remain completely untouched (200 output / 8s = 25 tok/s)!
    assert.equal(sess.totals.output, 200)
    assert.equal(sess.turns[0].durMs, 8_000)
    assert.equal(Math.round(sess.turns[0].tps!), 25)
  })
})

/* ============================================================================
 * Ancestor-Path Workspace Isolation & Completed Duration Rounding Consistency
 * ========================================================================== */

test('v1.11.0 Workspace Isolation: ancestor session ($HOME C:/Users/ASUS) NEVER hijacks brand-new child workspace wahoo while child/exact/pin/no-workspace still match', () => {
  const now = Date.now()
  const makeAgySess = (id: string, cwd: string, title: string, ageMs = 3_600_000): SessionMetrics => ({
    key: `antigravity:${id}`,
    source: 'antigravity',
    sessionId: id,
    title,
    cwd,
    model: 'gemini-4-neon-high',
    updatedAt: now - ageMs,
    running: false,
    turnCount: 1,
    totals: { input: 4400, cached: 18000, cacheWrite: 0, output: 2000, reasoning: 0, totalTokens: 24400, cachePct: 80 },
    latestTurn: {
      turnIndex: 1,
      startedAt: now - ageMs - 7900,
      endedAt: now - ageMs,
      model: 'gemini-4-neon-high',
      input: 4400,
      cached: 18000,
      cacheWrite: 0,
      output: 2000,
      reasoning: 0,
      ttftMs: 3300,
      genMs: 4600,
      durMs: 7900,
      wallMs: 7900,
      tps: 248.3,
      live: false
    },
    latestContext: { input: 4400, cached: 18000, cacheWrite: 0, output: 2000, reasoning: 0, totalTokens: 24400, cachePct: 80 },
    avgTps: 248.3,
    avgTtftMs: 3300,
    activeRuntimeMs: 7900,
    priorActiveRuntimeMs: null,
    timedTurnCount: 1,
    runtimeTurnCount: 1,
    turns: []
  })

  const homeSess = makeAgySess('home-nihao', 'C:/Users/ASUS', '你好')
  const wahooChildSess = makeAgySess('wahoo-src', 'C:/Users/ASUS/orca/workspaces/测试111/wahoo/src', 'Build feature', 60_000)
  const botExactSess = makeAgySess('bot-exact', 'C:/Users/ASUS/.orca/bots/bot', 'Bot task', 120_000)
  const wahooPath = 'C:/Users/ASUS/orca/workspaces/测试111/wahoo'

  // 1. Focused brand-new workspace wahoo + empty Antigravity chat MUST NOT match unrelated $HOME session
  assert.equal(
    isSessionInFocusedWorkspace(homeSess, {
      focusedPath: wahooPath,
      workspaceSessionPrefixes: new Set()
    }),
    false,
    'ancestor C:/Users/ASUS must NEVER match child workspace C:/Users/ASUS/orca/workspaces/测试111/wahoo'
  )

  const emptyChatWithHint = pickActiveSession([homeSess, botExactSess], {
    pinnedKey: null,
    focusedPath: wahooPath,
    hasFocusedWorkspace: true,
    workspaceSessionPrefixes: new Set(),
    focusedHint: { surface: 'chat', agent: 'antigravity' }
  })
  assert.equal(emptyChatWithHint.session, null)
  assert.equal(emptyChatWithHint.followMode, 'empty-chat')

  const emptyWsNoHint = pickActiveSession([homeSess, botExactSess], {
    pinnedKey: null,
    focusedPath: wahooPath,
    hasFocusedWorkspace: true,
    workspaceSessionPrefixes: new Set()
  })
  assert.equal(emptyWsNoHint.session, null)
  assert.equal(emptyWsNoHint.followMode, 'empty-chat')

  const ordered = orderSessionsForDisplay([homeSess], {
    focusedPath: wahooPath,
    workspaceSessionPrefixes: new Set()
  })
  assert.equal(ordered[0].inFocusedWorkspace, false)

  // 2. Child subdirectory inside focused workspace (wahoo/src) STILL matches wahoo
  assert.equal(
    isSessionInFocusedWorkspace(wahooChildSess, {
      focusedPath: wahooPath,
      workspaceSessionPrefixes: new Set()
    }),
    true
  )
  const childPicked = pickActiveSession([homeSess, wahooChildSess], {
    pinnedKey: null,
    focusedPath: wahooPath,
    hasFocusedWorkspace: true,
    workspaceSessionPrefixes: new Set()
  })
  assert.equal(childPicked.session?.key, wahooChildSess.key)

  // 3. Exact bot workspace match STILL works
  const botPicked = pickActiveSession([homeSess, botExactSess], {
    pinnedKey: null,
    focusedPath: 'C:/Users/ASUS/.orca/bots/bot',
    hasFocusedWorkspace: true,
    workspaceSessionPrefixes: new Set()
  })
  assert.equal(botPicked.session?.key, botExactSess.key)

  // 4. Manual session pin STILL selects the $HOME session when explicitly requested
  const pinnedPicked = pickActiveSession([homeSess], {
    pinnedKey: homeSess.key,
    focusedPath: wahooPath,
    hasFocusedWorkspace: true,
    workspaceSessionPrefixes: new Set()
  })
  assert.equal(pinnedPicked.session?.key, homeSess.key)
  assert.equal(pinnedPicked.followMode, 'pinned')

  // 5. When NO workspace is focused at all, global fallback still works
  const noWsFallback = pickActiveSession([homeSess], {
    pinnedKey: null,
    hasFocusedWorkspace: false,
    workspaceSessionPrefixes: new Set()
  })
  assert.equal(noWsFallback.session?.key, homeSess.key)
  assert.equal(noWsFallback.followMode, 'global-fallback')
})

test('v1.11.0 Duration Rounding: 1-turn completed 7900ms renders consistently as 7.9s across turn row, Active/累计, hero bar, status bar & tooltip while live ticking stays whole seconds', () => {
  // Completed sub-minute durations preserve 0.1s precision (stripping trailing .0)
  assert.equal(fmtRuntimeStatusBar(7900, false), '7.9s')
  assert.equal(fmtRuntimeStatusBar(42000, false), '42s')
  assert.equal(fmtRuntimeStatusBar(59960, false), '1m00s')
  // Live ticking stays smooth whole seconds
  assert.equal(fmtRuntimeStatusBar(7900, true), '7s')

  const now = Date.now()
  const sess: SessionMetrics = {
    key: 'antigravity:dur-7900',
    source: 'antigravity',
    sessionId: 'dur-7900',
    title: 'Single turn 7.9s',
    cwd: '/proj/app',
    model: 'gemini-4-neon-high',
    updatedAt: now - 120_000,
    running: false,
    turnCount: 1,
    totals: { input: 4400, cached: 18000, cacheWrite: 0, output: 2000, reasoning: 0, totalTokens: 24400, cachePct: 80 },
    latestTurn: {
      turnIndex: 1,
      startedAt: now - 127_900,
      endedAt: now - 120_000,
      model: 'gemini-4-neon-high',
      input: 4400,
      cached: 18000,
      cacheWrite: 0,
      output: 2000,
      reasoning: 0,
      ttftMs: 3300,
      genMs: 4600,
      durMs: 7900,
      wallMs: 7900,
      tps: 248.3,
      live: false
    },
    latestContext: { input: 4400, cached: 18000, cacheWrite: 0, output: 2000, reasoning: 0, totalTokens: 24400, cachePct: 80 },
    avgTps: 248.3,
    avgTtftMs: 3300,
    activeRuntimeMs: 7900,
    priorActiveRuntimeMs: null,
    timedTurnCount: 1,
    runtimeTurnCount: 1,
    turns: [
      {
        turnIndex: 1,
        startedAt: now - 127_900,
        endedAt: now - 120_000,
        model: 'gemini-4-neon-high',
        input: 4400,
        cached: 18000,
        cacheWrite: 0,
        output: 2000,
        reasoning: 0,
        ttftMs: 3300,
        genMs: 4600,
        durMs: 7900,
        wallMs: 7900,
        tps: 248.3,
        live: false
      }
    ]
  }

  const completedRuntime: LiveRuntimeInfo = {
    active: false,
    sessionKey: sess.key,
    activeTurnElapsedMs: null,
    latestTurnWallMs: 7900,
    completedRuntimeMs: 7900,
    sessionActiveRuntimeMs: 7900,
    timedTurnCount: 1,
    totalTurnCount: 1
  }

  // Status bar & tooltip both report 7.9s (never floored to 7s!)
  for (const lang of ['en', 'zh'] as const) {
    const sb = formatStatusBarText(sess, 'session', false, lang, null, 'full', undefined, null, completedRuntime)
    assert.ok(sb.includes('7.9s'), `${lang} status bar expected 7.9s, got: ${sb}`)
    const tip = buildStatusBarTooltip(sess, 'session', 'workspace-recent', 'sidebar', undefined, lang, null, false, null, completedRuntime)
    assert.ok(tip.includes('7.9s'), `${lang} tooltip expected 7.9s, got: ${tip}`)

    const h = createPanelHarness({ lang })
    try {
      h.ui.render(
        {
          updatedAt: now,
          config: {
            clickOpenMode: 'sidebar',
            defaultPanelTab: 'live',
            popoverAutoClose: true,
            tokenScope: 'session',
            statusBarPreset: 'full',
            statusBarSections: [...ALL_STATUS_BAR_SECTIONS],
            panelTheme: 'dark',
            language: lang,
            showAgentPrefix: false,
            pollIntervalSec: 3,
            enableCacheExpiryWarning: true,
            cacheTtlMinutes: 5,
            compactRecommendK: 120,
            opencodeDbPath: '',
            piSessionsPath: '',
            hermesStatePath: '',
            customModelRates: '',
            enabledSources: {}
          },
          resolvedLanguage: lang,
          selectedKey: sess.key,
          pinnedKey: null,
          followMode: 'workspace-recent',
          active: sess,
          liveRuntime: completedRuntime,
          sessions: [sess],
          statusBarText: sb,
          statusBarTone: 'neutral'
        },
        { immediate: true }
      )

      const turnWall = h.getEl('turnList').children[0]._refs.wallSpan.textContent
      const sessSub = h.getEl('sessionRuntime').textContent
      const heroDur = h.getEl('mDuration').textContent
      assert.equal(turnWall, '7.9s')
      assert.ok(sessSub.includes('7.9s'), `${lang} subtitle expected 7.9s, got: ${sessSub}`)
      assert.equal(heroDur, '7.9s')
    } finally {
      h.dispose()
    }
  }
})

/* ============================================================================
 * Worker Generation stateSeq Reset & Live Timer Jump Elimination (on b2f857f)
 * ========================================================================== */

test('v1.11.0 Worker Restart: workerGeneration change resets panel lastStateSeq so gen2 seq 1 replaces stale gen1 seq 500 immediately while preserving same-gen ordering', async () => {
  const now = Date.now()
  const staleHomeSess: SessionMetrics = {
    key: 'antigravity:stale-home-24k',
    source: 'antigravity',
    sessionId: 'stale-home-24k',
    title: '你好',
    cwd: 'C:/Users/ASUS',
    model: 'gemini-4-neon-high',
    updatedAt: now - 3_600_000,
    running: false,
    turnCount: 1,
    totals: { input: 4400, cached: 18000, cacheWrite: 0, output: 2000, reasoning: 0, totalTokens: 24400, cachePct: 80 },
    latestTurn: {
      turnIndex: 1,
      startedAt: now - 3_607_900,
      endedAt: now - 3_600_000,
      model: 'gemini-4-neon-high',
      input: 4400,
      cached: 18000,
      cacheWrite: 0,
      output: 2000,
      reasoning: 0,
      ttftMs: 3300,
      genMs: 4600,
      durMs: 7900,
      wallMs: 7900,
      tps: 248.3,
      live: false
    },
    latestContext: { input: 4400, cached: 18000, cacheWrite: 0, output: 2000, reasoning: 0, totalTokens: 24400, cachePct: 80 },
    avgTps: 248.3,
    avgTtftMs: 3300,
    activeRuntimeMs: 7900,
    priorActiveRuntimeMs: null,
    timedTurnCount: 1,
    runtimeTurnCount: 1,
    turns: []
  }

  const baseConfig = {
    clickOpenMode: 'sidebar' as const,
    defaultPanelTab: 'live' as const,
    popoverAutoClose: true,
    tokenScope: 'session' as const,
    statusBarPreset: 'full' as const,
    statusBarSections: [...ALL_STATUS_BAR_SECTIONS],
    panelTheme: 'dark' as const,
    language: 'zh' as const,
    showAgentPrefix: false,
    pollIntervalSec: 3,
    enableCacheExpiryWarning: true,
    cacheTtlMinutes: 5,
    compactRecommendK: 120,
    opencodeDbPath: '',
    piSessionsPath: '',
    hermesStatePath: '',
    customModelRates: '',
    enabledSources: {}
  }

  const h = createPanelHarness({ lang: 'zh' })
  try {
    // 1. Prior worker (gen-1) reached stateSeq 500 showing old 24.4k session
    h.ui.render(
      {
        updatedAt: now - 5_000,
        workerGeneration: 'gen-1',
        stateSeq: 500,
        focusedWorkspace: { id: 'ws-old', name: 'old', path: 'C:/Users/ASUS' },
        config: baseConfig,
        resolvedLanguage: 'zh',
        selectedKey: staleHomeSess.key,
        pinnedKey: null,
        followMode: 'workspace-recent',
        active: staleHomeSess,
        cacheHealth: computeCacheHealth(staleHomeSess, { nowMs: now, cacheTtlMinutes: 5, compactRecommendK: 120 }),
        sessions: [staleHomeSess],
        statusBarText: '24.4k',
        statusBarTone: 'neutral'
      },
      { immediate: true }
    )
    assert.equal(h.getEl('sessionTitle').textContent, '你好')

    // 2. Out-of-order older seq within SAME generation (gen-1 seq 499) MUST still be ignored
    h.ui.render(
      {
        updatedAt: now - 6_000,
        workerGeneration: 'gen-1',
        stateSeq: 499,
        focusedWorkspace: { id: 'ws-wahoo', name: 'wahoo', path: 'C:/Users/ASUS/orca/workspaces/测试111/wahoo' },
        config: baseConfig,
        resolvedLanguage: 'zh',
        selectedKey: null,
        pinnedKey: null,
        followMode: 'empty-chat',
        active: null,
        cacheHealth: computeCacheHealth(null, { nowMs: now, cacheTtlMinutes: 5, compactRecommendK: 120 }),
        sessions: [staleHomeSess],
        statusBarText: '0 tokens',
        statusBarTone: 'neutral'
      },
      { immediate: true }
    )
    assert.equal(h.getEl('sessionTitle').textContent, '你好', 'older stateSeq in same generation must still be dropped')

    // 3. Worker restarts (gen-2) and emits stateSeq 1 with empty wahoo workspace -> MUST accept immediately!
    h.ui.render(
      {
        updatedAt: now,
        workerGeneration: 'gen-2',
        stateSeq: 1,
        focusedWorkspace: { id: 'ws-wahoo', name: 'wahoo', path: 'C:/Users/ASUS/orca/workspaces/测试111/wahoo' },
        config: baseConfig,
        resolvedLanguage: 'zh',
        selectedKey: null,
        pinnedKey: null,
        followMode: 'empty-chat',
        active: null,
        cacheHealth: computeCacheHealth(null, { nowMs: now, cacheTtlMinutes: 5, compactRecommendK: 120 }),
        sessions: [staleHomeSess],
        statusBarText: '0 tokens',
        statusBarTone: 'neutral'
      },
      { immediate: true }
    )
    assert.notEqual(h.getEl('sessionTitle').textContent, '你好', 'gen-2 seq 1 must replace frozen gen-1 seq 500 state')

    // 4. Within gen-2, advance to seq 5 then send stale seq 2 -> stale seq 2 MUST be dropped
    h.ui.render(
      {
        updatedAt: now + 1000,
        workerGeneration: 'gen-2',
        stateSeq: 5,
        focusedWorkspace: { id: 'ws-wahoo', name: 'wahoo', path: 'C:/Users/ASUS/orca/workspaces/测试111/wahoo' },
        config: baseConfig,
        resolvedLanguage: 'zh',
        selectedKey: null,
        pinnedKey: null,
        followMode: 'empty-chat',
        active: null,
        cacheHealth: computeCacheHealth(null, { nowMs: now + 1000, cacheTtlMinutes: 5, compactRecommendK: 120 }),
        sessions: [staleHomeSess],
        statusBarText: '0 tokens',
        statusBarTone: 'neutral'
      },
      { immediate: true }
    )
    h.ui.render(
      {
        updatedAt: now + 500,
        workerGeneration: 'gen-2',
        stateSeq: 2,
        focusedWorkspace: { id: 'ws-old', name: 'old', path: 'C:/Users/ASUS' },
        config: baseConfig,
        resolvedLanguage: 'zh',
        selectedKey: staleHomeSess.key,
        pinnedKey: null,
        followMode: 'workspace-recent',
        active: staleHomeSess,
        cacheHealth: computeCacheHealth(staleHomeSess, { nowMs: now + 500, cacheTtlMinutes: 5, compactRecommendK: 120 }),
        sessions: [staleHomeSess],
        statusBarText: '24.4k',
        statusBarTone: 'neutral'
      },
      { immediate: true }
    )
    assert.notEqual(h.getEl('sessionTitle').textContent, '你好', 'stale gen-2 seq 2 must be dropped after gen-2 seq 5')
  } finally {
    h.dispose()
  }
})

test('v1.11.0 Live Timer Continuity: Antigravity multi-step tool-gap replay (wahoo 31156a54) stays monotonically on Turn 1 with zero 0s resets and settles to exact logged wallMs', async () => {
  await withTempDir((dir) => {
    const encodeVarint = (n: number): number[] => {
      const out: number[] = []
      let v = BigInt(n)
      do {
        let b = Number(v & 0x7fn)
        v >>= 7n
        if (v > 0n) b |= 0x80
        out.push(b)
      } while (v > 0n)
      return out
    }
    const encodeTsMsg = (ms: number): Buffer => {
      const sec = Math.floor(ms / 1000)
      const nanos = Math.round((ms - sec * 1000) * 1e6)
      return Buffer.from([
        (1 << 3) | 0,
        ...encodeVarint(sec),
        ...(nanos > 0 ? [(2 << 3) | 0, ...encodeVarint(nanos)] : [])
      ])
    }
    const encodeStepMeta = (f: { startMs?: number; firstMs?: number; endMs?: number }): Buffer => {
      const chunks: Buffer[] = []
      const add = (num: number, ms?: number) => {
        if (!ms) return
        const sub = encodeTsMsg(ms)
        chunks.push(Buffer.from([(num << 3) | 2, ...encodeVarint(sub.length)]), sub)
      }
      add(1, f.startMs)
      add(6, f.firstMs)
      add(7, f.endMs)
      return Buffer.concat(chunks)
    }

    const convId = '31156a54-wahoo-replay'
    const logsDir = path.join(dir, 'brain', convId, '.system_generated', 'logs')
    const convDir = path.join(dir, 'conversations')
    fs.mkdirSync(logsDir, { recursive: true })
    fs.mkdirSync(convDir, { recursive: true })
    const transcriptPath = path.join(logsDir, 'transcript_full.jsonl')
    const dbPath = path.join(convDir, `${convId}.db`)

    const t0 = Date.now() - 35_000
    const writeState = (
      rows: Array<Record<string, unknown>>,
      dbSteps: Array<{ idx: number; startMs?: number; firstMs?: number; endMs?: number }>,
      mtimeMs: number
    ) => {
      fs.writeFileSync(transcriptPath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
      const db = new DatabaseSync(dbPath)
      db.exec(`
        CREATE TABLE IF NOT EXISTS trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
        CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, metadata BLOB);
        DELETE FROM steps;
      `)
      const ins = db.prepare('INSERT INTO steps VALUES (?, ?)')
      for (const s of dbSteps) ins.run(s.idx, encodeStepMeta(s))
      db.close()
      clearAntigravityCache()
      return parseAntigravityFile(transcriptPath, mtimeMs)!
    }

    const tracker = new ActiveRuntimeTracker()
    const userRow = { step_index: 0, type: 'USER_INPUT', created_at: new Date(t0).toISOString(), text: 'Audit wahoo timer' }
    const p1Row = { step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 4000, cache_read_tokens: 1000, output_tokens: 200, created_at: new Date(t0 + 1000).toISOString() }
    const tool1Row = { step_index: 2, type: 'RUN_COMMAND', created_at: new Date(t0 + 7500).toISOString() }
    const p2Row = { step_index: 3, type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 5000, cache_read_tokens: 2000, output_tokens: 250, created_at: new Date(t0 + 16_000).toISOString() }
    const p3Row = { step_index: 4, type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 6000, cache_read_tokens: 3000, output_tokens: 300, created_at: new Date(t0 + 25_000).toISOString() }

    // t=5s: Step 1 unfinished
    const s5 = writeState([userRow, p1Row], [{ idx: 1, startMs: t0 + 1000 }], t0 + 5000)
    const r5 = tracker.resolve(s5, { hostWorking: true, nowMs: t0 + 5000 })
    assert.equal(r5.turnIndex, 1)
    assert.equal(r5.activeTurnElapsedMs, 5000)

    // t=7s: Step 1 just finished (NO tool row written yet — pure gap while hostWorking=true!)
    const s7 = writeState([userRow, p1Row], [{ idx: 1, startMs: t0 + 1000, endMs: t0 + 7000 }], t0 + 7000)
    const r7 = tracker.resolve(s7, { hostWorking: true, nowMs: t0 + 7000 })
    assert.equal(r7.turnIndex, 1, 'must NOT jump to turn 2 when Step 1 completes during tool gap')
    assert.equal(r7.activeTurnElapsedMs, 7000)

    // t=8s: Tool row written, no unfinished DB step
    const s8 = writeState([userRow, p1Row, tool1Row], [{ idx: 1, startMs: t0 + 1000, endMs: t0 + 7000 }], t0 + 8000)
    assert.equal(s8.hasLogRunningSignal, true, 'trailing tool step in active turn keeps log open signal')
    const r8 = tracker.resolve(s8, { hostWorking: true, nowMs: t0 + 8000 })
    assert.equal(r8.turnIndex, 1)
    assert.equal(r8.activeTurnElapsedMs, 8000)

    // t=16s: Step 2 unfinished
    const s16 = writeState(
      [userRow, p1Row, tool1Row, p2Row],
      [{ idx: 1, startMs: t0 + 1000, endMs: t0 + 7000 }, { idx: 3, startMs: t0 + 16_000 }],
      t0 + 16_000
    )
    const r16 = tracker.resolve(s16, { hostWorking: true, nowMs: t0 + 16_000 })
    assert.equal(r16.turnIndex, 1)
    assert.equal(r16.activeTurnElapsedMs, 16_000)

    // t=20s: Step 2 finished, another pure gap before Step 3 starts
    const s20 = writeState(
      [userRow, p1Row, tool1Row, p2Row],
      [{ idx: 1, startMs: t0 + 1000, endMs: t0 + 7000 }, { idx: 3, startMs: t0 + 16_000, endMs: t0 + 19_000 }],
      t0 + 20_000
    )
    const r20 = tracker.resolve(s20, { hostWorking: true, nowMs: t0 + 20_000 })
    assert.equal(r20.turnIndex, 1, 'must NOT reset to 0s at second tool gap')
    assert.equal(r20.activeTurnElapsedMs, 20_000)

    // t=31s: Step 3 finishes and host reports done -> settles to exact logged wallMs (31,000 ms)
    const s31 = writeState(
      [userRow, p1Row, tool1Row, p2Row, p3Row],
      [
        { idx: 1, startMs: t0 + 1000, endMs: t0 + 7000 },
        { idx: 3, startMs: t0 + 16_000, endMs: t0 + 19_000 },
        { idx: 4, startMs: t0 + 25_000, endMs: t0 + 31_000 }
      ],
      t0 + 31_000
    )
    const rDone = tracker.resolve(s31, { hostWorking: false, hostDone: true, nowMs: t0 + 31_000 })
    assert.equal(rDone.active, false)
    assert.equal(rDone.latestTurnWallMs, 31_000)
    assert.equal(rDone.sessionActiveRuntimeMs, 31_000)
  })
})

test('v1.11.0 Live Timer Smoothness: Observed timer at 15s ignores violent -10s / +12s mid-turn log offsets and settles to exact logged wallMs on completion', () => {
  const t0 = Date.UTC(2026, 11, 17, 15, 0, 0)
  const makeBase = (overrides: Partial<SessionMetrics> = {}): SessionMetrics => ({
    key: 'codex:offset-smooth',
    source: 'codex',
    sessionId: 'offset-smooth',
    title: 'Offset test',
    cwd: '/proj/app',
    model: 'gpt-5.4',
    updatedAt: t0 - 60_000,
    running: false,
    turnCount: 1,
    totals: { input: 1000, cached: 0, cacheWrite: 0, output: 100, reasoning: 0, totalTokens: 1100, cachePct: 0 },
    latestTurn: {
      turnIndex: 1,
      startedAt: t0 - 70_000,
      endedAt: t0 - 60_000,
      model: 'gpt-5.4',
      input: 1000,
      cached: 0,
      cacheWrite: 0,
      output: 100,
      reasoning: 0,
      ttftMs: 200,
      genMs: 1000,
      durMs: 1200,
      wallMs: 10_000,
      tps: 100,
      live: false
    },
    latestContext: { input: 1000, cached: 0, cacheWrite: 0, output: 100, reasoning: 0, totalTokens: 1100, cachePct: 0 },
    avgTps: 100,
    avgTtftMs: 200,
    activeRuntimeMs: 10_000,
    priorActiveRuntimeMs: null,
    timedTurnCount: 1,
    runtimeTurnCount: 1,
    turns: [],
    ...overrides
  })

  // Case A: Observed at 15s, then log arrives claiming start was 10s earlier (would jump 15s -> 26s)
  {
    const tracker = new ActiveRuntimeTracker()
    const idle = makeBase()
    tracker.resolve(idle, { hostWorking: true, nowMs: t0 })
    const at15 = tracker.resolve(idle, { hostWorking: true, nowMs: t0 + 15_000 })
    assert.equal(at15.activeTurnElapsedMs, 15_000)
    assert.equal(at15.source, 'observed')

    const logEarlier = makeBase({
      turnCount: 2,
      hasLogRunningSignal: true,
      openTurnIndex: 2,
      openTurnStartedAt: t0 - 10_000
    })
    const at16 = tracker.resolve(logEarlier, { hostWorking: true, nowMs: t0 + 16_000 })
    assert.equal(at16.source, 'log', 'evidence source upgrades to log cleanly')
    assert.equal(at16.activeTurnElapsedMs, 16_000, 'must NOT violently jump from 15s to 26s!')

    // Completion settles to exact logged wallMs (e.g. 32,000 ms)
    const completed = makeBase({
      turnCount: 2,
      activeRuntimeMs: 42_000,
      priorActiveRuntimeMs: 10_000,
      timedTurnCount: 2,
      runtimeTurnCount: 2,
      latestTurn: { ...idle.latestTurn!, turnIndex: 2, startedAt: t0 - 10_000, endedAt: t0 + 22_000, wallMs: 32_000 }
    })
    const done = tracker.resolve(completed, { hostWorking: false, hostDone: true, nowMs: t0 + 22_000 })
    assert.equal(done.active, false)
    assert.equal(done.latestTurnWallMs, 32_000)
    assert.equal(done.sessionActiveRuntimeMs, 42_000)
  }

  // Case B: Observed at 15s, then log arrives claiming start was 12s later (would rewind 15s -> 4s)
  {
    const tracker = new ActiveRuntimeTracker()
    const idle = makeBase({ key: 'codex:offset-backward' })
    tracker.resolve(idle, { hostWorking: true, nowMs: t0 })
    const at15 = tracker.resolve(idle, { hostWorking: true, nowMs: t0 + 15_000 })
    assert.equal(at15.activeTurnElapsedMs, 15_000)

    const logLater = makeBase({
      key: 'codex:offset-backward',
      turnCount: 2,
      hasLogRunningSignal: true,
      openTurnIndex: 2,
      openTurnStartedAt: t0 + 12_000
    })
    const at16 = tracker.resolve(logLater, { hostWorking: true, nowMs: t0 + 16_000 })
    assert.equal(at16.source, 'log')
    assert.equal(at16.activeTurnElapsedMs, 16_000, 'must NOT rewind from 15s back to 4s!')
  }
})

test('v1.11.0 Panel Monotonic Clock: delayed middle snapshot (6s -> late 7s at t=14s -> 16s) NEVER rewinds live timer', () => {
  let fakeMono = 6_000
  const baseEpoch = Date.UTC(2026, 11, 17, 16, 0, 0)
  const sess: SessionMetrics = {
    key: 'antigravity:mono-test',
    source: 'antigravity',
    sessionId: 'mono-test',
    title: 'Monotonic test',
    cwd: '/proj/wahoo',
    model: 'gemini-4-neon-high',
    updatedAt: baseEpoch + 6_000,
    running: true,
    turnCount: 1,
    totals: { input: 2000, cached: 0, cacheWrite: 0, output: 100, reasoning: 0, totalTokens: 2100, cachePct: 0 },
    latestTurn: null,
    latestContext: null,
    avgTps: null,
    avgTtftMs: null,
    activeRuntimeMs: null,
    priorActiveRuntimeMs: null,
    timedTurnCount: 0,
    runtimeTurnCount: 1,
    turns: []
  }
  const makeState = (seq: number, workerElapsedMs: number, active = true): MetricsStatePayload => ({
    updatedAt: baseEpoch + workerElapsedMs,
    workerGeneration: 'gen-mono',
    stateSeq: seq,
    focusedWorkspace: { id: 'ws-wahoo', name: 'wahoo', path: '/proj/wahoo' },
    config: {
      clickOpenMode: 'sidebar',
      defaultPanelTab: 'live',
      popoverAutoClose: true,
      tokenScope: 'session',
      statusBarPreset: 'full',
      statusBarSections: [...ALL_STATUS_BAR_SECTIONS],
      panelTheme: 'dark',
      language: 'en',
      showAgentPrefix: false,
      pollIntervalSec: 3,
      enableCacheExpiryWarning: true,
      cacheTtlMinutes: 5,
      compactRecommendK: 120,
      opencodeDbPath: '',
      piSessionsPath: '',
      hermesStatePath: '',
      customModelRates: '',
      enabledSources: {}
    },
    resolvedLanguage: 'en',
    selectedKey: sess.key,
    pinnedKey: null,
    followMode: 'workspace-active',
    active: { ...sess, running: active, activeRuntimeMs: active ? null : 16_400 },
    liveRuntime: active
      ? {
          active: true,
          sessionKey: sess.key,
          turnIndex: 1,
          startedAt: baseEpoch,
          source: 'log',
          activeTurnElapsedMs: workerElapsedMs,
          latestTurnWallMs: workerElapsedMs,
          completedRuntimeMs: null,
          sessionActiveRuntimeMs: workerElapsedMs,
          timedTurnCount: 0,
          totalTurnCount: 1
        }
      : {
          active: false,
          sessionKey: sess.key,
          activeTurnElapsedMs: null,
          latestTurnWallMs: 16_400,
          completedRuntimeMs: 16_400,
          sessionActiveRuntimeMs: 16_400,
          timedTurnCount: 1,
          totalTurnCount: 1
        },
    cacheHealth: computeCacheHealth(sess, { nowMs: baseEpoch + workerElapsedMs, cacheTtlMinutes: 5, compactRecommendK: 120 }),
    sessions: [sess],
    statusBarText: '2.1k',
    statusBarTone: 'neutral'
  })

  const h = createPanelHarness({ lang: 'en', nowMono: () => fakeMono })
  try {
    // 1. Snapshot #1 (6s) arrives at mono=6s
    h.ui.render(makeState(1, 6_000, true), { immediate: true })
    assert.match(h.getEl('updatedAt').textContent, /00:06/)

    // 2. Local clock advances 8s -> mono=14s (local tick shows 00:14)
    fakeMono = 14_000
    h.ui.renderLiveRuntimeUi()
    assert.match(h.getEl('updatedAt').textContent, /00:14/)

    // 3. Delayed Snapshot #2 (worker elapsed = 7s!) arrives late at mono=14s -> MUST NOT rewind 14s -> 7s!
    h.ui.render(makeState(2, 7_000, true), { immediate: true })
    assert.match(
      h.getEl('updatedAt').textContent,
      /00:14/,
      'delayed 7s snapshot arriving at t=14s must NEVER rewind timer backward!'
    )

    // 4. Local clock advances to 16s and Snapshot #3 (16s) arrives -> stays smoothly at 00:16
    fakeMono = 16_000
    h.ui.render(makeState(3, 16_000, true), { immediate: true })
    assert.match(h.getEl('updatedAt').textContent, /00:16/)

    // 5. Turn completes -> snaps cleanly to exact logged completed duration 16.4s
    fakeMono = 16_400
    h.ui.render(makeState(4, 16_400, false), { immediate: true })
    assert.equal(h.getEl('mDuration').textContent, '16.4s')
    assert.ok(h.getEl('sessionRuntime').textContent.includes('16.4s'))
  } finally {
    h.dispose()
  }
})

test('v1.11.0 Runtime Edge #1: explicit host done/cancel immediately overrides stale Antigravity trailing tool-step open signal instead of ticking for 120s', async () => {
  await withTempDir(async (dir) => {
    const encodeVarint = (n: number): number[] => {
      const out: number[] = []
      let v = BigInt(n)
      do {
        let b = Number(v & 0x7fn)
        v >>= 7n
        if (v > 0n) b |= 0x80
        out.push(b)
      } while (v > 0n)
      return out
    }
    const encodeTsMsg = (ms: number): Buffer => {
      const sec = Math.floor(ms / 1000)
      const nanos = Math.round((ms - sec * 1000) * 1e6)
      return Buffer.from([
        (1 << 3) | 0,
        ...encodeVarint(sec),
        ...(nanos > 0 ? [(2 << 3) | 0, ...encodeVarint(nanos)] : [])
      ])
    }
    const encodeStepMeta = (f: { startMs?: number; firstMs?: number; endMs?: number }): Buffer => {
      const chunks: Buffer[] = []
      const add = (num: number, ms?: number) => {
        if (!ms) return
        const sub = encodeTsMsg(ms)
        chunks.push(Buffer.from([(num << 3) | 2, ...encodeVarint(sub.length)]), sub)
      }
      add(1, f.startMs)
      add(6, f.firstMs)
      add(7, f.endMs)
      return Buffer.concat(chunks)
    }

    const convId = '31156a54-cancel-after-tool'
    const logsDir = path.join(dir, '.gemini', 'antigravity-cli', 'brain', convId, '.system_generated', 'logs')
    const convDir = path.join(dir, '.gemini', 'antigravity-cli', 'conversations')
    fs.mkdirSync(logsDir, { recursive: true })
    fs.mkdirSync(convDir, { recursive: true })

    const now = Date.now()
    const t0 = now - 21_000 // turn started 21s ago
    const transcriptPath = path.join(logsDir, 'transcript_full.jsonl')
    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: new Date(t0).toISOString(), text: 'Run test' }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-high',
          input_tokens: 4000,
          cache_read_tokens: 1000,
          output_tokens: 200,
          created_at: new Date(t0 + 1_000).toISOString()
        }),
        // Trailing tool step logged at 19,796 ms, then user canceled at 21s (no closing PLANNER_RESPONSE written!)
        JSON.stringify({ step_index: 2, type: 'RUN_COMMAND', created_at: new Date(t0 + 19_796).toISOString() })
      ].join('\n') + '\n',
      'utf8'
    )
    const db = new DatabaseSync(path.join(convDir, `${convId}.db`))
    db.exec(`
      CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);
    `)
    db.prepare('INSERT INTO steps VALUES (?, ?)').run(1, encodeStepMeta({ startMs: t0 + 1_000, endMs: t0 + 19_784 }))
    db.close()
    clearAntigravityCache()

    const parsed = parseAntigravityFile(transcriptPath, t0 + 19_796)!
    assert.ok(parsed)
    assert.equal(parsed.hasLogRunningSignal, true, 'log alone still sees trailing tool step within 120s')
    assert.equal(parsed.latestTurn?.wallMs, 19_784)

    // 1. Direct tracker check: working at 20s -> explicit hostDone at 21s MUST stop immediately!
    const tracker = new ActiveRuntimeTracker()
    const at20 = tracker.resolve(parsed, { hostWorking: true, hostDone: false, nowMs: t0 + 20_000 })
    assert.equal(at20.active, true)
    assert.equal(at20.activeTurnElapsedMs, 20_000)

    const at21Done = tracker.resolve(parsed, { hostWorking: false, hostDone: true, nowMs: t0 + 21_000 })
    assert.equal(at21Done.active, false, 'explicit hostDone MUST immediately override stale trailing tool-step signal')
    assert.equal(at21Done.activeTurnElapsedMs, null)
    assert.equal(at21Done.latestTurnWallMs, 19_784)
    assert.equal(at21Done.sessionActiveRuntimeMs, 19_784)

    // 2. End-to-end worker check: host transitions working -> done -> active.running & liveRuntime.active both false immediately
    const prevHome = process.env.HOME
    const prevUserProfile = process.env.USERPROFILE
    process.env.HOME = dir
    process.env.USERPROFILE = dir
    let hostState: 'working' | 'done' = 'working'
    const rpcHandlers = new Map<string, (input: any) => Promise<any>>()
    const mockOrca: any = {
      api: { major: 1, minor: 10 },
      settings: {
        get: async () => ({
          language: 'en',
          enableAntigravity: true,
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
        }),
        set: async () => undefined,
        onDidChange: () => ({ dispose() {} })
      },
      panels: {
        handle: (name: string, fn: (input: any) => Promise<any>) => {
          rpcHandlers.set(name, fn)
          return { dispose() {} }
        },
        post: () => undefined
      },
      commands: { register: () => ({ dispose() {} }) },
      events: { on: () => ({ dispose() {} }) },
      host: {
        has: (m: string) =>
          m === 'workspace.readContext' || m === 'agents.list' || m === 'statusBar.update',
        call: async (method: string) => {
          if (method === 'workspace.readContext') {
            return { workspaceId: 'ws-wahoo', displayName: 'wahoo' }
          }
          if (method === 'agents.list') {
            return {
              agents: [
                { sessionId: convId, workspaceId: 'ws-wahoo', agent: 'antigravity', state: hostState }
              ]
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
      const stWork = (await refresh(undefined)) as MetricsStatePayload
      assert.equal(stWork.active?.sessionId, convId)
      assert.equal(stWork.liveRuntime?.active, true)

      hostState = 'done'
      const stCancel = (await refresh(undefined)) as MetricsStatePayload
      assert.equal(stCancel.active?.running, false, 'explicit host done must clear active.running immediately')
      assert.equal(stCancel.liveRuntime?.active, false, 'explicit host done must stop stopwatch immediately (not tick to 139s)')
      assert.equal(stCancel.liveRuntime?.latestTurnWallMs, 19_784)
    } finally {
      deactivate()
      if (prevHome === undefined) delete process.env.HOME
      else process.env.HOME = prevHome
      if (prevUserProfile === undefined) delete process.env.USERPROFILE
      else process.env.USERPROFILE = prevUserProfile
    }
  })
})

test('v1.11.0 Runtime Edge #2: read-only getState during a 1-poll transient host miss never burns grace or resets active anchor to 0s', async () => {
  await withTempDir(async (dir) => {
    const piDir = path.join(dir, 'pi-sessions')
    fs.mkdirSync(piDir, { recursive: true })
    const sessId = 'transient-miss-getstate-1'
    const piFile = path.join(piDir, `${sessId}.jsonl`)
    const oldEnd = Date.now() - 180_000
    fs.writeFileSync(
      piFile,
      [
        JSON.stringify({ type: 'session', id: sessId, cwd: '/proj/grace' }),
        JSON.stringify({
          type: 'message',
          timestamp: new Date(oldEnd - 4_000).toISOString(),
          message: { role: 'user', content: 'Prev turn', timestamp: oldEnd - 4_000 }
        }),
        JSON.stringify({
          type: 'message',
          timestamp: new Date(oldEnd).toISOString(),
          message: {
            role: 'assistant',
            model: 'claude-sonnet-4-5',
            stopReason: 'stop',
            timestamp: oldEnd - 3_000,
            duration: 3_000,
            usage: { input: 1000, cacheRead: 1000, output: 100, totalTokens: 2100 }
          }
        })
      ].join('\n') + '\n',
      'utf8'
    )
    clearPiCache()

    // 1. Direct tracker check: project() during missed poll does NOT consume grace or delete anchor
    const tracker = new ActiveRuntimeTracker()
    const piSess = parsePiFile(piFile, oldEnd)!
    const t0 = Date.now()
    const w0 = tracker.resolve(piSess, { hostWorking: true, transientGraceMs: 3500, nowMs: t0 })
    assert.equal(w0.active, true)
    assert.equal(w0.startedAt, t0)

    // Poll at t+15s: still working
    const w15 = tracker.resolve(piSess, { hostWorking: true, transientGraceMs: 3500, nowMs: t0 + 15_000 })
    assert.equal(w15.activeTurnElapsedMs, 15_000)

    // Poll at t+16s: 1 transient missed host sample (uses 1-poll grace)
    const miss16 = tracker.resolve(piSess, { hostWorking: false, hostDone: false, transientGraceMs: 3500, nowMs: t0 + 16_000 })
    assert.equal(miss16.active, true)
    assert.equal(miss16.activeTurnElapsedMs, 16_000)

    // Multiple read-only project() calls (simulating getState / panel open / theme toggle) at t+16.2s..16.8s
    for (const dt of [16_200, 16_500, 16_800]) {
      const proj = tracker.project(piSess, {
        hostWorking: false,
        hostDone: false,
        fallbackLive: miss16,
        nowMs: t0 + dt
      })
      assert.equal(proj.active, true, `read-only project() at +${dt}ms must stay active`)
      assert.equal(proj.startedAt, t0, `read-only project() at +${dt}ms must preserve original anchor`)
      assert.equal(proj.activeTurnElapsedMs, dt)
    }

    // Next real poll at t+17s: host working resumes -> MUST preserve t0 anchor (17s, NEVER reset to 0s!)
    const w17 = tracker.resolve(piSess, { hostWorking: true, transientGraceMs: 3500, nowMs: t0 + 17_000 })
    assert.equal(w17.active, true)
    assert.equal(w17.startedAt, t0, 'anchor must survive getState/project during 1-poll transient miss')
    assert.equal(w17.activeTurnElapsedMs, 17_000)

    // 2. End-to-end worker check: refresh(working) -> refresh(transient miss) -> getState() x3 -> refresh(working)
    let agentsResponse: Array<Record<string, unknown>> = [
      { sessionId: sessId, workspaceId: 'ws-grace', agent: 'pi', state: 'working' }
    ]
    const rpcHandlers = new Map<string, (input: any) => Promise<any>>()
    const mockOrca: any = {
      api: { major: 1, minor: 10 },
      settings: {
        get: async () => ({
          language: 'en',
          piSessionsPath: piDir,
          enableAntigravity: false,
          enableClaude: false,
          enableCodex: false,
          enableOpenCode: false,
          enableGemini: false,
          enablePi: true,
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
        }),
        set: async () => undefined,
        onDidChange: () => ({ dispose() {} })
      },
      panels: {
        handle: (name: string, fn: (input: any) => Promise<any>) => {
          rpcHandlers.set(name, fn)
          return { dispose() {} }
        },
        post: () => undefined
      },
      commands: { register: () => ({ dispose() {} }) },
      events: { on: () => ({ dispose() {} }) },
      host: {
        has: (m: string) =>
          m === 'workspace.readContext' || m === 'agents.list' || m === 'statusBar.update',
        call: async (method: string) => {
          if (method === 'workspace.readContext') {
            return { workspaceId: 'ws-grace', displayName: 'grace' }
          }
          if (method === 'agents.list') {
            return { agents: agentsResponse }
          }
          return { ok: true }
        }
      },
      log: () => undefined
    }

    activate(mockOrca)
    try {
      const refresh = rpcHandlers.get('refresh')!
      const getState = rpcHandlers.get('getState')!
      const pinSession = rpcHandlers.get('pinSession')!

      await refresh(undefined)
      await pinSession({ key: `pi:${sessId}` })
      const st1 = (await refresh(undefined)) as MetricsStatePayload
      assert.equal(st1.liveRuntime?.active, true)
      const originalStartedAt = st1.liveRuntime!.startedAt!
      assert.ok(originalStartedAt > 0)

      // Transient 1-poll drop (agents.list momentarily empty, NOT explicit done)
      agentsResponse = []
      const stMiss = (await refresh(undefined)) as MetricsStatePayload
      assert.equal(stMiss.liveRuntime?.active, true, '1-poll transient miss must stay active via grace')
      assert.equal(stMiss.liveRuntime?.startedAt, originalStartedAt)

      // Panel opens and calls getState() repeatedly during the missed poll
      for (let i = 0; i < 3; i++) {
        const stRead = (await getState(undefined)) as MetricsStatePayload
        assert.equal(stRead.liveRuntime?.active, true, `getState #${i + 1} must NOT clear active anchor`)
        assert.equal(stRead.liveRuntime?.startedAt, originalStartedAt)
      }

      // Next poll resumes working -> MUST keep originalStartedAt (never reset to 0s!)
      agentsResponse = [{ sessionId: sessId, workspaceId: 'ws-grace', agent: 'pi', state: 'working' }]
      const stResume = (await refresh(undefined)) as MetricsStatePayload
      assert.equal(stResume.liveRuntime?.active, true)
      assert.equal(stResume.liveRuntime?.startedAt, originalStartedAt, 'resumed poll after getState must NOT reset anchor to 0s')
    } finally {
      deactivate()
    }
  })
})

/* ============================================================================
 * Strict Manifest, Version & Capabilities Hygiene Gate
 * ========================================================================== */

test('v1.11.0 Manifest hygiene: version 1.11.0, customModelRates setting, and capabilities byte-identical to origin/main', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_DIR, 'package.json'), 'utf8'))
  const manifest = JSON.parse(fs.readFileSync(path.join(REPO_DIR, 'orca-plugin.json'), 'utf8'))
  assert.match(manifest.version, /^1\.(?:11|12|13)\.\d+$/)
  assert.equal(pkg.version, manifest.version)

  const customRateSetting = manifest.contributes.settings.find((s: any) => s.key === 'customModelRates')
  assert.ok(customRateSetting, 'customModelRates setting must exist in orca-plugin.json')
  assert.equal(customRateSetting.type, 'string')
  assert.equal(customRateSetting.default, '')

  // Verify capabilities array is byte-identical to origin/main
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
})
