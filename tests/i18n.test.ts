import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import {
  buildStatusBarTooltip,
  detectLanguageFromLocale,
  formatRelativeTime,
  nextLanguagePreference,
  normalizeLanguage,
  resolveLanguage
} from '../src/i18n.ts'
import { formatStatusBarText, type MetricsStatePayload, type SessionMetrics } from '../src/protocol.ts'
import activate, { deactivate } from '../src/worker.ts'

const CJK_RE = /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/

function makeSession(overrides: Partial<SessionMetrics> = {}): SessionMetrics {
  return {
    key: 'claude:s1',
    source: 'claude',
    sessionId: 'sess-1',
    title: 'Fix login redirect',
    model: 'claude-sonnet-4-5',
    updatedAt: Date.now(),
    running: false,
    turnCount: 5,
    totals: {
      input: 2200,
      cached: 10000,
      cacheWrite: 0,
      output: 200,
      reasoning: 0,
      totalTokens: 12400,
      cachePct: 82
    },
    latestTurn: {
      turnIndex: 5,
      startedAt: 1000,
      endedAt: 5000,
      input: 500,
      cached: 2000,
      cacheWrite: 0,
      output: 200,
      reasoning: 0,
      ttftMs: 1200,
      genMs: 2941,
      durMs: 4141,
      tps: 68,
      live: false
    },
    latestContext: null,
    avgTps: 68,
    avgTtftMs: 1200,
    turns: [],
    ...overrides
  }
}

function loadPanelI18n(): any {
  const filePath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'panel', 'i18n.js')
  const code = fs.readFileSync(filePath, 'utf8')
  const sandbox: Record<string, unknown> = { globalThis: {} }
  sandbox.globalThis = sandbox
  sandbox.window = sandbox
  vm.runInNewContext(code, sandbox, { filename: 'panel/i18n.js' })
  return sandbox.TurnMetricsI18n
}

test('language normalization, locale detection, and cycling work accurately', () => {
  assert.equal(normalizeLanguage('auto'), 'auto')
  assert.equal(normalizeLanguage('zh'), 'zh')
  assert.equal(normalizeLanguage('en'), 'en')
  assert.equal(normalizeLanguage('fr'), 'auto')
  assert.equal(normalizeLanguage(null), 'auto')

  assert.equal(detectLanguageFromLocale('zh'), 'zh')
  assert.equal(detectLanguageFromLocale('zh-CN'), 'zh')
  assert.equal(detectLanguageFromLocale('zh-Hans-CN'), 'zh')
  assert.equal(detectLanguageFromLocale('zh-Hant-TW'), 'zh')
  assert.equal(detectLanguageFromLocale('zh_CN.UTF-8'), 'zh')
  assert.equal(detectLanguageFromLocale('en-US'), 'en')
  assert.equal(detectLanguageFromLocale('en-GB'), 'en')
  assert.equal(detectLanguageFromLocale('ja-JP'), 'en')
  assert.equal(detectLanguageFromLocale(''), 'en')

  assert.equal(resolveLanguage('en', 'zh-CN'), 'en')
  assert.equal(resolveLanguage('zh', 'en-US'), 'zh')
  assert.equal(resolveLanguage('auto', 'zh-CN', 'en-US'), 'zh')
  assert.equal(resolveLanguage('auto', 'en-US', 'zh-CN'), 'en')
  assert.equal(resolveLanguage('auto', '', 'zh-TW'), 'zh')
  assert.equal(resolveLanguage('auto', null, 'fr-FR'), 'en')

  // First click from auto always switches immediately to the opposite language
  assert.equal(nextLanguagePreference('auto', 'zh'), 'en')
  assert.equal(nextLanguagePreference('en', 'zh'), 'zh')
  assert.equal(nextLanguagePreference('zh', 'zh'), 'auto')

  assert.equal(nextLanguagePreference('auto', 'en'), 'zh')
  assert.equal(nextLanguagePreference('zh', 'en'), 'en')
  assert.equal(nextLanguagePreference('en', 'en'), 'auto')
})

test('status bar and tooltip format cleanly in English and Chinese with zero CJK in English', () => {
  const s = makeSession()

  const enBar = formatStatusBarText(s, 'session', false, 'en')
  assert.equal(enBar, '12.4k tokens • 82% cache │ 5 turns │ TTFT 1.2s │ 68.0 tok/s')
  assert.doesNotMatch(enBar, CJK_RE)

  const enBarSingle = formatStatusBarText(makeSession({ turnCount: 1 }), 'session', true, 'en')
  assert.equal(enBarSingle, '[CC] 12.4k tokens • 82% cache │ 1 turn │ TTFT 1.2s │ 68.0 tok/s')
  assert.doesNotMatch(enBarSingle, CJK_RE)

  const enIdle = formatStatusBarText(null, 'session', false, 'en')
  assert.equal(enIdle, '0 tokens • 0% cache │ 0 turns │ TTFT -- │ -- tok/s')
  assert.doesNotMatch(enIdle, CJK_RE)

  const zhBar = formatStatusBarText(s, 'session', false, 'zh')
  assert.equal(zhBar, '12.4k tokens • 82% 缓存 │ 5 回合 │ TTFT 1.2s │ 68.0 tok/s')

  const zhIdle = formatStatusBarText(null, 'session', false, 'zh')
  assert.equal(zhIdle, '0 tokens • 0% 缓存 │ 0 回合 │ TTFT -- │ -- tok/s')

  const enTipActive = buildStatusBarTooltip(s, 'session', 'workspace-recent', 'sidebar', 'demo', 'en')
  assert.match(enTipActive, /Claude Code · claude-sonnet-4-5 \| In 2\.2k \/ Cache 10\.0k \/ Out 200 · Avg 68\.0 tok\/s · Click to toggle panel/)
  assert.doesNotMatch(enTipActive, CJK_RE)

  const enTipPopover = buildStatusBarTooltip(null, 'session', 'workspace-empty', 'popover', 'my-ws', 'en')
  assert.equal(enTipPopover, 'No turns yet (my-ws) · Click to toggle popover')
  assert.doesNotMatch(enTipPopover, CJK_RE)

  const enTipNone = buildStatusBarTooltip(null, 'session', 'global-fallback', 'sidebar', undefined, 'en')
  assert.equal(enTipNone, 'No recent session detected · Click to toggle panel')
  assert.doesNotMatch(enTipNone, CJK_RE)

  const zhTipActive = buildStatusBarTooltip(s, 'session', 'workspace-recent', 'popover', 'demo', 'zh')
  assert.match(zhTipActive, /入 2\.2k \/ 缓 10\.0k \/ 出 200/)
  assert.match(zhTipActive, /点击展开\/收起上方浮窗/)
})

test('relative time formatting works in English and Chinese', () => {
  const now = 1_700_000_000_000
  assert.equal(formatRelativeTime(null, 'en', now), '--')
  assert.equal(formatRelativeTime(now - 3_000, 'en', now), 'just now')
  assert.equal(formatRelativeTime(now - 25_000, 'en', now), '25s ago')
  assert.equal(formatRelativeTime(now - 5 * 60_000, 'en', now), '5m ago')
  assert.equal(formatRelativeTime(now - 3 * 3_600_000, 'en', now), '3h ago')
  assert.equal(formatRelativeTime(now - 2 * 86_400_000, 'en', now), '2d ago')

  assert.equal(formatRelativeTime(now - 3_000, 'zh', now), '刚刚')
  assert.equal(formatRelativeTime(now - 25_000, 'zh', now), '25秒前')
  assert.equal(formatRelativeTime(now - 5 * 60_000, 'zh', now), '5分钟前')
  assert.equal(formatRelativeTime(now - 3 * 3_600_000, 'zh', now), '3小时前')
  assert.equal(formatRelativeTime(now - 2 * 86_400_000, 'zh', now), '2天前')
})

test('panel i18n dictionary has matching keys and zero CJK characters in English outputs', () => {
  const i18n = loadPanelI18n()
  assert.ok(i18n && i18n.DICT)

  const zhKeys = Object.keys(i18n.DICT.zh).sort()
  const enKeys = Object.keys(i18n.DICT.en).sort()
  assert.deepEqual(enKeys, zhKeys)

  const collectStrings = (obj: unknown, out: string[] = []): string[] => {
    if (typeof obj === 'string') {
      out.push(obj)
    } else if (Array.isArray(obj)) {
      for (const item of obj) collectStrings(item, out)
    } else if (obj && typeof obj === 'object') {
      for (const v of Object.values(obj)) collectStrings(v, out)
    }
    return out
  }

  for (const nestedKey of ['followMode', 'themeLabels', 'themeTitles']) {
    assert.deepEqual(
      Object.keys(i18n.DICT.en[nestedKey]).sort(),
      Object.keys(i18n.DICT.zh[nestedKey]).sort()
    )
  }

  const enStrings = collectStrings(i18n.DICT.en)
  assert.ok(enStrings.length > 50)
  for (const s of enStrings) {
    assert.doesNotMatch(s, CJK_RE, `Stray CJK found in English dictionary string: ${s}`)
  }

  // Test every dynamic English formatter for zero stray CJK
  const now = 1_700_000_000_000
  const dynamicOutputs = [
    i18n.formatRelativeTime(now - 2000, 'en', now),
    i18n.formatRelativeTime(now - 45_000, 'en', now),
    i18n.formatRelativeTime(now - 5 * 60_000, 'en', now),
    i18n.formatRelativeTime(now - 4 * 3_600_000, 'en', now),
    i18n.formatRelativeTime(now - 3 * 86_400_000, 'en', now),
    i18n.formatCacheShort(82, 'en'),
    i18n.formatTurnsShort(0, 'en'),
    i18n.formatTurnsShort(1, 'en'),
    i18n.formatTurnsShort(5, 'en'),
    i18n.formatSessionsTurns(1, 1, 'en'),
    i18n.formatSessionsTurns(4, 12, 'en'),
    i18n.formatStreakDays(7, 'en'),
    i18n.formatHeatmapSummary('all', '1.2M', 15, 'en'),
    i18n.formatHeatmapSummary('90d', '500k', 1, 'en'),
    i18n.formatHeatmapSummary('30d', '100k', 10, 'en'),
    i18n.formatHeatmapSummary('7d', '20k', 3, 'en'),
    i18n.formatHeatmapDayTip({ date: '2026-12-11', totalTokens: 5000, sessions: 1, turns: 3 }, '5.0k', 'en'),
    i18n.formatHeatmapDayTip({ date: '2026-12-11', totalTokens: 0, sessions: 0, turns: 0 }, '0', 'en'),
    i18n.formatHeatmapDayTitle({ date: '2026-12-11', totalTokens: 5000, sessions: 2, turns: 1 }, '5.0k', 'en'),
    i18n.formatOtherBucket(3, 'en'),
    i18n.formatTurnSummary(10, 24, 'en'),
    i18n.formatSessionCount(0, 'en'),
    i18n.formatSessionCount(1, 'en'),
    i18n.formatSessionCount(8, 'en'),
    i18n.formatEmptyWorkspaceTitle('alpha', 'en'),
    i18n.formatEmptyWorkspaceTitle('', 'en'),
    i18n.formatSessionMeta('12.4k', 82, 5, '68.0 tok/s', 'en'),
    i18n.formatLangButton('auto', 'en', 'en').label,
    i18n.formatLangButton('auto', 'en', 'en').title,
    i18n.formatLangButton('en', 'en', 'zh').label,
    i18n.formatLangButton('en', 'en', 'zh').title,
    i18n.formatLangButton('en', 'en', 'en').title,
    i18n.translateProjectName('__unassigned__', '未归属项目', 'en'),
    i18n.translateModelName('未知模型', 'en'),
    i18n.translateSessionTitle('未命名会话', 'sess-1', 'en'),
    i18n.translateSessionTitle('用户消息', 'sess-1', 'en')
  ]

  for (const out of dynamicOutputs) {
    assert.doesNotMatch(out, CJK_RE, `Stray CJK found in English formatted output: ${out}`)
  }

  assert.equal(i18n.translateProjectName('__unassigned__', '未归属项目', 'en'), 'Unassigned')
  assert.equal(i18n.translateProjectName('__unassigned__', '未归属项目', 'zh'), '未归属项目')
  assert.equal(i18n.translateModelName('未知模型', 'en'), 'Unknown model')
  assert.equal(i18n.translateSessionTitle('未命名会话', 's1', 'en'), 'Untitled Session')
  assert.equal(i18n.translateSessionTitle('用户消息', 's1', 'en'), 'User message')
})

test('worker setLanguage and reportHostLocale RPCs sync settings, status bar, and panel state', async () => {
  const settingsStore: Record<string, unknown> = {
    language: 'auto',
    enableAntigravity: false,
    enableClaude: false,
    enableCodex: false,
    enableOpenCode: false,
    enableGemini: false,
    enablePi: false,
    enableHermes: false
  }
  const rpcHandlers = new Map<string, (input: unknown) => Promise<unknown>>()
  const postedEvents: Array<{ event: string; payload: any }> = []
  const statusUpdates: Array<{ text?: string; tooltip?: string }> = []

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
      handle: (name: string, fn: (input: unknown) => Promise<unknown>) => {
        rpcHandlers.set(name, fn)
        return { dispose() {} }
      },
      post: (event: string, payload: unknown) => {
        postedEvents.push({ event, payload })
      }
    },
    commands: {
      register: () => ({ dispose() {} })
    },
    events: {
      on: () => ({ dispose() {} })
    },
    host: {
      has: (method: string) => method === 'statusBar.update',
      call: async (method: string, params: any) => {
        if (method === 'statusBar.update') {
          statusUpdates.push({ text: params.text, tooltip: params.tooltip })
        }
        return { ok: true }
      }
    },
    log: () => undefined
  }

  activate(mockOrca)
  try {
    const getState = rpcHandlers.get('getState')!
    const setLanguage = rpcHandlers.get('setLanguage')!
    const reportHostLocale = rpcHandlers.get('reportHostLocale')!
    assert.ok(getState && setLanguage && reportHostLocale)

    const initial = (await getState(undefined)) as MetricsStatePayload
    assert.equal(initial.config.language, 'auto')
    assert.ok(initial.resolvedLanguage === 'en' || initial.resolvedLanguage === 'zh')

    // Host reports en-US -> auto resolves to en and updates status bar + broadcasts
    const hostEn = (await reportHostLocale({ locale: 'en-US' })) as { ok: boolean; resolvedLanguage: string }
    assert.equal(hostEn.ok, true)
    assert.equal(hostEn.resolvedLanguage, 'en')
    const afterEn = (await getState(undefined)) as MetricsStatePayload
    assert.equal(afterEn.resolvedLanguage, 'en')
    assert.match(afterEn.statusBarText, /0% cache │ 0 turns/)
    assert.doesNotMatch(afterEn.statusBarText, CJK_RE)

    // Explicit setLanguage -> zh persists to settings and updates status bar immediately
    const zhState = (await setLanguage({ language: 'zh' })) as MetricsStatePayload
    assert.equal(settingsStore.language, 'zh')
    assert.equal(zhState.config.language, 'zh')
    assert.equal(zhState.resolvedLanguage, 'zh')
    assert.match(zhState.statusBarText, /0% 缓存 │ 0 回合/)

    // Explicit setLanguage -> en persists to settings and updates status bar & tooltip with zero CJK
    const enState = (await setLanguage({ language: 'en' })) as MetricsStatePayload
    assert.equal(settingsStore.language, 'en')
    assert.equal(enState.config.language, 'en')
    assert.equal(enState.resolvedLanguage, 'en')
    assert.match(enState.statusBarText, /0% cache │ 0 turns/)
    assert.doesNotMatch(enState.statusBarText, CJK_RE)
    const lastBarUpdate = statusUpdates[statusUpdates.length - 1]
    assert.ok(lastBarUpdate?.text && lastBarUpdate?.tooltip)
    assert.doesNotMatch(lastBarUpdate.text, CJK_RE)
    assert.doesNotMatch(lastBarUpdate.tooltip, CJK_RE)

    // Reporting zh-CN while explicit language is 'en' must NOT override 'en'
    const hostZh = (await reportHostLocale({ locale: 'zh-CN' })) as { ok: boolean; resolvedLanguage: string }
    assert.equal(hostZh.resolvedLanguage, 'en')

    // Switching back to 'auto' immediately picks up the remembered zh-CN host locale
    const autoState = (await setLanguage({ language: 'auto' })) as MetricsStatePayload
    assert.equal(settingsStore.language, 'auto')
    assert.equal(autoState.config.language, 'auto')
    assert.equal(autoState.resolvedLanguage, 'zh')
    assert.match(autoState.statusBarText, /0% 缓存 │ 0 回合/)

    assert.ok(postedEvents.some((e) => e.event === 'metrics.updated' && e.payload?.resolvedLanguage === 'en'))
    assert.ok(postedEvents.some((e) => e.event === 'metrics.updated' && e.payload?.resolvedLanguage === 'zh'))
  } finally {
    deactivate()
  }
})
