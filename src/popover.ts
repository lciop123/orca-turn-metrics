import { spawn, type ChildProcess } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { LanguagePreference, PanelTheme } from './protocol.ts'

export interface RectBox {
  left: number
  top: number
  right: number
  bottom: number
}

export interface PopoverBoundsInput {
  cursorX?: number | null
  cursorY?: number | null
  anchorRect?: RectBox | null
  workArea: RectBox
  preferredWidth?: number
  preferredHeight?: number
  statusBarGap?: number
}

export interface PopoverBounds {
  x: number
  y: number
  width: number
  height: number
}

export interface PopoverThemeSnapshot {
  panelTheme: PanelTheme
  hostTheme?: 'light' | 'dark' | null
}

export interface PopoverLocaleSnapshot {
  language: LanguagePreference
  hostLocale?: string | null
}

export type PopoverRpcHandler = (name: string, input: unknown) => Promise<unknown>

export interface PopoverController {
  isOpen(): boolean
  open(): Promise<{ ok: boolean; reason?: string }>
  close(): Promise<void>
  toggle(): Promise<{ action: 'opened' | 'closed' | 'fallback'; reason?: string }>
  broadcast(event: string, payload: unknown): void
  dispose(): Promise<void>
}

const DEFAULT_WIDTH = 860
const DEFAULT_HEIGHT = 590
const STATIC_FILES: Record<string, { file: string; mime: string }> = {
  '/': { file: 'index.html', mime: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', mime: 'text/html; charset=utf-8' },
  '/style.css': { file: 'style.css', mime: 'text/css; charset=utf-8' },
  '/i18n.js': { file: 'i18n.js', mime: 'text/javascript; charset=utf-8' },
  '/app.js': { file: 'app.js', mime: 'text/javascript; charset=utf-8' }
}

function clamp(v: number, min: number, max: number): number {
  if (max < min) return min
  return Math.min(max, Math.max(min, v))
}

/**
 * Resolves a user-private cache/data directory for popover profiles, ephemeral
 * launch scripts, and session-scoped helper assemblies (never shared `os.tmpdir()`).
 */
export function resolvePopoverDataDir(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir()
): string {
  if (platform === 'win32') {
    const localApp = env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local')
    return path.join(localApp, 'orca-turn-metrics', 'popover')
  }
  if (platform === 'darwin') {
    return path.join(homeDir, 'Library', 'Caches', 'orca-turn-metrics', 'popover')
  }
  const xdgCache = env.XDG_CACHE_HOME || path.join(homeDir, '.cache')
  return path.join(xdgCache, 'orca-turn-metrics', 'popover')
}

function ensurePrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(dir, 0o700)
    } catch {
      /* best-effort */
    }
  }
}

function safeUnlink(filePath: string): void {
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath)
  } catch {
    /* ignore */
  }
}

function computeFileSha256(filePath: string): string | null {
  try {
    const buf = fs.readFileSync(filePath)
    return crypto.createHash('sha256').update(buf).digest('hex').toUpperCase()
  } catch {
    return null
  }
}

/**
 * Computes floating popover window geometry anchored right above Orca's bottom
 * status bar, while staying inside the current monitor's work area.
 */
export function computePopoverBounds(input: PopoverBoundsInput): PopoverBounds {
  const wa = input.workArea
  const waW = Math.max(320, wa.right - wa.left)
  const waH = Math.max(260, wa.bottom - wa.top)
  const width = Math.min(input.preferredWidth ?? DEFAULT_WIDTH, waW - 24)
  const height = Math.min(input.preferredHeight ?? DEFAULT_HEIGHT, waH - 72)
  const gap = input.statusBarGap ?? 22

  const anchor = input.anchorRect
  const anchorW = anchor ? anchor.right - anchor.left : 0
  const anchorH = anchor ? anchor.bottom - anchor.top : 0
  const hasValidAnchor = Boolean(anchor && anchorW >= 240 && anchorH >= 200)

  const hasCursor =
    typeof input.cursorX === 'number' &&
    Number.isFinite(input.cursorX) &&
    typeof input.cursorY === 'number' &&
    Number.isFinite(input.cursorY)

  // Detect whether the trigger came from clicking near the bottom status bar
  // vs from a sidebar button or Command Palette.
  const cursorNearBottom =
    hasCursor &&
    (hasValidAnchor
      ? input.cursorY! >= anchor!.bottom - 96 && input.cursorY! <= anchor!.bottom + 24
      : input.cursorY! >= wa.bottom - 120)

  let x: number
  let y: number

  if (cursorNearBottom && hasCursor) {
    x = Math.round(input.cursorX! - width / 2)
    if (hasValidAnchor && anchorW >= width + 24) {
      x = clamp(x, anchor!.left + 12, anchor!.right - width - 12)
    }
    const bottomEdge = hasValidAnchor
      ? Math.min(input.cursorY! - gap, anchor!.bottom - 44)
      : input.cursorY! - gap
    y = Math.round(bottomEdge - height)
  } else if (hasValidAnchor) {
    x = Math.round(anchor!.left + (anchorW - width) / 2)
    y = Math.round(anchor!.bottom - 46 - height)
  } else {
    x = Math.round(wa.left + (waW - width) / 2)
    y = Math.round(wa.bottom - 48 - height)
  }

  x = Math.round(clamp(x, wa.left + 12, wa.right - width - 12))
  y = Math.round(clamp(y, wa.top + 12, wa.bottom - height - 38))
  return { x, y, width: Math.round(width), height: Math.round(height) }
}

export function findChromiumBinary(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  existsSync: (p: string) => boolean = fs.existsSync
): string | null {
  const candidates: string[] = []
  if (platform === 'win32') {
    const pf = env.ProgramFiles || 'C:\\Program Files'
    const pf86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
    const localApp = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
    // Prefer Chrome first on Windows (faster cold `--app` launch without Edge FRE overhead),
    // then fall back to built-in Microsoft Edge.
    candidates.push(
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(localApp, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(localApp, 'Chromium', 'Application', 'chrome.exe')
    )
  } else if (platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium'
    )
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/microsoft-edge',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser'
    )
  }

  for (const c of candidates) {
    try {
      if (existsSync(c)) return c
    } catch {
      /* ignore */
    }
  }
  return null
}

function windowsPowerShellPath(): string {
  const sysRoot = process.env.SystemRoot || 'C:\\Windows'
  const full = path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return fs.existsSync(full) ? full : 'powershell.exe'
}

function safeTokenEqual(expected: string, actual: string): boolean {
  if (!actual) return false
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(actual, 'utf8')
  if (a.length !== b.length) return false
  try {
    return crypto.timingSafeEqual(a, b)
  } catch {
    return false
  }
}

function readJsonBody(req: IncomingMessage, maxBytes = 65_536): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total > maxBytes) {
        reject(new Error('Body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(raw))
      } catch (err) {
        reject(err)
      }
    })
    req.on('error', reject)
  })
}

function escapePsSingleQuoted(v: string): string {
  return v.replace(/'/g, "''")
}

function resolveDwmTheme(snapshot?: PopoverThemeSnapshot): PanelTheme {
  if (!snapshot) return 'auto'
  if (snapshot.panelTheme === 'light' || snapshot.panelTheme === 'dark') {
    return snapshot.panelTheme
  }
  if (snapshot.hostTheme === 'light' || snapshot.hostTheme === 'dark') {
    return snapshot.hostTheme
  }
  return 'auto'
}

/**
 * Builds a Windows PowerShell script (run via `-File`, NOT `-EncodedCommand`) that:
 * 1. Loads a SHA-256-verified session-private Win32 P/Invoke helper assembly (or compiles it
 *    fresh inside the user-private directory and never loads an unverified DLL).
 * 2. Reads the live popover URL (containing the session token) from `$env:TURN_METRICS_POPOVER_URL`
 *    so no token is ever written to disk.
 * 3. Binds all paths/tags strictly in single-quoted PowerShell literals (zero double-quoted
 *    interpolation) and spawns Chrome/Edge via `ProcessStartInfo` with proper Win32 argv quoting.
 * 4. Polls for the popover HWND by its unique window title tag, strips the browser title bar,
 *    applies Windows 11 rounded corners + theme-matched DWM mode/border + topmost + toolwindow,
 *    and snaps it right above Orca's bottom status bar.
 */
export function buildWindowsLaunchScript(params: {
  browserPath: string
  profileDir: string
  windowTag: string
  dllPath: string
  expectedDllSha256?: string | null
  resolvedTheme?: PanelTheme
}): string {
  const browser = escapePsSingleQuoted(params.browserPath)
  const profileDir = escapePsSingleQuoted(params.profileDir)
  const windowTag = escapePsSingleQuoted(params.windowTag)
  const dllPath = escapePsSingleQuoted(params.dllPath)
  const expectedDllSha256 = escapePsSingleQuoted(
    (params.expectedDllSha256 || '').trim().toUpperCase()
  )
  const themeSetting =
    params.resolvedTheme === 'light' || params.resolvedTheme === 'dark'
      ? params.resolvedTheme
      : 'auto'

  return `$ErrorActionPreference = 'Continue'
Add-Type -AssemblyName System.Windows.Forms

$browserPath = '${browser}'
$profileDir = '${profileDir}'
$windowTag = '${windowTag}'
$dllPath = '${dllPath}'
$expectedDllSha256 = '${expectedDllSha256}'
$themeSetting = '${themeSetting}'
$popoverUrl = $env:TURN_METRICS_POPOVER_URL

if ([string]::IsNullOrEmpty($popoverUrl)) {
  Write-Output 'POPOVER_MISSING_URL'
  exit 2
}

$csCode = @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class TurnMetricsWin32 {
  [StructLayout(LayoutKind.Sequential)]
  public struct POINT { public int X; public int Y; }

  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT lpPoint);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("dwmapi.dll")] public static extern int DwmSetWindowAttribute(IntPtr hwnd, int dwAttribute, ref int pvAttribute, int cbAttribute);

  public static IntPtr FindWindowByTitleContains(string needle) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((hWnd, lParam) => {
      if (!IsWindowVisible(hWnd)) return true;
      int len = GetWindowTextLength(hWnd);
      if (len <= 0) return true;
      var sb = new StringBuilder(len + 1);
      GetWindowText(hWnd, sb, sb.Capacity);
      if (sb.ToString().IndexOf(needle, StringComparison.Ordinal) >= 0) {
        found = hWnd;
        return false;
      }
      return true;
    }, IntPtr.Zero);
    return found;
  }
}
'@

function Quote-Win32Arg {
  param([string]$Arg)
  if ($null -eq $Arg -or $Arg.Length -eq 0) { return '""' }
  if ($Arg -notmatch '[\s"]') { return $Arg }
  $sb = New-Object System.Text.StringBuilder
  [void]$sb.Append('"')
  $bsCount = 0
  for ($idx = 0; $idx -lt $Arg.Length; $idx++) {
    $ch = $Arg[$idx]
    if ($ch -eq '\') {
      $bsCount++
    } elseif ($ch -eq '"') {
      if ($bsCount -gt 0) { [void]$sb.Append('\', $bsCount * 2) }
      $bsCount = 0
      [void]$sb.Append('\"')
    } else {
      if ($bsCount -gt 0) { [void]$sb.Append('\', $bsCount) }
      $bsCount = 0
      [void]$sb.Append($ch)
    }
  }
  if ($bsCount -gt 0) { [void]$sb.Append('\', $bsCount * 2) }
  [void]$sb.Append('"')
  return $sb.ToString()
}

if (-not [string]::IsNullOrEmpty($expectedDllSha256) -and (Test-Path -LiteralPath $dllPath)) {
  try {
    $actualHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $dllPath -ErrorAction Stop).Hash.ToUpperInvariant()
    if ($actualHash -eq $expectedDllSha256) {
      Add-Type -Path $dllPath -ErrorAction Stop
    }
  } catch {}
}
if (-not ('TurnMetricsWin32' -as [type])) {
  try {
    if (Test-Path -LiteralPath $dllPath) {
      Remove-Item -LiteralPath $dllPath -Force -ErrorAction SilentlyContinue
    }
    Add-Type -TypeDefinition $csCode -OutputAssembly $dllPath -ErrorAction Stop
    Add-Type -Path $dllPath -ErrorAction Stop
    $compiledHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $dllPath -ErrorAction Stop).Hash.ToUpperInvariant()
    Write-Output ('POPOVER_DLL_SHA256=' + $compiledHash)
  } catch {
    Add-Type -TypeDefinition $csCode -ErrorAction SilentlyContinue
  }
}

try { [TurnMetricsWin32]::SetProcessDpiAwarenessContext([IntPtr](-4)) | Out-Null } catch {}

$pt = New-Object TurnMetricsWin32+POINT
[TurnMetricsWin32]::GetCursorPos([ref]$pt) | Out-Null

$fg = [TurnMetricsWin32]::GetForegroundWindow()
$fgRect = New-Object TurnMetricsWin32+RECT
$hasFg = $false
if ($fg -ne [IntPtr]::Zero) {
  $hasFg = [TurnMetricsWin32]::GetWindowRect($fg, [ref]$fgRect)
}

$dpi = 96
if ($fg -ne [IntPtr]::Zero) {
  try {
    $d = [TurnMetricsWin32]::GetDpiForWindow($fg)
    if ($d -ge 96) { $dpi = [int]$d }
  } catch {}
}
$scale = [double]$dpi / 96.0

$screen = [System.Windows.Forms.Screen]::FromPoint((New-Object System.Drawing.Point($pt.X, $pt.Y)))
$wa = $screen.WorkingArea

$prefW = [int][Math]::Round(860 * $scale)
$prefH = [int][Math]::Round(590 * $scale)
$marginX = [int][Math]::Round(12 * $scale)
$marginTop = [int][Math]::Round(12 * $scale)
$bottomPad = [int][Math]::Round(42 * $scale)
$gap = [int][Math]::Round(20 * $scale)

$w = [Math]::Min($prefW, $wa.Width - ($marginX * 2))
$h = [Math]::Min($prefH, $wa.Height - [int][Math]::Round(72 * $scale))

$anchorW = $fgRect.Right - $fgRect.Left
$anchorH = $fgRect.Bottom - $fgRect.Top
$validFg = $hasFg -and ($anchorW -ge [int][Math]::Round(280 * $scale)) -and ($anchorH -ge [int][Math]::Round(200 * $scale))
$nearBottom = $validFg -and ($pt.Y -ge ($fgRect.Bottom - [int][Math]::Round(96 * $scale))) -and ($pt.Y -le ($fgRect.Bottom + [int][Math]::Round(24 * $scale)))

if ($nearBottom) {
  $x = [int][Math]::Round($pt.X - ($w / 2.0))
  if ($anchorW -ge ($w + $marginX * 2)) {
    $x = [Math]::Max($fgRect.Left + $marginX, [Math]::Min($fgRect.Right - $w - $marginX, $x))
  }
  $bottomEdge = [Math]::Min($pt.Y - $gap, $fgRect.Bottom - $bottomPad)
  $y = $bottomEdge - $h
} elseif ($validFg) {
  $x = [int][Math]::Round($fgRect.Left + (($anchorW - $w) / 2.0))
  $y = $fgRect.Bottom - $bottomPad - $h
} else {
  $x = [int][Math]::Round($wa.Left + (($wa.Width - $w) / 2.0))
  $y = $wa.Bottom - $bottomPad - $h
}

$x = [Math]::Max($wa.Left + $marginX, [Math]::Min($wa.Right - $w - $marginX, $x))
$y = [Math]::Max($wa.Top + $marginTop, [Math]::Min($wa.Bottom - $h - [int][Math]::Round(34 * $scale), $y))

$dipW = [Math]::Max(420, [int][Math]::Round($w / $scale))
$dipH = [Math]::Max(340, [int][Math]::Round($h / $scale))
$dipX = [int][Math]::Round($x / $scale)
$dipY = [int][Math]::Round($y / $scale)

$isLight = $false
if ($themeSetting -eq 'light') {
  $isLight = $true
} elseif ($themeSetting -eq 'auto') {
  try {
    $pers = Get-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize' -Name 'AppsUseLightTheme' -ErrorAction Stop
    if ($pers.AppsUseLightTheme -eq 1) { $isLight = $true }
  } catch {}
}

$rawArgs = @(
  ('--app=' + $popoverUrl),
  ('--user-data-dir=' + $profileDir),
  ('--window-size=' + $dipW + ',' + $dipH),
  ('--window-position=' + $dipX + ',' + $dipY),
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-extensions',
  '--disable-features=msEdgeSidebarV2'
)
$quotedArgs = ($rawArgs | ForEach-Object { Quote-Win32Arg $_ }) -join ' '

$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = $browserPath
$psi.Arguments = $quotedArgs
$psi.UseShellExecute = $false
$psi.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Normal
[void][System.Diagnostics.Process]::Start($psi)

$hwnd = [IntPtr]::Zero
for ($i = 0; $i -lt 120; $i++) {
  Start-Sleep -Milliseconds 40
  $hwnd = [TurnMetricsWin32]::FindWindowByTitleContains($windowTag)
  if ($hwnd -ne [IntPtr]::Zero) { break }
}

if ($hwnd -ne [IntPtr]::Zero) {
  $GWL_STYLE = -16
  $GWL_EXSTYLE = -20
  $WS_CAPTION = 0x00C00000
  $WS_THICKFRAME = 0x00040000
  $WS_MINIMIZEBOX = 0x00020000
  $WS_MAXIMIZEBOX = 0x00010000
  $WS_SYSMENU = 0x00080000
  $WS_POPUP = [int](-2147483648)
  $WS_EX_TOOLWINDOW = 0x00000080
  $WS_EX_APPWINDOW = 0x00040000
  $HWND_TOPMOST = [IntPtr](-1)
  $SWP_FRAMECHANGED = 0x0020
  $SWP_SHOWWINDOW = 0x0040

  $style = [TurnMetricsWin32]::GetWindowLong($hwnd, $GWL_STYLE)
  $style = ($style -band (-bnot ($WS_CAPTION -bor $WS_THICKFRAME -bor $WS_MINIMIZEBOX -bor $WS_MAXIMIZEBOX -bor $WS_SYSMENU))) -bor $WS_POPUP
  [TurnMetricsWin32]::SetWindowLong($hwnd, $GWL_STYLE, $style) | Out-Null

  $ex = [TurnMetricsWin32]::GetWindowLong($hwnd, $GWL_EXSTYLE)
  $ex = ($ex -band (-bnot $WS_EX_APPWINDOW)) -bor $WS_EX_TOOLWINDOW
  [TurnMetricsWin32]::SetWindowLong($hwnd, $GWL_EXSTYLE, $ex) | Out-Null

  $dark = if ($isLight) { 0 } else { 1 }
  [TurnMetricsWin32]::DwmSetWindowAttribute($hwnd, 20, [ref]$dark, 4) | Out-Null
  $round = 2
  [TurnMetricsWin32]::DwmSetWindowAttribute($hwnd, 33, [ref]$round, 4) | Out-Null
  $borderColor = if ($isLight) { 0x00E6DAD0 } else { 0x00503324 }
  [TurnMetricsWin32]::DwmSetWindowAttribute($hwnd, 34, [ref]$borderColor, 4) | Out-Null

  [TurnMetricsWin32]::SetWindowPos($hwnd, $HWND_TOPMOST, $x, $y, $w + 1, $h, $SWP_FRAMECHANGED -bor $SWP_SHOWWINDOW) | Out-Null
  [TurnMetricsWin32]::SetWindowPos($hwnd, $HWND_TOPMOST, $x, $y, $w, $h, $SWP_FRAMECHANGED -bor $SWP_SHOWWINDOW) | Out-Null
  [TurnMetricsWin32]::SetForegroundWindow($hwnd) | Out-Null
  Write-Output ('POPOVER_STYLED hwnd=' + $hwnd + ' x=' + $x + ' y=' + $y + ' w=' + $w + ' h=' + $h + ' light=' + $isLight)
} else {
  Write-Output ('POPOVER_HWND_TIMEOUT tag=' + $windowTag)
}
`
}

export function createPopoverController(options: {
  panelDir: string
  dataDir?: string
  rpc: PopoverRpcHandler
  getTheme?: () => PopoverThemeSnapshot
  getLocale?: () => PopoverLocaleSnapshot
  log?: (msg: string) => void
  onFallbackToSidebar?: () => Promise<void>
  launcher?: (params: { url: string; browser: string; windowTag: string }) => Promise<void> | void
}): PopoverController {
  const token = crypto.randomBytes(18).toString('hex')
  const sessionNonce = crypto.randomBytes(6).toString('hex')
  const dataDir = options.dataDir || resolvePopoverDataDir()
  const sessionDllPath = path.join(dataDir, `win32-helper-${sessionNonce}.dll`)
  const sseClients = new Set<ServerResponse>()
  const tempScripts = new Set<string>()
  let server: Server | null = null
  let serverPromise: Promise<number> | null = null
  let port = 0
  let spawnedProc: ChildProcess | null = null
  let trustedDllSha256: string | null = null
  let lastOpenedAt = 0
  let lastClosedAt = 0
  let opening = false
  let closing = false
  let disposed = false
  let launchSeq = 0

  const broadcast = (event: string, payload: unknown): void => {
    if (sseClients.size === 0) return
    const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`
    for (const res of sseClients) {
      try {
        res.write(frame)
      } catch {
        sseClients.delete(res)
      }
    }
  }

  const isHeaderAuthorized = (req: IncomingMessage): boolean => {
    const headerToken = String(req.headers['x-turn-metrics-token'] || '')
    return safeTokenEqual(token, headerToken)
  }

  const isQueryOrHeaderAuthorized = (req: IncomingMessage, url: URL): boolean => {
    const queryToken = url.searchParams.get('token') || ''
    return isHeaderAuthorized(req) || safeTokenEqual(token, queryToken)
  }

  const isValidHost = (req: IncomingMessage): boolean => {
    if (port <= 0) return false
    return req.headers.host === `127.0.0.1:${port}`
  }

  const isValidOrigin = (req: IncomingMessage): boolean => {
    const origin = req.headers.origin
    if (origin === undefined) return true
    return origin === `http://127.0.0.1:${port}`
  }

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('X-Content-Type-Options', 'nosniff')

      if (!isValidHost(req)) {
        res.writeHead(403, { 'Content-Type': 'text/plain' })
        res.end('Forbidden')
        return
      }

      let url: URL
      try {
        url = new URL(req.url || '/', `http://127.0.0.1:${port || 80}`)
      } catch {
        res.writeHead(400, { 'Content-Type': 'text/plain' })
        res.end('Bad Request')
        return
      }
      const pathname = url.pathname

      if (pathname === '/api/events' && req.method === 'GET') {
        if (!isQueryOrHeaderAuthorized(req, url)) {
          res.writeHead(403, { 'Content-Type': 'text/plain' })
          res.end('Forbidden')
          return
        }
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          Connection: 'keep-alive',
          'Cache-Control': 'no-store'
        })
        res.write(': connected\n\n')
        sseClients.add(res)
        lastOpenedAt = 0
        let cleaned = false
        const cleanupClient = () => {
          if (cleaned) return
          cleaned = true
          sseClients.delete(res)
          if (sseClients.size === 0) {
            lastOpenedAt = 0
            lastClosedAt = Date.now()
          }
        }
        req.on('close', cleanupClient)
        res.on('close', cleanupClient)
        res.on('error', cleanupClient)
        return
      }

      if (pathname === '/api/rpc' && req.method === 'POST') {
        if (!isValidOrigin(req) || !isHeaderAuthorized(req)) {
          res.writeHead(403, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: 'forbidden' }))
          return
        }
        try {
          const body = (await readJsonBody(req)) as { name?: string; input?: unknown }
          if (!body || typeof body.name !== 'string') {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ ok: false, error: 'invalid_request' }))
            return
          }
          const output = await options.rpc(body.name, body.input)
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: true, output }))
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: false, error: msg }))
        }
        return
      }

      if (pathname === '/api/close' && req.method === 'POST') {
        if (!isValidOrigin(req) || !isQueryOrHeaderAuthorized(req, url)) {
          res.writeHead(403, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: false }))
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        void close()
        return
      }

      const staticEntry = STATIC_FILES[pathname]
      if (staticEntry && req.method === 'GET') {
        if ((pathname === '/' || pathname === '/index.html') && !isQueryOrHeaderAuthorized(req, url)) {
          res.writeHead(403, { 'Content-Type': 'text/plain' })
          res.end('Forbidden')
          return
        }
        const absPath = path.join(options.panelDir, staticEntry.file)
        try {
          const buf = fs.readFileSync(absPath)
          res.writeHead(200, { 'Content-Type': staticEntry.mime })
          res.end(buf)
        } catch {
          res.writeHead(404, { 'Content-Type': 'text/plain' })
          res.end('Not Found')
        }
        return
      }

      res.writeHead(404, { 'Content-Type': 'text/plain' })
      res.end('Not Found')
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      options.log?.(`[popover] request error: ${msg}`)
      if (!res.headersSent) {
        try {
          res.writeHead(500, { 'Content-Type': 'text/plain' })
          res.end('Internal Server Error')
        } catch {
          res.destroy()
        }
      } else {
        res.destroy()
      }
    }
  }

  const ensureServer = async (): Promise<number> => {
    if (disposed) throw new Error('Popover controller disposed')
    if (server && port > 0) return port
    if (serverPromise) return serverPromise

    serverPromise = (async () => {
      const srv = http.createServer((req, res) => {
        void handleRequest(req, res).catch((err) => {
          options.log?.(`[popover] unhandled request error: ${String(err)}`)
          if (!res.headersSent) {
            try {
              res.writeHead(500, { 'Content-Type': 'text/plain' })
              res.end('Internal Server Error')
            } catch {
              res.destroy()
            }
          } else {
            res.destroy()
          }
        })
      })

      try {
        await new Promise<void>((resolve, reject) => {
          srv.once('error', reject)
          srv.listen(0, '127.0.0.1', () => {
            srv.off('error', reject)
            resolve()
          })
        })
      } catch (err) {
        serverPromise = null
        throw err
      }

      srv.on('error', (err) => {
        options.log?.(`[popover] server error: ${err.message}`)
      })

      const addr = srv.address()
      if (!addr || typeof addr === 'string') {
        srv.close()
        serverPromise = null
        throw new Error('Failed to bind local popover server')
      }

      if (disposed) {
        srv.close()
        srv.closeAllConnections?.()
        serverPromise = null
        throw new Error('Popover controller disposed')
      }

      server = srv
      port = addr.port
      return port
    })()

    return serverPromise
  }

  const spawnDirectBrowser = (browser: string, url: string, profileDir: string): void => {
    if (disposed) return
    const child = spawn(
      browser,
      [
        `--app=${url}`,
        `--user-data-dir=${profileDir}`,
        `--window-size=${DEFAULT_WIDTH},${DEFAULT_HEIGHT}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-extensions'
      ],
      {
        detached: true,
        stdio: 'ignore'
      }
    )
    child.on('error', (err) => {
      options.log?.(`[popover] direct browser spawn error: ${err.message}`)
    })
    child.unref()
    spawnedProc = child
  }

  const isOpen = (): boolean => {
    if (sseClients.size > 0) return true
    // Also treat a window launched within the last 1.8s as opening so rapid double-clicks toggle cleanly.
    if (lastOpenedAt > 0 && Date.now() - lastOpenedAt < 1800) return true
    return false
  }

  const close = async (): Promise<void> => {
    if (closing) return
    closing = true
    try {
      launchSeq++
      lastOpenedAt = 0
      lastClosedAt = Date.now()
      const hadClients = sseClients.size > 0
      if (hadClients) {
        broadcast('popover.close', { ts: Date.now() })
        await new Promise<void>((r) => {
          const t = setTimeout(r, 120)
          t.unref?.()
        })
      }
      for (const res of sseClients) {
        try {
          res.end()
        } catch {
          /* ignore */
        }
      }
      sseClients.clear()
      if (spawnedProc && !spawnedProc.killed) {
        try {
          spawnedProc.kill()
        } catch {
          /* ignore */
        }
      }
      spawnedProc = null
    } finally {
      closing = false
    }
  }

  const open = async (): Promise<{ ok: boolean; reason?: string }> => {
    if (disposed) return { ok: false, reason: 'disposed' }
    if (opening) return { ok: true }
    opening = true
    const seq = ++launchSeq

    try {
      const browser = options.launcher ? 'mock-browser' : findChromiumBinary()
      if (!browser) {
        options.log?.('[popover] No Chromium/Edge browser found; falling back to sidebar panel')
        return { ok: false, reason: 'no_browser' }
      }

      const p = await ensureServer()
      if (disposed || seq !== launchSeq) {
        return { ok: false, reason: 'cancelled' }
      }

      const windowTag = `TM-${crypto.randomBytes(4).toString('hex')}`
      const themeSnapshot = options.getTheme?.()
      const localeSnapshot = options.getLocale?.()
      const params = new URLSearchParams({
        mode: 'popover',
        token,
        wtag: windowTag
      })
      if (themeSnapshot?.panelTheme) {
        params.set('theme', themeSnapshot.panelTheme)
      }
      if (themeSnapshot?.hostTheme === 'light' || themeSnapshot?.hostTheme === 'dark') {
        params.set('hostTheme', themeSnapshot.hostTheme)
      }
      if (localeSnapshot?.language) {
        params.set('lang', localeSnapshot.language)
      }
      if (localeSnapshot?.hostLocale) {
        params.set('hostLocale', localeSnapshot.hostLocale)
      }
      const url = `http://127.0.0.1:${p}/?${params.toString()}`
      lastOpenedAt = Date.now()

      if (options.launcher) {
        await options.launcher({ url, browser, windowTag })
        return { ok: true }
      }

      const profileDir = path.join(dataDir, 'profile')
      try {
        ensurePrivateDir(dataDir)
        ensurePrivateDir(profileDir)
      } catch (err) {
        options.log?.(`[popover] failed preparing private data dir: ${String(err)}`)
      }

      if (process.platform === 'win32') {
        const scriptPath = path.join(
          dataDir,
          `launch-${seq}-${crypto.randomBytes(6).toString('hex')}.ps1`
        )
        const script = buildWindowsLaunchScript({
          browserPath: browser,
          profileDir,
          windowTag,
          dllPath: sessionDllPath,
          expectedDllSha256: trustedDllSha256,
          resolvedTheme: resolveDwmTheme(themeSnapshot)
        })
        try {
          fs.writeFileSync(scriptPath, '\ufeff' + script, { encoding: 'utf8', mode: 0o600 })
          tempScripts.add(scriptPath)
        } catch (err) {
          options.log?.(
            `[popover] failed writing launch script, falling back to direct spawn: ${String(err)}`
          )
          spawnDirectBrowser(browser, url, profileDir)
          return { ok: true }
        }

        const cleanupScript = () => {
          tempScripts.delete(scriptPath)
          safeUnlink(scriptPath)
        }

        const psBin = windowsPowerShellPath()
        const child = spawn(
          psBin,
          ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
          {
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
            env: {
              ...process.env,
              TURN_METRICS_POPOVER_URL: url
            }
          }
        )
        let stderrBuf = ''
        child.stdout?.on('data', (d: Buffer) => {
          const lines = d.toString('utf8').split(/\r?\n/)
          for (const raw of lines) {
            const line = raw.trim()
            if (!line) continue
            if (line.startsWith('POPOVER_DLL_SHA256=')) {
              const verified = computeFileSha256(sessionDllPath)
              if (verified) trustedDllSha256 = verified
              continue
            }
            options.log?.(`[popover] ${line}`)
          }
        })
        child.stderr?.on('data', (d: Buffer) => {
          stderrBuf += d.toString('utf8')
        })
        child.on('error', (err) => {
          cleanupScript()
          if (disposed || seq !== launchSeq) return
          options.log?.(
            `[popover] powershell spawn error (${err.message}), falling back to direct spawn`
          )
          spawnDirectBrowser(browser, url, profileDir)
        })
        child.on('exit', (code) => {
          cleanupScript()
          if (stderrBuf.trim()) {
            options.log?.(`[popover] ps stderr: ${stderrBuf.trim().slice(0, 400)}`)
          }
          if (disposed || seq !== launchSeq) return
          if (code && code !== 0 && sseClients.size === 0) {
            options.log?.(
              `[popover] powershell exited ${code} without SSE client; falling back to direct spawn`
            )
            spawnDirectBrowser(browser, url, profileDir)
          }
        })
        child.unref()
        spawnedProc = child
        return { ok: true }
      }

      spawnDirectBrowser(browser, url, profileDir)
      return { ok: true }
    } finally {
      opening = false
    }
  }

  const toggle = async (): Promise<{ action: 'opened' | 'closed' | 'fallback'; reason?: string }> => {
    if (disposed) return { action: 'closed', reason: 'disposed' }
    if (isOpen()) {
      await close()
      return { action: 'closed' }
    }
    // Prevent bounce-reopen when clicking the status bar itself caused blur-close < 450ms ago.
    if (lastClosedAt > 0 && Date.now() - lastClosedAt < 450) {
      lastClosedAt = 0
      return { action: 'closed' }
    }
    const res = await open()
    if (!res.ok) {
      if (options.onFallbackToSidebar) {
        await options.onFallbackToSidebar()
      }
      return { action: 'fallback', reason: res.reason }
    }
    return { action: 'opened' }
  }

  const dispose = async (): Promise<void> => {
    disposed = true
    launchSeq++
    await close()
    const srv = server
    server = null
    serverPromise = null
    port = 0
    if (srv) {
      await new Promise<void>((resolve) => {
        srv.close(() => resolve())
        srv.closeAllConnections?.()
      })
    }
    for (const s of [...tempScripts]) {
      tempScripts.delete(s)
      safeUnlink(s)
    }
    trustedDllSha256 = null
    safeUnlink(sessionDllPath)
  }

  return {
    isOpen,
    open,
    close,
    toggle,
    broadcast,
    dispose
  }
}
