import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import type { Disposable, OrcaWorkerApi } from 'orca/worker'
import { collectAllSessions } from './adapters/index.ts'
import { defaultHomeDir, normFsPath } from './adapters/common.ts'
import {
  buildUsageHistory,
  normalizeHistoryRange,
  type KnownProjectInfo,
  type KnownWorkspaceInfo,
  type ProjectCatalog
} from './history.ts'
import {
  loadOrcaDomainIndex,
  normalizeNativeIdVariants,
  resolveWorkspaceDomainMatch
} from './orca-domain.ts'
import {
  extractFocusedSessionHint,
  matchesSessionIdSet,
  orderSessionsForDisplay,
  pickActiveSession,
  type FocusedSessionHint
} from './selection.ts'
import {
  SOURCE_LABELS,
  fmtTokens,
  fmtTps,
  formatStatusBarText,
  type FollowMode,
  type HistoryRange,
  type MetricsStatePayload,
  type PanelTheme,
  type PluginConfig,
  type SessionMetrics,
  type TokenScope,
  type UsageHistoryPayload
} from './protocol.ts'

const ITEM_ID = 'metrics'
const PANEL_ID = 'turn-metrics'

function defaultConfig(): PluginConfig {
  return {
    tokenScope: 'session',
    panelTheme: 'auto',
    showAgentPrefix: false,
    pollIntervalSec: 3,
    opencodeDbPath: '',
    piSessionsPath: '',
    hermesStatePath: '',
    enabledSources: {
      antigravity: true,
      claude: true,
      codex: true,
      opencode: true,
      gemini: true,
      pi: true,
      hermes: true
    }
  }
}

function cleanJson<T>(val: T): T {
  return JSON.parse(JSON.stringify(val)) as T
}

function normalizeScope(v: unknown): TokenScope {
  if (v === 'turn' || v === 'context' || v === 'session') return v
  return 'session'
}

function normalizeTheme(v: unknown): PanelTheme {
  if (v === 'light' || v === 'dark' || v === 'auto') return v
  return 'auto'
}

function normalizePollSec(v: unknown): number {
  const n = Number(v)
  if (!Number.isFinite(n)) return 3
  return Math.min(60, Math.max(2, Math.round(n)))
}

function buildTooltip(
  session: SessionMetrics | null,
  _scope: TokenScope,
  followMode: FollowMode,
  focusedName?: string
): string {
  if (!session) {
    if (followMode === 'workspace-empty') {
      return `当前会话${focusedName ? `（${focusedName}）` : ''}暂无记录 · 点击查看详情`
    }
    return '暂未检测到近期会话 · 点击查看详情'
  }
  const meta = SOURCE_LABELS[session.source]
  const head = `${meta.name}${session.model ? ` · ${session.model}` : ''}`
  const breakdown = `入 ${fmtTokens(session.totals.input)} / 缓 ${fmtTokens(session.totals.cached)} / 出 ${fmtTokens(session.totals.output)}`
  const avg = session.avgTps ? ` · 均速 ${fmtTps(session.avgTps)}` : ''
  return `${head} ｜ ${breakdown}${avg} · 点击查看详情`
}

function computeTone(session: SessionMetrics | null): MetricsStatePayload['statusBarTone'] {
  if (!session) return 'neutral'
  if (session.running || session.latestTurn?.live) return 'success'
  const tps = session.latestTurn?.tps
  if (tps != null && tps >= 100) return 'success'
  if (Date.now() - session.updatedAt < 120_000) return 'accent'
  return 'neutral'
}

function orcaCliCandidates(): string[] {
  const out: string[] = ['orca']
  if (process.platform === 'win32') {
    const localApp = process.env.LOCALAPPDATA || path.join(defaultHomeDir(), 'AppData', 'Local')
    out.unshift(path.join(localApp, 'Programs', 'orca', 'resources', 'bin', 'orca.exe'))
    out.unshift(path.join(path.dirname(process.execPath), 'resources', 'bin', 'orca.exe'))
  } else if (process.platform === 'darwin') {
    out.unshift('/Applications/Orca.app/Contents/Resources/bin/orca')
    out.unshift('/opt/homebrew/bin/orca')
  } else {
    out.unshift('/usr/local/bin/orca')
  }
  return [...new Set(out)]
}

let activeDispose: (() => void) | null = null

export default function activate(orca: OrcaWorkerApi): void {
  if (activeDispose) activeDispose()

  const homeDir = defaultHomeDir()
  let config = defaultConfig()
  let pinnedKey: string | null = null
  let lastState: MetricsStatePayload | null = null
  let historyCache: { fetchedAt: number; sessions: SessionMetrics[] } | null = null
  let cachedOpenTarget: { bin: string; key: string } | null = null
  let lastBarSig = ''
  let lastEventWorkspaceId: string | null = null
  let lastEventFocusedHint: FocusedSessionHint | null = null
  const lastEventSessionByWorkspace = new Map<string, string>()
  let stopped = false
  let refreshing = false
  let pendingRefresh = false
  let inFlightRefresh: Promise<MetricsStatePayload> | null = null
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let debounceTimer: ReturnType<typeof setTimeout> | null = null

  const subs: Disposable[] = []

  const syncSettings = async (): Promise<void> => {
    try {
      const s = await orca.settings.get()
      config = {
        tokenScope: normalizeScope(s.tokenScope),
        panelTheme: normalizeTheme(s.panelTheme),
        showAgentPrefix: Boolean(s.showAgentPrefix),
        pollIntervalSec: normalizePollSec(s.pollIntervalSec),
        opencodeDbPath: typeof s.opencodeDbPath === 'string' ? s.opencodeDbPath : '',
        piSessionsPath: typeof s.piSessionsPath === 'string' ? s.piSessionsPath : '',
        hermesStatePath: typeof s.hermesStatePath === 'string' ? s.hermesStatePath : '',
        enabledSources: {
          antigravity: s.enableAntigravity !== false,
          claude: s.enableClaude !== false,
          codex: s.enableCodex !== false,
          opencode: s.enableOpenCode !== false,
          gemini: s.enableGemini !== false,
          pi: s.enablePi !== false,
          hermes: s.enableHermes !== false
        }
      }
    } catch {
      /* keep current config */
    }
  }

  const resolveHostContext = async (): Promise<{
    focusedWorkspace: MetricsStatePayload['focusedWorkspace']
    focusedHint: FocusedSessionHint | null
    runningPrefixes: Set<string>
    workspaceSessionPrefixes: Set<string>
    terminalSessionMap: Map<string, string>
    isSharedPathWorkspace: boolean
  }> => {
    let focusedWorkspace: MetricsStatePayload['focusedWorkspace'] = null
    let focusedHint: FocusedSessionHint | null = null
    const runningPrefixes = new Set<string>()
    const workspaceSessionPrefixes = new Set<string>()
    const terminalSessionMap = new Map<string, string>()
    let isSharedPathWorkspace = false

    try {
      const ctx = orca.host.has('workspace.readContext')
        ? await orca.host.call('workspace.readContext').catch(() => null)
        : null
      if (ctx) {
        focusedWorkspace = {
          id: ctx.workspaceId,
          name: ctx.displayName,
          branch: ctx.branch
        }
        focusedHint = extractFocusedSessionHint(ctx)
        if (!focusedHint && ctx.workspaceId && ctx.workspaceId === lastEventWorkspaceId) {
          focusedHint = lastEventFocusedHint
        }
      }

      if (orca.host.has('workspace.list')) {
        const wsList = await orca.host.call('workspace.list', { includeStatus: false }).catch(() => null)
        if (wsList?.workspaces && focusedWorkspace?.id) {
          const match = wsList.workspaces.find((w) => w.id === focusedWorkspace?.id)
          if (match) {
            focusedWorkspace.path = match.path
            if (!focusedWorkspace.name) focusedWorkspace.name = match.project || match.name
            if (!focusedWorkspace.branch && match.branch) focusedWorkspace.branch = match.branch
            const normMatchPath = normFsPath(match.path)
            if (normMatchPath) {
              const siblings = wsList.workspaces.filter((w) => normFsPath(w.path) === normMatchPath)
              if (siblings.length > 1) isSharedPathWorkspace = true
            }
          }
        }
      }

      if (orca.host.has('agents.list')) {
        const ag = await orca.host
          .call('agents.list', focusedWorkspace?.id ? { workspaceId: focusedWorkspace.id } : undefined)
          .catch(() => null)
        for (const a of ag?.agents || []) {
          if (a.terminalId && a.sessionId) {
            terminalSessionMap.set(a.terminalId, a.sessionId)
          }
          if (a.sessionId) {
            for (const v of normalizeNativeIdVariants(a.sessionId)) {
              workspaceSessionPrefixes.add(v)
              if (a.state === 'working' || a.state === 'blocked' || a.state === 'waiting') {
                runningPrefixes.add(v)
              }
            }
          }
        }
      }

      if (orca.host.has('agent.listSessions')) {
        const sl = await orca.host
          .call(
            'agent.listSessions',
            focusedWorkspace?.id ? { workspaceId: focusedWorkspace.id, limit: 30 } : { limit: 30 }
          )
          .catch(() => null)
        for (const s of sl?.sessions || []) {
          for (const v of normalizeNativeIdVariants(s.sessionId)) {
            if (focusedWorkspace?.id && s.workspaceId === focusedWorkspace.id) {
              workspaceSessionPrefixes.add(v)
            }
            if (s.running) runningPrefixes.add(v)
          }
        }
      }
    } catch {
      /* host queries are best-effort */
    }

    return {
      focusedWorkspace,
      focusedHint,
      runningPrefixes,
      workspaceSessionPrefixes,
      terminalSessionMap,
      isSharedPathWorkspace
    }
  }

  const pushStatusBar = (state: MetricsStatePayload): void => {
    if (!orca.host.has('statusBar.update')) return
    const tooltip = buildTooltip(
      state.active,
      state.config.tokenScope,
      state.followMode,
      state.focusedWorkspace?.name
    )
    const sig = `${state.statusBarText}\n${state.statusBarTone}\n${tooltip}`
    if (sig !== lastBarSig) {
      lastBarSig = sig
      void orca.host
        .call('statusBar.update', {
          id: ITEM_ID,
          text: state.statusBarText,
          icon: 'bar-chart-3',
          tone: state.statusBarTone,
          tooltip,
          visible: true
        })
        .catch(() => {
          lastBarSig = ''
        })
    }
  }

  const applyConfigToLastState = (): MetricsStatePayload | null => {
    if (!lastState) return null
    const statusBarText = formatStatusBarText(
      lastState.active,
      config.tokenScope,
      config.showAgentPrefix
    )
    const nextState: MetricsStatePayload = {
      ...lastState,
      updatedAt: Date.now(),
      config: { ...config, enabledSources: { ...config.enabledSources } },
      pinnedKey,
      statusBarText
    }
    lastState = nextState
    pushStatusBar(nextState)
    orca.panels.post('metrics.updated', cleanJson(nextState) as any)
    return nextState
  }

  const refresh = async (): Promise<MetricsStatePayload> => {
    if (refreshing) {
      pendingRefresh = true
      if (lastState) return lastState
      if (inFlightRefresh) return inFlightRefresh
    }
    refreshing = true
    const run = (async (): Promise<MetricsStatePayload> => {
      try {
        const {
          focusedWorkspace,
          focusedHint,
          runningPrefixes,
          workspaceSessionPrefixes,
          terminalSessionMap,
          isSharedPathWorkspace
        } = await resolveHostContext()

        const domainIndex = loadOrcaDomainIndex(homeDir)
        const domainMatch = resolveWorkspaceDomainMatch(focusedWorkspace?.id, domainIndex)
        const strictWorkspaceIsolation =
          Boolean(focusedWorkspace?.id) && (domainMatch.hasWorkspaceRecord || isSharedPathWorkspace)

        const sessions = collectAllSessions(config, homeDir, 24, domainMatch.nativeIds)

        for (const s of sessions) {
          if (matchesSessionIdSet(s, runningPrefixes)) s.running = true
        }
        sessions.sort((a, b) => {
          if (a.running !== b.running) return a.running ? -1 : 1
          return b.updatedAt - a.updatedAt
        })

        const lastEventSessionId = focusedWorkspace?.id
          ? lastEventSessionByWorkspace.get(focusedWorkspace.id) || null
          : null
        const focusScopeOpts = {
          focusedPath: focusedWorkspace?.path,
          workspaceSessionPrefixes,
          exactWorkspaceNativeIds: domainMatch.nativeIds,
          otherWorkspaceNativeIds: domainMatch.otherWorkspaceNativeIds,
          strictWorkspaceIsolation
        }
        const { session: active, followMode } = pickActiveSession(sessions, {
          pinnedKey,
          ...focusScopeOpts,
          focusedHint,
          terminalSessionMap,
          lastEventSessionId
        })
        const orderedSessions = orderSessionsForDisplay(sessions, focusScopeOpts)
        const liveConfig: PluginConfig = {
          ...config,
          enabledSources: { ...config.enabledSources }
        }
        const statusBarText = formatStatusBarText(
          active,
          liveConfig.tokenScope,
          liveConfig.showAgentPrefix
        )
        const statusBarTone = computeTone(active)

        const state: MetricsStatePayload = {
          updatedAt: Date.now(),
          focusedWorkspace,
          config: liveConfig,
          selectedKey: active?.key || null,
          pinnedKey,
          followMode,
          active,
          sessions: orderedSessions.slice(0, 24),
          statusBarText,
          statusBarTone
        }
        lastState = state
        pushStatusBar(state)
        orca.panels.post('metrics.updated', cleanJson(state) as any)
        return state
      } finally {
        refreshing = false
        inFlightRefresh = null
        if (pendingRefresh && !stopped) {
          pendingRefresh = false
          setTimeout(() => void refresh(), 250)
        }
      }
    })()
    inFlightRefresh = run
    return run
  }

  const scheduleDebouncedRefresh = (delayMs = 250): void => {
    if (stopped) return
    if (debounceTimer) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      void refresh()
    }, delayMs)
    debounceTimer.unref?.()
  }

  const restartPollTimer = (): void => {
    if (pollTimer) clearInterval(pollTimer)
    pollTimer = setInterval(() => {
      void refresh()
    }, config.pollIntervalSec * 1000)
    pollTimer.unref?.()
  }

  const loadProjectCatalog = async (): Promise<ProjectCatalog> => {
    const projects: KnownProjectInfo[] = []
    const workspaces: KnownWorkspaceInfo[] = []
    try {
      if (orca.host.has('project.list')) {
        const res = await orca.host.call('project.list').catch(() => null)
        for (const p of res?.projects || []) {
          if (p?.id && p?.name) {
            projects.push({ id: p.id, name: p.name, path: p.path || undefined })
          }
        }
      }
      if (orca.host.has('workspace.list')) {
        const res = await orca.host.call('workspace.list', { includeStatus: false }).catch(() => null)
        for (const w of res?.workspaces || []) {
          if (w?.id) {
            workspaces.push({
              id: w.id,
              name: w.name || undefined,
              path: w.path || undefined,
              projectId: w.projectId ?? null,
              projectName: w.project ?? null
            })
          }
        }
      }
    } catch {
      /* best-effort host catalog */
    }
    const domainIndex = loadOrcaDomainIndex(homeDir)
    return {
      projects,
      workspaces,
      workspaceIdByNativeId: domainIndex.workspaceKeyByNativeId
    }
  }

  const getHistoryPayload = async (
    range: HistoryRange,
    force = false
  ): Promise<UsageHistoryPayload> => {
    const now = Date.now()
    if (force || !historyCache || now - historyCache.fetchedAt > 60_000) {
      const scanned = collectAllSessions(config, homeDir, 400, [], 366 * 86_400_000)
      historyCache = { fetchedAt: now, sessions: scanned }
    }
    const merged = lastState?.sessions?.length
      ? [...historyCache.sessions, ...lastState.sessions]
      : historyCache.sessions
    const catalog = await loadProjectCatalog()
    return buildUsageHistory(merged, range, now, catalog)
  }

  subs.push(
    orca.panels.handle('getState', async () => {
      return cleanJson(lastState || (await refresh())) as any
    }),
    orca.panels.handle('refresh', async () => {
      historyCache = null
      return cleanJson(await refresh()) as any
    }),
    orca.panels.handle('getHistory', async (input) => {
      const rec = (input && typeof input === 'object' ? input : {}) as {
        range?: string
        force?: boolean
      }
      const range = normalizeHistoryRange(rec.range)
      return cleanJson(await getHistoryPayload(range, Boolean(rec.force))) as any
    }),
    orca.panels.handle('pinSession', async (input) => {
      const rec = (input && typeof input === 'object' ? input : {}) as { key?: string | null }
      pinnedKey = typeof rec.key === 'string' && rec.key ? rec.key : null
      if (lastState) {
        const pinned = pinnedKey ? lastState.sessions.find((s) => s.key === pinnedKey) || null : null
        if (pinned) {
          const statusBarText = formatStatusBarText(
            pinned,
            config.tokenScope,
            config.showAgentPrefix
          )
          lastState = {
            ...lastState,
            updatedAt: Date.now(),
            pinnedKey,
            selectedKey: pinned.key,
            followMode: 'pinned',
            active: pinned,
            statusBarText,
            statusBarTone: computeTone(pinned)
          }
          pushStatusBar(lastState)
          orca.panels.post('metrics.updated', cleanJson(lastState) as any)
        } else {
          lastState = { ...lastState, pinnedKey }
        }
      }
      return cleanJson(await refresh()) as any
    }),
    orca.panels.handle('setScope', async (input) => {
      const rec = (input && typeof input === 'object' ? input : {}) as { scope?: string }
      const next = normalizeScope(rec.scope)
      config = { ...config, tokenScope: next }
      const immediate = applyConfigToLastState()
      await orca.settings.set('tokenScope', next).catch(() => undefined)
      return cleanJson(immediate || (await refresh())) as any
    }),
    orca.panels.handle('setTheme', async (input) => {
      const rec = (input && typeof input === 'object' ? input : {}) as { theme?: string }
      const next = normalizeTheme(rec.theme)
      config = { ...config, panelTheme: next }
      const immediate = applyConfigToLastState()
      await orca.settings.set('panelTheme', next).catch(() => undefined)
      return cleanJson(immediate || (await refresh())) as any
    }),
    orca.panels.handle('togglePrefix', async (input) => {
      const rec = (input && typeof input === 'object' ? input : {}) as { show?: boolean }
      const next = Boolean(rec.show)
      config = { ...config, showAgentPrefix: next }
      const immediate = applyConfigToLastState()
      await orca.settings.set('showAgentPrefix', next).catch(() => undefined)
      return cleanJson(immediate || (await refresh())) as any
    })
  )

  subs.push(
    orca.commands.register('turn-metrics.refresh', async () => {
      historyCache = null
      const s = await refresh()
      return s.statusBarText
    }),
    orca.commands.register('turn-metrics.openPanel', async () => {
      const runOrca = (bin: string, args: string[]) =>
        new Promise<{ ok: boolean; stdout: string }>((resolve) => {
          execFile(bin, args, { timeout: 5000 }, (err, stdout) => {
            resolve({ ok: !err, stdout: String(stdout || '') })
          })
        })

      if (cachedOpenTarget) {
        const fast = await runOrca(cachedOpenTarget.bin, [
          'plugin',
          'open',
          cachedOpenTarget.key,
          '--panel',
          PANEL_ID
        ])
        if (fast.ok) return
        cachedOpenTarget = null
      }

      const bins = orcaCliCandidates().filter((b) => b === 'orca' || fs.existsSync(b))
      for (const bin of bins) {
        const listed = await runOrca(bin, ['plugin', 'list'])
        const m = listed.stdout.match(/^([a-z0-9_-]+\.turn-metrics)\s+/m)
        const keyCandidates = [
          ...(m?.[1] ? [m[1]] : []),
          'lciop123.turn-metrics',
          'local.turn-metrics'
        ]
        for (const key of new Set(keyCandidates)) {
          const opened = await runOrca(bin, ['plugin', 'open', key, '--panel', PANEL_ID])
          if (opened.ok) {
            cachedOpenTarget = { bin, key }
            return
          }
        }
      }
      if (orca.host.has('commands.run')) {
        void orca.host.call('commands.run', { action: 'sidebar.right.toggle' }).catch(() => undefined)
      }
    })
  )

  subs.push(
    orca.events.on('agent.status.changed', (payload) => {
      const wsKey = payload?.workspaceListId || payload?.workspaceId || null
      if (wsKey && payload?.sessionId) {
        lastEventSessionByWorkspace.set(wsKey, payload.sessionId)
      }
      scheduleDebouncedRefresh(180)
    }),
    orca.events.on('workspace.changed', (payload) => {
      const ctx = payload?.context
      const nextWsId = ctx?.workspaceId || null
      if (nextWsId && lastEventWorkspaceId && nextWsId !== lastEventWorkspaceId) {
        pinnedKey = null
      }
      lastEventWorkspaceId = nextWsId
      lastEventFocusedHint = extractFocusedSessionHint(ctx)
      scheduleDebouncedRefresh(50)
    }),
    orca.settings.onDidChange(() => {
      historyCache = null
      void syncSettings().then(() => {
        restartPollTimer()
        void refresh()
      })
    })
  )

  void syncSettings().then(() => {
    if (stopped) return
    restartPollTimer()
    void refresh()
  })

  activeDispose = () => {
    stopped = true
    if (pollTimer) clearInterval(pollTimer)
    if (debounceTimer) clearTimeout(debounceTimer)
    pollTimer = null
    debounceTimer = null
    for (const s of subs) {
      try {
        s.dispose()
      } catch {
        /* ignore */
      }
    }
  }
}

export function deactivate(): void {
  if (activeDispose) {
    activeDispose()
    activeDispose = null
  }
}
