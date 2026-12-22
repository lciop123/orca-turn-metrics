import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { clearCopilotCache, extractCopilotUsage, parseCopilotFile, safeNum } from '../src/adapters/copilot.ts'
import { buildUsageHistory } from '../src/history.ts'
import {
  computeSessionCostSummary,
  lookupModelPrice,
  lookupModelPriceDetail,
  parseCustomModelRateEntries,
  parseCustomModelRates,
  serializeCustomModelRateEntries,
  splitModelThinkingEffort,
  THINKING_EFFORT_LEVELS
} from '../src/pricing.ts'
import {
  ALL_STATUS_BAR_SECTIONS,
  STATUS_BAR_TEXT_MAX_LEN,
  fmtRuntimeStatusBar,
  formatStatusBarText,
  resolveOrcaAgentDisplayName,
  toLocalDateKey,
  type LiveRuntimeInfo,
  type MetricsStatePayload,
  type SessionMetrics
} from '../src/protocol.ts'
import { isSessionInFocusedWorkspace, normalizeAgentHint } from '../src/selection.ts'
import activate, { deactivate } from '../src/worker.ts'

const REPO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CJK_RE = /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/

function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-tm-v112-'))
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      fs.rmSync(dir, { recursive: true, force: true })
    })
}

function createPanelHarness(opts: {
  lang?: 'en' | 'zh'
  rpcHandler?: (name: string, input: any) => Promise<any>
  nowMono?: () => number
  setTimeoutFn?: typeof setTimeout
  clearTimeoutFn?: typeof clearTimeout
} = {}) {
  const i18nCode = fs.readFileSync(path.join(REPO_DIR, 'panel', 'i18n.js'), 'utf8')
  const appCode = fs.readFileSync(path.join(REPO_DIR, 'panel', 'app.js'), 'utf8')

  const makeNode = (id = '', tag = 'div') => {
    const attrs = new Map<string, string>()
    const listeners = new Map<string, Array<(ev: any) => unknown>>()
    const classes = new Set<string>()
    let textContentVal = ''
    let textWrites = 0
    const node: any = {
      id,
      tagName: tag.toUpperCase(),
      value: '',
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
      get textContent() {
        return textContentVal
      },
      set textContent(v: string) {
        textContentVal = String(v ?? '')
        textWrites++
      },
      get _textWrites() {
        return textWrites
      },
      resetTextWrites() {
        textWrites = 0
      },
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
      focus: () => undefined,
      click: () => undefined,
      closest: (sel: string) => {
        if (sel.includes('data-model') && node.dataset?.model) return node
        if (sel.includes('data-cr-action') && node.dataset?.crAction) return node
        return null
      },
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
    setTimeout: opts.setTimeoutFn || setTimeout,
    clearTimeout: opts.clearTimeoutFn || clearTimeout,
    performance: { now: opts.nowMono || (() => Date.now()) },
    orca: {
      locale: opts.lang === 'zh' ? 'zh-CN' : 'en-US',
      plugin: {
        request: opts.rpcHandler || (async () => ({})),
        on: () => ({ dispose: () => undefined })
      }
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
 * Deliverable 1A: Built-in Gemini Helium + Thinking-Effort-Aware Custom Rates
 * ========================================================================== */

test('v1.12.0 Pricing 1A: built-in Gemini Helium official pricing & google. dot-prefix normalization', () => {
  const expected = { input: 1.5, cached: 0.075, cacheWrite: 1.5, output: 7.5 }
  for (const model of [
    'gemini-helium',
    'gemini-4-helium',
    'gemini-4-helium-high',
    'gemini-4-helium-xhigh',
    'google/gemini-4-helium',
    'google.gemini-4-helium',
    'us.google.gemini-4-helium-low',
    'Gemini 4 Helium'
  ]) {
    const resolved = lookupModelPriceDetail(model)
    assert.ok(resolved, `expected built-in rate for ${model}`)
    assert.equal(resolved.isCustom, false)
    assert.deepEqual(resolved.price, expected, `unexpected rate for ${model}`)
  }
})

test('v1.12.0 Pricing 1A: splitModelThinkingEffort, parse/serialize round-trip, effort all wildcard & specific override precedence', () => {
  assert.deepEqual(splitModelThinkingEffort('gemini-4-helium-high'), {
    baseModel: 'gemini-4-helium',
    effort: 'high'
  })
  assert.deepEqual(splitModelThinkingEffort('google/gemini-4-helium-xhigh'), {
    baseModel: 'gemini-4-helium',
    effort: 'xhigh'
  })
  assert.deepEqual(splitModelThinkingEffort('my-model'), {
    baseModel: 'my-model',
    effort: 'all'
  })
  assert.deepEqual(splitModelThinkingEffort('group/my-private-model-medium'), {
    baseModel: 'group/my-private-model',
    effort: 'medium'
  })

  // Parse + serialize round-trip (shorthand & legacy JSON)
  const serialized = serializeCustomModelRateEntries([
    {
      modelName: 'gemini-4-helium',
      effort: 'all',
      input: 1.8,
      cached: 0.09,
      cacheWrite: 1.8,
      explicitCacheWrite: false,
      output: 9
    },
    {
      modelName: 'gemini-4-helium',
      effort: 'high',
      input: 2.5,
      cached: 0.125,
      cacheWrite: 3.0,
      explicitCacheWrite: true,
      output: 12.5
    },
    {
      modelName: 'group/custom-llm',
      effort: 'all',
      input: 0.5,
      cached: 0.05,
      output: 2.0
    }
  ])
  assert.equal(
    serialized,
    'gemini-4-helium=1.8,0.09,9; gemini-4-helium-high=2.5,0.125,3,12.5; group/custom-llm=0.5,0.05,2'
  )

  const roundTripped = parseCustomModelRateEntries(serialized)
  assert.equal(roundTripped.length, 3)
  assert.equal(roundTripped[0].effort, 'all')
  assert.equal(roundTripped[0].explicitCacheWrite, false)
  assert.equal(roundTripped[1].effort, 'high')
  assert.equal(roundTripped[1].explicitCacheWrite, true)
  assert.equal(roundTripped[1].cacheWrite, 3)
  assert.equal(roundTripped[2].modelName, 'group/custom-llm')

  // Precedence:
  // 1) Specific effort rule beats `all` rule
  // 2) `all` rule matches base + every thinking tier (-minimal/-low/-medium/-high/-xhigh/-max)
  // 3) Built-in official pricing used when no custom rule applies
  const customMap = parseCustomModelRates(serialized)
  assert.deepEqual(lookupModelPriceDetail('gemini-4-helium-high', customMap), {
    price: { input: 2.5, cached: 0.125, cacheWrite: 3, output: 12.5 },
    isCustom: true
  })
  assert.deepEqual(lookupModelPriceDetail('google/gemini-4-helium-high', customMap), {
    price: { input: 2.5, cached: 0.125, cacheWrite: 3, output: 12.5 },
    isCustom: true
  })
  for (const tier of THINKING_EFFORT_LEVELS) {
    if (tier === 'high') continue
    const queried = tier === 'all' ? 'gemini-4-helium' : `gemini-4-helium-${tier}`
    const hit = lookupModelPriceDetail(queried, customMap)
    assert.ok(hit, `expected 'all' rule match for ${queried}`)
    assert.equal(hit.isCustom, true)
    assert.deepEqual(hit.price, { input: 1.8, cached: 0.09, cacheWrite: 1.8, output: 9 })
  }
  assert.deepEqual(lookupModelPriceDetail('group/custom-llm-xhigh', customMap), {
    price: { input: 0.5, cached: 0.05, cacheWrite: 0.5, output: 2 },
    isCustom: true
  })

  // Specific-only custom rule must NOT leak to other tiers (falls back to built-in!)
  const highOnly = parseCustomModelRates('gemini-4-helium-high=3,0.15,15')
  assert.equal(lookupModelPriceDetail('gemini-4-helium-high', highOnly)?.isCustom, true)
  const lowFallback = lookupModelPriceDetail('gemini-4-helium-low', highOnly)
  assert.equal(lowFallback?.isCustom, false)
  assert.deepEqual(lowFallback?.price, { input: 1.5, cached: 0.075, cacheWrite: 1.5, output: 7.5 })

  // Legacy JSON compatibility + strict invalid/empty rejection
  const legacyJson = JSON.stringify({
    'my-legacy-model': { input: 4, cacheRead: 0.4, output: 20 },
    'bad-neg': { input: -2, output: 10 },
    'bad-inf': { input: Number.POSITIVE_INFINITY, output: 10 }
  })
  const parsedLegacy = parseCustomModelRateEntries(legacyJson)
  assert.equal(parsedLegacy.length, 1)
  assert.equal(parsedLegacy[0].key, 'my-legacy-model')
  assert.equal(parsedLegacy[0].effort, 'all')
  assert.deepEqual(lookupModelPrice('my-legacy-model-max', parseCustomModelRates(legacyJson)), {
    input: 4,
    cached: 0.4,
    cacheWrite: 4,
    output: 20
  })

  // Empty shorthand segments strictly rejected
  assert.equal(parseCustomModelRateEntries('gpt-5.4=2,,3,15; bad=,1,2; neg=1,-1,2').length, 0)
  assert.equal(parseCustomModelRates('gpt-5.4=2,,3,15').size, 0)
})

/* ============================================================================
 * Deliverable 1B: Visual Custom Model Pricing Editor UI & CSV Gating
 * ========================================================================== */

test('v1.12.0 Visual Custom Rates Editor: open from History & Live shortcut, quick-fill, validation, add/edit/delete, CSV gating & EN/ZH parity', async () => {
  const rpcCalls: Array<{ name: string; input: any }> = []
  let resolveUpdate: ((v: any) => void) | null = null

  const baseState = (customModelRates = '', priced = false): MetricsStatePayload => {
    const sess: SessionMetrics = {
      key: 'copilot:unpriced-1',
      source: 'copilot',
      sessionId: 'unpriced-1',
      title: 'Test unpriced session',
      model: 'acme/custom-thinker-xhigh',
      updatedAt: Date.now(),
      running: false,
      turnCount: 1,
      totals: { input: 500_000, cached: 0, cacheWrite: 0, output: 100_000, reasoning: 0, totalTokens: 600_000, cachePct: 0 },
      latestTurn: null,
      latestContext: null,
      avgTps: null,
      avgTtftMs: null,
      turns: []
    }
    const ratesMap = parseCustomModelRates(customModelRates)
    return {
      updatedAt: Date.now(),
      workerGeneration: 'gen-v112',
      stateSeq: rpcCalls.length + 1,
      focusedWorkspace: null,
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
        enableCacheExpiryWarning: false,
        cacheTtlMinutes: 0,
        compactRecommendK: 120,
        opencodeDbPath: '',
        piSessionsPath: '',
        hermesStatePath: '',
        customModelRates,
        enabledSources: {}
      },
      resolvedLanguage: 'en',
      selectedKey: sess.key,
      pinnedKey: null,
      followMode: 'focused-session',
      active: sess,
      activeCost: computeSessionCostSummary(sess, ratesMap),
      liveRuntime: null,
      cacheHealth: {
        enabled: false,
        status: 'disabled',
        coldResendTokens: 0,
        lastActivityAt: 0,
        idleMs: 0,
        ttlMs: 0,
        remainingMs: 0,
        cacheTtlMinutes: 0,
        effectiveTtlMinutes: 5,
        isAutoTtl: true,
        compactRecommendK: 120,
        coldCostUsd: null,
        warmCostUsd: null,
        extraCostUsd: null,
        suggestCompact: false
      },
      sessions: [sess],
      statusBarText: '600.0k tokens • 0% cache │ 1 turn',
      statusBarTone: 'neutral'
    }
  }

  const h = createPanelHarness({
    lang: 'en',
    rpcHandler: async (name, input) => {
      rpcCalls.push({ name, input })
      if (name === 'updateConfig') {
        return await new Promise((resolve) => {
          resolveUpdate = resolve
        })
      }
      if (name === 'getHistory') {
        return {
          generatedAt: Date.now(),
          range: '365d',
          agentFilter: 'all',
          availableAgents: ['copilot'],
          scanWindowDays: 365,
          perSourceSessionCap: 400,
          sessionCount: 1,
          turnCount: 1,
          totalTokens: 600_000,
          inputTokens: 500_000,
          cachedTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 100_000,
          reasoningTokens: 0,
          cachePct: 0,
          cacheSavedTokens: 0,
          activeDays: 1,
          currentStreakDays: 1,
          longestStreakDays: 1,
          estimatedCostUsd: null,
          pricingCoverage: { pricedTokens: 0, unpricedTokens: 600_000, unpricedModelCount: 1, coveragePct: 0 },
          unattributedTokens: 0,
          unattributedSessions: 0,
          heatmapDays: [],
          models: [
            {
              model: 'acme/custom-thinker-xhigh',
              sources: ['copilot'],
              sessionCount: 1,
              turnCount: 1,
              input: 500_000,
              cached: 0,
              cacheWrite: 0,
              output: 100_000,
              reasoning: 0,
              totalTokens: 600_000,
              cachePct: 0,
              avgTtftMs: null,
              avgTps: null,
              estimatedCostUsd: null,
              hasPublicRate: false,
              officialRate: null,
              pricingCoverage: { pricedTokens: 0, unpricedTokens: 600_000, unpricedModelCount: 1, coveragePct: 0 },
              sharePct: 100
            }
          ],
          agents: [],
          projects: []
        }
      }
      return baseState('')
    }
  })

  try {
    // 1. Initial unpriced live session shows inline "Set rate" button; History button shows "Custom Rates"
    h.ui.render(baseState(''), { immediate: true })
    assert.equal(h.getEl('liveSetRateBtn').style.display, 'inline-flex')
    assert.equal(h.getEl('liveSetRateBtn').textContent, 'Set rate')
    assert.equal(h.getEl('customRatesBtn').textContent, 'Custom Rates')
    assert.notEqual(h.getEl('customRatesDrawer').style.display, 'flex')

    // 2. Clicking Live Session "Set rate" opens drawer and auto-prefills base model + detected effort
    await h.getEl('liveSetRateBtn').dispatch('click', { stopPropagation: () => undefined })
    assert.equal(h.getEl('customRatesDrawer').style.display, 'flex')
    assert.equal(h.getEl('crModelInput').value, 'custom-thinker')
    assert.equal(h.getEl('crEffortSelect').value, 'xhigh')
    assert.equal(h.getEl('crUnpricedWrap').style.display, 'flex')
    assert.equal(h.getEl('crSaveBtn').disabled, true)

    // 3. Invalid negative price disables Save and shows inline error
    h.getEl('crInputPrice').value = '-1'
    h.getEl('crOutputPrice').value = '10'
    await h.getEl('crInputPrice').dispatch('input', {})
    assert.equal(h.getEl('crSaveBtn').disabled, true)
    assert.equal(h.getEl('crError').style.display, 'block')
    assert.doesNotMatch(h.getEl('crError').textContent, CJK_RE)

    // 4. Valid price enables Save and renders accurate live preview
    h.getEl('crEffortSelect').value = 'all'
    h.getEl('crInputPrice').value = '2.5'
    h.getEl('crOutputPrice').value = '12'
    h.getEl('crCachedPrice').value = '0.25'
    h.getEl('crCacheWritePrice').value = ''
    await h.getEl('crInputPrice').dispatch('input', {})
    assert.equal(h.getEl('crSaveBtn').disabled, false)
    assert.equal(h.getEl('crError').style.display, 'none')
    assert.match(h.getEl('crPreview').textContent, /custom-thinker \(All efforts\) · In \$2\.5 · Cache \$0\.25 · Write \$2\.5 · Out \$12 \/ 1M/)

    // 5. Saving calls updateConfig({ customModelRates }) AND blocks CSV export while in flight
    h.ui.renderHistory({
      generatedAt: Date.now(),
      range: '365d',
      agentFilter: 'all',
      availableAgents: ['copilot'],
      scanWindowDays: 365,
      perSourceSessionCap: 400,
      sessionCount: 1,
      turnCount: 1,
      totalTokens: 600_000,
      inputTokens: 500_000,
      cachedTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 100_000,
      reasoningTokens: 0,
      cachePct: 0,
      cacheSavedTokens: 0,
      activeDays: 1,
      currentStreakDays: 1,
      longestStreakDays: 1,
      estimatedCostUsd: null,
      pricingCoverage: { pricedTokens: 0, unpricedTokens: 600_000, unpricedModelCount: 1, coveragePct: 0 },
      unattributedTokens: 0,
      unattributedSessions: 0,
      heatmapDays: [],
      models: [],
      agents: [],
      projects: []
    }, { immediate: true })
    assert.equal(h.ui.isHistoryAlignedForExport(), true)

    const savePromise = h.ui.saveCustomRateFromForm()
    // While updateConfig is pending, CSV export MUST be blocked
    assert.equal(h.ui.isHistoryAlignedForExport(), false)
    assert.equal(h.getEl('exportCsvBtn').disabled, true)

    const updateCall = rpcCalls.find((c) => c.name === 'updateConfig')
    assert.ok(updateCall)
    assert.equal(updateCall.input.customModelRates, 'custom-thinker=2.5,0.25,12')

    // Resolve updateConfig with newly priced state
    resolveUpdate!(baseState('custom-thinker=2.5,0.25,12', true))
    const saveRes = await savePromise
    assert.equal(saveRes.ok, true)

    // Saved list shows 1 rule, History button shows badge count (1), Live "Set rate" hides because now priced!
    assert.equal(h.getEl('customRatesBtn').textContent, 'Custom Rates (1)')
    assert.equal(h.getEl('crSavedCount').textContent, '1')
    assert.equal(h.getEl('liveSetRateBtn').style.display, 'none')

    // Edit & Delete round-trip
    h.ui.editCustomRateByKey('custom-thinker')
    assert.equal(h.getEl('crModelInput').value, 'custom-thinker')
    assert.equal(h.getEl('crInputPrice').value, '2.5')
    assert.equal(h.getEl('crSaveBtn').textContent, 'Update Rate')

    const delPromise = h.ui.deleteCustomRateByKey('custom-thinker')
    resolveUpdate!(baseState('', false))
    const delRes = await delPromise
    assert.equal(delRes.ok, true)
    assert.equal(h.getEl('customRatesBtn').textContent, 'Custom Rates')
    assert.equal(h.getEl('crSavedCount').textContent, '0')

    // ZH translation parity check
    h.ui.applyPanelLanguage('zh', 'zh')
    assert.equal(h.getEl('customRatesBtn').textContent, '自定义单价')
    assert.equal(h.getEl('liveSetRateBtn').textContent, '去配置')
    const zhPreview = h.i18n.formatCustomRatePreview(
      { modelName: 'gemini-4-helium', effort: 'all', input: 1.5, cached: 0.075, cacheWrite: 1.5, output: 7.5 },
      'zh'
    )
    assert.equal(zhPreview, 'gemini-4-helium（全部档位）· 入 $1.5 · 缓读 $0.075 · 缓写 $1.5 · 出 $7.5 / 1M')

    // Verify EN dictionary has ZERO CJK characters
    const enDict = h.i18n.DICT.en
    for (const [k, v] of Object.entries(enDict)) {
      if (typeof v === 'string') {
        assert.doesNotMatch(v, CJK_RE, `EN i18n key ${k} contains CJK: ${v}`)
      }
    }
    // Verify EN and ZH dictionaries have identical top-level keys
    assert.deepEqual(Object.keys(h.i18n.DICT.en).sort(), Object.keys(h.i18n.DICT.zh).sort())
  } finally {
    h.dispose()
  }
})

/* ============================================================================
 * Deliverable 2: All 6 Confirmed Copilot CLI + Gemini Tracking Fixes
 * ========================================================================== */

test('v1.12.0 Copilot Fix (a+e): live session.usage_checkpoint + accountingSnapshot.tokenDetails across multiple days without assistant.usage', async () => {
  clearCopilotCache()
  await withTempDir((dir) => {
    const sessDir = path.join(dir, '11111111-2222-3333-4444-555555555555')
    fs.mkdirSync(sessDir, { recursive: true })
    const eventsPath = path.join(sessDir, 'events.jsonl')
    const day1 = new Date(2026, 11, 18, 10, 0, 0).getTime()
    const day2 = new Date(2026, 11, 19, 14, 0, 0).getTime()
    const day1Key = toLocalDateKey(day1)
    const day2Key = toLocalDateKey(day2)

    fs.writeFileSync(
      eventsPath,
      [
        JSON.stringify({
          type: 'session.start',
          timestamp: new Date(day1).toISOString(),
          data: { sessionId: '11111111-2222-3333-4444-555555555555', selectedModel: 'gemini-4-helium', context: { cwd: '/proj/cpl-gem' } }
        }),
        JSON.stringify({
          type: 'user.message',
          timestamp: new Date(day1 + 1000).toISOString(),
          data: { content: 'Inspect Gemini usage' }
        }),
        JSON.stringify({
          type: 'session.usage_checkpoint',
          timestamp: new Date(day1 + 12_000).toISOString(),
          data: {
            accountingSnapshot: {
              tokenDetails: {
                input: { tokenCount: 2000 },
                cache_read: { tokenCount: 10000 },
                cache_write: { tokenCount: 500 },
                output: { tokenCount: 800 },
                reasoning: { tokenCount: 300 }
              }
            }
          }
        }),
        // Day 2: switch to gemini-4-neon and emit cumulative session snapshot
        JSON.stringify({
          type: 'session.model_change',
          timestamp: new Date(day2).toISOString(),
          data: { model: 'gemini-4-neon' }
        }),
        JSON.stringify({
          type: 'user.message',
          timestamp: new Date(day2 + 1000).toISOString(),
          data: { content: 'Second day turn' }
        }),
        JSON.stringify({
          type: 'session.usage_checkpoint',
          timestamp: new Date(day2 + 8000).toISOString(),
          data: {
            accountingSnapshot: {
              tokenDetails: {
                input: { tokenCount: 3500 },
                cache_read: { tokenCount: 14000 },
                cache_write: { tokenCount: 500 },
                output: { tokenCount: 1500 },
                reasoning: { tokenCount: 600 }
              }
            }
          }
        })
      ].join('\n') + '\n',
      'utf8'
    )

    const sess = parseCopilotFile(eventsPath, day2 + 8000)!
    assert.ok(sess)
    assert.equal(sess.model, 'gemini-4-neon')
    // Total = cumulative snapshot (no double-counting across model switch!)
    assert.equal(sess.totals.input, 3500)
    assert.equal(sess.totals.cached, 14000)
    assert.equal(sess.totals.cacheWrite, 500)
    assert.equal(sess.totals.output, 1500)
    assert.equal(sess.totals.reasoning, 600)
    assert.equal(sess.hasMeasuredContext, false)

    // Cross-day Usage History attribution: Day 1 gets gemini-4-helium, Day 2 gets gemini-4-neon delta!
    const hist = buildUsageHistory([sess], '30d', day2 + 60_000)
    assert.equal(hist.unattributedTokens, 0)
    assert.equal(hist.totalTokens, 3500 + 14000 + 500 + 1500)
    const d1Cell = hist.heatmapDays.find((d) => d.date === day1Key)!
    const d2Cell = hist.heatmapDays.find((d) => d.date === day2Key)!
    assert.equal(d1Cell.totalTokens, 2000 + 10000 + 500 + 800)
    assert.deepEqual(d1Cell.models, ['gemini-4-helium'])
    assert.equal(d2Cell.totalTokens, 1500 + 4000 + 0 + 700)
    assert.deepEqual(d2Cell.models, ['gemini-4-neon'])
  })
})

test('v1.12.0 Copilot Fix (b): output-only assistant.message.outputTokens fallback with endContextMeasured=false', async () => {
  clearCopilotCache()
  await withTempDir((dir) => {
    const eventsPath = path.join(dir, 'events.jsonl')
    const t0 = Date.now() - 10_000
    fs.writeFileSync(
      eventsPath,
      [
        JSON.stringify({ type: 'session.start', timestamp: new Date(t0).toISOString(), data: { sessionId: 'cpl-out-only', model: 'gemini-3.1-pro' } }),
        JSON.stringify({ type: 'user.message', timestamp: new Date(t0 + 1000).toISOString(), data: { content: 'Live turn without usage event' } }),
        JSON.stringify({ type: 'assistant.turn_start', timestamp: new Date(t0 + 1100).toISOString(), data: {} }),
        JSON.stringify({ type: 'assistant.message', timestamp: new Date(t0 + 4000).toISOString(), data: { outputTokens: 245 } }),
        JSON.stringify({ type: 'assistant.turn_end', timestamp: new Date(t0 + 4100).toISOString(), data: {} })
      ].join('\n') + '\n',
      'utf8'
    )

    const sess = parseCopilotFile(eventsPath, t0 + 4100)!
    assert.ok(sess)
    assert.equal(sess.model, 'gemini-3.1-pro')
    assert.equal(sess.totals.output, 245)
    assert.equal(sess.totals.input, 0)
    assert.equal(sess.hasMeasuredContext, false)
    assert.equal(sess.latestTurn?.endContextMeasured, false)
    assert.equal(sess.latestTurn?.wallMs, null)
    assert.equal(sess.activeRuntimeMs, null)
  })
})

test('v1.12.0 Copilot Fix (c): mixed Claude + Gemini session preserves Gemini residual from session.shutdown without double-counting Claude', async () => {
  clearCopilotCache()
  await withTempDir((dir) => {
    const eventsPath = path.join(dir, 'events.jsonl')
    const t0 = new Date(2026, 11, 20, 9, 0, 0).getTime()
    fs.writeFileSync(
      eventsPath,
      [
        JSON.stringify({ type: 'session.start', timestamp: new Date(t0).toISOString(), data: { sessionId: 'cpl-mixed', selectedModel: 'claude-sonnet-4-5', context: { cwd: '/proj/mix' } } }),
        JSON.stringify({ type: 'user.message', timestamp: new Date(t0 + 1000).toISOString(), data: { content: 'Turn 1 Claude' } }),
        JSON.stringify({
          type: 'assistant.usage',
          timestamp: new Date(t0 + 5000).toISOString(),
          data: { model: 'claude-sonnet-4-5', inputTokens: 1000, cacheReadTokens: 400, outputTokens: 200, durationMs: 4000 }
        }),
        JSON.stringify({ type: 'session.model_change', timestamp: new Date(t0 + 10_000).toISOString(), data: { newModel: 'gemini-4-helium' } }),
        JSON.stringify({ type: 'user.message', timestamp: new Date(t0 + 11_000).toISOString(), data: { content: 'Turn 2 Gemini' } }),
        // Note: NO assistant.usage for Gemini — only appears in session.shutdown.modelMetrics!
        JSON.stringify({
          type: 'session.shutdown',
          timestamp: new Date(t0 + 25_000).toISOString(),
          data: {
            currentModel: 'gemini-4-helium',
            modelMetrics: {
              'claude-sonnet-4-5': { usage: { inputTokens: 1000, cacheReadTokens: 400, outputTokens: 200 } },
              'gemini-4-helium': { usage: { inputTokens: 3000, cacheReadTokens: 1500, outputTokens: 500 } }
            }
          }
        })
      ].join('\n') + '\n',
      'utf8'
    )

    const sess = parseCopilotFile(eventsPath, t0 + 25_000)!
    assert.ok(sess)
    // Claude (600 in + 400 cached + 200 out = 1200) + Gemini (1500 in + 1500 cached + 500 out = 3500) = 4700 total (zero double-counting!)
    assert.equal(sess.totals.input, 600 + 1500)
    assert.equal(sess.totals.cached, 400 + 1500)
    assert.equal(sess.totals.output, 200 + 500)
    assert.equal(sess.totals.totalTokens, 4700)

    const hist = buildUsageHistory([sess], '7d', t0 + 60_000)
    const gemModel = hist.models.find((m) => m.model === 'gemini-4-helium')
    const claudeModel = hist.models.find((m) => m.model === 'claude-sonnet-4-5')
    assert.ok(gemModel, 'Gemini model must appear in Usage History')
    assert.equal(gemModel.totalTokens, 3500)
    assert.ok(claudeModel, 'Claude model must appear in Usage History without double-counting')
    assert.equal(claudeModel.totalTokens, 1200)
  })
})

test('v1.12.0 Copilot Fix (d): NaN-safe extraction across tokenDetails, usageMetadata, OpenAI aliases, cacheReadTokens > inputTokens & object junk', () => {
  assert.equal(safeNum({ tokenCount: 512 }), 512)
  assert.equal(safeNum({ unexpected: 'foo' }), 0)
  assert.equal(safeNum(Number.NaN), 0)
  assert.equal(safeNum(-42), 0)

  // Copilot tokenDetails map
  assert.deepEqual(
    extractCopilotUsage({
      tokenDetails: {
        input: { tokenCount: 1918 },
        cache_read: { tokenCount: 911316 },
        cache_write: { tokenCount: 77000 },
        output: { tokenCount: 6908 }
      }
    }),
    { input: 1918, cached: 911316, cacheWrite: 77000, output: 6908, reasoning: 0 }
  )

  // Gemini usageMetadata
  assert.deepEqual(
    extractCopilotUsage({
      usageMetadata: {
        promptTokenCount: 5000,
        cachedContentTokenCount: 4000,
        candidatesTokenCount: 300,
        thoughtsTokenCount: 150
      }
    }),
    { input: 1000, cached: 4000, cacheWrite: 0, output: 450, reasoning: 150 }
  )

  // OpenAI aliases + details
  assert.deepEqual(
    extractCopilotUsage({
      usage: {
        prompt_tokens: 2000,
        completion_tokens: 400,
        prompt_tokens_details: { cached_tokens: 1200 },
        completion_tokens_details: { reasoning_tokens: 100 }
      }
    }),
    { input: 800, cached: 1200, cacheWrite: 0, output: 400, reasoning: 100 }
  )

  // gemini-4-argon anomaly (cacheReadTokens > inputTokens) + non-numeric object field (zero NaN!)
  const argon = extractCopilotUsage({
    inputTokens: 1918,
    cacheReadTokens: 911316,
    cacheWriteTokens: { weird: true },
    outputTokens: 6908
  })!
  assert.ok(argon)
  assert.equal(argon.input, 1918)
  assert.equal(argon.cached, 911316)
  assert.equal(argon.cacheWrite, 0)
  assert.equal(argon.output, 6908)
  assert.equal(Number.isFinite(argon.input + argon.cached + argon.cacheWrite + argon.output), true)
})

test('v1.12.0 Copilot Fix (f): workspace.yaml cwd/summary fallback, assistant.turn_start open-turn tracking & copilot-cli hints', async () => {
  assert.equal(normalizeAgentHint('copilot-cli'), 'copilot')
  assert.equal(normalizeAgentHint('github-copilot-cli'), 'copilot')
  assert.equal(resolveOrcaAgentDisplayName('copilot-cli'), 'GitHub Copilot')
  assert.equal(resolveOrcaAgentDisplayName('github-copilot-cli'), 'GitHub Copilot')

  clearCopilotCache()
  await withTempDir((dir) => {
    const sessDir = path.join(dir, 'aaaa1111-2222-3333-4444-bbbb55556666')
    fs.mkdirSync(sessDir, { recursive: true })
    const wsYaml = path.join(sessDir, 'workspace.yaml')
    const eventsPath = path.join(sessDir, 'events.jsonl')
    const now = Date.now()
    const wsPath = path.join(dir, 'my-copilot-repo')

    fs.writeFileSync(
      wsYaml,
      `cwd: "${wsPath}"\nsummary: "Investigate Gemini quota tracking"\nbranch: "feat/copilot"\n`,
      'utf8'
    )
    fs.writeFileSync(
      eventsPath,
      [
        JSON.stringify({ type: 'session.start', timestamp: new Date(now - 15_000).toISOString(), data: { sessionId: 'aaaa1111-2222-3333-4444-bbbb55556666', model: 'gemini-4-helium' } }),
        JSON.stringify({ type: 'user.message', timestamp: new Date(now - 10_000).toISOString(), data: { content: '' } }),
        JSON.stringify({ type: 'assistant.turn_start', timestamp: new Date(now - 9_500).toISOString(), data: {} })
      ].join('\n') + '\n',
      'utf8'
    )

    const sess = parseCopilotFile(eventsPath, now - 9_500)!
    assert.ok(sess)
    assert.equal(sess.cwd, wsPath)
    assert.equal(sess.branch, 'feat/copilot')
    assert.equal(sess.title, 'Investigate Gemini quota tracking')
    assert.equal(sess.hasLogRunningSignal, true)
    assert.equal(sess.openTurnStartedAt, now - 9_500)
    assert.equal(sess.openTurnIndex, 1)
    assert.equal(sess.running, true)

    // Workspace matching succeeds thanks to workspace.yaml cwd fallback!
    assert.equal(
      isSessionInFocusedWorkspace(sess, {
        focusedPath: wsPath,
        workspaceSessionPrefixes: new Set()
      }),
      true
    )

    // Once assistant.turn_end is written, open-turn signal clears cleanly
    fs.appendFileSync(
      eventsPath,
      JSON.stringify({ type: 'assistant.turn_end', timestamp: new Date(now - 2_000).toISOString(), data: {} }) + '\n',
      'utf8'
    )
    clearCopilotCache()
    const doneSess = parseCopilotFile(eventsPath, now - 2_000)!
    assert.equal(doneSess.hasLogRunningSignal, undefined)
    assert.equal(doneSess.openTurnStartedAt, undefined)
  })
})

/* ============================================================================
 * Deliverable 3: Live Timer Smoothness, Sync & Lightweight Status-Bar Ticker
 * ========================================================================== */

test('v1.12.0 Live Timer: unified computeLiveTiming keeps This turn, active turn row, Active total & hero bar 100% synced and skips redundant DOM writes', () => {
  let monoMs = 1000
  const scheduled: Array<{ id: number; fn: () => void; delay: number }> = []
  let nextTimerId = 1

  const h = createPanelHarness({
    lang: 'zh',
    nowMono: () => monoMs,
    setTimeoutFn: ((fn: () => void, delay?: number) => {
      const id = nextTimerId++
      scheduled.push({ id, fn, delay: delay ?? 0 })
      return id as any
    }) as any,
    clearTimeoutFn: ((id: any) => {
      const idx = scheduled.findIndex((t) => t.id === id)
      if (idx >= 0) scheduled.splice(idx, 1)
    }) as any
  })

  try {
    const startEpoch = Date.UTC(2026, 11, 20, 10, 0, 0)
    const activeTurnElapsed = 30_100 // 30.1s
    const completedPrior = 3_700_000 // 1h01m40s -> total 1h02m10s!
    const sess: SessionMetrics = {
      key: 'claude:timer-sync',
      source: 'claude',
      sessionId: 'timer-sync',
      title: 'Live timer sync check',
      model: 'claude-sonnet-4-5',
      updatedAt: startEpoch + activeTurnElapsed,
      running: true,
      turnCount: 3,
      totals: { input: 50_000, cached: 40_000, cacheWrite: 0, output: 5_000, reasoning: 0, totalTokens: 95_000, cachePct: 44 },
      latestTurn: {
        turnIndex: 3,
        startedAt: startEpoch,
        endedAt: startEpoch + activeTurnElapsed,
        model: 'claude-sonnet-4-5',
        input: 5_000,
        cached: 10_000,
        cacheWrite: 0,
        output: 1_000,
        reasoning: 0,
        ttftMs: 900,
        genMs: 10_000,
        durMs: 10_900,
        wallMs: 38_000, // deliberately different raw wallMs to prove active row follows unified liveRuntime!
        tps: 100,
        live: true
      },
      latestContext: null,
      avgTps: 100,
      avgTtftMs: 900,
      turns: [
        {
          turnIndex: 3,
          startedAt: startEpoch,
          endedAt: startEpoch + activeTurnElapsed,
          model: 'claude-sonnet-4-5',
          input: 5_000,
          cached: 10_000,
          cacheWrite: 0,
          output: 1_000,
          reasoning: 0,
          ttftMs: 900,
          genMs: 10_000,
          durMs: 10_900,
          wallMs: 38_000,
          tps: 100,
          live: true
        }
      ],
      activeRuntimeMs: completedPrior + 38_000,
      priorActiveRuntimeMs: completedPrior,
      timedTurnCount: 3,
      runtimeTurnCount: 3
    }
    const liveRuntime: LiveRuntimeInfo = {
      active: true,
      sessionKey: sess.key,
      turnIndex: 3,
      startedAt: startEpoch,
      source: 'log',
      activeTurnElapsedMs: activeTurnElapsed,
      latestTurnWallMs: activeTurnElapsed,
      completedRuntimeMs: completedPrior,
      sessionActiveRuntimeMs: completedPrior + activeTurnElapsed,
      timedTurnCount: 2,
      totalTurnCount: 3
    }
    const state: MetricsStatePayload = {
      updatedAt: startEpoch + activeTurnElapsed,
      workerGeneration: 'gen-timer',
      stateSeq: 1,
      focusedWorkspace: null,
      config: {
        clickOpenMode: 'sidebar',
        defaultPanelTab: 'live',
        popoverAutoClose: true,
        tokenScope: 'session',
        statusBarPreset: 'full',
        statusBarSections: [...ALL_STATUS_BAR_SECTIONS],
        panelTheme: 'dark',
        language: 'zh',
        showAgentPrefix: false,
        pollIntervalSec: 3,
        enableCacheExpiryWarning: false,
        cacheTtlMinutes: 0,
        compactRecommendK: 120,
        opencodeDbPath: '',
        piSessionsPath: '',
        hermesStatePath: '',
        customModelRates: '',
        enabledSources: {}
      },
      resolvedLanguage: 'zh',
      selectedKey: sess.key,
      pinnedKey: null,
      followMode: 'workspace-active',
      active: sess,
      activeCost: null,
      liveRuntime,
      cacheHealth: {
        enabled: false,
        status: 'disabled',
        coldResendTokens: 0,
        lastActivityAt: 0,
        idleMs: 0,
        ttlMs: 0,
        remainingMs: 0,
        cacheTtlMinutes: 0,
        effectiveTtlMinutes: 5,
        isAutoTtl: true,
        compactRecommendK: 120,
        coldCostUsd: null,
        warmCostUsd: null,
        extraCostUsd: null,
        suggestCompact: false
      },
      sessions: [sess],
      statusBarText: '',
      statusBarTone: 'success'
    }

    h.ui.render(state, { immediate: true })

    // Initial check: ALL 4 displays agree to the exact same second (30s / 1h02m10s)
    const activeRowWall = h.getEl('turnList').children[0]._refs.wallSpan
    assert.equal(h.getEl('updatedAt').textContent, '本轮 00:30')
    assert.equal(activeRowWall.textContent, '30s')
    assert.equal(h.getEl('sessionRuntime').textContent, '累计 1h 02m 10s')
    assert.equal(h.getEl('mDuration').textContent, '1h02m10s')

    // Within same integer second (+250ms -> 30.35s): tick writes ZERO DOM updates!
    h.getEl('updatedAt').resetTextWrites()
    activeRowWall.resetTextWrites()
    h.getEl('sessionRuntime').resetTextWrites()
    h.getEl('mDuration').resetTextWrites()

    monoMs += 250
    const t1 = scheduled.shift()!
    assert.ok(t1 && t1.delay <= 250, 'timer must use phase-aligned <=250ms cadence')
    t1.fn()
    assert.equal(h.getEl('updatedAt')._textWrites, 0)
    assert.equal(activeRowWall._textWrites, 0)
    assert.equal(h.getEl('sessionRuntime')._textWrites, 0)
    assert.equal(h.getEl('mDuration')._textWrites, 0)

    // Cross into next second (+750ms -> 31.1s): ALL 4 update together to exact same second (31s / 1h02m11s)!
    monoMs += 750
    const t2 = scheduled.shift()!
    t2.fn()
    assert.equal(h.getEl('updatedAt').textContent, '本轮 00:31')
    assert.equal(activeRowWall.textContent, '31s')
    assert.equal(h.getEl('sessionRuntime').textContent, '累计 1h 02m 11s')
    assert.equal(h.getEl('mDuration').textContent, '1h02m11s')
    assert.equal(h.getEl('updatedAt')._textWrites, 1)
    assert.equal(activeRowWall._textWrites, 1)

    // Step 1 more second (+1000ms -> 32.1s): monotonic, zero skipped/rewound seconds
    monoMs += 1000
    const t3 = scheduled.shift()!
    t3.fn()
    assert.equal(h.getEl('updatedAt').textContent, '本轮 00:32')
    assert.equal(activeRowWall.textContent, '32s')
    assert.equal(h.getEl('sessionRuntime').textContent, '累计 1h 02m 12s')
    assert.equal(h.getEl('mDuration').textContent, '1h02m12s')

    // Verify >=1h live status bar respects 64-char limit across all 7 pills + prefix + cold alert without truncating tok/s
    assert.equal(fmtRuntimeStatusBar(3_732_000, true), '1h02m12s')
    assert.equal(fmtRuntimeStatusBar(3_732_000, true, { compactHours: true }), '1h02m')
    assert.equal(fmtRuntimeStatusBar(3_732_000, false), '1h02m')
    for (const lang of ['en', 'zh'] as const) {
      const bar = formatStatusBarText(
        {
          ...sess,
          totals: { ...sess.totals, reasoning: 2_000 }
        },
        'session',
        true,
        lang,
        {
          enabled: true,
          status: 'cold',
          coldResendTokens: 150_000,
          lastActivityAt: startEpoch,
          idleMs: 400_000,
          ttlMs: 300_000,
          remainingMs: 0,
          cacheTtlMinutes: 5,
          effectiveTtlMinutes: 5,
          isAutoTtl: false,
          compactRecommendK: 120,
          coldCostUsd: 0.45,
          warmCostUsd: 0.045,
          extraCostUsd: 0.405,
          suggestCompact: true
        },
        'custom',
        ALL_STATUS_BAR_SECTIONS,
        null,
        { ...liveRuntime, sessionActiveRuntimeMs: 3_732_000 }
      )
      assert.ok(bar.length <= STATUS_BAR_TEXT_MAX_LEN, `Status bar exceeded 64 chars (${bar.length}): ${bar}`)
      assert.match(bar, /t\/s|tok\/s/, `Status bar must never truncate tok/s: ${bar}`)
      if (lang === 'en') assert.doesNotMatch(bar, CJK_RE)
    }

    // Verify tabular-nums CSS exists on all timer selectors
    const css = fs.readFileSync(path.join(REPO_DIR, 'panel', 'style.css'), 'utf8')
    assert.match(css, /\.turn-wall\s*\{[^}]*font-variant-numeric:\s*tabular-nums/)
    assert.match(css, /#updatedAt,[\s\S]*#mDuration,[\s\S]*#sessionRuntime,[\s\S]*\.turn-wall[\s\S]*font-variant-numeric:\s*tabular-nums/)
  } finally {
    h.dispose()
  }
})

test('v1.12.0 Worker: lightweight 1s status-bar live ticker updates without disk rescans, stops on idle & updateConfig persists customModelRates', async () => {
  await withTempDir(async (tmpDir) => {
    const prevCopilotHome = process.env.COPILOT_HOME
    const prevHome = process.env.HOME
    const prevUserProfile = process.env.USERPROFILE
    try {
      const copilotRoot = path.join(tmpDir, '.copilot')
      const sessDir = path.join(copilotRoot, 'session-state', 'live-tick-sess-0001')
      fs.mkdirSync(sessDir, { recursive: true })
      const eventsPath = path.join(sessDir, 'events.jsonl')
      const now = Date.now()
      const wsDir = path.join(tmpDir, 'proj-tick')
      fs.mkdirSync(wsDir, { recursive: true })

      fs.writeFileSync(
        eventsPath,
        [
          JSON.stringify({
            type: 'session.start',
            timestamp: new Date(now - 5_000).toISOString(),
            data: { sessionId: 'live-tick-sess-0001', selectedModel: 'custom-unpriced-xhigh', context: { cwd: wsDir } }
          }),
          JSON.stringify({
            type: 'user.message',
            timestamp: new Date(now - 4_000).toISOString(),
            data: { content: 'Run long task' }
          }),
          JSON.stringify({
            type: 'assistant.turn_start',
            timestamp: new Date(now - 3_800).toISOString(),
            data: {}
          }),
          JSON.stringify({
            type: 'assistant.usage',
            timestamp: new Date(now - 2_000).toISOString(),
            data: { model: 'custom-unpriced-xhigh', inputTokens: 100_000, cacheReadTokens: 0, outputTokens: 20_000 }
          })
        ].join('\n') + '\n',
        'utf8'
      )

      process.env.COPILOT_HOME = copilotRoot
      process.env.HOME = tmpDir
      process.env.USERPROFILE = tmpDir
      clearCopilotCache()

      let hostState: 'working' | 'waiting' = 'working'
      let delayNextAgentsList = false
      let releaseSlowAgentsList: (() => void) | null = null
      const settings: Record<string, unknown> = {
        language: 'en',
        pollIntervalSec: 3,
        statusBarPreset: 'full',
        tokenScope: 'turn',
        customModelRates: '',
        enableAntigravity: false,
        enableClaude: false,
        enableCodex: false,
        enableOpenCode: false,
        enableGemini: false,
        enablePi: false,
        enableHermes: false,
        enableDsh: false,
        enableZcode: false,
        enableCopilot: true,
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
      const rpcHandlers = new Map<string, (input: unknown) => Promise<unknown>>()
      const statusBarUpdates: string[] = []
      const storage = new Map<string, unknown>()
      let completedListCalls = 0

      const mockOrca: any = {
        log: () => undefined,
        settings: {
          get: async () => ({ ...settings }),
          set: async (k: string, v: unknown) => {
            settings[k] = v
          },
          onDidChange: () => ({ dispose: () => undefined })
        },
        storage: {
          get: async (k: string) => storage.get(k),
          set: async (k: string, v: unknown) => {
            storage.set(k, v)
          },
          onDidChange: () => ({ dispose: () => undefined })
        },
        panels: {
          handle: (name: string, fn: (input: unknown) => Promise<unknown>) => {
            rpcHandlers.set(name, fn)
            return { dispose: () => undefined }
          },
          post: () => undefined
        },
        commands: {
          register: () => ({ dispose: () => undefined })
        },
        events: {
          on: () => ({ dispose: () => undefined })
        },
        host: {
          has: (m: string) =>
            ['statusBar.update', 'workspace.readContext', 'workspace.list', 'agents.list'].includes(m),
          call: async (m: string, arg: any) => {
            if (m === 'statusBar.update') {
              statusBarUpdates.push(String(arg?.text || ''))
              return { ok: true }
            }
            if (m === 'workspace.readContext') {
              return {
                workspaceId: 'ws-tick',
                displayName: 'proj-tick',
                activeAgent: { surface: 'terminal', agent: 'copilot-cli', providerSessionId: 'live-tick-sess-0001' }
              }
            }
            if (m === 'workspace.list') {
              return { workspaces: [{ id: 'ws-tick', name: 'proj-tick', path: wsDir }] }
            }
            if (m === 'agents.list') {
              if (delayNextAgentsList) {
                await new Promise<void>((resolve) => {
                  releaseSlowAgentsList = resolve
                })
              }
              completedListCalls++
              return {
                agents: [
                  { terminalId: 't1', sessionId: 'live-tick-sess-0001', state: hostState, agent: 'copilot-cli', workspaceId: 'ws-tick' }
                ]
              }
            }
            return null
          }
        }
      }

      activate(mockOrca)
      const initialState = (await rpcHandlers.get('getState')!({})) as MetricsStatePayload
      assert.equal(initialState.liveRuntime?.active, true)
      assert.equal(initialState.activeCost?.estimatedCostUsd, null)

      // Simulate a stalled/slow disk+host poll: lightweight 1s status-bar ticker must STILL push
      // smooth 1-second updates without waiting for or completing any disk/host rescan!
      delayNextAgentsList = true
      const listCallsBeforeTick = completedListCalls
      const updatesBeforeTick = statusBarUpdates.length

      await new Promise((r) => setTimeout(r, 2200))
      assert.ok(
        statusBarUpdates.length >= updatesBeforeTick + 2,
        `Expected lightweight 1s status-bar ticker to push >=2 live updates during stalled poll (before=${updatesBeforeTick}, after=${statusBarUpdates.length})`
      )
      assert.equal(completedListCalls, listCallsBeforeTick, 'Lightweight status-bar ticker must update independently of disk/host rescans')

      delayNextAgentsList = false
      releaseSlowAgentsList?.()
      await new Promise((r) => setTimeout(r, 60))

      // Test updateConfig RPC persists customModelRates and immediately prices the active session
      const updatedState = (await rpcHandlers.get('updateConfig')!({
        customModelRates: 'custom-unpriced=2,0.2,10'
      })) as MetricsStatePayload
      assert.equal(settings.customModelRates, 'custom-unpriced=2,0.2,10')
      assert.ok(updatedState.activeCost?.estimatedCostUsd != null && updatedState.activeCost.estimatedCostUsd > 0)
      assert.equal(updatedState.activeCost.hasCustomRates, true)

      // Transition host to waiting/idle -> refresh stops the live ticker immediately
      hostState = 'waiting'
      fs.appendFileSync(
        eventsPath,
        JSON.stringify({ type: 'assistant.turn_end', timestamp: new Date().toISOString(), data: {} }) + '\n',
        'utf8'
      )
      clearCopilotCache()
      const idleState = (await rpcHandlers.get('refresh')!({})) as MetricsStatePayload
      assert.equal(idleState.liveRuntime?.active, false)
      const updatesAfterIdle = statusBarUpdates.length
      await new Promise((r) => setTimeout(r, 1150))
      assert.equal(statusBarUpdates.length, updatesAfterIdle, 'Status-bar ticker must stop immediately when idle')
    } finally {
      deactivate()
      if (prevCopilotHome === undefined) delete process.env.COPILOT_HOME
      else process.env.COPILOT_HOME = prevCopilotHome
      if (prevHome === undefined) delete process.env.HOME
      else process.env.HOME = prevHome
      if (prevUserProfile === undefined) delete process.env.USERPROFILE
      else process.env.USERPROFILE = prevUserProfile
      clearCopilotCache()
    }
  })
})

/* ============================================================================
 * Astra Review Regression Fixes (#1 - #6)
 * ========================================================================== */

test('v1.12.0 Astra Review Fix #1: visual custom-rate editor preserves untouched raw keys & values (gemini-4-helium + google.gemini-4-helium) on add/edit/delete', async () => {
  const initialRaw = 'gemini-4-helium=1,0.1,2; google.gemini-4-helium=3,0.2,4'
  const written: string[] = []
  let curRates = initialRaw

  const makeState = (rates: string): MetricsStatePayload => ({
    updatedAt: Date.now(),
    workerGeneration: 'gen-fix1',
    stateSeq: written.length + 1,
    focusedWorkspace: null,
    config: {
      clickOpenMode: 'sidebar',
      defaultPanelTab: 'history',
      popoverAutoClose: true,
      tokenScope: 'session',
      statusBarPreset: 'full',
      statusBarSections: [...ALL_STATUS_BAR_SECTIONS],
      panelTheme: 'dark',
      language: 'en',
      showAgentPrefix: false,
      pollIntervalSec: 3,
      enableCacheExpiryWarning: false,
      cacheTtlMinutes: 0,
      compactRecommendK: 120,
      opencodeDbPath: '',
      piSessionsPath: '',
      hermesStatePath: '',
      customModelRates: rates,
      enabledSources: {}
    },
    resolvedLanguage: 'en',
    selectedKey: null,
    pinnedKey: null,
    followMode: 'empty-chat',
    active: null,
    activeCost: null,
    liveRuntime: null,
    cacheHealth: {
      enabled: false,
      status: 'disabled',
      coldResendTokens: 0,
      lastActivityAt: 0,
      idleMs: 0,
      ttlMs: 0,
      remainingMs: 0,
      cacheTtlMinutes: 0,
      effectiveTtlMinutes: 5,
      isAutoTtl: true,
      compactRecommendK: 120,
      coldCostUsd: null,
      warmCostUsd: null,
      extraCostUsd: null,
      suggestCompact: false
    },
    sessions: [],
    statusBarText: '0 tokens',
    statusBarTone: 'neutral'
  })

  // Also verify src/pricing.ts parser & serializer preserve both distinct raw keys
  const srcParsed = parseCustomModelRateEntries(initialRaw)
  assert.equal(srcParsed.length, 2)
  assert.equal(serializeCustomModelRateEntries(srcParsed), initialRaw)

  const h = createPanelHarness({
    lang: 'en',
    rpcHandler: async (name, input) => {
      if (name === 'updateConfig') {
        curRates = String(input?.customModelRates ?? '')
        written.push(curRates)
        return makeState(curRates)
      }
      return makeState(curRates)
    }
  })

  try {
    h.ui.render(makeState(initialRaw), { immediate: true })
    assert.equal(h.ui.getCustomRatesState().entries.length, 2)

    // 1. Add an unrelated model -> both gemini-4-helium=1,0.1,2 and google.gemini-4-helium=3,0.2,4 stay intact!
    h.ui.setCustomRatesDrawerOpen(true)
    h.getEl('crModelInput').value = 'other-model'
    h.getEl('crEffortSelect').value = 'all'
    h.getEl('crInputPrice').value = '5'
    h.getEl('crCachedPrice').value = '0.5'
    h.getEl('crOutputPrice').value = '25'
    const addRes = await h.ui.saveCustomRateFromForm()
    assert.equal(addRes.ok, true)
    assert.equal(
      curRates,
      'gemini-4-helium=1,0.1,2; google.gemini-4-helium=3,0.2,4; other-model=5,0.5,25'
    )

    // 2. Edit google.gemini-4-helium price -> keeps gemini-4-helium=1,0.1,2 completely untouched!
    h.ui.editCustomRateByKey('google.gemini-4-helium')
    assert.equal(h.getEl('crModelInput').value, 'google.gemini-4-helium')
    h.getEl('crInputPrice').value = '3.5'
    h.getEl('crCachedPrice').value = '0.25'
    h.getEl('crOutputPrice').value = '5'
    const editRes = await h.ui.saveCustomRateFromForm()
    assert.equal(editRes.ok, true)
    assert.equal(
      curRates,
      'gemini-4-helium=1,0.1,2; other-model=5,0.5,25; google.gemini-4-helium=3.5,0.25,5'
    )

    // 3. Delete unrelated model -> both gemini-4-helium and google.gemini-4-helium remain intact!
    const delRes = await h.ui.deleteCustomRateByKey('other-model')
    assert.equal(delRes.ok, true)
    assert.equal(curRates, 'gemini-4-helium=1,0.1,2; google.gemini-4-helium=3.5,0.25,5')
  } finally {
    h.dispose()
  }
})

test('v1.12.0 Astra Review Fix #2: mixed Copilot session nets cumulative session-wide checkpoint against prior per-call assistant.usage (1200 + 3500 = 4700)', async () => {
  clearCopilotCache()
  await withTempDir((dir) => {
    const eventsPath = path.join(dir, 'events.jsonl')
    const t0 = new Date(2026, 11, 20, 10, 0, 0).getTime()
    fs.writeFileSync(
      eventsPath,
      [
        JSON.stringify({
          type: 'session.start',
          timestamp: new Date(t0).toISOString(),
          data: { sessionId: 'cpl-fix2', selectedModel: 'claude-sonnet-4-5', context: { cwd: '/proj/fix2' } }
        }),
        JSON.stringify({ type: 'user.message', timestamp: new Date(t0 + 1000).toISOString(), data: { content: 'Turn 1 Claude' } }),
        // Claude assistant.usage = 600 in + 400 cached + 200 out = 1200 total
        JSON.stringify({
          type: 'assistant.usage',
          timestamp: new Date(t0 + 5000).toISOString(),
          data: { model: 'claude-sonnet-4-5', inputTokens: 1000, cacheReadTokens: 400, outputTokens: 200 }
        }),
        JSON.stringify({ type: 'session.model_change', timestamp: new Date(t0 + 10_000).toISOString(), data: { newModel: 'gemini-4-helium' } }),
        JSON.stringify({ type: 'user.message', timestamp: new Date(t0 + 11_000).toISOString(), data: { content: 'Turn 2 Gemini' } }),
        // First session-wide checkpoint reports cumulative session total = 4700 (Claude 1200 + Gemini 3500)
        JSON.stringify({
          type: 'session.usage_checkpoint',
          timestamp: new Date(t0 + 20_000).toISOString(),
          data: {
            accountingSnapshot: {
              tokenDetails: {
                input: { tokenCount: 2100 },
                cache_read: { tokenCount: 1900 },
                cache_write: { tokenCount: 0 },
                output: { tokenCount: 700 }
              }
            }
          }
        })
      ].join('\n') + '\n',
      'utf8'
    )

    const sess = parseCopilotFile(eventsPath, t0 + 20_000)!
    assert.ok(sess)
    // Must equal 4700 (Claude 1200 + Gemini 3500), NEVER 5900!
    assert.equal(sess.totals.input, 2100)
    assert.equal(sess.totals.cached, 1900)
    assert.equal(sess.totals.output, 700)
    assert.equal(sess.totals.totalTokens, 4700)

    const hist = buildUsageHistory([sess], '7d', t0 + 60_000)
    assert.equal(hist.totalTokens, 4700)
    assert.equal(hist.models.find((m) => m.model === 'claude-sonnet-4-5')?.totalTokens, 1200)
    assert.equal(hist.models.find((m) => m.model === 'gemini-4-helium')?.totalTokens, 3500)
  })
})

test('v1.12.0 Astra Review Fix #3: mixed Copilot shutdown residual omits representedTurns so Live and History turn counts stay consistent', async () => {
  clearCopilotCache()
  await withTempDir((dir) => {
    const eventsPath = path.join(dir, 'events.jsonl')
    const t0 = new Date(2026, 11, 20, 11, 0, 0).getTime()
    fs.writeFileSync(
      eventsPath,
      [
        JSON.stringify({
          type: 'session.start',
          timestamp: new Date(t0).toISOString(),
          data: { sessionId: 'cpl-fix3', selectedModel: 'claude-sonnet-4-5', context: { cwd: '/proj/fix3' } }
        }),
        JSON.stringify({ type: 'user.message', timestamp: new Date(t0 + 1000).toISOString(), data: { content: 'Turn 1' } }),
        JSON.stringify({
          type: 'assistant.usage',
          timestamp: new Date(t0 + 4000).toISOString(),
          data: { model: 'claude-sonnet-4-5', inputTokens: 1000, cacheReadTokens: 400, outputTokens: 200 }
        }),
        JSON.stringify({ type: 'session.model_change', timestamp: new Date(t0 + 8000).toISOString(), data: { newModel: 'gemini-4-helium' } }),
        JSON.stringify({ type: 'user.message', timestamp: new Date(t0 + 9000).toISOString(), data: { content: 'Turn 2' } }),
        JSON.stringify({
          type: 'session.shutdown',
          timestamp: new Date(t0 + 20_000).toISOString(),
          data: {
            currentModel: 'gemini-4-helium',
            modelMetrics: {
              'claude-sonnet-4-5': { usage: { inputTokens: 1000, cacheReadTokens: 400, outputTokens: 200 } },
              'gemini-4-helium': { usage: { inputTokens: 3000, cacheReadTokens: 1500, outputTokens: 500 } }
            }
          }
        })
      ].join('\n') + '\n',
      'utf8'
    )

    const sess = parseCopilotFile(eventsPath, t0 + 20_000)!
    assert.ok(sess)
    assert.equal(sess.turnCount, 2)

    const hist = buildUsageHistory([sess], '7d', t0 + 60_000)
    assert.equal(hist.turnCount, 2, 'History turn count must match Live turnCount (2) for mixed shutdown residual')
    assert.equal(hist.models.find((m) => m.model === 'claude-sonnet-4-5')?.turnCount, 1)
    assert.equal(hist.models.find((m) => m.model === 'gemini-4-helium')?.turnCount, 1)
  })
})

test('v1.12.0 Astra Review Fix #4: reverse-order mixed Copilot session (Gemini 3500 checkpoint first, then Claude 1200) orders steps chronologically so latestContext is Claude 1200', async () => {
  clearCopilotCache()
  await withTempDir((dir) => {
    const eventsPath = path.join(dir, 'events.jsonl')
    const t0 = new Date(2026, 11, 20, 12, 0, 0).getTime()
    fs.writeFileSync(
      eventsPath,
      [
        JSON.stringify({
          type: 'session.start',
          timestamp: new Date(t0).toISOString(),
          data: { sessionId: 'cpl-fix4', selectedModel: 'gemini-4-helium', context: { cwd: '/proj/fix4' } }
        }),
        JSON.stringify({ type: 'user.message', timestamp: new Date(t0 + 1000).toISOString(), data: { content: 'Turn 1 Gemini' } }),
        // Earlier Gemini checkpoint (3500 total)
        JSON.stringify({
          type: 'session.usage_checkpoint',
          timestamp: new Date(t0 + 6000).toISOString(),
          data: {
            accountingSnapshot: {
              tokenDetails: {
                input: { tokenCount: 1500 },
                cache_read: { tokenCount: 1500 },
                cache_write: { tokenCount: 0 },
                output: { tokenCount: 500 }
              }
            }
          }
        }),
        JSON.stringify({ type: 'session.model_change', timestamp: new Date(t0 + 10_000).toISOString(), data: { newModel: 'claude-sonnet-4-5' } }),
        JSON.stringify({ type: 'user.message', timestamp: new Date(t0 + 11_000).toISOString(), data: { content: 'Turn 2 Claude' } }),
        // Later Claude assistant.usage (1200 total)
        JSON.stringify({
          type: 'assistant.usage',
          timestamp: new Date(t0 + 18_000).toISOString(),
          data: { model: 'claude-sonnet-4-5', inputTokens: 1000, cacheReadTokens: 400, outputTokens: 200 }
        })
      ].join('\n') + '\n',
      'utf8'
    )

    const sess = parseCopilotFile(eventsPath, t0 + 18_000)!
    assert.ok(sess)
    assert.equal(sess.totals.totalTokens, 4700)
    assert.equal(sess.latestContext?.totalTokens, 1200, 'latestContext must reflect the chronologically latest Claude 1200 step, not stale Gemini 3500')
    assert.equal(sess.latestTurn?.model, 'claude-sonnet-4-5')
    assert.equal(sess.latestTurn?.turnIndex, 2)
  })
})

test('v1.12.0 Astra Review Fix #5: live assistant.message output tokens after last covered checkpoint add to total (200 + 100 = 300) without double-counting prior messages', async () => {
  clearCopilotCache()
  await withTempDir((dir) => {
    const eventsPath = path.join(dir, 'events.jsonl')
    const t0 = new Date(2026, 11, 20, 13, 0, 0).getTime()
    fs.writeFileSync(
      eventsPath,
      [
        JSON.stringify({
          type: 'session.start',
          timestamp: new Date(t0).toISOString(),
          data: { sessionId: 'cpl-fix5', selectedModel: 'gemini-4-helium', context: { cwd: '/proj/fix5' } }
        }),
        JSON.stringify({ type: 'user.message', timestamp: new Date(t0 + 1000).toISOString(), data: { content: 'Turn 1' } }),
        // Earlier assistant.message (covered by subsequent checkpoint -> must NOT double-count!)
        JSON.stringify({ type: 'assistant.message', timestamp: new Date(t0 + 4000).toISOString(), data: { outputTokens: 200 } }),
        JSON.stringify({
          type: 'session.usage_checkpoint',
          timestamp: new Date(t0 + 5000).toISOString(),
          data: {
            accountingSnapshot: {
              tokenDetails: {
                input: { tokenCount: 1000 },
                cache_read: { tokenCount: 0 },
                cache_write: { tokenCount: 0 },
                output: { tokenCount: 200 }
              }
            }
          }
        }),
        // Live Turn 2 assistant.message arriving AFTER the last checkpoint -> MUST be included!
        JSON.stringify({ type: 'user.message', timestamp: new Date(t0 + 10_000).toISOString(), data: { content: 'Turn 2 live' } }),
        JSON.stringify({ type: 'assistant.message', timestamp: new Date(t0 + 14_000).toISOString(), data: { outputTokens: 100 } })
      ].join('\n') + '\n',
      'utf8'
    )

    const sess = parseCopilotFile(eventsPath, t0 + 14_000)!
    assert.ok(sess)
    assert.equal(sess.totals.input, 1000)
    assert.equal(sess.totals.output, 300, 'Expected 200 from checkpoint + 100 from post-checkpoint live assistant.message = 300')
    assert.equal(sess.latestTurn?.turnIndex, 2)
    assert.equal(sess.latestTurn?.output, 100)
    assert.equal(sess.latestTurn?.endContextMeasured, false)
  })
})

test('v1.12.0 Astra Review Fix #6: worker 1s status-bar ticker skips redundant IPC pushes when bar text is unchanged (Standard preset)', async () => {
  await withTempDir(async (tmpDir) => {
    const prevCopilotHome = process.env.COPILOT_HOME
    const prevHome = process.env.HOME
    const prevUserProfile = process.env.USERPROFILE
    try {
      const copilotRoot = path.join(tmpDir, '.copilot')
      const sessDir = path.join(copilotRoot, 'session-state', 'std-preset-sess-0001')
      fs.mkdirSync(sessDir, { recursive: true })
      const eventsPath = path.join(sessDir, 'events.jsonl')
      const now = Date.now()
      const wsDir = path.join(tmpDir, 'proj-std')
      fs.mkdirSync(wsDir, { recursive: true })

      fs.writeFileSync(
        eventsPath,
        [
          JSON.stringify({
            type: 'session.start',
            timestamp: new Date(now - 5_000).toISOString(),
            data: { sessionId: 'std-preset-sess-0001', selectedModel: 'gemini-4-helium', context: { cwd: wsDir } }
          }),
          JSON.stringify({
            type: 'user.message',
            timestamp: new Date(now - 4_000).toISOString(),
            data: { content: 'Standard preset task' }
          }),
          JSON.stringify({
            type: 'assistant.turn_start',
            timestamp: new Date(now - 3_500).toISOString(),
            data: {}
          }),
          JSON.stringify({
            type: 'assistant.usage',
            timestamp: new Date(now - 2_000).toISOString(),
            data: { model: 'gemini-4-helium', inputTokens: 10_000, cacheReadTokens: 5_000, outputTokens: 1_000 }
          })
        ].join('\n') + '\n',
        'utf8'
      )

      process.env.COPILOT_HOME = copilotRoot
      process.env.HOME = tmpDir
      process.env.USERPROFILE = tmpDir
      clearCopilotCache()

      let delayNextAgentsList = false
      let releaseSlowAgentsList: (() => void) | null = null
      const settings: Record<string, unknown> = {
        language: 'en',
        pollIntervalSec: 3,
        statusBarPreset: 'standard', // omits `duration` from bar text!
        tokenScope: 'session',
        customModelRates: '',
        enableAntigravity: false,
        enableClaude: false,
        enableCodex: false,
        enableOpenCode: false,
        enableGemini: false,
        enablePi: false,
        enableHermes: false,
        enableDsh: false,
        enableZcode: false,
        enableCopilot: true,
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
      const rpcHandlers = new Map<string, (input: unknown) => Promise<unknown>>()
      const statusBarUpdates: Array<{ text: string; tooltip: string }> = []
      const storage = new Map<string, unknown>()

      const mockOrca: any = {
        log: () => undefined,
        settings: {
          get: async () => ({ ...settings }),
          set: async (k: string, v: unknown) => {
            settings[k] = v
          },
          onDidChange: () => ({ dispose: () => undefined })
        },
        storage: {
          get: async (k: string) => storage.get(k),
          set: async (k: string, v: unknown) => {
            storage.set(k, v)
          },
          onDidChange: () => ({ dispose: () => undefined })
        },
        panels: {
          handle: (name: string, fn: (input: unknown) => Promise<unknown>) => {
            rpcHandlers.set(name, fn)
            return { dispose: () => undefined }
          },
          post: () => undefined
        },
        commands: { register: () => ({ dispose: () => undefined }) },
        events: { on: () => ({ dispose: () => undefined }) },
        host: {
          has: (m: string) =>
            ['statusBar.update', 'workspace.readContext', 'workspace.list', 'agents.list'].includes(m),
          call: async (m: string, arg: any) => {
            if (m === 'statusBar.update') {
              statusBarUpdates.push({ text: String(arg?.text || ''), tooltip: String(arg?.tooltip || '') })
              return { ok: true }
            }
            if (m === 'workspace.readContext') {
              return {
                workspaceId: 'ws-std',
                displayName: 'proj-std',
                activeAgent: { surface: 'terminal', agent: 'copilot-cli', providerSessionId: 'std-preset-sess-0001' }
              }
            }
            if (m === 'workspace.list') {
              return { workspaces: [{ id: 'ws-std', name: 'proj-std', path: wsDir }] }
            }
            if (m === 'agents.list') {
              if (delayNextAgentsList) {
                await new Promise<void>((resolve) => {
                  releaseSlowAgentsList = resolve
                })
              }
              return {
                agents: [
                  { terminalId: 't1', sessionId: 'std-preset-sess-0001', state: 'working', agent: 'copilot-cli', workspaceId: 'ws-std' }
                ]
              }
            }
            return null
          }
        }
      }

      activate(mockOrca)
      const st = (await rpcHandlers.get('getState')!({})) as MetricsStatePayload
      assert.equal(st.liveRuntime?.active, true)
      assert.equal(st.config.statusBarPreset, 'standard')

      // Stall next poll so only the 1s status-bar live ticker runs for 2.2s
      delayNextAgentsList = true
      const countBefore = statusBarUpdates.length
      await new Promise((r) => setTimeout(r, 2200))
      assert.equal(
        statusBarUpdates.length,
        countBefore,
        `1s ticker must NOT fire redundant statusBar.update IPC pushes when Standard preset bar text is unchanged (got ${statusBarUpdates.length - countBefore} extra pushes)`
      )

      delayNextAgentsList = false
      releaseSlowAgentsList?.()
      await new Promise((r) => setTimeout(r, 40))
    } finally {
      deactivate()
      if (prevCopilotHome === undefined) delete process.env.COPILOT_HOME
      else process.env.COPILOT_HOME = prevCopilotHome
      if (prevHome === undefined) delete process.env.HOME
      else process.env.HOME = prevHome
      if (prevUserProfile === undefined) delete process.env.USERPROFILE
      else process.env.USERPROFILE = prevUserProfile
      clearCopilotCache()
    }
  })
})

/* ============================================================================
 * Deliverable 4: Manifest Version 1.12.0 & Byte-Identical Capabilities Gate
 * ========================================================================== */

test('v1.12.0 Manifest hygiene: version 1.12.0 and capabilities byte-identical to origin/main', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_DIR, 'package.json'), 'utf8'))
  const manifest = JSON.parse(fs.readFileSync(path.join(REPO_DIR, 'orca-plugin.json'), 'utf8'))
  assert.match(manifest.version, /^1\.(?:12|13)\.\d+$/)
  assert.equal(pkg.version, manifest.version)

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
