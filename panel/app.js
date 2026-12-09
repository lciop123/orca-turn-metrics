const SOURCE_LABELS = {
  antigravity: { name: 'Antigravity', color: '#38bdf8' },
  claude: { name: 'Claude Code', color: '#ff8b6b' },
  codex: { name: 'Codex', color: '#34d399' },
  opencode: { name: 'OpenCode', color: '#60a5fa' },
  gemini: { name: 'Gemini CLI', color: '#c084fc' },
  pi: { name: 'pi', color: '#fbbf24' }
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
  if (!ts) return '--'
  const diff = Math.max(0, Date.now() - ts)
  if (diff < 10_000) return '刚刚'
  if (diff < 60_000) return `${Math.floor(diff / 1000)}秒前`
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}小时前`
  return `${Math.floor(diff / 86_400_000)}天前`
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

const FOLLOW_MODE_TEXT = {
  pinned: '已固定会话',
  'focused-session': '独立会话计数',
  'workspace-active': '当前会话运行中',
  'workspace-recent': '当前会话',
  'workspace-empty': '新会话（0 回合）',
  'global-fallback': '全局最近'
}

let activeMainTab = 'live'
let activeHistSub = 'overview'
let activeRange = 'all'
let lastHistory = null

function setMainTab(tab) {
  activeMainTab = tab === 'history' ? 'history' : 'live'
  el('liveView').style.display = activeMainTab === 'live' ? 'flex' : 'none'
  el('historyView').style.display = activeMainTab === 'history' ? 'flex' : 'none'
  for (const btn of el('mainTabs').querySelectorAll('button')) {
    btn.classList.toggle('on', btn.dataset.tab === activeMainTab)
  }
  if (activeMainTab === 'history') {
    void loadHistory(false)
  }
}

function setHistorySub(sub) {
  activeHistSub = sub === 'models' ? 'models' : 'overview'
  el('histOverviewPane').style.display = activeHistSub === 'overview' ? 'flex' : 'none'
  el('histModelsPane').style.display = activeHistSub === 'models' ? 'flex' : 'none'
  for (const btn of el('historySubTabs').querySelectorAll('button')) {
    btn.classList.toggle('on', btn.dataset.sub === activeHistSub)
  }
}

async function loadHistory(force = false) {
  el('historyLoading').style.display = 'inline'
  try {
    const data = await window.orca.plugin.request('getHistory', {
      range: activeRange,
      force
    })
    lastHistory = data
    renderHistory(data)
  } finally {
    el('historyLoading').style.display = 'none'
  }
}

function renderHeatmap(days) {
  const grid = el('heatmapGrid')
  const monthsEl = el('heatmapMonths')
  const tipEl = el('heatmapTip')
  grid.innerHTML = ''
  monthsEl.innerHTML = ''
  if (!days || !days.length) return

  // Pad leading empty cells so columns align Sunday (0) .. Saturday (6)
  const [y0, m0, d0] = days[0].date.split('-').map(Number)
  const firstDow = new Date(y0, m0 - 1, d0).getDay()
  const totalCols = Math.ceil((firstDow + days.length) / 7)

  const monthLabels = new Array(totalCols).fill('')
  let prevMonth = -1
  for (let i = 0; i < days.length; i++) {
    const col = Math.floor((firstDow + i) / 7)
    const m = Number(days[i].date.slice(5, 7))
    if (m !== prevMonth) {
      if (col === 0 || !monthLabels[col - 1]) {
        monthLabels[col] = `${m}月`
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
    if (cellEl) cellEl.classList.add('sel')
    if (day.totalTokens > 0) {
      tipEl.textContent = `${day.date} · ${fmtTokens(day.totalTokens)} tokens · ${day.sessions} 会话 · ${day.turns} 回合`
    } else {
      tipEl.textContent = `${day.date} · 无活动记录`
    }
  }

  for (const day of days) {
    const cell = document.createElement('span')
    cell.className = `hm-cell lv-${day.level || 0}`
    cell.title =
      day.totalTokens > 0
        ? `${day.date}: ${fmtTokens(day.totalTokens)} tokens (${day.sessions} 会话 / ${day.turns} 回合)`
        : `${day.date}: 0 tokens`
    cell.addEventListener('mouseenter', () => showTip(day, cell))
    cell.addEventListener('click', () => showTip(day, cell))
    grid.appendChild(cell)
  }

  // Auto-scroll to the newest week on the right
  requestAnimationFrame(() => {
    const sc = el('heatmapScroll')
    if (sc) sc.scrollLeft = sc.scrollWidth
  })
}

function renderHistory(data) {
  if (!data) return
  for (const btn of el('rangeCtrl').querySelectorAll('button')) {
    btn.classList.toggle('on', btn.dataset.range === data.range)
  }

  el('hSessions').textContent = String(data.sessionCount || 0)
  el('hTurns').textContent = String(data.turnCount || 0)
  el('hTotalTokens').textContent = fmtTokens(data.totalTokens || 0)
  el('hActiveDays').textContent = String(data.activeDays || 0)
  el('hCurStreak').textContent = `${data.currentStreakDays || 0}天`
  el('hMaxStreak').textContent = `${data.longestStreakDays || 0}天`
  el('hCost').textContent = fmtCost(data.estimatedCostUsd)
  el('hCacheSaved').textContent = `${fmtTokens(data.cacheSavedTokens || 0)} tokens`
  el('hOutput').textContent = `${fmtTokens(data.outputTokens || 0)} tokens`
  el('hCachePct').textContent = `${data.cachePct || 0}%`

  const rangeLabel =
    data.range === '7d'
      ? '近 7 天'
      : data.range === '30d'
        ? '近 30 天'
        : data.range === '90d'
          ? '近 90 天'
          : '最近'
  el('heatmapSummary').textContent = `${rangeLabel}共使用 ${fmtTokens(data.totalTokens || 0)} Token，活跃 ${data.activeDays || 0} 天。`

  renderHeatmap(data.heatmapDays || [])

  // Render Agent distribution
  const distEl = el('agentDist')
  const agents = data.agents || []
  if (!agents.length) {
    distEl.innerHTML = ''
  } else {
    const barSegs = agents
      .map((a) => {
        const meta = SOURCE_LABELS[a.source] || { name: a.source, color: '#4da6ff' }
        return `<span class="dist-seg" style="width:${Math.max(2, a.sharePct)}%;background:${meta.color}" title="${meta.name}: ${fmtTokens(a.totalTokens)} (${a.sharePct}%)"></span>`
      })
      .join('')
    const legItems = agents
      .map((a) => {
        const meta = SOURCE_LABELS[a.source] || { name: a.source, color: '#4da6ff' }
        return `<span class="dist-item"><span class="dist-dot" style="background:${meta.color}"></span>${meta.name} ${a.sharePct}%</span>`
      })
      .join('')
    distEl.innerHTML = `<div class="dist-bar">${barSegs}</div><div class="dist-legend">${legItems}</div>`
  }

  // Render Model breakdown
  const modelList = el('modelList')
  const models = data.models || []
  if (!models.length) {
    modelList.innerHTML = '<div class="empty muted">当前时间范围内暂无模型用量</div>'
  } else {
    modelList.innerHTML = ''
    for (const m of models) {
      const card = document.createElement('div')
      card.className = 'model-card'
      const pills = (m.sources || [])
        .map((src) => {
          const meta = SOURCE_LABELS[src] || { name: src, color: '#4da6ff' }
          return `<span class="agent-pill" style="color:${meta.color};background:${meta.color}22">${meta.name}</span>`
        })
        .join('')
      const costPart = m.estimatedCostUsd != null ? `<span>费用 <strong>${fmtCost(m.estimatedCostUsd)}</strong></span>` : ''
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
          <span>总计 <strong>${fmtTokens(m.totalTokens)}</strong></span>
          <span>缓存 <strong>${m.cachePct}%</strong></span>
          <span>${m.sessionCount} 会话 · ${m.turnCount} 回合</span>
          ${costPart}
          ${speedPart}
        </div>
      `
      card.querySelector('.model-title').textContent = m.model
      modelList.appendChild(card)
    }
  }
}

function render(state) {
  if (!state) return
  const s = state.active
  const scope = state.config?.tokenScope || 'session'

  el('liveBadge').style.display = s?.running || s?.latestTurn?.live ? 'inline-block' : 'none'
  const modeEl = el('modeBadge')
  const modeText = FOLLOW_MODE_TEXT[state.followMode] || ''
  modeEl.textContent = modeText
  modeEl.style.display = modeText ? 'inline-block' : 'none'
  el('followBtn').style.display = state.pinnedKey ? 'inline-block' : 'none'
  el('prefixChk').checked = Boolean(state.config?.showAgentPrefix)

  for (const btn of el('scopeCtrl').querySelectorAll('button')) {
    btn.classList.toggle('on', btn.dataset.scope === scope)
  }

  const { tokens, cachePct } = pickScope(s, scope)
  el('mTokens').textContent = `${fmtTokens(tokens)} tokens`
  el('mCache').textContent = `${cachePct}% 缓存`
  el('mTurns').textContent = `${s ? s.turnCount : 0} 回合`
  el('mTtft').textContent = fmtTtft(s?.latestTurn?.ttftMs ?? s?.avgTtftMs)
  el('mTps').textContent = fmtTps(s?.latestTurn?.tps ?? s?.avgTps, Boolean(s?.latestTurn?.live))

  if (s) {
    const meta = SOURCE_LABELS[s.source] || { name: s.source, color: '#4da6ff' }
    const pill = el('agentPill')
    pill.textContent = meta.name
    pill.style.color = meta.color
    pill.style.background = `${meta.color}22`

    el('modelName').textContent = s.model || '默认模型'
    el('updatedAt').textContent = fmtRelTime(s.updatedAt)
    el('sessionTitle').textContent = s.title || s.sessionId
    el('sessionCwd').textContent = s.cwd ? (s.branch ? `${s.cwd} (${s.branch})` : s.cwd) : ''

    el('sInput').textContent = fmtTokens(s.totals.input)
    el('sCached').textContent = `${fmtTokens(s.totals.cached)} (${s.totals.cachePct}%)`
    el('sOutput').textContent = fmtTokens(s.totals.output)
    el('sAvg').textContent = `${fmtTtft(s.avgTtftMs).replace('TTFT ', '')} · ${fmtTps(s.avgTps)}`
    el('turnSummary').textContent = `最近 ${s.turns.length} / 共 ${s.turnCount} 轮`

    const turnList = el('turnList')
    if (!s.turns.length) {
      turnList.innerHTML = '<div class="empty muted">暂无回合记录</div>'
    } else {
      turnList.innerHTML = s.turns
        .map((t) => {
          const total = t.input + t.cached + t.cacheWrite + t.output
          const cp = calcCachePct(t.input, t.cached, t.cacheWrite)
          return `<div class="turn-row">
            <span class="muted">#${t.turnIndex}</span>
            <span>${fmtTokens(total)} <span class="muted">· ${cp}% 缓存</span></span>
            <span class="muted">${fmtTtft(t.ttftMs)}</span>
            <span>${fmtTps(t.tps, t.live)}</span>
          </div>`
        })
        .join('')
    }
  } else {
    el('agentPill').textContent = '--'
    el('modelName').textContent = '--'
    el('updatedAt').textContent = '--'
    el('sessionTitle').textContent =
      state.followMode === 'workspace-empty'
        ? `当前会话（${state.focusedWorkspace?.name || '未命名'}）暂无已记录回合`
        : '暂未检测到近期会话'
    el('sessionCwd').textContent = ''
    el('sInput').textContent = '0'
    el('sCached').textContent = '0'
    el('sOutput').textContent = '0'
    el('sAvg').textContent = '--'
    el('turnSummary').textContent = ''
    el('turnList').innerHTML = '<div class="empty muted">暂无回合记录</div>'
  }

  const sessions = state.sessions || []
  el('sessionCount').textContent = `${sessions.length} 个`
  const sessList = el('sessList')
  if (!sessions.length) {
    sessList.innerHTML = '<div class="empty muted">暂无可用会话</div>'
  } else {
    sessList.innerHTML = ''
    for (const item of sessions) {
      const meta = SOURCE_LABELS[item.source] || { name: item.source, color: '#4da6ff' }
      const btn = document.createElement('button')
      btn.className = `sess-row${item.key === state.selectedKey ? ' active' : ''}`
      btn.innerHTML = `
        <div class="sess-top">
          <span class="agent-pill" style="color:${meta.color};background:${meta.color}22">${meta.name}</span>
          ${item.inFocusedWorkspace ? '<span class="ws-tag">当前工作区</span>' : ''}
          <span class="muted">${item.model || ''}</span>
          <span class="spacer"></span>
          <span class="muted">${item.running ? '运行中' : fmtRelTime(item.updatedAt)}</span>
        </div>
        <div class="sess-title"></div>
        <div class="sess-meta">${fmtTokens(item.totals.totalTokens)} tok • ${item.totals.cachePct}% 缓存 │ ${item.turnCount} 回合 │ ${fmtTps(item.latestTurn?.tps ?? item.avgTps, Boolean(item.latestTurn?.live))}</div>
      `
      btn.querySelector('.sess-title').textContent = item.title || item.sessionId
      btn.addEventListener('click', async () => {
        const next = await window.orca.plugin.request('pinSession', { key: item.key })
        render(next)
      })
      sessList.appendChild(btn)
    }
  }
}

async function init() {
  el('refreshBtn').addEventListener('click', async () => {
    render(await window.orca.plugin.request('refresh'))
    if (activeMainTab === 'history') {
      await loadHistory(true)
    }
  })
  el('followBtn').addEventListener('click', async () => {
    render(await window.orca.plugin.request('pinSession', { key: null }))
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
    if (!btn) return
    render(await window.orca.plugin.request('setScope', { scope: btn.dataset.scope }))
  })
  el('prefixChk').addEventListener('change', async (ev) => {
    render(await window.orca.plugin.request('togglePrefix', { show: ev.target.checked }))
  })

  window.orca.plugin.on('metrics.updated', (payload) => {
    render(payload)
  })

  render(await window.orca.plugin.request('getState'))
}

void init()
