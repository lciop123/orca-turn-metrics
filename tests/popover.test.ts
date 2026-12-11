import assert from 'node:assert/strict'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  buildWindowsLaunchScript,
  computePopoverBounds,
  createPopoverController,
  findChromiumBinary,
  resolvePopoverDataDir
} from '../src/popover.ts'

function rawHttpRequest(opts: {
  port: number
  method: string
  path: string
  headers?: Record<string, string>
  body?: string
}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: opts.port,
        method: opts.method,
        path: opts.path,
        headers: opts.headers
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          resolve({
            status: res.statusCode || 0,
            body: Buffer.concat(chunks).toString('utf8')
          })
        })
      }
    )
    req.on('error', reject)
    if (opts.body) req.write(opts.body)
    req.end()
  })
}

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

test('resolvePopoverDataDir uses user-private locations instead of shared os.tmpdir()', () => {
  const tmp = os.tmpdir()

  const winDir = resolvePopoverDataDir(
    'win32',
    { LOCALAPPDATA: 'C:\\Users\\Alice Smith\\AppData\\Local' },
    'C:\\Users\\Alice Smith'
  )
  assert.ok(winDir.includes('AppData') && winDir.includes('orca-turn-metrics'))
  assert.ok(!winDir.startsWith(tmp))

  const macDir = resolvePopoverDataDir('darwin', {}, '/Users/alice')
  assert.ok(macDir.includes('Library') && macDir.includes('Caches'))

  const linuxDir = resolvePopoverDataDir('linux', { XDG_CACHE_HOME: '/home/alice/.cache' }, '/home/alice')
  assert.ok(linuxDir.includes('.cache') && linuxDir.includes('orca-turn-metrics'))
  assert.ok(!linuxDir.startsWith('/tmp'))
})

test('buildWindowsLaunchScript safely quotes hostile paths, omits token from script, and verifies DLL SHA-256', () => {
  const hostileProfile = "C:\\Users\\Alice O'Brien $env:TEMP $(calc) `n\\AppData\\Local\\orca-turn-metrics\\popover\\profile"
  const hostileBrowser = "C:\\Program Files\\Alice's Browser $1\\chrome.exe"
  const hostileTag = "TM-a'b$(whoami)"
  const dllSha = 'ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789'

  const lightScript = buildWindowsLaunchScript({
    browserPath: hostileBrowser,
    profileDir: hostileProfile,
    windowTag: hostileTag,
    dllPath: "C:\\Users\\Alice O'Brien\\AppData\\Local\\orca-turn-metrics\\popover\\win32-helper.dll",
    expectedDllSha256: dllSha,
    resolvedTheme: 'light'
  })

  // Single-quoted variable bindings with doubled single quotes; zero double-quoted interpolation
  assert.match(lightScript, /\$browserPath = 'C:\\Program Files\\Alice''s Browser \$1\\chrome\.exe'/)
  assert.match(
    lightScript,
    /\$profileDir = 'C:\\Users\\Alice O''Brien \$env:TEMP \$\(calc\) `n\\AppData\\Local\\orca-turn-metrics\\popover\\profile'/
  )
  assert.match(lightScript, /\$windowTag = 'TM-a''b\$\(whoami\)'/)
  assert.match(lightScript, /\$popoverUrl = \$env:TURN_METRICS_POPOVER_URL/)
  assert.doesNotMatch(lightScript, /--app="[^"]*"/)
  assert.doesNotMatch(lightScript, /--user-data-dir="[^"]*"/)
  assert.doesNotMatch(lightScript, /--force-dark-mode/)
  assert.doesNotMatch(lightScript, /Start-Process/)

  // Uses ProcessStartInfo + Win32 argv quoting helper
  assert.match(lightScript, /function Quote-Win32Arg/)
  assert.match(lightScript, /ProcessStartInfo/)

  // Verifies DLL SHA-256 before Add-Type -Path
  assert.match(lightScript, new RegExp(`\\$expectedDllSha256 = '${dllSha}'`))
  assert.match(lightScript, /Get-FileHash -Algorithm SHA256 -LiteralPath \$dllPath/)
  assert.match(lightScript, /if \(\$actualHash -eq \$expectedDllSha256\)/)

  // Theme adaptation
  assert.match(lightScript, /\$themeSetting = 'light'/)
  assert.match(lightScript, /0x00E6DAD0/)

  const darkScript = buildWindowsLaunchScript({
    browserPath: 'C:\\chrome.exe',
    profileDir: 'C:\\profile',
    windowTag: 'TM-2',
    dllPath: 'C:\\win32.dll',
    resolvedTheme: 'dark'
  })
  assert.match(darkScript, /\$themeSetting = 'dark'/)
  assert.match(darkScript, /0x00503324/)

  const autoScript = buildWindowsLaunchScript({
    browserPath: 'C:\\chrome.exe',
    profileDir: 'C:\\profile',
    windowTag: 'TM-3',
    dllPath: 'C:\\win32.dll',
    resolvedTheme: 'auto'
  })
  assert.match(autoScript, /\$themeSetting = 'auto'/)
  assert.match(autoScript, /AppsUseLightTheme/)
})

test('createPopoverController enforces Host/Origin, header-only RPC auth, malformed URL 400, and SSE lifecycle', async () => {
  const panelDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'panel')
  let launchedUrl = ''
  const ctrl = createPopoverController({
    panelDir,
    getTheme: () => ({ panelTheme: 'light', hostTheme: 'light' }),
    getLocale: () => ({ language: 'en', hostLocale: 'en-US' }),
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
    const port = Number(u.port)
    const token = u.searchParams.get('token') || ''
    assert.ok(token.length >= 16)
    assert.equal(u.searchParams.get('mode'), 'popover')
    assert.equal(u.searchParams.get('theme'), 'light')
    assert.equal(u.searchParams.get('hostTheme'), 'light')
    assert.equal(u.searchParams.get('lang'), 'en')
    assert.equal(u.searchParams.get('hostLocale'), 'en-US')

    // 1. DNS rebinding protection: bad Host header rejected with 403
    const badHost = await rawHttpRequest({
      port,
      method: 'GET',
      path: `/?token=${encodeURIComponent(token)}`,
      headers: { Host: 'evil.example:1234' }
    })
    assert.equal(badHost.status, 403)

    // 2. Malformed URL returns 400 Bad Request without crashing server
    const badUrl = await rawHttpRequest({
      port,
      method: 'GET',
      path: 'http://[::1',
      headers: { Host: `127.0.0.1:${port}` }
    })
    assert.equal(badUrl.status, 400)

    // 3. Unauthenticated root, events & RPC must be rejected with 403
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

    // 4. POST /api/rpc must reject query-string-only token (header-only auth)
    const queryOnlyRpc = await fetch(`${u.origin}/api/rpc?token=${encodeURIComponent(token)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'getState' })
    })
    assert.equal(queryOnlyRpc.status, 403)

    // 5. Bad Origin header on POST /api/rpc and POST /api/close must be rejected with 403
    const badOriginRpc = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/api/rpc',
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: 'https://evil.example',
        'Content-Type': 'application/json',
        'x-turn-metrics-token': token
      },
      body: JSON.stringify({ name: 'getState' })
    })
    assert.equal(badOriginRpc.status, 403)

    const badOriginClose = await rawHttpRequest({
      port,
      method: 'POST',
      path: `/api/close?token=${encodeURIComponent(token)}`,
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: 'https://evil.example'
      }
    })
    assert.equal(badOriginClose.status, 403)

    // 6. Authenticated root & assets succeed with nosniff header and include v1.2 + v1.3 controls
    const okRoot = await fetch(launchedUrl)
    assert.equal(okRoot.status, 200)
    assert.equal(okRoot.headers.get('x-content-type-options'), 'nosniff')
    const html = await okRoot.text()
    assert.match(html, /heatmapGrid/)
    assert.match(html, /langBtn/)
    assert.match(html, /themeBtn/)
    assert.match(html, /histProjectsPane/)
    assert.match(html, /popoverModeBtn/)
    assert.match(html, /closePopoverBtn/)

    const okI18n = await fetch(`${u.origin}/i18n.js`)
    assert.equal(okI18n.status, 200)
    const i18nJs = await okI18n.text()
    assert.match(i18nJs, /TurnMetricsI18n/)

    const okCss = await fetch(`${u.origin}/style.css`)
    assert.equal(okCss.status, 200)
    const css = await okCss.text()
    assert.match(css, /--popover-bg:/)
    assert.match(css, /html\[data-panel-theme="light"\]/)

    // 7. Authenticated RPC with valid Origin + header succeeds
    const okRpc = await fetch(`${u.origin}/api/rpc`, {
      method: 'POST',
      headers: {
        Origin: u.origin,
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

    // 8. SSE stream clears lastOpenedAt on connect/disconnect so disconnect immediately reports isOpen() === false
    const ac = new AbortController()
    const sseRes = await fetch(`${u.origin}/api/events?token=${encodeURIComponent(token)}`, {
      signal: ac.signal
    })
    assert.equal(sseRes.status, 200)
    const reader = sseRes.body!.getReader()
    const dec = new TextDecoder()
    const firstChunk = await reader.read()
    assert.match(dec.decode(firstChunk.value), /: connected/)
    assert.equal(ctrl.isOpen(), true)

    ctrl.broadcast('theme.host', { colorScheme: 'light' })
    const themeChunk = await reader.read()
    const themeFrame = dec.decode(themeChunk.value)
    assert.match(themeFrame, /event: theme\.host/)
    assert.match(themeFrame, /"colorScheme":"light"/)

    ctrl.broadcast('locale.host', { locale: 'en-US' })
    const localeChunk = await reader.read()
    const localeFrame = dec.decode(localeChunk.value)
    assert.match(localeFrame, /event: locale\.host/)
    assert.match(localeFrame, /"locale":"en-US"/)

    // Aborting SSE client immediately clears open state even within 1.8s of open()
    ac.abort()
    for (let i = 0; i < 20 && ctrl.isOpen(); i++) {
      await new Promise((r) => setTimeout(r, 25))
    }
    assert.equal(ctrl.isOpen(), false)
  } finally {
    await ctrl.dispose()
  }
})

test('createPopoverController deduplicates concurrent open() calls and blocks post-dispose launches', async () => {
  const panelDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'panel')
  let launchCount = 0
  const ctrl = createPopoverController({
    panelDir,
    rpc: async () => ({}),
    launcher: async () => {
      launchCount++
      await new Promise((r) => setTimeout(r, 40))
    }
  })

  try {
    const [r1, r2, r3] = await Promise.all([ctrl.open(), ctrl.open(), ctrl.open()])
    assert.equal(r1.ok, true)
    assert.equal(r2.ok, true)
    assert.equal(r3.ok, true)
    assert.equal(launchCount, 1)
  } finally {
    await ctrl.dispose()
  }

  const afterDispose = await ctrl.open()
  assert.equal(afterDispose.ok, false)
  assert.equal(afterDispose.reason, 'disposed')
  assert.equal(launchCount, 1)
})
