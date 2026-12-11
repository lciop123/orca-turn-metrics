import {
  SOURCE_LABELS,
  fmtTokens,
  fmtTps,
  type ClickOpenMode,
  type FollowMode,
  type LanguagePreference,
  type ResolvedLanguage,
  type SessionMetrics,
  type TokenScope
} from './protocol.ts'

export function normalizeLanguage(v: unknown): LanguagePreference {
  if (v === 'zh' || v === 'en' || v === 'auto') return v
  return 'auto'
}

export function detectLanguageFromLocale(locale?: string | null): ResolvedLanguage {
  const raw = typeof locale === 'string' ? locale.trim().toLowerCase() : ''
  if (!raw) return 'en'
  if (raw === 'zh' || raw.startsWith('zh-') || raw.startsWith('zh_')) {
    return 'zh'
  }
  return 'en'
}

export function detectSystemLocale(env: NodeJS.ProcessEnv = process.env): string {
  const envLocale = (env.LC_ALL || env.LC_MESSAGES || env.LANG || '').trim()
  if (envLocale && !/^(c|posix)(\.|$)/i.test(envLocale)) {
    return envLocale
  }
  try {
    const intlLocale = Intl.DateTimeFormat().resolvedOptions().locale
    if (intlLocale) return intlLocale
  } catch {
    /* ignore */
  }
  return 'en'
}

export function resolveEffectiveHostLocale(
  lastHostLocale?: string | null,
  env: NodeJS.ProcessEnv = process.env
): string {
  const host = typeof lastHostLocale === 'string' ? lastHostLocale.trim() : ''
  return host || detectSystemLocale(env)
}

export function resolveLanguage(
  pref: LanguagePreference,
  hostLocale?: string | null,
  fallbackLocale?: string | null
): ResolvedLanguage {
  if (pref === 'zh') return 'zh'
  if (pref === 'en') return 'en'
  const host = typeof hostLocale === 'string' ? hostLocale.trim() : ''
  if (host) return detectLanguageFromLocale(host)
  const fb = typeof fallbackLocale === 'string' ? fallbackLocale.trim() : ''
  if (fb) return detectLanguageFromLocale(fb)
  return detectLanguageFromLocale(detectSystemLocale())
}

export function nextLanguagePreference(
  currentPref: LanguagePreference,
  hostLang: ResolvedLanguage
): LanguagePreference {
  if (currentPref === 'auto') return hostLang === 'zh' ? 'en' : 'zh'
  if (currentPref === 'en') return hostLang === 'zh' ? 'zh' : 'auto'
  return hostLang === 'zh' ? 'auto' : 'en'
}

export function formatRelativeTime(
  ts: number | null | undefined,
  lang: ResolvedLanguage = 'zh',
  nowMs: number = Date.now()
): string {
  if (!ts || !Number.isFinite(ts)) return '--'
  const diff = Math.max(0, nowMs - ts)
  if (lang === 'en') {
    if (diff < 10_000) return 'just now'
    if (diff < 60_000) return `${Math.floor(diff / 1000)}s ago`
    if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`
    if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`
    return `${Math.floor(diff / 86_400_000)}d ago`
  }
  if (diff < 10_000) return '刚刚'
  if (diff < 60_000) return `${Math.floor(diff / 1000)}秒前`
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}小时前`
  return `${Math.floor(diff / 86_400_000)}天前`
}

export function buildStatusBarTooltip(
  session: SessionMetrics | null,
  _scope: TokenScope,
  followMode: FollowMode,
  clickOpenMode: ClickOpenMode,
  focusedName?: string,
  lang: ResolvedLanguage = 'zh'
): string {
  if (lang === 'en') {
    const actionHint =
      clickOpenMode === 'popover' ? 'Click to toggle popover' : 'Click to toggle panel'
    if (!session) {
      if (followMode === 'workspace-empty') {
        return `No turns yet${focusedName ? ` (${focusedName})` : ''} · ${actionHint}`
      }
      return `No recent session detected · ${actionHint}`
    }
    const meta = SOURCE_LABELS[session.source]
    const head = `${meta.name}${session.model ? ` · ${session.model}` : ''}`
    const breakdown = `In ${fmtTokens(session.totals.input)} / Cache ${fmtTokens(session.totals.cached)} / Out ${fmtTokens(session.totals.output)}`
    const avg = session.avgTps ? ` · Avg ${fmtTps(session.avgTps)}` : ''
    return `${head} | ${breakdown}${avg} · ${actionHint}`
  }

  const actionHint =
    clickOpenMode === 'popover' ? '点击展开/收起上方浮窗' : '点击展开/收起详情面板'
  if (!session) {
    if (followMode === 'workspace-empty') {
      return `当前会话${focusedName ? `（${focusedName}）` : ''}暂无记录 · ${actionHint}`
    }
    return `暂未检测到近期会话 · ${actionHint}`
  }
  const meta = SOURCE_LABELS[session.source]
  const head = `${meta.name}${session.model ? ` · ${session.model}` : ''}`
  const breakdown = `入 ${fmtTokens(session.totals.input)} / 缓 ${fmtTokens(session.totals.cached)} / 出 ${fmtTokens(session.totals.output)}`
  const avg = session.avgTps ? ` · 均速 ${fmtTps(session.avgTps)}` : ''
  return `${head} ｜ ${breakdown}${avg} · ${actionHint}`
}
