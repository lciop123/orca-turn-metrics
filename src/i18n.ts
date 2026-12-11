import {
  SOURCE_LABELS,
  STATUS_BAR_TOOLTIP_MAX_LEN,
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

function clampTooltipSegment(raw: string, maxLen: number): string {
  const singleLine = raw.replace(/[\r\n]+/g, ' ').trim()
  if (singleLine.length <= maxLen) return singleLine
  if (maxLen <= 1) return singleLine.slice(0, Math.max(0, maxLen))
  return `${singleLine.slice(0, maxLen - 1).trimEnd()}…`
}

export function buildStatusBarTooltip(
  session: SessionMetrics | null,
  _scope: TokenScope,
  followMode: FollowMode,
  clickOpenMode: ClickOpenMode,
  focusedName?: string,
  lang: ResolvedLanguage = 'zh'
): string {
  const safeFocused = focusedName ? clampTooltipSegment(focusedName, 80) : undefined
  if (lang === 'en') {
    const actionHint =
      clickOpenMode === 'popover' ? 'Click to toggle popover' : 'Click to toggle panel'
    if (!session) {
      const text =
        followMode === 'workspace-empty'
          ? `No turns yet${safeFocused ? ` (${safeFocused})` : ''} · ${actionHint}`
          : `No recent session detected · ${actionHint}`
      return clampTooltipSegment(text, STATUS_BAR_TOOLTIP_MAX_LEN)
    }
    const meta = SOURCE_LABELS[session.source]
    const safeModel = session.model ? clampTooltipSegment(session.model, 80) : ''
    const head = `${meta.name}${safeModel ? ` · ${safeModel}` : ''}`
    const breakdown = `In ${fmtTokens(session.totals.input)} / Cache ${fmtTokens(session.totals.cached)} / Out ${fmtTokens(session.totals.output)}`
    const avg = session.avgTps ? ` · Avg ${fmtTps(session.avgTps)}` : ''
    return clampTooltipSegment(
      `${head} | ${breakdown}${avg} · ${actionHint}`,
      STATUS_BAR_TOOLTIP_MAX_LEN
    )
  }

  const actionHint =
    clickOpenMode === 'popover' ? '点击展开/收起上方浮窗' : '点击展开/收起详情面板'
  if (!session) {
    const text =
      followMode === 'workspace-empty'
        ? `当前会话${safeFocused ? `（${safeFocused}）` : ''}暂无记录 · ${actionHint}`
        : `暂未检测到近期会话 · ${actionHint}`
    return clampTooltipSegment(text, STATUS_BAR_TOOLTIP_MAX_LEN)
  }
  const meta = SOURCE_LABELS[session.source]
  const safeModel = session.model ? clampTooltipSegment(session.model, 80) : ''
  const head = `${meta.name}${safeModel ? ` · ${safeModel}` : ''}`
  const breakdown = `入 ${fmtTokens(session.totals.input)} / 缓 ${fmtTokens(session.totals.cached)} / 出 ${fmtTokens(session.totals.output)}`
  const avg = session.avgTps ? ` · 均速 ${fmtTps(session.avgTps)}` : ''
  return clampTooltipSegment(
    `${head} ｜ ${breakdown}${avg} · ${actionHint}`,
    STATUS_BAR_TOOLTIP_MAX_LEN
  )
}
