import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { clearCopilotCache, parseCopilotFile } from '../src/adapters/copilot.ts'
import {
  clearExtraAgentsCache,
  parseDevinFile,
  parseJcodeFile,
  parseKimiStateFile
} from '../src/adapters/extra-agents.ts'
import {
  clearPiCache,
  parseOmpFile,
  parseOpenClawFile,
  parsePiFile,
  parsePrimeAgentFile,
  scanPiSessions
} from '../src/adapters/pi.ts'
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
  STATUS_BAR_TEXT_MAX_LEN,
  STATUS_BAR_TOOLTIP_MAX_LEN,
  formatStatusBarText,
  toLocalDateKey,
  type MetricsStatePayload,
  type SessionMetrics
} from '../src/protocol.ts'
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
    performance: { now: () => Date.now() },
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
 * Strict Manifest, Version & Capabilities Hygiene Gate
 * ========================================================================== */

test('v1.11.0 Manifest hygiene: version 1.11.0, customModelRates setting, and capabilities byte-identical to origin/main', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_DIR, 'package.json'), 'utf8'))
  const manifest = JSON.parse(fs.readFileSync(path.join(REPO_DIR, 'orca-plugin.json'), 'utf8'))
  assert.equal(pkg.version, '1.11.0')
  assert.equal(manifest.version, '1.11.0')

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
