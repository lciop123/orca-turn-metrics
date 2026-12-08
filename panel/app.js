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
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(v >= 10_000_000 ? 1 : 2)}M`
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`
  return String(Math.round(v))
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
  })
  el('followBtn').addEventListener('click', async () => {
    render(await window.orca.plugin.request('pinSession', { key: null }))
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
