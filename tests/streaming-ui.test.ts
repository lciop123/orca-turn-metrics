import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import type { SessionMetrics } from '../src/protocol.ts'
import activate, { computePollDelayMs, deactivate } from '../src/worker.ts'

function loadPanelUI(opts: { reducedMotion?: boolean; hidden?: boolean } = {}) {
  const repoDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const i18nCode = fs.readFileSync(path.join(repoDir, 'panel', 'i18n.js'), 'utf8')
  const appCode = fs.readFileSync(path.join(repoDir, 'panel', 'app.js'), 'utf8')

  const makeNode = (id = '') => {
    const classes = new Set<string>()
    const attrs = new Map<string, string>()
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
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      querySelectorAll: () => [],
      querySelector: () => null,
      appendChild: (c: any) => {
        if (c.parentNode) {
          const prevIdx = c.parentNode.children.indexOf(c)
          if (prevIdx >= 0) c.parentNode.children.splice(prevIdx, 1)
        }
        c.parentNode = node
        node.children.push(c)
        return c
      },
      insertBefore: (c: any, ref: any) => {
        if (c.parentNode) {
          const prevIdx = c.parentNode.children.indexOf(c)
          if (prevIdx >= 0) c.parentNode.children.splice(prevIdx, 1)
        }
        c.parentNode = node
        if (!ref) {
          node.children.push(c)
        } else {
          const idx = node.children.indexOf(ref)
          if (idx >= 0) node.children.splice(idx, 0, c)
          else node.children.push(c)
        }
        return c
      },
      remove: () => {
        if (!node.parentNode) return
        const idx = node.parentNode.children.indexOf(node)
        if (idx >= 0) node.parentNode.children.splice(idx, 1)
        node.parentNode = null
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
  const docEl = makeNode('html')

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
    matchMedia: (q: string) => ({
      matches: q.includes('reduced-motion') ? Boolean(opts.reducedMotion) : false,
      addEventListener: () => undefined,
      removeEventListener: () => undefined
    }),
    navigator: { language: 'en-US', languages: ['en-US'] },
    localStorage: { getItem: () => null, setItem: () => undefined },
    getComputedStyle: () => ({ getPropertyValue: () => '', visibility: 'visible', color: 'rgb(0,0,0)' }),
    document: {
      documentElement: docEl,
      title: '',
      hidden: Boolean(opts.hidden),
      visibilityState: opts.hidden ? 'hidden' : 'visible',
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
    innerWidth: 400,
    innerHeight: 600
  }
  sandbox.window = sandbox
  sandbox.globalThis = sandbox

  vm.runInNewContext(i18nCode, sandbox, { filename: 'panel/i18n.js' })
  vm.runInNewContext(appCode, sandbox, { filename: 'panel/app.js' })

  return { ui: sandbox.TurnMetricsUI, makeNode }
}

test('MetricTweener smoothly interpolates with ease-out, retargets mid-flight without jitter, and respects reduced-motion/hidden', () => {
  const { ui } = loadPanelUI()

  assert.equal(ui.easeOutCubic(0), 0)
  assert.equal(ui.easeOutCubic(1), 1)
  assert.ok(ui.easeOutCubic(0.5) > 0.85 && ui.easeOutCubic(0.5) < 0.9)

  let fakeNow = 100
  let nextRafId = 1
  const scheduled = new Map<number, (ts: number) => void>()
  let reduced = false
  let hidden = false

  const tweener = ui.createMetricTweener({
    now: () => fakeNow,
    requestAnimationFrame: (cb: (ts: number) => void) => {
      const id = nextRafId++
      scheduled.set(id, cb)
      return id
    },
    cancelAnimationFrame: (id: number) => {
      scheduled.delete(id)
    },
    isReducedMotion: () => reduced,
    isHidden: () => hidden,
    hasRealRaf: true
  })

  const stepFrame = (advanceMs: number) => {
    fakeNow += advanceMs
    const cbs = [...scheduled.entries()]
    scheduled.clear()
    for (const [, cb] of cbs) cb(fakeNow)
  }

  const node = { textContent: '' }

  // 1. Animate 0 -> 1000 over 200ms
  tweener.setNumber('tok', node, 1000, (v: number) => `${Math.round(v)} tokens`, { duration: 200 })
  assert.equal(tweener.getActiveCount(), 1)
  assert.equal(scheduled.size, 1)

  stepFrame(100) // t = 0.5 -> easeOutCubic(0.5) = 0.875 -> 875
  assert.equal(node.textContent, '875 tokens')
  assert.equal(tweener.getActiveCount(), 1)

  // 2. Rapid update mid-flight: retarget 875 -> 2000 smoothly (single RAF loop, no jump back to 0)
  tweener.setNumber('tok', node, 2000, (v: number) => `${Math.round(v)} tokens`, { duration: 200 })
  assert.equal(scheduled.size, 1)
  const st = tweener.getState('tok')
  assert.equal(Math.round(st.from), 875)

  stepFrame(100) // halfway from 875 to 2000 -> 875 + 1125 * 0.875 = 1859.375
  assert.equal(node.textContent, '1859 tokens')

  stepFrame(120) // completed
  assert.equal(node.textContent, '2000 tokens')
  assert.equal(tweener.getActiveCount(), 0)
  assert.equal(scheduled.size, 0)

  // 3. Unchanged value does NOT trigger a new RAF loop (zero jitter), but still updates formatter on lang switch
  tweener.setNumber('tok', node, 2000, (v: number) => `${Math.round(v)} 令牌`, { duration: 200 })
  assert.equal(node.textContent, '2000 令牌')
  assert.equal(scheduled.size, 0)

  // 4. Reduced motion snaps immediately without scheduling RAF
  reduced = true
  tweener.setNumber('tok', node, 5000, (v: number) => `${Math.round(v)} tokens`, { duration: 300 })
  assert.equal(node.textContent, '5000 tokens')
  assert.equal(scheduled.size, 0)
  reduced = false

  // 5. Hidden tab snaps mid-flight tween and cancels RAF
  tweener.setNumber('tok', node, 8000, (v: number) => `${Math.round(v)} tokens`, { duration: 300 })
  assert.equal(scheduled.size, 1)
  hidden = true
  tweener.snapAll()
  assert.equal(node.textContent, '8000 tokens')
  assert.equal(scheduled.size, 0)
  assert.equal(tweener.getActiveCount(), 0)

  // 6. Null resets cleanly to fallback
  hidden = false
  tweener.setNumber('tok', node, null, (v: number) => `${v}`, { fallback: '--' })
  assert.equal(node.textContent, '--')
  assert.equal(tweener.getState('tok'), null)
})

test('reconcileKeyedChildren preserves DOM node identity and avoids redundant moves when order is stable', () => {
  const { ui, makeNode } = loadPanelUI()
  const parent = makeNode('list')

  let insertBeforeCalls = 0
  const origInsertBefore = parent.insertBefore
  parent.insertBefore = (c: any, ref: any) => {
    insertBeforeCalls++
    return origInsertBefore(c, ref)
  }

  // Start with a placeholder empty node
  const empty = makeNode('empty')
  parent.appendChild(empty)
  assert.equal(parent.children.length, 1)

  const initial = [
    { id: 'a', val: 1 },
    { id: 'b', val: 2 },
    { id: 'c', val: 3 }
  ]

  const createdNodes: any[] = []
  const run = (items: Array<{ id: string; val: number }>) =>
    ui.reconcileKeyedChildren(
      parent,
      items,
      (x: any) => x.id,
      () => {
        const n = makeNode()
        createdNodes.push(n)
        return n
      },
      (n: any, item: any) => {
        n.textContent = `${item.id}:${item.val}`
      }
    )

  run(initial)
  assert.equal(parent.children.length, 3)
  assert.equal(createdNodes.length, 3)
  const [nodeA, nodeB, nodeC] = parent.children
  assert.equal(nodeA.textContent, 'a:1')

  // Second render with updated values in same order -> ZERO insertBefore calls and exact same node references!
  insertBeforeCalls = 0
  run([
    { id: 'a', val: 10 },
    { id: 'b', val: 20 },
    { id: 'c', val: 30 }
  ])
  assert.equal(insertBeforeCalls, 0)
  assert.equal(createdNodes.length, 3)
  assert.strictEqual(parent.children[0], nodeA)
  assert.strictEqual(parent.children[1], nodeB)
  assert.strictEqual(parent.children[2], nodeC)
  assert.equal(nodeB.textContent, 'b:20')

  // Reorder + remove 'b' + add 'd' -> preserves nodeC & nodeA identity, creates only nodeD
  run([
    { id: 'c', val: 31 },
    { id: 'd', val: 40 },
    { id: 'a', val: 11 }
  ])
  assert.equal(parent.children.length, 3)
  assert.equal(createdNodes.length, 4)
  assert.strictEqual(parent.children[0], nodeC)
  assert.strictEqual(parent.children[2], nodeA)
  assert.equal(parent.children[1].textContent, 'd:40')
})

test('computePollDelayMs speeds up to 1s during active streaming turns and returns to configured cadence when idle', () => {
  const idleSession: SessionMetrics = {
    key: 'claude:s1',
    source: 'claude',
    sessionId: 's1',
    title: 'Idle',
    updatedAt: Date.now(),
    running: false,
    turnCount: 2,
    totals: { input: 10, cached: 0, cacheWrite: 0, output: 10, reasoning: 0, totalTokens: 20, cachePct: 0 },
    latestTurn: {
      turnIndex: 2,
      startedAt: 100,
      endedAt: 200,
      input: 10,
      cached: 0,
      cacheWrite: 0,
      output: 10,
      reasoning: 0,
      ttftMs: 50,
      genMs: 50,
      durMs: 100,
      tps: 200,
      live: false
    },
    latestContext: null,
    avgTps: 200,
    avgTtftMs: 50,
    turns: []
  }

  assert.equal(computePollDelayMs(3, null), 3000)
  assert.equal(computePollDelayMs(5, idleSession), 5000)
  assert.equal(computePollDelayMs(1, idleSession), 2000) // min 2s floor
  assert.equal(computePollDelayMs(3, { ...idleSession, running: true }), 1000)
  assert.equal(
    computePollDelayMs(10, {
      ...idleSession,
      running: false,
      latestTurn: { ...idleSession.latestTurn!, live: true }
    }),
    1000
  )
})

test('worker settings.onDidChange honors stopped guard after deactivate() while syncSettings is in flight', async () => {
  let resolveSettings!: (v: Record<string, unknown>) => void
  let settingsCalls = 0
  const settingsListeners: Array<() => void> = []
  let statusCallsAfterDeactivate = 0
  let postCallsAfterDeactivate = 0
  let deactivated = false

  const mockOrca: any = {
    api: { major: 1, minor: 10 },
    settings: {
      get: () => {
        settingsCalls++
        if (settingsCalls === 1) {
          return Promise.resolve({
            language: 'en',
            enableAntigravity: false,
            enableClaude: false,
            enableCodex: false,
            enableOpenCode: false,
            enableGemini: false,
            enablePi: false,
            enableHermes: false
          })
        }
        return new Promise((resolve) => {
          resolveSettings = resolve
        })
      },
      set: async () => undefined,
      onDidChange: (fn: () => void) => {
        settingsListeners.push(fn)
        return { dispose() {} }
      }
    },
    panels: {
      handle: () => ({ dispose() {} }),
      post: () => {
        if (deactivated) postCallsAfterDeactivate++
      }
    },
    commands: { register: () => ({ dispose() {} }) },
    events: { on: () => ({ dispose() {} }) },
    host: {
      has: (m: string) => m === 'statusBar.update',
      call: async () => {
        if (deactivated) statusCallsAfterDeactivate++
        return { ok: true }
      }
    },
    log: () => undefined
  }

  activate(mockOrca)
  await new Promise((r) => setTimeout(r, 30))

  // Trigger settings.onDidChange whose syncSettings() resolves AFTER deactivate()
  for (const fn of settingsListeners) fn()
  deactivated = true
  deactivate()
  resolveSettings({ language: 'zh' })
  await new Promise((r) => setTimeout(r, 40))

  assert.equal(statusCallsAfterDeactivate, 0)
  assert.equal(postCallsAfterDeactivate, 0)
})
