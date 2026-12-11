const I18N = window.TurnMetricsI18n

const urlParams = new URLSearchParams(window.location.search)
const IS_POPOVER = urlParams.get('mode') === 'popover'
const POPOVER_TOKEN = urlParams.get('token') || ''
const WINDOW_TAG = urlParams.get('wtag') || ''
const URL_THEME = urlParams.get('theme') || ''
const URL_HOST_THEME = urlParams.get('hostTheme') || ''
const URL_LANG = urlParams.get('lang') || ''
const URL_HOST_LOCALE = urlParams.get('hostLocale') || ''

const SOURCE_LABELS = {
  antigravity: { name: 'Antigravity', cls: 'src-antigravity', segCls: 'src-seg-antigravity' },
  claude: { name: 'Claude Code', cls: 'src-claude', segCls: 'src-seg-claude' },
  codex: { name: 'Codex', cls: 'src-codex', segCls: 'src-seg-codex' },
  opencode: { name: 'OpenCode', cls: 'src-opencode', segCls: 'src-seg-opencode' },
  gemini: { name: 'Gemini CLI', cls: 'src-gemini', segCls: 'src-seg-gemini' },
  pi: { name: 'pi', cls: 'src-pi', segCls: 'src-seg-pi' },
  hermes: { name: 'Hermes', cls: 'src-hermes', segCls: 'src-seg-hermes' }
}

const THEME_ORDER = ['auto', 'light', 'dark']
const THEME_SVGS = {
  auto: '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="8" cy="8" r="5.5"/><path d="M8 2.5v11a5.5 5.5 0 0 0 0-11z" fill="currentColor" stroke="none"/></svg>',
  light: '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><circle cx="8" cy="8" r="3"/><path d="M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M12.6 3.4l-1.1 1.1M4.5 11.5l-1.1 1.1"/></svg>',
  dark: '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M13 9.8A5.5 5.5 0 0 1 6.2 3a5.5 5.5 0 1 0 6.8 6.8z"/></svg>'
}

const sseListeners = new Map()
let sseSource = null

function dispatchSseEvent(eventName, rawData) {
  try {
    const payload = JSON.parse(rawData)
    for (const fn of sseListeners.get(eventName) || []) fn(payload)
  } catch {
    /* ignore malformed SSE event */
  }
}

function closeSseSource() {
  if (sseSource) {
    try {
      sseSource.close()
    } catch {
      /* ignore */
    }
    sseSource = null
  }
}

function ensurePopoverEvents() {
  if (!IS_POPOVER || sseSource) return
  const src = new EventSource(`/api/events?token=${encodeURIComponent(POPOVER_TOKEN)}`)
  sseSource = src
  src.addEventListener('metrics.updated', (ev) => dispatchSseEvent('metrics.updated', ev.data))
  src.addEventListener('theme.host', (ev) => dispatchSseEvent('theme.host', ev.data))
  src.addEventListener('locale.host', (ev) => dispatchSseEvent('locale.host', ev.data))
  src.addEventListener('popover.close', () => {
    closeSseSource()
    window.close()
  })
}

const bridge = {
  canRequest() {
    return IS_POPOVER || Boolean(window.orca?.plugin?.request)
  },
  async request(name, input) {
    if (!IS_POPOVER && window.orca?.plugin?.request) {
      return window.orca.plugin.request(name, input)
    }
    const res = await fetch('/api/rpc', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-turn-metrics-token': POPOVER_TOKEN
      },
      body: JSON.stringify({ name, input })
    })
    const json = await res.json()
    if (!json?.ok) throw new Error(json?.error || 'rpc_failed')
    return json.output
  },
  on(event, handler) {
    if (!IS_POPOVER && window.orca?.plugin?.on) {
      return window.orca.plugin.on(event, handler)
    }
    if (!IS_POPOVER) {
      return { dispose() {} }
    }
    ensurePopoverEvents()
    let set = sseListeners.get(event)
    if (!set) {
      set = new Set()
      sseListeners.set(event, set)
    }
    set.add(handler)
    return {
      dispose() {
        set.delete(handler)
      }
    }
  },
  closePopover() {
    if (!IS_POPOVER) return
    closeSseSource()
    try {
      navigator.sendBeacon(`/api/close?token=${encodeURIComponent(POPOVER_TOKEN)}`)
    } catch {
      void fetch(`/api/close?token=${encodeURIComponent(POPOVER_TOKEN)}`, {
        method: 'POST',
        keepalive: true
      }).catch(() => undefined)
    }
    window.close()
  }
}

function getSourceMeta(source) {
  return (
    SOURCE_LABELS[source] || {
      name: String(source || '--'),
      cls: 'src-default',
      segCls: 'src-seg-default'
    }
  )
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function fmtTokens(n) {
  const v = Math.max(0, Number.isFinite(n) ? n : 0)
  if (v >= 1_000_000_000) return `${(v / 1_000_000_000).toFixed(2)}B`
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(v >= 10_000_000 ? 1 : 2)}M`
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`
  return String(Math.round(v))
}

function fmtCost(usd) {
  if (usd == null || !Number.isFinite(usd) || usd <= 0) return '-'
  if (usd < 0.01) return '<$0.01'
  if (usd < 10) return `$${usd.toFixed(2)}`
  return `$${usd.toFixed(1)}`
}

function fmtTtft(ms) {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return 'TTFT --'
  if (ms < 1000) return `TTFT ${Math.round(ms)}ms`
  return `TTFT ${(ms / 1000).toFixed(1)}s`
}

function fmtTps(tps, live) {
  if (tps == null || !Number.isFinite(tps) || tps <= 0) return '-- tok/s'
  return `${live ? '~' : ''}${tps.toFixed(1)} tok/s`
}

function fmtRelTime(ts) {
  return I18N.formatRelativeTime(ts, activeLang)
}

function calcCachePct(input, cached, cacheWrite = 0) {
  const denom = Math.max(0, input) + Math.max(0, cached) + Math.max(0, cacheWrite)
  if (denom <= 0) return 0
  return Math.min(100, Math.max(0, Math.round((Math.max(0, cached) / denom) * 100)))
}

function pickScope(session, scope) {
  if (!session) return { tokens: 0, cachePct: 0 }
  if (scope === 'context' && session.latestContext) {
    return {
      tokens: session.latestContext.totalTokens,
      cachePct: session.latestContext.cachePct
    }
  }
  if (scope === 'turn' && session.latestTurn) {
    const t = session.latestTurn
    return {
      tokens: t.input + t.cached + t.cacheWrite + t.output,
      cachePct: calcCachePct(t.input, t.cached, t.cacheWrite)
    }
  }
  return {
    tokens: session.totals.totalTokens,
    cachePct: session.totals.cachePct
  }
}

const el = (id) => document.getElementById(id)

let activeMainTab = 'history'
let activeHistSub = 'overview'
let activeRange = 'all'
let activeThemeMode = 'auto'
let activeLangPref = 'auto'
let activeLang = 'en'
let hostThemeHint =
  URL_HOST_THEME === 'light' || URL_HOST_THEME === 'dark' ? URL_HOST_THEME : null
let hostLocaleHint = URL_HOST_LOCALE ? URL_HOST_LOCALE.trim() : null
let workerAutoLang = hostLocaleHint ? I18N.detectLanguageFromLocale(hostLocaleHint) : null
let lastReportedHostTheme = null
let lastReportedHostLocale = null
let initialTabApplied = false
let popoverAutoClose = true
let popoverPinned = false
let currentClickMode = 'sidebar'
let lastState = null
let lastHistory = null
let selectedHeatmapDay = null
let historyReqSeq = 0
let langReqSeq = 0
let pendingLangPref = null
let launchNoBrowserActive = false
let colorCanvasCtx = null
const pageMountedAt = Date.now()

function detectHostLocale() {
  if (!IS_POPOVER && window.orca && typeof window.orca.locale === 'string' && window.orca.locale.trim()) {
    return window.orca.locale.trim()
  }
  if (hostLocaleHint) return hostLocaleHint
  if (typeof navigator !== 'undefined') {
    if (typeof navigator.language === 'string' && navigator.language.trim()) {
      return navigator.language.trim()
    }
    if (Array.isArray(navigator.languages) && navigator.languages[0]) {
      return String(navigator.languages[0]).trim()
    }
  }
  try {
    const intlLoc = Intl.DateTimeFormat().resolvedOptions().locale
    if (intlLoc) return intlLoc
  } catch {
    /* ignore */
  }
  return 'en'
}

if (IS_POPOVER) {
  document.documentElement.classList.add('popover-mode')
  const bootPref = I18N.normalizeLanguage(URL_LANG || 'auto')
  const bootLang = I18N.resolveLanguage(bootPref, detectHostLocale())
  const baseTitle = I18N.dict(bootLang).popoverHistoryTitle
  document.title = WINDOW_TAG ? `${baseTitle} · ${WINDOW_TAG}` : baseTitle
}

function reportHostLocaleToWorker() {
  if (IS_POPOVER || !window.orca?.plugin?.request) return Promise.resolve()
  const locale = detectHostLocale()
  if (!locale || locale === lastReportedHostLocale) return Promise.resolve()
  lastReportedHostLocale = locale
  return window.orca.plugin
    .request('reportHostLocale', { locale })
    .then(() => undefined)
    .catch(() => undefined)
}

function getEffectiveHostLang() {
  if (activeLangPref === 'auto') return activeLang
  if (workerAutoLang === 'zh' || workerAutoLang === 'en') return workerAutoLang
  return I18N.detectLanguageFromLocale(detectHostLocale())
}

function syncThemeButton() {
  const d = I18N.dict(activeLang)
  const btn = el('themeBtn')
  const iconEl = el('themeIcon')
  const labelEl = el('themeLabel')
  const label = d.themeLabels[activeThemeMode] || d.themeLabels.auto
  const title = d.themeTitles[activeThemeMode] || d.themeTitles.auto
  if (iconEl) iconEl.innerHTML = THEME_SVGS[activeThemeMode] || THEME_SVGS.auto
  if (labelEl) labelEl.textContent = label
  if (btn) {
    btn.title = title
    btn.setAttribute('aria-label', title)
  }
}

function syncLangButton() {
  const hostLang = getEffectiveHostLang()
  const info = I18N.formatLangButton(activeLangPref, activeLang, hostLang)
  const btn = el('langBtn')
  const labelEl = el('langLabel')
  if (labelEl) labelEl.textContent = info.label
  if (btn) {
    btn.title = info.title
    btn.setAttribute('aria-label', info.title)
  }
}

function syncPinButton() {
  const d = I18N.dict(activeLang)
  const btn = el('pinPopoverBtn')
  if (!btn) return
  btn.textContent = popoverPinned ? d.pinnedPopover : d.pinPopover
  btn.title = popoverPinned ? d.pinnedPopoverTitle : d.pinPopoverTitle
}

function syncHeaderTitle() {
  const d = I18N.dict(activeLang)
  if (!IS_POPOVER) {
    el('hdrTitle').textContent = d.appTitle
    el('hdrSubtitle').style.display = 'none'
    document.title = d.appTitle
    return
  }
  if (activeMainTab === 'history') {
    el('hdrTitle').textContent = d.popoverHistoryTitle
    el('hdrSubtitle').textContent = d.popoverHistorySubtitle
    el('hdrSubtitle').style.display = 'block'
    document.title = WINDOW_TAG
      ? `${d.popoverHistoryTitle} · ${WINDOW_TAG}`
      : d.popoverHistoryTitle
  } else {
    el('hdrTitle').textContent = d.popoverLiveTitle
    el('hdrSubtitle').textContent = d.popoverLiveSubtitle
    el('hdrSubtitle').style.display = 'block'
    document.title = WINDOW_TAG
      ? `${d.popoverLiveTitle} · ${WINDOW_TAG}`
      : d.popoverLiveTitle
  }
}

function applyStaticTranslations() {
  const d = I18N.dict(activeLang)
  document.documentElement.lang = d.htmlLang
  document.documentElement.dataset.lang = activeLang

  for (const node of document.querySelectorAll('[data-i18n]')) {
    const key = node.dataset.i18n
    if (key && typeof d[key] === 'string') {
      node.textContent = d[key]
    }
  }

  syncHeaderTitle()
  syncLangButton()
  syncThemeButton()
  syncPinButton()

  const followBtn = el('followBtn')
  if (followBtn) followBtn.title = d.followBtnTitle

  const modeBtn = el('popoverModeBtn')
  if (modeBtn) {
    const isPop = currentClickMode === 'popover'
    modeBtn.textContent = isPop ? d.popoverModeOn : d.popoverModeOff
    modeBtn.title = d.popoverModeTitle
  }

  const launchBtn = el('launchPopoverBtn')
  if (launchBtn) {
    launchBtn.textContent = launchNoBrowserActive ? d.noBrowserBtn : d.launchPopover
    launchBtn.title = launchNoBrowserActive ? d.noBrowserTitle : d.launchPopoverTitle
  }

  const refreshBtn = el('refreshBtn')
  if (refreshBtn) refreshBtn.title = d.refreshBtnTitle

  const closeBtn = el('closePopoverBtn')
  if (closeBtn) {
    closeBtn.title = d.closeBtnTitle
    closeBtn.setAttribute('aria-label', d.closeBtnAria)
  }

  const heroBar = el('heroBar')
  if (heroBar) {
    heroBar.title = d.heroBarTitle
    heroBar.setAttribute('aria-label', d.heroBarAria)
  }

  const mainTabs = el('mainTabs')
  if (mainTabs) mainTabs.setAttribute('aria-label', d.mainTabsAria)

  const weekdaysEl = el('heatmapWeekdays')
  if (weekdaysEl) {
    const spans = weekdaysEl.querySelectorAll('span')
    for (let i = 0; i < spans.length && i < d.heatmapWeekdays.length; i++) {
      spans[i].textContent = d.heatmapWeekdays[i]
    }
  }

  const tipEl = el('heatmapTip')
  if (tipEl) {
    if (selectedHeatmapDay) {
      tipEl.textContent = I18N.formatHeatmapDayTip(
        selectedHeatmapDay,
        fmtTokens(selectedHeatmapDay.totalTokens),
        activeLang
      )
    } else {
      tipEl.textContent = d.heatmapTipDefault
    }
  }

  if (!lastHistory) {
    el('hCurStreak').textContent = I18N.formatStreakDays(0, activeLang)
    el('hMaxStreak').textContent = I18N.formatStreakDays(0, activeLang)
    el('heatmapSummary').textContent = I18N.formatHeatmapSummary(activeRange, '0', 0, activeLang)
  }

  if (!lastState) {
    el('mCache').textContent = I18N.formatCacheShort(0, activeLang)
    el('mTurns').textContent = I18N.formatTurnsShort(0, activeLang)
    el('sessionTitle').textContent = d.waitingSession
    el('sessionCount').textContent = I18N.formatSessionCount(0, activeLang)
  }
}

function applyPanelLanguage(pref, resolvedOverride) {
  const nextPref = I18N.normalizeLanguage(pref)
  const resolved =
    resolvedOverride === 'zh' || resolvedOverride === 'en'
      ? resolvedOverride
      : I18N.resolveLanguage(nextPref, detectHostLocale())
  const changed = nextPref !== activeLangPref || resolved !== activeLang
  activeLangPref = nextPref
  activeLang = resolved

  try {
    localStorage.setItem('orca-turn-metrics:language', nextPref)
  } catch {
    /* ignore storage failures in sandboxed frames */
  }

  applyStaticTranslations()
  return changed
}

function resolveCssColorToRgba(raw) {
  if (!raw || typeof raw !== 'string') return null
  const s = raw.trim()
  if (!s) return null

  if (
    typeof CSS !== 'undefined' &&
    typeof CSS.supports === 'function' &&
    !CSS.supports('color', s)
  ) {
    return null
  }

  try {
    if (!colorCanvasCtx && typeof document !== 'undefined') {
      const c = document.createElement('canvas')
      c.width = 1
      c.height = 1
      colorCanvasCtx = c.getContext('2d', { willReadFrequently: true })
    }
    if (colorCanvasCtx) {
      colorCanvasCtx.clearRect(0, 0, 1, 1)
      colorCanvasCtx.fillStyle = 'rgba(0, 0, 0, 0)'
      colorCanvasCtx.fillStyle = s
      colorCanvasCtx.fillRect(0, 0, 1, 1)
      const [r, g, b, a] = colorCanvasCtx.getImageData(0, 0, 1, 1).data
      if (a >= 128) return { r, g, b, a: a / 255 }
      return null
    }
  } catch {
    /* fall through to computed-style probe */
  }

  if (typeof document !== 'undefined' && document.body) {
    const probe = document.createElement('span')
    probe.style.display = 'none'
    probe.style.color = s
    document.body.appendChild(probe)
    const resolved = getComputedStyle(probe).color
    probe.remove()
    const rgb = resolved.match(/^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i)
    if (rgb) {
      return { r: Number(rgb[1]), g: Number(rgb[2]), b: Number(rgb[3]), a: 1 }
    }
  }
  return null
}

function parseCssColorLuminance(raw) {
  const rgba = resolveCssColorToRgba(raw)
  if (!rgba) return null
  const toLin = (v) => {
    const c = v / 255
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
  }
  return 0.2126 * toLin(rgba.r) + 0.7152 * toLin(rgba.g) + 0.0722 * toLin(rgba.b)
}

function detectHostColorScheme() {
  const root = document.documentElement
  if (root.classList.contains('light') || root.dataset.theme === 'light') return 'light'
  if (root.classList.contains('dark') || root.dataset.theme === 'dark') return 'dark'
  if (hostThemeHint === 'light' || hostThemeHint === 'dark') return hostThemeHint

  const orcaBg = getComputedStyle(root).getPropertyValue('--orca-background').trim()
  const lum = parseCssColorLuminance(orcaBg)
  if (lum !== null) return lum >= 0.35 ? 'light' : 'dark'

  if (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches) {
    return 'light'
  }
  return 'dark'
}

function reportHostThemeToWorker() {
  if (IS_POPOVER || !window.orca?.plugin?.request) return
  const scheme = detectHostColorScheme()
  if (scheme === lastReportedHostTheme) return
  lastReportedHostTheme = scheme
  void window.orca.plugin.request('reportHostTheme', { colorScheme: scheme }).catch(() => undefined)
}

function normalizeThemeMode(mode) {
  return mode === 'light' || mode === 'dark' || mode === 'auto' ? mode : 'auto'
}

function applyPanelTheme(mode) {
  const next = normalizeThemeMode(mode)
  activeThemeMode = next
  const root = document.documentElement
  const resolved = next === 'auto' ? detectHostColorScheme() : next

  if (next === 'auto') {
    root.removeAttribute('data-panel-theme')
  } else {
    root.dataset.panelTheme = next
  }
  root.dataset.resolvedTheme = resolved

  try {
    localStorage.setItem('orca-turn-metrics:panelTheme', next)
  } catch {
    /* ignore storage failures in sandboxed frames */
  }

  syncThemeButton()
}

function setMainTab(tab) {
  activeMainTab = tab === 'live' ? 'live' : 'history'
  el('liveView').style.display = activeMainTab === 'live' ? 'flex' : 'none'
  el('historyView').style.display = activeMainTab === 'history' ? 'flex' : 'none'
  for (const btn of el('mainTabs').querySelectorAll('button')) {
    btn.classList.toggle('on', btn.dataset.tab === activeMainTab)
  }
  syncHeaderTitle()
  if (activeMainTab === 'history') {
    void loadHistory(false)
  }
}

function setHistorySub(sub) {
  activeHistSub = sub === 'models' || sub === 'projects' ? sub : 'overview'
  el('histOverviewPane').style.display = activeHistSub === 'overview' ? 'flex' : 'none'
  el('histProjectsPane').style.display = activeHistSub === 'projects' ? 'flex' : 'none'
  el('histModelsPane').style.display = activeHistSub === 'models' ? 'flex' : 'none'
  for (const btn of el('historySubTabs').querySelectorAll('button')) {
    btn.classList.toggle('on', btn.dataset.sub === activeHistSub)
  }
}

async function loadHistory(force = false) {
  if (!bridge.canRequest()) return
  const seq = ++historyReqSeq
  el('historyLoading').style.display = 'inline'
  try {
    const data = await bridge.request('getHistory', {
      range: activeRange,
      force
    })
    if (seq !== historyReqSeq) return
    lastHistory = data
    renderHistory(data)
  } catch (err) {
    if (seq !== historyReqSeq) return
    console.error('Failed to load usage history:', err)
  } finally {
    if (seq === historyReqSeq) {
      el('historyLoading').style.display = 'none'
    }
  }
}

function renderHeatmap(days) {
  const grid = el('heatmapGrid')
  const monthsEl = el('heatmapMonths')
  const tipEl = el('heatmapTip')
  const d = I18N.dict(activeLang)
  grid.innerHTML = ''
  monthsEl.innerHTML = ''
  if (!days || !days.length) return

  const [y0, m0, d0] = days[0].date.split('-').map(Number)
  const firstDow = new Date(y0, m0 - 1, d0).getDay()
  const totalCols = Math.ceil((firstDow + days.length) / 7)

  const monthLabels = new Array(totalCols).fill('')
  let prevMonth = -1
  for (let i = 0; i < days.length; i++) {
    const col = Math.floor((firstDow + i) / 7)
    const m = Number(days[i].date.slice(5, 7))
    if (m !== prevMonth) {
      const hasNeighbor =
        col > 0 &&
        (Boolean(monthLabels[col - 1]) ||
          (activeLang === 'en' && col > 1 && Boolean(monthLabels[col - 2])))
      if (!hasNeighbor) {
        monthLabels[col] = d.heatmapMonths[m - 1] || `${m}`
      }
      prevMonth = m
    }
  }
  for (let c = 0; c < totalCols; c++) {
    const span = document.createElement('span')
    span.textContent = monthLabels[c]
    monthsEl.appendChild(span)
  }

  for (let p = 0; p < firstDow; p++) {
    const pad = document.createElement('span')
    pad.className = 'hm-cell pad'
    grid.appendChild(pad)
  }

  let selectedCell = null
  const showTip = (day, cellEl) => {
    if (selectedCell) selectedCell.classList.remove('sel')
    selectedCell = cellEl
    selectedHeatmapDay = day
    if (cellEl) cellEl.classList.add('sel')
    tipEl.textContent = I18N.formatHeatmapDayTip(day, fmtTokens(day.totalTokens), activeLang)
  }

  const prevSelectedDate = selectedHeatmapDay?.date || null
  let matchedPrev = null

  for (const day of days) {
    const cell = document.createElement('span')
    cell.className = `hm-cell lv-${day.level || 0}`
    cell.title = I18N.formatHeatmapDayTitle(day, fmtTokens(day.totalTokens), activeLang)
    cell.addEventListener('mouseenter', () => showTip(day, cell))
    cell.addEventListener('click', () => showTip(day, cell))
    if (prevSelectedDate && day.date === prevSelectedDate) {
      matchedPrev = { day, cell }
    }
    grid.appendChild(cell)
  }

  if (matchedPrev) {
    showTip(matchedPrev.day, matchedPrev.cell)
  } else {
    selectedHeatmapDay = null
    tipEl.textContent = d.heatmapTipDefault
  }

  requestAnimationFrame(() => {
    const sc = el('heatmapScroll')
    if (sc) sc.scrollLeft = sc.scrollWidth
  })
}

function renderProjects(projects) {
  const distEl = el('projectDist')
  const listEl = el('projectList')
  const d = I18N.dict(activeLang)
  const items = Array.isArray(projects) ? projects : []

  if (!items.length) {
    distEl.innerHTML = ''
    listEl.innerHTML = `<div class="empty muted">${escapeHtml(d.emptyProjects)}</div>`
    return
  }

  const top = items.slice(0, 5)
  const rest = items.slice(5)
  const chartEntries = top.map((p, idx) => ({
    name: I18N.translateProjectName(p.projectKey, p.projectName, activeLang),
    totalTokens: p.totalTokens,
    sharePct: p.sharePct,
    colorCls: `proj-dot-${idx % 6}`
  }))
  if (rest.length) {
    const restTokens = rest.reduce((s, p) => s + p.totalTokens, 0)
    const restShare = Math.round(rest.reduce((s, p) => s + p.sharePct, 0) * 10) / 10
    chartEntries.push({
      name: I18N.formatOtherBucket(rest.length, activeLang),
      totalTokens: restTokens,
      sharePct: restShare,
      colorCls: 'proj-dot-5'
    })
  }

  const barSegs = chartEntries
    .map(
      (e) =>
        `<span class="dist-seg ${e.colorCls}" style="width:${Math.max(2, e.sharePct)}%" title="${escapeHtml(e.name)}: ${fmtTokens(e.totalTokens)} (${e.sharePct}%)"></span>`
    )
    .join('')
  const legItems = chartEntries
    .map(
      (e) =>
        `<span class="dist-item"><span class="dist-dot ${e.colorCls}"></span>${escapeHtml(e.name)} ${e.sharePct}%</span>`
    )
    .join('')
  distEl.innerHTML = `<div class="dist-bar">${barSegs}</div><div class="dist-legend">${legItems}</div>`

  listEl.innerHTML = ''
  for (const p of items) {
    const card = document.createElement('div')
    card.className = 'model-card project-card'
    const displayName = I18N.translateProjectName(p.projectKey, p.projectName, activeLang)
    const pills = (p.sources || [])
      .map((src) => {
        const meta = getSourceMeta(src)
        return `<span class="agent-pill ${meta.cls}">${escapeHtml(meta.name)}</span>`
      })
      .join('')
    const costPart =
      p.estimatedCostUsd != null
        ? `<span>${escapeHtml(d.cardCost)} <strong>${fmtCost(p.estimatedCostUsd)}</strong></span>`
        : ''
    const speedPart =
      p.avgTps != null || p.avgTtftMs != null
        ? `<span>${fmtTtft(p.avgTtftMs)} · ${fmtTps(p.avgTps, false)}</span>`
        : ''
    const topModelName =
      p.models && p.models.length ? I18N.translateModelName(p.models[0], activeLang) : ''
    const topModelPart = topModelName
      ? `<span>${escapeHtml(d.cardTopModel)} <strong>${escapeHtml(topModelName)}</strong>${p.models.length > 1 ? ` +${p.models.length - 1}` : ''}</span>`
      : ''
    card.innerHTML = `
      <div class="model-head">
        <span class="model-title"></span>
        <span class="spacer"></span>
        <span class="model-share">${p.sharePct}%</span>
      </div>
      ${p.projectPath ? '<div class="project-path"></div>' : ''}
      <div class="model-bar"><div class="model-bar-fill" style="width:${Math.min(100, Math.max(2, p.sharePct))}%"></div></div>
      <div class="model-meta">
        ${pills}
        <span>${escapeHtml(d.cardTotal)} <strong>${fmtTokens(p.totalTokens)}</strong></span>
        <span>${escapeHtml(d.cardOutput)} <strong>${fmtTokens(p.output)}</strong></span>
        <span>${escapeHtml(d.cardCache)} <strong>${p.cachePct}%</strong></span>
        <span>${escapeHtml(I18N.formatSessionsTurns(p.sessionCount, p.turnCount, activeLang))}</span>
        ${costPart}
        ${topModelPart}
        ${speedPart}
      </div>
    `
    card.querySelector('.model-title').textContent = displayName
    const pathEl = card.querySelector('.project-path')
    if (pathEl && p.projectPath) {
      pathEl.textContent = p.projectPath
      pathEl.title = p.projectPath
    }
    listEl.appendChild(card)
  }
}

function renderHistory(data) {
  if (!data) return
  const d = I18N.dict(activeLang)
  for (const btn of el('rangeCtrl').querySelectorAll('button')) {
    btn.classList.toggle('on', btn.dataset.range === data.range)
  }

  el('hSessions').textContent = String(data.sessionCount || 0)
  el('hTurns').textContent = String(data.turnCount || 0)
  el('hTotalTokens').textContent = fmtTokens(data.totalTokens || 0)
  el('hActiveDays').textContent = String(data.activeDays || 0)
  el('hCurStreak').textContent = I18N.formatStreakDays(data.currentStreakDays || 0, activeLang)
  el('hMaxStreak').textContent = I18N.formatStreakDays(data.longestStreakDays || 0, activeLang)
  el('hCost').textContent = fmtCost(data.estimatedCostUsd)
  el('hCacheSaved').textContent = `${fmtTokens(data.cacheSavedTokens || 0)} tokens`
  el('hOutput').textContent = `${fmtTokens(data.outputTokens || 0)} tokens`
  el('hCachePct').textContent = `${data.cachePct || 0}%`

  el('heatmapSummary').textContent = I18N.formatHeatmapSummary(
    data.range,
    fmtTokens(data.totalTokens || 0),
    data.activeDays || 0,
    activeLang
  )

  renderHeatmap(data.heatmapDays || [])
  renderProjects(data.projects || [])

  const distEl = el('agentDist')
  const agents = data.agents || []
  if (!agents.length) {
    distEl.innerHTML = ''
  } else {
    const barSegs = agents
      .map((a) => {
        const meta = getSourceMeta(a.source)
        return `<span class="dist-seg ${meta.segCls}" style="width:${Math.max(2, a.sharePct)}%" title="${escapeHtml(meta.name)}: ${fmtTokens(a.totalTokens)} (${a.sharePct}%)"></span>`
      })
      .join('')
    const legItems = agents
      .map((a) => {
        const meta = getSourceMeta(a.source)
        return `<span class="dist-item"><span class="dist-dot ${meta.segCls}"></span>${escapeHtml(meta.name)} ${a.sharePct}%</span>`
      })
      .join('')
    distEl.innerHTML = `<div class="dist-bar">${barSegs}</div><div class="dist-legend">${legItems}</div>`
  }

  const modelList = el('modelList')
  const models = data.models || []
  if (!models.length) {
    modelList.innerHTML = `<div class="empty muted">${escapeHtml(d.emptyModels)}</div>`
  } else {
    modelList.innerHTML = ''
    for (const m of models) {
      const card = document.createElement('div')
      card.className = 'model-card'
      const displayModel = I18N.translateModelName(m.model, activeLang)
      const pills = (m.sources || [])
        .map((src) => {
          const meta = getSourceMeta(src)
          return `<span class="agent-pill ${meta.cls}">${escapeHtml(meta.name)}</span>`
        })
        .join('')
      const costPart =
        m.estimatedCostUsd != null
          ? `<span>${escapeHtml(d.cardCost)} <strong>${fmtCost(m.estimatedCostUsd)}</strong></span>`
          : ''
      const speedPart =
        m.avgTps != null || m.avgTtftMs != null
          ? `<span>${fmtTtft(m.avgTtftMs)} · ${fmtTps(m.avgTps, false)}</span>`
          : ''
      card.innerHTML = `
        <div class="model-head">
          <span class="model-title"></span>
          <span class="spacer"></span>
          <span class="model-share">${m.sharePct}%</span>
        </div>
        <div class="model-bar"><div class="model-bar-fill" style="width:${Math.min(100, Math.max(2, m.sharePct))}%"></div></div>
        <div class="model-meta">
          ${pills}
          <span>${escapeHtml(d.cardTotal)} <strong>${fmtTokens(m.totalTokens)}</strong></span>
          <span>${escapeHtml(d.cardCache)} <strong>${m.cachePct}%</strong></span>
          <span>${escapeHtml(I18N.formatSessionsTurns(m.sessionCount, m.turnCount, activeLang))}</span>
          ${costPart}
          ${speedPart}
        </div>
      `
      card.querySelector('.model-title').textContent = displayModel
      modelList.appendChild(card)
    }
  }
}

function syncModeButtons(cfg) {
  currentClickMode = cfg?.clickOpenMode === 'popover' ? 'popover' : 'sidebar'
  popoverAutoClose = cfg?.popoverAutoClose !== false
  const d = I18N.dict(activeLang)

  const modeBtn = el('popoverModeBtn')
  if (modeBtn) {
    const isPop = currentClickMode === 'popover'
    modeBtn.textContent = isPop ? d.popoverModeOn : d.popoverModeOff
    modeBtn.title = d.popoverModeTitle
    modeBtn.classList.toggle('on', isPop)
  }
}

function render(state) {
  if (!state) return
  lastState = state

  if (state.config?.panelTheme && normalizeThemeMode(state.config.panelTheme) !== activeThemeMode) {
    applyPanelTheme(state.config.panelTheme)
  }

  if (pendingLangPref === null) {
    const nextPref = state.config?.language
      ? I18N.normalizeLanguage(state.config.language)
      : activeLangPref
    const nextResolved =
      state.resolvedLanguage === 'zh' || state.resolvedLanguage === 'en'
        ? state.resolvedLanguage
        : I18N.resolveLanguage(nextPref, detectHostLocale())
    if (nextPref === 'auto' && (nextResolved === 'zh' || nextResolved === 'en')) {
      workerAutoLang = nextResolved
    }
    if (nextPref !== activeLangPref || nextResolved !== activeLang) {
      applyPanelLanguage(nextPref, nextResolved)
      if (lastHistory) renderHistory(lastHistory)
    } else {
      syncLangButton()
    }
  }

  const d = I18N.dict(activeLang)
  syncModeButtons(state.config)

  if (!initialTabApplied) {
    initialTabApplied = true
    const preferred = state.config?.defaultPanelTab === 'live' ? 'live' : 'history'
    setMainTab(preferred)
  }

  const s = state.active
  const scope = state.config?.tokenScope || 'session'

  el('liveBadge').style.display = s?.running || s?.latestTurn?.live ? 'inline-block' : 'none'
  const modeEl = el('modeBadge')
  const modeText = d.followMode[state.followMode] || ''
  modeEl.textContent = modeText
  modeEl.style.display = !IS_POPOVER && modeText ? 'inline-block' : 'none'
  el('followBtn').style.display = state.pinnedKey ? 'inline-block' : 'none'
  el('prefixChk').checked = Boolean(state.config?.showAgentPrefix)

  for (const btn of el('scopeCtrl').querySelectorAll('button')) {
    btn.classList.toggle('on', btn.dataset.scope === scope)
  }

  const { tokens, cachePct } = pickScope(s, scope)
  el('mTokens').textContent = `${fmtTokens(tokens)} tokens`
  el('mCache').textContent = I18N.formatCacheShort(cachePct, activeLang)
  el('mTurns').textContent = I18N.formatTurnsShort(s ? s.turnCount : 0, activeLang)
  el('mTtft').textContent = fmtTtft(s?.latestTurn?.ttftMs ?? s?.avgTtftMs)
  el('mTps').textContent = fmtTps(s?.latestTurn?.tps ?? s?.avgTps, Boolean(s?.latestTurn?.live))

  const pill = el('agentPill')
  if (s) {
    const meta = getSourceMeta(s.source)
    pill.textContent = meta.name
    pill.className = `agent-pill ${meta.cls}`

    el('modelName').textContent = s.model || d.defaultModel
    el('updatedAt').textContent = fmtRelTime(s.updatedAt)
    el('sessionTitle').textContent = I18N.translateSessionTitle(s.title, s.sessionId, activeLang)
    el('sessionCwd').textContent = s.cwd ? (s.branch ? `${s.cwd} (${s.branch})` : s.cwd) : ''

    el('sInput').textContent = fmtTokens(s.totals.input)
    el('sCached').textContent = `${fmtTokens(s.totals.cached)} (${s.totals.cachePct}%)`
    el('sOutput').textContent = fmtTokens(s.totals.output)
    el('sAvg').textContent = `${fmtTtft(s.avgTtftMs).replace('TTFT ', '')} · ${fmtTps(s.avgTps)}`
    el('turnSummary').textContent = I18N.formatTurnSummary(s.turns.length, s.turnCount, activeLang)

    const turnList = el('turnList')
    if (!s.turns.length) {
      turnList.innerHTML = `<div class="empty muted">${escapeHtml(d.emptyTurns)}</div>`
    } else {
      turnList.innerHTML = s.turns
        .map((t) => {
          const total = t.input + t.cached + t.cacheWrite + t.output
          const cp = calcCachePct(t.input, t.cached, t.cacheWrite)
          return `<div class="turn-row">
            <span class="muted">#${t.turnIndex}</span>
            <span>${fmtTokens(total)} <span class="muted">· ${escapeHtml(I18N.formatCacheShort(cp, activeLang))}</span></span>
            <span class="muted">${fmtTtft(t.ttftMs)}</span>
            <span>${fmtTps(t.tps, t.live)}</span>
          </div>`
        })
        .join('')
    }
  } else {
    pill.textContent = '--'
    pill.className = 'agent-pill src-default'
    el('modelName').textContent = '--'
    el('updatedAt').textContent = '--'
    el('sessionTitle').textContent =
      state.followMode === 'workspace-empty'
        ? I18N.formatEmptyWorkspaceTitle(state.focusedWorkspace?.name, activeLang)
        : d.noRecentSession
    el('sessionCwd').textContent = ''
    el('sInput').textContent = '0'
    el('sCached').textContent = '0'
    el('sOutput').textContent = '0'
    el('sAvg').textContent = '--'
    el('turnSummary').textContent = ''
    el('turnList').innerHTML = `<div class="empty muted">${escapeHtml(d.emptyTurns)}</div>`
  }

  const sessions = state.sessions || []
  el('sessionCount').textContent = I18N.formatSessionCount(sessions.length, activeLang)
  const sessList = el('sessList')
  if (!sessions.length) {
    sessList.innerHTML = `<div class="empty muted">${escapeHtml(d.emptySessions)}</div>`
  } else {
    sessList.innerHTML = ''
    for (const item of sessions) {
      const meta = getSourceMeta(item.source)
      const btn = document.createElement('button')
      btn.className = `sess-row${item.key === state.selectedKey ? ' active' : ''}`
      const metaLine = I18N.formatSessionMeta(
        fmtTokens(item.totals.totalTokens),
        item.totals.cachePct,
        item.turnCount,
        fmtTps(item.latestTurn?.tps ?? item.avgTps, Boolean(item.latestTurn?.live)),
        activeLang
      )
      btn.innerHTML = `
        <div class="sess-top">
          <span class="agent-pill ${meta.cls}">${escapeHtml(meta.name)}</span>
          ${item.inFocusedWorkspace ? `<span class="ws-tag">${escapeHtml(d.workspaceTag)}</span>` : ''}
          <span class="muted">${escapeHtml(item.model || '')}</span>
          <span class="spacer"></span>
          <span class="muted">${escapeHtml(item.running ? d.runningLabel : fmtRelTime(item.updatedAt))}</span>
        </div>
        <div class="sess-title"></div>
        <div class="sess-meta">${escapeHtml(metaLine)}</div>
      `
      btn.querySelector('.sess-title').textContent = I18N.translateSessionTitle(
        item.title,
        item.sessionId,
        activeLang
      )
      btn.addEventListener('click', async () => {
        const next = await bridge.request('pinSession', { key: item.key })
        render(next)
      })
      sessList.appendChild(btn)
    }
  }
}

function setupLanguageListeners() {
  let savedLang = 'auto'
  if (IS_POPOVER && (URL_LANG === 'auto' || URL_LANG === 'zh' || URL_LANG === 'en')) {
    savedLang = URL_LANG
  } else {
    try {
      savedLang = I18N.normalizeLanguage(localStorage.getItem('orca-turn-metrics:language'))
    } catch {
      /* ignore */
    }
  }
  applyPanelLanguage(savedLang)
  const localeReportPromise = reportHostLocaleToWorker()

  if (IS_POPOVER) {
    bridge.on('locale.host', (payload) => {
      if (payload && typeof payload.locale === 'string' && payload.locale.trim()) {
        hostLocaleHint = payload.locale.trim()
        workerAutoLang = I18N.detectLanguageFromLocale(hostLocaleHint)
        if (activeLangPref === 'auto') {
          const changed = applyPanelLanguage('auto')
          if (changed) {
            if (lastState) {
              lastState = {
                ...lastState,
                resolvedLanguage: activeLang
              }
              render(lastState)
            }
            if (lastHistory) renderHistory(lastHistory)
          }
        } else {
          syncLangButton()
        }
      }
    })
  }
  return localeReportPromise
}

function setupThemeListeners() {
  let savedTheme = 'auto'
  if (IS_POPOVER && (URL_THEME === 'auto' || URL_THEME === 'light' || URL_THEME === 'dark')) {
    savedTheme = URL_THEME
  } else {
    try {
      savedTheme = normalizeThemeMode(localStorage.getItem('orca-turn-metrics:panelTheme'))
    } catch {
      /* ignore */
    }
  }
  applyPanelTheme(savedTheme)
  reportHostThemeToWorker()

  if (!IS_POPOVER && window.orca && typeof window.orca.on === 'function') {
    window.orca.on('theme', (payload) => {
      if (payload && (payload.colorScheme === 'light' || payload.colorScheme === 'dark')) {
        hostThemeHint = payload.colorScheme
      }
      if (activeThemeMode === 'auto') applyPanelTheme('auto')
      reportHostThemeToWorker()
    })
  }

  if (IS_POPOVER) {
    bridge.on('theme.host', (payload) => {
      if (payload && (payload.colorScheme === 'light' || payload.colorScheme === 'dark')) {
        hostThemeHint = payload.colorScheme
        if (activeThemeMode === 'auto') applyPanelTheme('auto')
      }
    })
  }

  if (typeof MutationObserver !== 'undefined') {
    const obs = new MutationObserver(() => {
      if (activeThemeMode === 'auto') applyPanelTheme('auto')
      reportHostThemeToWorker()
    })
    obs.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'style', 'data-theme']
    })
  }

  if (window.matchMedia) {
    const mq = window.matchMedia('(prefers-color-scheme: light)')
    const onMq = () => {
      if (activeThemeMode === 'auto') applyPanelTheme('auto')
      reportHostThemeToWorker()
    }
    if (typeof mq.addEventListener === 'function') mq.addEventListener('change', onMq)
    else if (typeof mq.addListener === 'function') mq.addListener(onMq)
  }
}

async function init() {
  const hostLocaleReady = setupLanguageListeners()
  setupThemeListeners()

  if (IS_POPOVER) {
    el('closePopoverBtn').style.display = 'inline-flex'
    el('pinPopoverBtn').style.display = 'inline-flex'
    el('launchPopoverBtn').style.display = 'none'
    syncHeaderTitle()
    syncPinButton()

    el('closePopoverBtn').addEventListener('click', () => {
      bridge.closePopover()
    })

    el('pinPopoverBtn').addEventListener('click', () => {
      popoverPinned = !popoverPinned
      el('pinPopoverBtn').classList.toggle('toggle-pill', true)
      el('pinPopoverBtn').classList.toggle('on', popoverPinned)
      syncPinButton()
    })

    window.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') {
        bridge.closePopover()
      }
    })

    window.addEventListener('blur', () => {
      if (!popoverAutoClose || popoverPinned) return
      if (Date.now() - pageMountedAt < 1100) return
      bridge.closePopover()
    })
  } else {
    let launchFeedbackTimer = null
    el('launchPopoverBtn').addEventListener('click', async () => {
      if (!bridge.canRequest()) return
      const res = await bridge.request('togglePopover')
      if (res && res.reason === 'no_browser') {
        launchNoBrowserActive = true
        const d = I18N.dict(activeLang)
        const btn = el('launchPopoverBtn')
        btn.textContent = d.noBrowserBtn
        btn.title = d.noBrowserTitle
        if (launchFeedbackTimer) clearTimeout(launchFeedbackTimer)
        launchFeedbackTimer = setTimeout(() => {
          launchFeedbackTimer = null
          launchNoBrowserActive = false
          const curDict = I18N.dict(activeLang)
          btn.textContent = curDict.launchPopover
          btn.title = curDict.launchPopoverTitle
        }, 2500)
      }
    })
  }

  el('langBtn').addEventListener('click', async () => {
    const hostLang = getEffectiveHostLang()
    const next = I18N.nextLanguagePreference(activeLangPref, hostLang)
    const seq = ++langReqSeq
    pendingLangPref = next

    applyPanelLanguage(next, next === 'auto' ? workerAutoLang : undefined)
    if (lastState) {
      lastState = {
        ...lastState,
        config: { ...(lastState.config || {}), language: next },
        resolvedLanguage: activeLang
      }
      render(lastState)
    }
    if (lastHistory) {
      renderHistory(lastHistory)
    }

    if (bridge.canRequest()) {
      try {
        const updated = await bridge.request('setLanguage', { language: next })
        if (seq === langReqSeq) {
          pendingLangPref = null
          if (updated) render(updated)
        }
      } catch {
        if (seq === langReqSeq) {
          pendingLangPref = null
        }
      }
    } else if (seq === langReqSeq) {
      pendingLangPref = null
    }
  })

  el('themeBtn').addEventListener('click', async () => {
    const idx = THEME_ORDER.indexOf(activeThemeMode)
    const next = THEME_ORDER[(idx + 1) % THEME_ORDER.length]
    applyPanelTheme(next)
    if (bridge.canRequest()) {
      try {
        const updated = await bridge.request('setTheme', { theme: next })
        render(updated)
      } catch {
        /* local override already applied */
      }
    }
  })

  el('popoverModeBtn').addEventListener('click', async () => {
    if (!bridge.canRequest()) return
    const nextMode = currentClickMode === 'popover' ? 'sidebar' : 'popover'
    const next = await bridge.request('setClickOpenMode', { mode: nextMode })
    render(next)
  })

  el('refreshBtn').addEventListener('click', async () => {
    if (!bridge.canRequest()) return
    render(await bridge.request('refresh'))
    if (activeMainTab === 'history') {
      await loadHistory(true)
    }
  })

  el('followBtn').addEventListener('click', async () => {
    if (!bridge.canRequest()) return
    render(await bridge.request('pinSession', { key: null }))
  })

  el('heroBar').addEventListener('click', () => {
    setMainTab(activeMainTab === 'live' ? 'history' : 'live')
  })

  el('heroBar').addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault()
      setMainTab(activeMainTab === 'live' ? 'history' : 'live')
    }
  })

  el('mainTabs').addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-tab]')
    if (!btn) return
    setMainTab(btn.dataset.tab)
  })

  el('historySubTabs').addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-sub]')
    if (!btn) return
    setHistorySub(btn.dataset.sub)
  })

  el('rangeCtrl').addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-range]')
    if (!btn) return
    activeRange = btn.dataset.range
    void loadHistory(false)
  })

  el('scopeCtrl').addEventListener('click', async (ev) => {
    const btn = ev.target.closest('button[data-scope]')
    if (!btn || !bridge.canRequest()) return
    render(await bridge.request('setScope', { scope: btn.dataset.scope }))
  })

  el('prefixChk').addEventListener('change', async (ev) => {
    if (!bridge.canRequest()) return
    render(await bridge.request('togglePrefix', { show: ev.target.checked }))
  })

  bridge.on('metrics.updated', (payload) => {
    render(payload)
  })

  if (!IS_POPOVER && window.orca?.plugin?.on) {
    window.orca.plugin.on('panel.ping', (payload) => {
      const isVisible =
        document.visibilityState === 'visible' &&
        window.innerWidth > 0 &&
        window.innerHeight > 0 &&
        getComputedStyle(document.documentElement).visibility !== 'hidden'
      if (isVisible) {
        void window.orca.plugin.request('panelPong', { id: payload?.id }).catch(() => undefined)
      }
    })
  }

  if (bridge.canRequest()) {
    await hostLocaleReady
    render(await bridge.request('getState'))
  }
}

void init()
