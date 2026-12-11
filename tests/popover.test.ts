import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  buildWindowsLaunchScript,
  computePopoverBounds,
  createPopoverController,
  findChromiumBinary
} from '../src/popover.ts'

test('computePopoverBounds places popover directly above bottom status bar click', () => {
  const workArea = { left: 0, top: 0, right: 1920, bottom: 1040 }
  const orcaWin = { left: 100, top: 40, right: 1700, bottom: 1020 }

  // User clicked status bar item near bottom-center of Orca window
  const bounds = computePopoverBounds({
    cursorX: 900,
    cursorY: 1004,
    anchorRect: orcaWin,
    workArea
  })

  assert.equal(bounds.width, 860)
  assert.equal(bounds.height, 590)
  // Horizontally centered around cursorX=900 -> 900 - 430 = 470
  assert.equal(bounds.x, 470)
  // Vertically resting above Orca's bottom status bar
  assert.ok(bounds.y + bounds.height <= orcaWin.bottom - 38)
  assert.ok(bounds.y >= workArea.top + 12)
})

test('computePopoverBounds anchors above Orca bottom bar when triggered from sidebar/top', () => {
  const workArea = { left: 0, top: 0, right: 1920, bottom: 1040 }
  const orcaWin = { left: 200, top: 60, right: 1600, bottom: 1000 }

  // Triggered from top-right sidebar button (cursorY=120, not near bottom bar)
  const bounds = computePopoverBounds({
    cursorX: 1520,
    cursorY: 120,
    anchorRect: orcaWin,
    workArea
  })

  // Centered horizontally inside Orca window: 200 + (1400 - 860) / 2 = 470
  assert.equal(bounds.x, 470)
  // Still anchored right above Orca's bottom bar
  assert.equal(bounds.y, 1000 - 46 - 590)
})

test('computePopoverBounds clamps cleanly inside small screens and multi-monitor offsets', () => {
  const secondMonitor = { left: 1920, top: 0, right: 2720, bottom: 600 }
  const bounds = computePopoverBounds({
    cursorX: 2690,
    cursorY: 590,
    anchorRect: secondMonitor,
    workArea: secondMonitor
  })

  assert.ok(bounds.width <= 800 - 24)
  assert.ok(bounds.height <= 600 - 72)
  assert.ok(bounds.x >= secondMonitor.left + 12)
  assert.ok(bounds.x + bounds.width <= secondMonitor.right - 12)
  assert.ok(bounds.y >= secondMonitor.top + 12)
  assert.ok(bounds.y + bounds.height <= secondMonitor.bottom - 38)
})

test('findChromiumBinary discovers Edge or Chrome on win32/darwin/linux', () => {
  const edgeWin = findChromiumBinary(
    'win32',
    { 'ProgramFiles(x86)': 'C:\\Program Files (x86)' },
    (p) => p.endsWith('msedge.exe')
  )
  assert.ok(edgeWin && edgeWin.endsWith('msedge.exe'))

  const chromeMac = findChromiumBinary('darwin', {}, (p) => p.includes('Google Chrome'))
  assert.ok(chromeMac && chromeMac.includes('Google Chrome'))

  const none = findChromiumBinary('linux', {}, () => false)
  assert.equal(none, null)
})

test('buildWindowsLaunchScript adapts DWM dark/light/auto mode and omits --force-dark-mode', () => {
  const base = {
    browserPath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    url: 'http://127.0.0.1:43210/?mode=popover&token=abc&wtag=TM-1',
    profileDir: 'C:\\Temp\\profile',
    windowTag: 'TM-1',
    dllPath: 'C:\\Temp\\win32.dll'
  }

  const lightScript = buildWindowsLaunchScript({ ...base, resolvedTheme: 'light' })
  assert.match(lightScript, /\$themeSetting = 'light'/)
  assert.doesNotMatch(lightScript, /--force-dark-mode/)
  assert.match(lightScript, /0x00E6DAD0/)

  const darkScript = buildWindowsLaunchScript({ ...base, resolvedTheme: 'dark' })
  assert.match(darkScript, /\$themeSetting = 'dark'/)
  assert.doesNotMatch(darkScript, /--force-dark-mode/)
  assert.match(darkScript, /0x00503324/)

  const autoScript = buildWindowsLaunchScript({ ...base, resolvedTheme: 'auto' })
  assert.match(autoScript, /\$themeSetting = 'auto'/)
  assert.match(autoScript, /AppsUseLightTheme/)
})

test('createPopoverController serves authenticated panel assets, theme params, SSE and RPC over loopback', async () => {
  const panelDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'panel')
  let launchedUrl = ''
  const ctrl = createPopoverController({
    panelDir,
    getTheme: () => ({ panelTheme: 'light', hostTheme: 'light' }),
    rpc: async (name, input) => ({ echo: name, input }),
    launcher: ({ url }) => {
      launchedUrl = url
    }
  })

  try {
    const opened = await ctrl.open()
    assert.equal(opened.ok, true)
    assert.ok(launchedUrl.startsWith('http://127.0.0.1:'))

    const u = new URL(launchedUrl)
    const token = u.searchParams.get('token') || ''
    assert.ok(token.length >= 16)
    assert.equal(u.searchParams.get('mode'), 'popover')
    assert.equal(u.searchParams.get('theme'), 'light')
    assert.equal(u.searchParams.get('hostTheme'), 'light')

    // Unauthenticated root, events & RPC must be rejected with 403
    const badRoot = await fetch(`${u.origin}/`)
    assert.equal(badRoot.status, 403)
    const badEvents = await fetch(`${u.origin}/api/events`)
    assert.equal(badEvents.status, 403)
    const badRpc = await fetch(`${u.origin}/api/rpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'getState' })
    })
    assert.equal(badRpc.status, 403)

    // Authenticated root & assets succeed with nosniff header and include v1.2 + v1.3 controls
    const okRoot = await fetch(launchedUrl)
    assert.equal(okRoot.status, 200)
    assert.equal(okRoot.headers.get('x-content-type-options'), 'nosniff')
    const html = await okRoot.text()
    assert.match(html, /heatmapGrid/)
    assert.match(html, /themeBtn/)
    assert.match(html, /histProjectsPane/)
    assert.match(html, /popoverModeBtn/)
    assert.match(html, /closePopoverBtn/)

    const okCss = await fetch(`${u.origin}/style.css`)
    assert.equal(okCss.status, 200)
    const css = await okCss.text()
    assert.match(css, /--popover-bg:/)
    assert.match(css, /html\[data-panel-theme="light"\]/)

    // Authenticated RPC returns handler output
    const okRpc = await fetch(`${u.origin}/api/rpc`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-turn-metrics-token': token
      },
      body: JSON.stringify({ name: 'setTheme', input: { theme: 'dark' } })
    })
    assert.equal(okRpc.status, 200)
    const json = (await okRpc.json()) as {
      ok: boolean
      output: { echo: string; input: { theme: string } }
    }
    assert.equal(json.ok, true)
    assert.equal(json.output.echo, 'setTheme')
    assert.equal(json.output.input.theme, 'dark')

    // SSE stream delivers metrics.updated and theme.host broadcasts
    const ac = new AbortController()
    const sseRes = await fetch(`${u.origin}/api/events?token=${encodeURIComponent(token)}`, {
      signal: ac.signal
    })
    assert.equal(sseRes.status, 200)
    const reader = sseRes.body!.getReader()
    const dec = new TextDecoder()
    const firstChunk = await reader.read()
    assert.match(dec.decode(firstChunk.value), /: connected/)

    ctrl.broadcast('theme.host', { colorScheme: 'light' })
    const themeChunk = await reader.read()
    const themeFrame = dec.decode(themeChunk.value)
    assert.match(themeFrame, /event: theme\.host/)
    assert.match(themeFrame, /"colorScheme":"light"/)

    ac.abort()
    await ctrl.close()
    assert.equal(ctrl.isOpen(), false)
  } finally {
    await ctrl.dispose()
  }
})
