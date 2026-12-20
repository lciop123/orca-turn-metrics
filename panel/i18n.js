;(function (root) {
  function normalizeLanguage(v) {
    return v === 'zh' || v === 'en' || v === 'auto' ? v : 'auto'
  }

  function detectLanguageFromLocale(locale) {
    const raw = typeof locale === 'string' ? locale.trim().toLowerCase() : ''
    if (!raw) return 'en'
    if (raw === 'zh' || raw.startsWith('zh-') || raw.startsWith('zh_')) {
      return 'zh'
    }
    return 'en'
  }

  function resolveLanguage(pref, hostLocale, fallbackLocale) {
    if (pref === 'zh') return 'zh'
    if (pref === 'en') return 'en'
    const host = typeof hostLocale === 'string' ? hostLocale.trim() : ''
    if (host) return detectLanguageFromLocale(host)
    const fb = typeof fallbackLocale === 'string' ? fallbackLocale.trim() : ''
    if (fb) return detectLanguageFromLocale(fb)
    return 'en'
  }

  function nextLanguagePreference(currentPref, hostLang) {
    if (currentPref === 'auto') return hostLang === 'zh' ? 'en' : 'zh'
    if (currentPref === 'en') return hostLang === 'zh' ? 'zh' : 'auto'
    return hostLang === 'zh' ? 'auto' : 'en'
  }

  function plural(n, singular, pluralForm) {
    return n === 1 ? singular : pluralForm
  }

  const DICT = {
    zh: {
      htmlLang: 'zh-CN',
      appTitle: '对话速率与用量',
      popoverHistoryTitle: '用量历史',
      popoverHistorySubtitle: '365 天活动、项目与模型用量',
      popoverLiveTitle: '对话速率与用量',
      popoverLiveSubtitle: '当前会话实时指标与近期回合',
      liveBadge: '生成中',
      followMode: {
        pinned: '已固定会话',
        'focused-session': '独立会话计数',
        'workspace-active': '当前会话运行中',
        'workspace-recent': '当前会话',
        'empty-chat': '新对话',
        'workspace-empty': '新对话',
        'unsupported-agent': '无本地日志',
        'global-fallback': '全局最近'
      },
      followBtn: '跟随工作区',
      followBtnTitle: '自动跟随当前工作区',
      themeLabels: {
        auto: '自动',
        light: '浅色',
        dark: '深色'
      },
      themeTitles: {
        auto: '当前主题：自动跟随 Orca（点击切换浅色）',
        light: '当前主题：浅色模式（点击切换深色）',
        dark: '当前主题：深色模式（点击恢复自动跟随）'
      },
      langAutoLabel: '自动',
      langZhLabel: '中文',
      langEnLabel: 'EN',
      popoverModeOn: '底栏浮窗: 开',
      popoverModeOff: '底栏浮窗: 关',
      popoverModeTitle: '点击底栏时默认使用状态栏上方浮窗（可选开关）',
      launchPopover: '弹出浮窗',
      launchPopoverTitle: '立即在状态栏上方弹出悬浮窗',
      noBrowserBtn: '未检测到浏览器',
      noBrowserTitle: '未检测到 Chrome / Edge，已保留官方侧边栏视图',
      pinPopover: '固定',
      pinPopoverTitle: '固定浮窗（点击外部不自动关闭）',
      pinnedPopover: '已固定',
      pinnedPopoverTitle: '取消固定（点击外部自动关闭）',
      refreshBtn: '刷新',
      refreshBtnTitle: '立即刷新',
      closeBtnTitle: '关闭 (Esc)',
      closeBtnAria: '关闭',
      heroBarTitle: '点击切换「当前会话 / 用量历史」',
      heroBarAria: '实时状态栏预览',
      mainTabsAria: '主视图切换',
      tabHistory: '用量历史 · 365天',
      tabLive: '当前会话',
      subOverview: '概览',
      subProjects: '项目',
      subModels: '模型',
      historyLoading: '统计中…',
      rangeAll: '近 365 天',
      range90d: '90天',
      range30d: '30天',
      range7d: '7天',
      agentFilterAll: '全部',
      historyAgentFilterAria: '按 Agent 筛选用量历史',
      sessionsAgentFilterAria: '按 Agent 筛选近期会话',
      customRateBadge: '自定义单价',
      valueModeCtrlAria: '金额显示模式',
      valueModeApi: 'API 估值',
      valueModeTokens: '仅看 Token',
      valueModeApiTitle: '同时展示实测 Token 与按公开费率估算的 API 价值',
      valueModeTokensTitle: '仅看实测 Token（隐藏费用估值，适合订阅或额度用户）',
      exportCsvBtn: '导出 CSV',
      exportCsvTitle: '选择要导出的同口径 CSV 内容（全部 / 概览 / 每日 / 项目 / 模型）',
      exportCsvMenuAria: '选择导出 CSV 范围',
      csvScopeAll: '全部汇总',
      csvScopeAllDesc: '概览 + 每日 + 项目 + 模型',
      csvScopeOverview: '概览汇总',
      csvScopeOverviewDesc: '核心 KPI、缓存与定价覆盖',
      csvScopeDaily: '每日明细',
      csvScopeDailyDesc: '与热力图逐日 100% 对齐',
      csvScopeProjects: '项目分布',
      csvScopeProjectsDesc: '按项目汇总 Token 与估值',
      csvScopeModels: '模型分布',
      csvScopeModelsDesc: '含官方/自定义单价与计价状态',
      exportCsvSaved: '已导出 CSV',
      exportCsvFailed: '导出 CSV 失败',
      exportCsvNoData: '暂无可导出数据',
      exportCsvPending: '正在更新筛选数据，请稍候重试',
      noPublicRates: '无官方 API 单价',
      noPublicRateShort: '无官方单价',
      unpricedModel: '无官方 API 单价',
      unpricedModelCard: '— 无官方 API 单价',
      noPublicRatesTitle: '所选范围内模型暂无官方公开 API 单价（如内部组件 ID、自定义代理别名、免费预览或本地模型），显示为 — 而非 $0.00。',
      fullPricingCoverageTitle: '所选范围内全部用量均已匹配官方公开 API 刊例价（按原始官方单价估算，非账单实付）。',
      fullPricingCoverageCustomTitle: '所选范围内全部用量均按用户离线自定义单价估算（非官方公开 API 刊例价或账单实付）。',
      fullPricingCoverageMixedTitle: '所选范围内全部用量均已计价（包含官方公开 API 刊例价与用户离线自定义单价，仅供参考，非账单实付）。',
      kpiSessions: '会话',
      kpiTurns: '消息',
      kpiTotalTokens: '总 Token',
      kpiActiveDays: '活跃天数',
      kpiCurrentStreak: '当前连续',
      kpiLongestStreak: '最长连续',
      kpiCost: 'API 估值',
      kpiCostCustom: '自定义估值',
      customRateUsedSub: '自定义单价',
      mixedRateUsedSub: '官方 + 自定义单价',
      kpiCacheSaved: '缓存命中节省',
      kpiOutput: '输出 Token',
      kpiCachePct: '缓存',
      heatmapMonths: ['1月', '2月', '3月', '4月', '5月', '6月', '7月', '8月', '9月', '10月', '11月', '12月'],
      heatmapWeekdays: ['', '一', '', '三', '', '五', ''],
      heatmapLess: '少',
      heatmapMore: '多',
      heatmapTipDefault: '悬停或点击任意日期查看当日明细',
      emptyProjects: '当前时间范围内暂无项目用量',
      emptyModels: '当前时间范围内暂无模型用量',
      unassignedProject: '未归属项目',
      unknownModel: '未知模型',
      defaultModel: '默认模型',
      untitledSession: '未命名会话',
      userMessage: '用户消息',
      untitledWorkspace: '未命名',
      cardTotal: '总计',
      cardOutput: '输出',
      cardCache: '缓存',
      cardCost: '估值',
      cardTopModel: '主力',
      scopeSession: '会话累计',
      scopeTurn: '最近回合',
      scopeContext: '当前上下文',
      controlsSectionTitle: '状态栏与口径',
      collapseSectionHint: '点击折叠或展开此区块',
      contextWindowLabel: '上下文窗口',
      presetTitle: '状态栏显示档位（极简 / 日常 / 完整 / 自定义）',
      presetMinimal: '极简',
      presetStandard: '日常',
      presetFull: '完整',
      presetCustom: '自定义',
      sectionCtrlTitle: '自由勾选状态栏显示项（点击任意项自动切换为自定义）',
      secTokens: 'Tokens',
      secCache: '缓存',
      secReasoning: '推理占比',
      secTurns: '回合',
      secTtft: 'TTFT',
      secSpeed: '速率',
      secDuration: '时长',
      minOneSectionHint: '至少保留一个状态栏指标',
      reasoningNotLogged: '该会话未单独上报思考 Token',
      reasoningNotLoggedTitle: '本会话未记录到独立的非零思考 Token（可能本次思考为 0，或该工具/模型未单独上报），插件不会凭空估算。',
      prefixLabel: '状态栏加 Agent 前缀',
      ttftTooltip: '首字延迟（TTFT）：从发起请求到收到首个可见回复文本的耗时（仅在日志包含时间戳时统计）',
      tpsTooltip: '生成速率（tok/s）：按实际生成窗口计算输出 Token（含日志记录的思考 Token）；极短回合因日志时间粒度过粗显示为 --',
      turnWallTooltip: '回合运行耗时：从本轮开始到完成的总墙钟时间（含思考、工具调用等待与模型输出，区别于生成速率 tok/s）。',
      turnWallLiveLogTooltip: '本轮运行中（按日志记录的回合起点实时计时，含思考、工具等待与输出）。',
      turnWallLiveObservedTooltip: '本轮运行中（日志尚未写入起点，按检测到运行中起计时 · 已观察）。',
      turnWallUnavailableTooltip: '该回合日志缺少可靠的起止时间戳，显示为 — 而非估算值。',
      runtimeObservedTag: '已观察',
      runtimeRunningLabel: '运行中',
      waitingSession: '等待会话数据…',
      noRecentSession: '暂未检测到近期会话',
      newChatPill: '新对话',
      newChatEmptyTitle: '当前为新建对话，发送第一条消息后开始统计',
      unsupportedAgentFallback: '当前 Agent',
      statInput: '输入 / 未命中',
      statCached: '缓存命中',
      statOutput: '输出（含思考）',
      statAvg: '会话均值',
      liveCostLabel: '官方 API 估值',
      liveCostLabelCustom: '自定义单价估值',
      liveCostLabelMixed: 'API 估值（含自定义）',
      liveCostDisclaimer: '按官方公开 API 刊例价估算（与用量历史同口径，非订阅账单实付）。',
      liveCostDisclaimerCustom: '按用户离线自定义单价估算（与用量历史同口径，非官方公开 API 刊例价或账单实付）。',
      liveCostDisclaimerMixed: '按官方公开 API 刊例价与用户离线自定义单价混合估算（与用量历史同口径，非订阅账单实付）。',
      turnBreakdownTitle: '回合明细',
      emptyTurns: '暂无回合记录',
      recentSessionsTitle: '全部 Agent 近期会话',
      emptySessions: '暂无可用会话',
      workspaceTag: '当前工作区',
      runningLabel: '运行中',
      cacheHealthTitle: '缓存保鲜预警',
      cacheRunning: '正在对话 · 缓存热',
      cacheEstimateNoteTitle: '上下文 token 量来自本机真实日志；缓存保鲜时长与费用为按设定时间和模型公开单价估算，仅供参考。',
      cacheEstimateNoteCustomTitle: '上下文 token 量来自本机真实日志；缓存保鲜时长与费用为按设定时间和用户离线自定义单价估算，仅供参考。',
      cacheHeroCold: '⚠缓存已过',
      cacheAlertOn: '缓存预警: 开',
      cacheAlertOff: '缓存预警: 关',
      cacheAlertOnTitle: '缓存过期预警已开启（点击关闭，恢复精简视图）',
      cacheAlertOffTitle: '缓存过期预警已关闭（点击开启保鲜倒计时与重算提示）',
      chFieldThreshold: '提醒阈值 (k tokens)',
      chFieldThresholdPlaceholder: '0 = 关闭提醒',
      chFieldWindow: '保鲜窗口 (分钟)',
      chFieldWindowPlaceholder: '0 = 按模型自动',
      chEditorHint: '窗口 0 = 按模型自动（DeepSeek 60m · Gemini 10m · 其余 5m）· 阈值 0 = 关闭',
      chSaveBtn: '保存',
      chResetBtn: '默认',
      settingsSaveFailed: '保存设置失败，已恢复原设置，请重试',
      settingsSavePartialFailed: '部分设置已写入且回滚失败，请核对当前生效值',
      storageSaveFailed: '保存面板折叠状态失败，已恢复原状态',
      modelsSectionTitle: '模型分布',
      customRatesBtn: '自定义单价',
      customRatesBtnTitle: '离线配置或覆盖模型每百万 Token 单价（零联网请求）',
      liveSetRateBtn: '去配置',
      liveSetRateTitle: '为当前模型配置离线自定义单价',
      crTitle: '自定义模型单价',
      crSubtitle: '离线 USD / 1M tokens · 零联网 · 立即生效',
      crUnpricedLabel: '快速填充未计价模型',
      crModelLabel: '模型名称',
      crModelPlaceholder: '如 gemini-4-helium 或 group/my-model',
      crEffortLabel: '思考强度',
      crEffortAll: '全部档位（通用）',
      crEffortAllShort: '全部档位',
      crEffortHint: '「全部档位」自动匹配所有思考强度，除非为某档位单独配置了覆盖规则。',
      crInputLabel: '输入价',
      crOutputLabel: '输出价',
      crCachedLabel: '缓存读价',
      crCacheWriteLabel: '缓存写价（可选）',
      crCachedPlaceholder: '留空默认 0',
      crCacheWritePlaceholder: '留空默认等于输入价',
      crSaveBtn: '保存单价',
      crUpdateBtn: '更新单价',
      crCancelEditBtn: '取消编辑',
      crEditBtn: '编辑',
      crDeleteBtn: '删除',
      crSavedTitle: '已配置的自定义单价',
      crSavedEmpty: '暂无自定义单价，保存后会立即刷新当前会话、用量历史与 CSV 导出。',
      crPreviewEmpty: '输入模型名称与输入/输出单价（USD / 1M）以实时预览',
      crErrModelRequired: '请输入模型名称',
      crErrModelChars: '模型名称不能包含 =、;、, 或换行符',
      crErrInputRequired: '请输入有效的输入价（>= 0）',
      crErrOutputRequired: '请输入有效的输出价（>= 0）',
      crErrCachedInvalid: '缓存读价必须为 >= 0 的数字',
      crErrWriteInvalid: '缓存写价必须为 >= 0 的数字',
      crSaving: '保存中…'
    },
    en: {
      htmlLang: 'en',
      appTitle: 'Turn Metrics',
      popoverHistoryTitle: 'Usage History',
      popoverHistorySubtitle: '365-day activity, projects & models',
      popoverLiveTitle: 'Turn Metrics',
      popoverLiveSubtitle: 'Live session metrics & recent turns',
      liveBadge: 'Live',
      followMode: {
        pinned: 'Pinned',
        'focused-session': 'Active tab',
        'workspace-active': 'Running',
        'workspace-recent': 'Workspace',
        'empty-chat': 'New Chat',
        'workspace-empty': 'New Chat',
        'unsupported-agent': 'No Local Logs',
        'global-fallback': 'Recent'
      },
      followBtn: 'Follow',
      followBtnTitle: 'Auto-follow active workspace',
      themeLabels: {
        auto: 'Auto',
        light: 'Light',
        dark: 'Dark'
      },
      themeTitles: {
        auto: 'Theme: Auto (follow Orca) — click for Light',
        light: 'Theme: Light — click for Dark',
        dark: 'Theme: Dark — click for Auto'
      },
      langAutoLabel: 'Auto',
      langZhLabel: 'ZH',
      langEnLabel: 'EN',
      popoverModeOn: 'Popover: On',
      popoverModeOff: 'Popover: Off',
      popoverModeTitle: 'Open floating popover above status bar on click',
      launchPopover: 'Popover',
      launchPopoverTitle: 'Open floating popover above status bar',
      noBrowserBtn: 'No browser',
      noBrowserTitle: 'Chrome / Edge not found; staying in sidebar',
      pinPopover: 'Pin',
      pinPopoverTitle: 'Pin popover (stay open on blur)',
      pinnedPopover: 'Pinned',
      pinnedPopoverTitle: 'Unpin popover (close on blur)',
      refreshBtn: 'Refresh',
      refreshBtnTitle: 'Refresh now',
      closeBtnTitle: 'Close (Esc)',
      closeBtnAria: 'Close',
      heroBarTitle: 'Click to switch Live Session / Usage History',
      heroBarAria: 'Live status bar preview',
      mainTabsAria: 'Main views',
      tabHistory: 'Usage History · 365d',
      tabLive: 'Live Session',
      subOverview: 'Overview',
      subProjects: 'Projects',
      subModels: 'Models',
      historyLoading: 'Loading…',
      rangeAll: '365d',
      range90d: '90d',
      range30d: '30d',
      range7d: '7d',
      agentFilterAll: 'All',
      historyAgentFilterAria: 'Filter usage history by agent',
      sessionsAgentFilterAria: 'Filter recent sessions by agent',
      customRateBadge: 'Custom rate',
      valueModeCtrlAria: 'Value display mode',
      valueModeApi: 'Est. API Value',
      valueModeTokens: 'Tokens Only',
      valueModeApiTitle: 'Show measured tokens alongside estimated public API value',
      valueModeTokensTitle: 'Show measured tokens only (hide estimated API cost)',
      exportCsvBtn: 'Export CSV',
      exportCsvTitle: 'Choose reconciled CSV export (All / Overview / Daily / Projects / Models)',
      exportCsvMenuAria: 'Choose CSV export scope',
      csvScopeAll: 'All Sections',
      csvScopeAllDesc: 'Overview, daily, projects & models',
      csvScopeOverview: 'Overview',
      csvScopeOverviewDesc: 'KPI totals, cache & pricing coverage',
      csvScopeDaily: 'Daily Breakdown',
      csvScopeDailyDesc: 'Per-day rows matching heatmap',
      csvScopeProjects: 'Projects',
      csvScopeProjectsDesc: 'Per-project tokens & est. value',
      csvScopeModels: 'Models',
      csvScopeModelsDesc: 'With official/custom unit rates & status',
      exportCsvSaved: 'Exported CSV',
      exportCsvFailed: 'CSV export failed',
      exportCsvNoData: 'No data to export',
      exportCsvPending: 'Updating history view — please try again',
      noPublicRates: 'No official API rate',
      noPublicRateShort: 'No official rate',
      unpricedModel: 'No official API rate',
      unpricedModelCard: '— No official API rate',
      noPublicRatesTitle: 'No published official vendor API rates exist for the models in this range (e.g. internal component IDs, private proxy aliases, free preview aliases, or local models). Shown as — instead of $0.00.',
      fullPricingCoverageTitle: '100% of tokens in this range matched official vendor API list prices (estimate only, not billed spend).',
      fullPricingCoverageCustomTitle: '100% of tokens in this range were estimated using user-supplied offline custom rates (not official vendor API list prices or billed spend).',
      fullPricingCoverageMixedTitle: '100% of tokens in this range were priced using a mix of official vendor API list prices and user custom rates (estimate only, not billed spend).',
      kpiSessions: 'Sessions',
      kpiTurns: 'Turns',
      kpiTotalTokens: 'Total Tokens',
      kpiActiveDays: 'Active Days',
      kpiCurrentStreak: 'Current Streak',
      kpiLongestStreak: 'Longest Streak',
      kpiCost: 'Est. API Value',
      kpiCostCustom: 'Custom Value',
      customRateUsedSub: 'Custom rates',
      mixedRateUsedSub: 'Official + custom',
      kpiCacheSaved: 'Cache Saved',
      kpiOutput: 'Output Tokens',
      kpiCachePct: 'Cache Hit',
      heatmapMonths: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'],
      heatmapWeekdays: ['', 'Mon', '', 'Wed', '', 'Fri', ''],
      heatmapLess: 'Less',
      heatmapMore: 'More',
      heatmapTipDefault: 'Hover or click any day for details',
      emptyProjects: 'No project usage in this range',
      emptyModels: 'No model usage in this range',
      unassignedProject: 'Unassigned',
      unknownModel: 'Unknown model',
      defaultModel: 'Default model',
      untitledSession: 'Untitled Session',
      userMessage: 'User message',
      untitledWorkspace: 'Untitled',
      cardTotal: 'Total',
      cardOutput: 'Output',
      cardCache: 'Cache',
      cardCost: 'Est. Value',
      cardTopModel: 'Top',
      scopeSession: 'Session',
      scopeTurn: 'Last Turn',
      scopeContext: 'Context',
      controlsSectionTitle: 'Status Bar & Scope',
      collapseSectionHint: 'Click to collapse or expand section',
      contextWindowLabel: 'Context Window',
      presetTitle: 'Status bar display preset (Minimal / Standard / Full / Custom)',
      presetMinimal: 'Minimal',
      presetStandard: 'Standard',
      presetFull: 'Full',
      presetCustom: 'Custom',
      sectionCtrlTitle: 'Toggle status bar sections (clicking any item switches to Custom)',
      secTokens: 'Tokens',
      secCache: 'Cache',
      secReasoning: 'Reasoning',
      secTurns: 'Turns',
      secTtft: 'TTFT',
      secSpeed: 'Speed',
      secDuration: 'Runtime',
      minOneSectionHint: 'Keep at least one status bar section active',
      reasoningNotLogged: 'Reasoning tokens not logged',
      reasoningNotLoggedTitle: 'No separate non-zero reasoning tokens logged for this session (may be 0 or not reported separately by this agent/model); no estimate is fabricated.',
      prefixLabel: 'Agent prefix in status bar',
      ttftTooltip: 'Time to First Token (TTFT): latency from request start to first visible response text when logged',
      tpsTooltip: 'Generation speed (tok/s): output tokens (including logged reasoning) over active generation window; very short turns show --',
      turnWallTooltip: 'Turn wall duration: total elapsed wall-clock time from turn start to completion (thinking + tool waits + output; distinct from generation tok/s).',
      turnWallLiveLogTooltip: 'Current turn running (live timer anchored to verified log turn start; includes thinking, tool waits & output).',
      turnWallLiveObservedTooltip: 'Current turn running (log start not yet flushed; timed since working status was observed).',
      turnWallUnavailableTooltip: 'No reliable start/end timestamps were logged for this turn; shown as — rather than fabricated.',
      runtimeObservedTag: 'Observed',
      runtimeRunningLabel: 'Running',
      waitingSession: 'Waiting for session data…',
      noRecentSession: 'No recent session detected',
      newChatPill: 'New Chat',
      newChatEmptyTitle: 'New chat — metrics will appear after your first message',
      unsupportedAgentFallback: 'Active agent',
      statInput: 'Input (uncached)',
      statCached: 'Cache Hit',
      statOutput: 'Output (incl. thinking)',
      statAvg: 'Session Avg',
      liveCostLabel: 'Est. API Value',
      liveCostLabelCustom: 'Est. Custom Value',
      liveCostLabelMixed: 'Est. Value (Custom)',
      liveCostDisclaimer: 'Estimated using official vendor API list prices (matches Usage History; not subscription billing).',
      liveCostDisclaimerCustom: 'Estimated using user-supplied offline custom rates (matches Usage History; not official list prices or billing).',
      liveCostDisclaimerMixed: 'Estimated using a mix of official vendor API list prices and user custom rates (matches Usage History; not billing).',
      turnBreakdownTitle: 'Turn Breakdown',
      emptyTurns: 'No turns recorded',
      recentSessionsTitle: 'Recent Sessions (All Agents)',
      emptySessions: 'No sessions available',
      workspaceTag: 'Workspace',
      runningLabel: 'Running',
      cacheHealthTitle: 'Cache Freshness',
      cacheRunning: 'Active · Cache Hot',
      cacheEstimateNoteTitle: 'Context tokens come from local session logs; cache window and cost are estimates based on configured window and public model pricing.',
      cacheEstimateNoteCustomTitle: 'Context tokens come from local session logs; cache window and cost are estimates based on configured window and user-supplied custom rates.',
      cacheHeroCold: '⚠Cold',
      cacheAlertOn: 'Cache Alert: On',
      cacheAlertOff: 'Cache Alert: Off',
      cacheAlertOnTitle: 'Cache expiry warning is On (click to turn off)',
      cacheAlertOffTitle: 'Cache expiry warning is Off (click to turn on)',
      chFieldThreshold: 'Alert threshold (k)',
      chFieldThresholdPlaceholder: '0 = off',
      chFieldWindow: 'Cache window (min)',
      chFieldWindowPlaceholder: '0 = auto by model',
      chEditorHint: 'Window 0 = auto by model (DeepSeek 60m · Gemini 10m · others 5m) · 0k = off',
      chSaveBtn: 'Save',
      chResetBtn: 'Reset',
      settingsSaveFailed: 'Failed to save setting. Previous values restored — please try again.',
      settingsSavePartialFailed: 'Only part of the setting saved and rollback failed — please check active values.',
      storageSaveFailed: 'Failed to save section state. Previous layout restored.',
      modelsSectionTitle: 'Model Distribution',
      customRatesBtn: 'Custom Rates',
      customRatesBtnTitle: 'Configure or override offline USD per-1M token rates (zero network requests)',
      liveSetRateBtn: 'Set rate',
      liveSetRateTitle: 'Configure an offline custom API rate for this model',
      crTitle: 'Custom Model Rates',
      crSubtitle: 'Offline USD / 1M tokens · zero network · applies immediately',
      crUnpricedLabel: 'Quick-fill unpriced models',
      crModelLabel: 'Model Name',
      crModelPlaceholder: 'e.g. gemini-4-helium or group/my-model',
      crEffortLabel: 'Thinking Effort',
      crEffortAll: 'All efforts (default)',
      crEffortAllShort: 'All efforts',
      crEffortHint: 'All efforts matches every thinking tier unless overridden by a specific tier.',
      crInputLabel: 'Input',
      crOutputLabel: 'Output',
      crCachedLabel: 'Cache Read',
      crCacheWriteLabel: 'Cache Write (opt.)',
      crCachedPlaceholder: '0 if empty',
      crCacheWritePlaceholder: 'Defaults to input price',
      crSaveBtn: 'Save Rate',
      crUpdateBtn: 'Update Rate',
      crCancelEditBtn: 'Cancel',
      crEditBtn: 'Edit',
      crDeleteBtn: 'Delete',
      crSavedTitle: 'Saved Custom Rates',
      crSavedEmpty: 'No custom rates yet. Saved rates immediately refresh Live Session, History & CSV exports.',
      crPreviewEmpty: 'Enter model name and input/output USD per 1M tokens to preview',
      crErrModelRequired: 'Model name is required',
      crErrModelChars: 'Model name cannot contain =, ;, , or line breaks',
      crErrInputRequired: 'Enter a valid non-negative Input price',
      crErrOutputRequired: 'Enter a valid non-negative Output price',
      crErrCachedInvalid: 'Cache Read price must be a number >= 0',
      crErrWriteInvalid: 'Cache Write price must be a number >= 0',
      crSaving: 'Saving…'
    }
  }

  function dict(lang) {
    return lang === 'en' ? DICT.en : DICT.zh
  }

  function formatRelativeTime(ts, lang, nowMs) {
    if (!ts || !Number.isFinite(ts)) return '--'
    const now = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now()
    const diff = Math.max(0, now - ts)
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

  function formatCacheShort(pct, lang) {
    return lang === 'en' ? `${pct}% cache` : `${pct}% 缓存`
  }

  function formatTurnsShort(count, lang) {
    const n = count || 0
    return lang === 'en' ? `${n} ${plural(n, 'turn', 'turns')}` : `${n} 回合`
  }

  function formatSessionsTurns(sessions, turns, lang) {
    const s = sessions || 0
    const t = turns || 0
    if (lang === 'en') {
      return `${s} ${plural(s, 'session', 'sessions')} · ${t} ${plural(t, 'turn', 'turns')}`
    }
    return `${s} 会话 · ${t} 回合`
  }

  function formatStreakDays(days, lang) {
    const d = days || 0
    return lang === 'en' ? `${d}d` : `${d}天`
  }

  function formatHeatmapSummary(range, tokensStr, activeDays, lang) {
    const d = activeDays || 0
    if (lang === 'en') {
      const rangePhrase =
        range === '7d'
          ? 'in the last 7 days'
          : range === '30d'
            ? 'in the last 30 days'
            : range === '90d'
              ? 'in the last 90 days'
              : 'in the last 365 days'
      return `${tokensStr} tokens used ${rangePhrase}, active ${d} ${plural(d, 'day', 'days')}.`
    }
    const rangeLabel =
      range === '7d'
        ? '近 7 天'
        : range === '30d'
          ? '近 30 天'
          : range === '90d'
            ? '近 90 天'
            : '近 365 天'
    return `${rangeLabel}共使用 ${tokensStr} Token，活跃 ${d} 天。`
  }

  function formatHistoryScopeNote(days, cap, lang, agentName) {
    const d = Math.max(1, Math.round(Number(days) || 365))
    const c = Math.max(1, Math.round(Number(cap) || 400))
    const agent = typeof agentName === 'string' && agentName.trim() ? agentName.trim() : ''
    if (lang === 'en') {
      return agent
        ? `Scope: ${agent} · last ${d} days, up to ${c} recent sessions per Agent source.`
        : `Scope: last ${d} days, up to ${c} recent sessions per Agent source.`
    }
    return agent
      ? `统计口径：${agent} · 近 ${d} 天内，每个 Agent 最多扫描最近 ${c} 个会话。`
      : `统计口径：近 ${d} 天内，每个 Agent 最多扫描最近 ${c} 个会话。`
  }

  function formatUnattributedNotice(tokensStr, sessions, lang) {
    const s = Math.max(1, Math.round(Number(sessions) || 1))
    if (lang === 'en') {
      return `Excluded ${tokensStr} unattributed tokens (${s} ${plural(s, 'session', 'sessions')} missing turn dates or session-only totals).`
    }
    return `另有 ${tokensStr} Token 无法按日期归属，已单独排除（来自 ${s} 个缺少回合时间或仅含汇总值的会话）。`
  }

  function resolvePricingRateSource(summary) {
    if (!summary) return 'none'
    if (
      summary.pricingRateSource === 'official' ||
      summary.pricingRateSource === 'custom' ||
      summary.pricingRateSource === 'mixed' ||
      summary.pricingRateSource === 'none'
    ) {
      return summary.pricingRateSource
    }
    const list = Array.isArray(summary.models)
      ? summary.models
      : Array.isArray(summary.modelBreakdown)
        ? summary.modelBreakdown
        : []
    let hasCustom = false
    let hasOfficial = false
    for (const m of list) {
      if (!m || typeof m !== 'object') continue
      const priced = Boolean(
        m.hasPublicRate || m.hasOfficialRate || (m.estimatedCostUsd != null && m.totalTokens > 0)
      )
      if (!priced) continue
      if (m.isCustomRate) hasCustom = true
      else hasOfficial = true
    }
    if (hasCustom && hasOfficial) return 'mixed'
    if (hasCustom) return 'custom'
    if (hasOfficial) return 'official'
    if (summary.hasCustomRates) return summary.hasOfficialRates ? 'mixed' : 'custom'
    if (summary.primaryRateIsCustom && summary.estimatedCostUsd != null) return 'custom'
    if (summary.estimatedCostUsd != null && summary.pricingCoverage?.pricedTokens !== 0) return 'official'
    return 'none'
  }

  function formatPricingCoverageSub(coveragePct, unpricedModelCount, lang, rateSource) {
    const pct = Math.min(99, Math.max(1, Math.round(Number(coveragePct) || 0)))
    const cnt = Math.max(1, Math.round(Number(unpricedModelCount) || 1))
    const hasCustom = rateSource === 'custom' || rateSource === 'mixed'
    const base =
      lang === 'en'
        ? `${pct}% priced · ${cnt} unpriced ${plural(cnt, 'model', 'models')}`
        : `覆盖 ${pct}% 用量 · ${cnt} 个模型无官方单价`
    return hasCustom ? `${base} · ${dict(lang).customRateBadge}` : base
  }

  function formatPricingCoverageTitle(coveragePct, pricedStr, totalStr, unpricedModelCount, lang, rateSource) {
    const pct = Math.min(99, Math.max(1, Math.round(Number(coveragePct) || 0)))
    const cnt = Math.max(1, Math.round(Number(unpricedModelCount) || 1))
    if (rateSource === 'custom') {
      if (lang === 'en') {
        return `Estimated using user-supplied custom rates for ${pct}% of usage (${pricedStr} / ${totalStr} tokens); ${cnt} ${plural(cnt, 'model has', 'models have')} no configured or official API rate.`
      }
      return `按用户离线自定义单价估算，覆盖 ${pct}% 用量（${pricedStr} / ${totalStr} tokens），另有 ${cnt} 个模型暂无官方或自定义单价。`
    }
    if (rateSource === 'mixed') {
      if (lang === 'en') {
        return `Estimated using official API list prices and user custom rates for ${pct}% of usage (${pricedStr} / ${totalStr} tokens); ${cnt} ${plural(cnt, 'model has', 'models have')} no configured or official API rate.`
      }
      return `按官方公开 API 单价与用户自定义单价混合估算，覆盖 ${pct}% 用量（${pricedStr} / ${totalStr} tokens），另有 ${cnt} 个模型暂无官方或自定义单价。`
    }
    if (lang === 'en') {
      return `Estimated using official vendor API list prices for ${pct}% of usage (${pricedStr} / ${totalStr} tokens); ${cnt} ${plural(cnt, 'model has', 'models have')} no published official API rate (e.g. internal component IDs, private proxy aliases, free preview aliases, or local models).`
    }
    return `按原始官方 API 单价估算，覆盖 ${pct}% 用量（${pricedStr} / ${totalStr} tokens），另有 ${cnt} 个模型暂无官方 API 单价（如内部组件 ID、自定义代理别名、免费预览或本地模型）。`
  }

  function formatUnitUsd(n) {
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return '0'
    return Number(n.toFixed(4)).toString()
  }

  function formatOfficialModelRateShort(rate, lang, isCustom) {
    if (!rate || typeof rate.input !== 'number' || typeof rate.output !== 'number') return ''
    const inp = formatUnitUsd(rate.input)
    const cached = formatUnitUsd(rate.cached)
    const out = formatUnitUsd(rate.output)
    if (isCustom) {
      if (lang === 'en') {
        return `Custom $${inp}/$${cached}/$${out} per 1M`
      }
      return `自定义单价 $${inp}/$${cached}/$${out} /1M`
    }
    if (lang === 'en') {
      return `API $${inp}/$${cached}/$${out} per 1M`
    }
    return `官方单价 $${inp}/$${cached}/$${out} /1M`
  }

  function formatOfficialModelRateTitle(rate, lang, isCustom) {
    if (!rate || typeof rate.input !== 'number' || typeof rate.output !== 'number') return ''
    const inp = formatUnitUsd(rate.input)
    const cached = formatUnitUsd(rate.cached)
    const write = formatUnitUsd(rate.cacheWrite)
    const out = formatUnitUsd(rate.output)
    const hasDistinctWrite =
      typeof rate.cacheWrite === 'number' &&
      Number.isFinite(rate.cacheWrite) &&
      Math.abs(rate.cacheWrite - rate.input) > 1e-9
    if (isCustom) {
      if (lang === 'en') {
        return hasDistinctWrite
          ? `Custom rate (per 1M tokens): $${inp} in · $${cached} cache read · $${write} cache write · $${out} out`
          : `Custom rate (per 1M tokens): $${inp} in · $${cached} cache read · $${out} out`
      }
      return hasDistinctWrite
        ? `自定义单价（每百万 Token）：输入 $${inp} · 缓存读 $${cached} · 缓存写 $${write} · 输出 $${out}`
        : `自定义单价（每百万 Token）：输入 $${inp} · 缓存读 $${cached} · 输出 $${out}`
    }
    if (lang === 'en') {
      return hasDistinctWrite
        ? `Official API rate (per 1M tokens): $${inp} in · $${cached} cache read · $${write} cache write · $${out} out`
        : `Official API rate (per 1M tokens): $${inp} in · $${cached} cache read · $${out} out`
    }
    return hasDistinctWrite
      ? `原始官方 API 单价（每百万 Token）：输入 $${inp} · 缓存读 $${cached} · 缓存写 $${write} · 输出 $${out}`
      : `原始官方 API 单价（每百万 Token）：输入 $${inp} · 缓存读 $${cached} · 输出 $${out}`
  }

  function formatLiveCostSaved(savedStr, lang) {
    return lang === 'en' ? `Saved ${savedStr}` : `缓存已省 ${savedStr}`
  }

  function formatLiveCostCoverageShort(coveragePct, lang) {
    const pct = Math.min(99, Math.max(1, Math.round(Number(coveragePct) || 0)))
    return lang === 'en' ? `${pct}% priced` : `覆盖 ${pct}%`
  }

  function formatLiveCostTooltip(cost, fmtTokensFn, fmtCostFn, lang) {
    const d = dict(lang)
    if (!cost || !(cost.totalTokens > 0)) return ''
    const cov = cost.pricingCoverage
    if (cost.pricedTokens <= 0 || cost.estimatedCostUsd == null) {
      return d.noPublicRatesTitle
    }
    const lines = []
    const models = Array.isArray(cost.models) ? cost.models : []
    if (models.length > 1) {
      for (const m of models.slice(0, 4)) {
        const name = translateModelName(m.model, lang)
        const tokStr = fmtTokensFn(m.totalTokens)
        if (m.hasPublicRate && m.estimatedCostUsd != null) {
          const usdStr = fmtCostFn(m.estimatedCostUsd > 0 ? m.estimatedCostUsd : 0.0001)
          const customTag = m.isCustomRate ? ` [${d.customRateBadge}]` : ''
          lines.push(`${name}: ${usdStr} (${tokStr})${customTag}`)
        } else {
          lines.push(`${name}: — ${d.unpricedModel} (${tokStr})`)
        }
      }
      if (cost.officialRate) {
        lines.push(formatOfficialModelRateTitle(cost.officialRate, lang, Boolean(cost.primaryRateIsCustom)))
      }
    } else if (cost.officialRate) {
      lines.push(formatOfficialModelRateTitle(cost.officialRate, lang, Boolean(cost.primaryRateIsCustom)))
    }
    if (cost.savedUsd > 0) {
      const savedStr = fmtCostFn(cost.savedUsd)
      if (savedStr && savedStr !== '-') {
        lines.push(
          lang === 'en'
            ? `Cache read savings: ${savedStr} vs standard input rate`
            : `缓存命中节省：${savedStr}（相较标准输入价）`
        )
      }
    }
    const rateSource = resolvePricingRateSource(cost)
    if (cov && cov.coveragePct > 0 && cov.coveragePct < 100) {
      lines.push(
        formatPricingCoverageTitle(
          cov.coveragePct,
          fmtTokensFn(cov.pricedTokens),
          fmtTokensFn(cost.totalTokens),
          cov.unpricedModelCount,
          lang,
          rateSource
        )
      )
    }
    lines.push(
      rateSource === 'custom'
        ? d.liveCostDisclaimerCustom
        : rateSource === 'mixed'
          ? d.liveCostDisclaimerMixed
          : d.liveCostDisclaimer
    )
    return lines.join('\n')
  }

  function formatProjectPartialCoverage(coveragePct, lang) {
    const pct = Math.min(99, Math.max(1, Math.round(Number(coveragePct) || 0)))
    return lang === 'en' ? `(${pct}% priced)` : `（覆盖 ${pct}%）`
  }

  function formatHeatmapDayCostSeg(day, lang, opts) {
    if (!opts || opts.showValue === false) return ''
    const cov = day.pricingCoverage
    if (cov && cov.pricedTokens === 0) {
      return dict(lang).noPublicRateShort
    }
    if (day.estimatedCostUsd == null || !Number.isFinite(day.estimatedCostUsd)) {
      return ''
    }
    const fmtCostFn = typeof opts.fmtCost === 'function' ? opts.fmtCost : null
    if (!fmtCostFn) return ''
    const rawUsd = day.estimatedCostUsd > 0 ? day.estimatedCostUsd : 0.0001
    const usdStr = fmtCostFn(rawUsd)
    if (!usdStr || usdStr === '-') return ''
    const estStr = usdStr.startsWith('<') ? usdStr : `~${usdStr}`
    const rateSource = resolvePricingRateSource(day)
    const isPartial = Boolean(cov && cov.coveragePct > 0 && cov.coveragePct < 100)
    const pct = isPartial ? Math.min(99, Math.max(1, Math.round(cov.coveragePct))) : 100
    if (isPartial) {
      if (rateSource === 'custom') {
        return lang === 'en' ? `${estStr} (${pct}% priced · custom)` : `${estStr} (${pct}% 计价·自定义)`
      }
      if (rateSource === 'mixed') {
        return lang === 'en' ? `${estStr} (${pct}% priced · incl. custom)` : `${estStr} (${pct}% 计价·含自定义)`
      }
      return lang === 'en' ? `${estStr} (${pct}% priced)` : `${estStr} (${pct}% 计价)`
    }
    if (rateSource === 'custom') {
      return lang === 'en' ? `${estStr} (custom rate)` : `${estStr}（自定义单价）`
    }
    if (rateSource === 'mixed') {
      return lang === 'en' ? `${estStr} (incl. custom)` : `${estStr}（含自定义单价）`
    }
    return estStr
  }

  function formatHeatmapDayTip(day, tokensStr, lang, opts) {
    if (day.totalTokens > 0) {
      const costSeg = formatHeatmapDayCostSeg(day, lang, opts)
      const costPart = costSeg ? ` · ${costSeg}` : ''
      if (lang === 'en') {
        return `${day.date} · ${tokensStr} tokens${costPart} · ${day.sessions} ${plural(day.sessions, 'session', 'sessions')} · ${day.turns} ${plural(day.turns, 'turn', 'turns')}`
      }
      return `${day.date} · ${tokensStr} tokens${costPart} · ${day.sessions} 会话 · ${day.turns} 回合`
    }
    return lang === 'en' ? `${day.date} · No activity` : `${day.date} · 无活动记录`
  }

  function formatHeatmapDayTitle(day, tokensStr, lang, opts) {
    if (day.totalTokens > 0) {
      const costSeg = formatHeatmapDayCostSeg(day, lang, opts)
      const costPart = costSeg ? ` · ${costSeg}` : ''
      if (lang === 'en') {
        return `${day.date}: ${tokensStr} tokens${costPart} (${day.sessions} ${plural(day.sessions, 'session', 'sessions')} / ${day.turns} ${plural(day.turns, 'turn', 'turns')})`
      }
      return `${day.date}: ${tokensStr} tokens${costPart} (${day.sessions} 会话 / ${day.turns} 回合)`
    }
    return `${day.date}: 0 tokens`
  }

  function formatDayModelTooltip(entry, tokensStr, pctStr, lang, opts) {
    const showValue = !opts || opts.showValue !== false
    const fmtCostFn = opts && typeof opts.fmtCost === 'function' ? opts.fmtCost : null
    const base = `${entry.name}: ${tokensStr} tokens (${pctStr}%)`
    if (!showValue) return base
    if (entry.hasOfficialRate && entry.estimatedCostUsd != null && fmtCostFn) {
      const rawUsd = entry.estimatedCostUsd > 0 ? entry.estimatedCostUsd : 0.0001
      const usdStr = fmtCostFn(rawUsd)
      if (usdStr && usdStr !== '-') {
        const estStr = usdStr.startsWith('<') ? usdStr : `~${usdStr}`
        const notes = []
        if (entry.isPartial) {
          notes.push(lang === 'en' ? 'partial' : '部分计价')
        }
        if (entry.isCustomRate) {
          notes.push(dict(lang).customRateBadge)
        } else if (entry.isMixedRate) {
          notes.push(lang === 'en' ? 'incl. custom' : '含自定义单价')
        }
        if (notes.length > 0) {
          const joined = notes.join(' · ')
          return lang === 'en' ? `${base} · ${estStr} (${joined})` : `${base} · ${estStr}（${joined}）`
        }
        return `${base} · ${estStr}`
      }
    }
    if (entry.hasOfficialRate === false) {
      return `${base} · ${dict(lang).noPublicRateShort}`
    }
    return base
  }

  function formatOtherLabelShort(lang) {
    return lang === 'en' ? 'Other' : '其他'
  }

  function formatOtherBucket(count, lang) {
    return lang === 'en' ? `Other (${count})` : `其他 (${count})`
  }

  function formatTurnSummary(shown, total, lang) {
    return lang === 'en' ? `Last ${shown} of ${total}` : `最近 ${shown} / 共 ${total} 轮`
  }

  function formatSessionCount(count, lang) {
    const n = count || 0
    return lang === 'en' ? `${n} ${plural(n, 'session', 'sessions')}` : `${n} 个`
  }

  function formatEmptyWorkspaceTitle(name, lang) {
    const d = dict(lang)
    const wsName = name || d.untitledWorkspace
    return lang === 'en'
      ? `No turns recorded yet (${wsName})`
      : `当前会话（${wsName}）暂无已记录回合`
  }

  function formatUnsupportedAgentTitle(agentName, lang) {
    const d = dict(lang)
    const name = typeof agentName === 'string' && agentName.trim() ? agentName.trim() : d.unsupportedAgentFallback
    return lang === 'en'
      ? `${name} does not write local token usage logs`
      : `${name} 未向本地写入 Token 用量日志`
  }

  function formatSessionMeta(tokensStr, cachePct, turns, tpsStr, lang) {
    if (lang === 'en') {
      return `${tokensStr} tok • ${cachePct}% cache │ ${turns} ${plural(turns, 'turn', 'turns')} │ ${tpsStr}`
    }
    return `${tokensStr} tok • ${cachePct}% 缓存 │ ${turns} 回合 │ ${tpsStr}`
  }

  function formatLangButton(pref, resolvedLang, hostLang) {
    const d = dict(resolvedLang)
    const nextPref = nextLanguagePreference(pref, hostLang)
    let label = d.langAutoLabel
    if (pref === 'zh') label = d.langZhLabel
    else if (pref === 'en') label = d.langEnLabel

    let title
    if (resolvedLang === 'en') {
      const curDesc =
        pref === 'auto'
          ? 'Auto (English)'
          : pref === 'en'
            ? 'English'
            : 'Chinese'
      const nextDesc =
        nextPref === 'auto'
          ? 'Auto'
          : nextPref === 'en'
            ? 'English'
            : 'Chinese'
      title = `Language: ${curDesc} — click to switch to ${nextDesc}`
    } else {
      const curDesc =
        pref === 'auto'
          ? '自动跟随（中文）'
          : pref === 'zh'
            ? '简体中文'
            : '英文'
      const nextDesc =
        nextPref === 'auto'
          ? '自动跟随'
          : nextPref === 'zh'
            ? '简体中文'
            : '英文'
      title = `当前语言：${curDesc}（点击切换为${nextDesc}）`
    }
    return { label, title }
  }

  function formatClockStopwatch(ms) {
    const safeMs = Math.max(0, Number.isFinite(ms) ? ms : 0)
    const totalSec = Math.floor(safeMs / 1000)
    const hours = Math.floor(totalSec / 3600)
    const mins = Math.floor((totalSec % 3600) / 60)
    const secs = totalSec % 60
    const mm = String(mins).padStart(2, '0')
    const ss = String(secs).padStart(2, '0')
    return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`
  }

  function formatRuntimeStatusBar(ms, isLive, opts) {
    if (ms == null || !Number.isFinite(ms) || ms < 0) return '--'
    if (!isLive) {
      if (ms > 0 && ms < 1000) return `${Math.round(ms)}ms`
      if (ms < 59_950) {
        const sec1 = Math.round(ms / 100) / 10
        return Number.isInteger(sec1) ? `${sec1}s` : `${sec1.toFixed(1)}s`
      }
      const totalSec = Math.round(ms / 1000)
      const totalMin = Math.floor(totalSec / 60)
      if (totalMin < 60) {
        const sec = totalSec % 60
        return `${totalMin}m${String(sec).padStart(2, '0')}s`
      }
      const totalHours = Math.floor(totalMin / 60)
      const remMin = totalMin % 60
      return `${totalHours}h${String(remMin).padStart(2, '0')}m`
    }
    const totalSec = Math.floor(ms / 1000)
    if (totalSec < 60) return `${totalSec}s`
    const totalMin = Math.floor(totalSec / 60)
    if (totalMin < 60) {
      const sec = totalSec % 60
      return `${totalMin}m${String(sec).padStart(2, '0')}s`
    }
    const totalHours = Math.floor(totalMin / 60)
    const remMin = totalMin % 60
    if (opts && opts.compactHours) {
      return `${totalHours}h${String(remMin).padStart(2, '0')}m`
    }
    const remSec = totalSec % 60
    return `${totalHours}h${String(remMin).padStart(2, '0')}m${String(remSec).padStart(2, '0')}s`
  }

  function formatRuntimeReadable(ms, isLive) {
    if (ms == null || !Number.isFinite(ms) || ms < 0) return '—'
    if (!isLive) {
      if (ms > 0 && ms < 1000) return `${Math.round(ms)}ms`
      if (ms < 59_950) {
        const sec1 = Math.round(ms / 100) / 10
        return Number.isInteger(sec1) ? `${sec1}s` : `${sec1.toFixed(1)}s`
      }
      const totalSec = Math.round(ms / 1000)
      const totalMin = Math.floor(totalSec / 60)
      if (totalMin < 60) {
        const sec = totalSec % 60
        return sec > 0 ? `${totalMin}m ${sec}s` : `${totalMin}m`
      }
      const totalHours = Math.floor(totalMin / 60)
      const remMin = totalMin % 60
      return remMin > 0 ? `${totalHours}h ${remMin}m` : `${totalHours}h`
    }
    const totalSec = Math.floor(ms / 1000)
    if (totalSec < 60) return `${totalSec}s`
    const totalMin = Math.floor(totalSec / 60)
    if (totalMin < 60) {
      const sec = totalSec % 60
      return `${totalMin}m ${sec}s`
    }
    const totalHours = Math.floor(totalMin / 60)
    const remMin = totalMin % 60
    const remSec = totalSec % 60
    return `${totalHours}h ${String(remMin).padStart(2, '0')}m ${String(remSec).padStart(2, '0')}s`
  }

  function formatTurnWallDuration(ms, isLive) {
    if (ms == null || !Number.isFinite(ms) || ms < 0) return '—'
    if (isLive) {
      const totalSec = Math.floor(ms / 1000)
      if (totalSec < 60) return `${totalSec}s`
      const totalMin = Math.floor(totalSec / 60)
      if (totalMin < 60) {
        const sec = totalSec % 60
        return `${totalMin}m ${sec}s`
      }
      const totalHours = Math.floor(totalMin / 60)
      const remMin = totalMin % 60
      const remSec = totalSec % 60
      return `${totalHours}h ${String(remMin).padStart(2, '0')}m ${String(remSec).padStart(2, '0')}s`
    }
    if (ms === 0) return '0s'
    if (ms < 1000) return `${Math.round(ms)}ms`
    if (ms < 59_950) return `${(ms / 1000).toFixed(1)}s`
    const totalSec = Math.round(ms / 1000)
    const totalMin = Math.floor(totalSec / 60)
    if (totalMin < 60) {
      const sec = totalSec % 60
      return sec > 0 ? `${totalMin}m ${sec}s` : `${totalMin}m`
    }
    const totalHours = Math.floor(totalMin / 60)
    const remMin = totalMin % 60
    return remMin > 0 ? `${totalHours}h ${remMin}m` : `${totalHours}h`
  }

  function formatCustomRatesBtn(count, lang) {
    const base = dict(lang).customRatesBtn
    const n = Math.max(0, Math.round(Number(count) || 0))
    return n > 0 ? `${base} (${n})` : base
  }

  function formatEffortLabel(effort, lang) {
    const clean = typeof effort === 'string' ? effort.trim().toLowerCase() : 'all'
    if (!clean || clean === 'all') return dict(lang).crEffortAllShort
    return clean
  }

  function formatCustomRatePreview(entry, lang) {
    if (!entry || !entry.modelName) return dict(lang).crPreviewEmpty
    const effLabel = formatEffortLabel(entry.effort, lang)
    const inp = formatUnitUsd(entry.input)
    const cached = formatUnitUsd(entry.cached)
    const write = formatUnitUsd(entry.cacheWrite)
    const out = formatUnitUsd(entry.output)
    if (lang === 'en') {
      return `${entry.modelName} (${effLabel}) · In $${inp} · Cache $${cached} · Write $${write} · Out $${out} / 1M`
    }
    return `${entry.modelName}（${effLabel}）· 入 $${inp} · 缓读 $${cached} · 缓写 $${write} · 出 $${out} / 1M`
  }

  function formatCustomRateRowSummary(entry, lang) {
    const inp = formatUnitUsd(entry.input)
    const cached = formatUnitUsd(entry.cached)
    const write = formatUnitUsd(entry.cacheWrite)
    const out = formatUnitUsd(entry.output)
    if (lang === 'en') {
      return `$${inp} / $${cached} / $${write} / $${out} per 1M`
    }
    return `$${inp} / $${cached} / $${write} / $${out} /1M`
  }

  function formatActiveTurnHeader(elapsedMs, source, lang) {
    const clock = formatClockStopwatch(elapsedMs)
    const isObs = source === 'observed'
    if (lang === 'en') {
      return isObs ? `This turn ${clock} · Observed` : `This turn ${clock}`
    }
    return isObs ? `本轮 ${clock} · 已观察` : `本轮 ${clock}`
  }

  function formatActiveTurnHeaderTitle(source, lang) {
    const d = dict(lang)
    return source === 'observed' ? d.turnWallLiveObservedTooltip : d.turnWallLiveLogTooltip
  }

  function formatSessionActiveRuntime(ms, timedTurns, totalTurns, active, source, lang) {
    const isObs = Boolean(active && source === 'observed')
    const hasVal = ms != null && Number.isFinite(ms) && ms >= 0
    const durStr = hasVal ? formatRuntimeReadable(ms, Boolean(active)) : '—'
    const effTimed = Math.max(0, Number(timedTurns || 0)) + (active ? 1 : 0)
    const effTotal = Math.max(effTimed, Number(totalTurns || 0))
    const isPartial = hasVal && effTotal > 0 && effTimed < effTotal
    if (lang === 'en') {
      const parts = [`Active ${durStr}`]
      if (isPartial) parts.push(`${effTimed}/${effTotal} turns`)
      if (isObs) parts.push('Observed')
      return parts.join(' · ')
    }
    const parts = [`累计 ${durStr}`]
    if (isPartial) parts.push(`覆盖 ${effTimed}/${effTotal} 轮`)
    if (isObs) parts.push('已观察')
    return parts.join(' · ')
  }

  function formatSessionActiveRuntimeTitle(ms, timedTurns, totalTurns, active, source, lang) {
    const hasVal = ms != null && Number.isFinite(ms) && ms >= 0
    const effTimed = Math.max(0, Number(timedTurns || 0)) + (active ? 1 : 0)
    const effTotal = Math.max(effTimed, Number(totalTurns || 0))
    const isPartial = hasVal && effTotal > 0 && effTimed < effTotal
    const isObs = Boolean(active && source === 'observed')
    if (lang === 'en') {
      if (!hasVal) {
        return 'Session active runtime is unavailable because this agent/session did not log reliable turn start/end timestamps.'
      }
      const lines = [
        'Session active runtime: cumulative wall-clock time across turns (thinking + tool waits + model output), excluding idle gaps between turns and distinct from generation tok/s.'
      ]
      if (isPartial) {
        lines.push(`Coverage: ${effTimed} of ${effTotal} turns logged reliable timestamps.`)
      }
      if (isObs) {
        lines.push('Current turn is timed from first observed working status until logs flush.')
      }
      return lines.join('\n')
    }
    if (!hasVal) {
      return '当前会话暂无法统计累计运行时间：该 Agent/会话日志未记录可靠的回合起止时间戳。'
    }
    const lines = [
      '会话累计运行时间：仅统计各回合实际运行墙钟耗时（含思考、工具等待与模型输出），不含回合间空闲停顿，且区别于生成速率 tok/s。'
    ]
    if (isPartial) {
      lines.push(`时间覆盖：共 ${effTotal} 轮中有 ${effTimed} 轮记录了可靠起止时间。`)
    }
    if (isObs) {
      lines.push('当前回合日志尚未写入起点，已从检测到运行中起计时（已观察）。')
    }
    return lines.join('\n')
  }

  function formatDurationShort(ms, opts) {
    const safeMs = Math.max(0, Number.isFinite(ms) ? ms : 0)
    const totalSec = opts && opts.roundUp ? Math.ceil(safeMs / 1000) : Math.floor(safeMs / 1000)
    if (totalSec < 60) return `${totalSec}s`
    const totalMin = Math.floor(totalSec / 60)
    if (totalMin < 60) {
      const sec = totalSec % 60
      if (opts && opts.includeSecondsUnderTenMin && totalMin < 10 && sec > 0) {
        return `${totalMin}m ${sec}s`
      }
      return `${totalMin}m`
    }
    const totalHours = Math.floor(totalMin / 60)
    if (totalHours < 24) {
      const remMin = totalMin % 60
      return remMin > 0 ? `${totalHours}h ${remMin}m` : `${totalHours}h`
    }
    const days = Math.floor(totalHours / 24)
    return opts && opts.lang === 'zh' ? `${days}天` : `${days}d`
  }

  function formatCacheStatusText(status, remainingMs, idleMs, lang) {
    const d = dict(lang)
    if (status === 'running') return d.cacheRunning
    if (status === 'warm') {
      const rem = formatDurationShort(remainingMs, {
        includeSecondsUnderTenMin: true,
        roundUp: true,
        lang
      })
      return lang === 'en' ? `Cache Warm · ~${rem} left` : `缓存有效 · 约剩 ${rem}`
    }
    if (status === 'expiring') {
      const rem = formatDurationShort(remainingMs, {
        includeSecondsUnderTenMin: true,
        roundUp: true,
        lang
      })
      return lang === 'en' ? `Cache Expiring · ~${rem} left` : `缓存快过期了 · 约剩 ${rem}`
    }
    const idle = formatDurationShort(idleMs, { lang })
    if (status === 'dormant') {
      return lang === 'en' ? `Cache cold · ${idle} idle` : `缓存已失效 · 已间隔 ${idle}`
    }
    return lang === 'en' ? `Cache Likely Expired · Idle ${idle}` : `缓存可能已过期 · 已间隔 ${idle}`
  }

  function formatCacheTtlNote(effectiveMinutes, isAuto, compactRecommendK, lang) {
    const m = Math.max(0, Math.round(Number(effectiveMinutes) || 0))
    const k = Math.max(0, Math.round(Number(compactRecommendK) || 0))
    if (lang === 'en') {
      const win = isAuto ? `Auto ${m}m` : `Est. ${m}m`
      return k > 0 ? `${win} · ${k}k` : `${win} · Off`
    }
    const win = isAuto ? `自动 ${m}m` : `${m}m 估算`
    return k > 0 ? `${win} · 阈值 ${k}k` : `${win} · 提醒关`
  }

  function formatCacheConfigTitle(effectiveMinutes, isAuto, compactRecommendK, lang, ttlProvider) {
    const m = Math.max(0, Math.round(Number(effectiveMinutes) || 0))
    const k = Math.max(0, Math.round(Number(compactRecommendK) || 0))
    const prov = typeof ttlProvider === 'string' && ttlProvider.trim() ? ttlProvider.trim() : ''
    if (lang === 'en') {
      const threshDesc = k > 0 ? `alert at ${k}k` : 'alert off'
      if (isAuto && prov) {
        return `Auto ${m}m estimate for ${prov} (${threshDesc}, click to customize); context tokens come from local logs, window and cost are estimates.`
      }
      const modeDesc = isAuto ? `Auto ${m}m estimate` : `Custom ${m}m estimate`
      return `${modeDesc} (${threshDesc}, click to customize); context tokens come from local logs, window and cost are estimates.`
    }
    const threshDesc = k > 0 ? `阈值 ${k}k` : '已关闭提醒'
    if (isAuto && prov) {
      return `已按模型厂家 ${prov} 自动采用 ${m} 分钟保鲜估算（${threshDesc}，可点击自定义）；上下文 token 来自本机真实日志，保鲜时长与费用仅供参考。`
    }
    const modeDesc = isAuto ? `自动采用 ${m} 分钟保鲜估算` : `自定义 ${m} 分钟保鲜估算`
    return `${modeDesc}（${threshDesc}，可点击自定义）；上下文 token 来自本机真实日志，保鲜时长与费用仅供参考。`
  }

  function formatCacheAdviceCompact(compactRecommendK, lang) {
    const k = Math.max(1, Math.round(Number(compactRecommendK) || 120))
    return lang === 'en'
      ? `Above ${k}k alert threshold — run /compact or start a new chat to save quota`
      : `已超 ${k}k 提醒阈值，建议先执行 /compact 压缩或新开会话，省额度`
  }

  function formatCacheResend(status, tokensStr, lang) {
    if (status === 'running') {
      return lang === 'en'
        ? `Est. prompt resend ${tokensStr} tokens (reuses cache while active)`
        : `预计复用量 ${tokensStr} tokens（继续聊可直接复用缓存）`
    }
    if (status === 'warm') {
      return lang === 'en'
        ? `Est. prompt resend ${tokensStr} tokens (reply soon to keep cache)`
        : `预计复用量 ${tokensStr} tokens（趁热续聊省额度）`
    }
    if (status === 'expiring') {
      return lang === 'en'
        ? `If expired, next reply recomputes ~${tokensStr} tokens`
        : `过期后再发预计重算 ~${tokensStr} tokens`
    }
    if (status === 'dormant') {
      return lang === 'en'
        ? `Resuming may recompute ~${tokensStr} tokens`
        : `若继续对话预计重算 ~${tokensStr} tokens`
    }
    return lang === 'en'
      ? `Replying now may recompute ~${tokensStr} tokens`
      : `现在续聊预计重算 ~${tokensStr} tokens`
  }

  function formatCacheCostCompare(status, coldStr, warmStr, lang) {
    if (status === 'running' || status === 'warm') {
      return lang === 'en'
        ? `Hit ~${warmStr} · Expired ~${coldStr}`
        : `命中约 ${warmStr} · 过期重算约 ${coldStr}`
    }
    return lang === 'en'
      ? `Recompute ~${coldStr} (vs ~${warmStr} hit)`
      : `重算约 ${coldStr}（命中仅 ${warmStr}）`
  }

  function formatTurnColdBadge(tokensStr, lang) {
    return lang === 'en' ? `Likely miss ${tokensStr}` : `疑似未命中 ${tokensStr}`
  }

  function formatTurnColdTitle(tokensStr, lang) {
    return lang === 'en'
      ? `Inferred from a sharp drop in cache hit rate (~${tokensStr} uncached tokens; may reflect cache expiry or prompt prefix change)`
      : `根据缓存命中率骤降与未缓存输入激增推断，约 ${tokensStr} tokens 未命中缓存（可能因缓存过期或前缀变化）`
  }

  function formatTurnMissSummary(count, totalTokensStr, lang) {
    return lang === 'en'
      ? `⚠ ${count} likely ${plural(count, 'miss', 'misses')} · ${totalTokensStr}`
      : `⚠ ${count}次疑似未命中 · ${totalTokensStr}`
  }

  function formatTurnMissSummaryTitle(count, totalTokensStr, lang) {
    return lang === 'en'
      ? `${count} likely cache ${plural(count, 'miss', 'misses')} inferred in recent turns (~${totalTokensStr} uncached tokens)`
      : `近期回合中推断发生 ${count} 次疑似缓存未命中，约 ${totalTokensStr} tokens 未命中缓存`
  }

  function formatTurnDeltaTitle(deltaTokens, signedTokensStr, lang) {
    if (lang === 'en') {
      return `Net context change ${signedTokensStr} tokens vs previous turn`
    }
    return deltaTokens >= 0
      ? `本轮上下文净增 ${signedTokensStr} tokens（相比上一轮）`
      : `本轮上下文净减 ${signedTokensStr} tokens（相比上一轮）`
  }

  function formatContextWindowUsage(usedStr, limitStr, pct, rawPct) {
    if (typeof rawPct === 'number' && Number.isFinite(rawPct) && rawPct > 100) {
      return `${usedStr} / ${limitStr} (100%+)`
    }
    return `${usedStr} / ${limitStr} (${pct}%)`
  }

  function formatContextWindowTitle(usedStr, limitStr, pct, lang, rawPct) {
    const overage = typeof rawPct === 'number' && Number.isFinite(rawPct) && rawPct > 100
    if (lang === 'en') {
      const pctText = overage ? `100% full, ${rawPct}% raw` : `${pct}%`
      return `Logged context usage: ${usedStr} / ${limitStr} (${pctText}) — limit reported directly by session log`
    }
    const pctText = overage ? `已达 100%，原始 ${rawPct}%` : `${pct}%`
    return `当前上下文占用：${usedStr} / ${limitStr}（${pctText}）— 模型窗口上限来自会话日志上报`
  }

  function formatControlsSummary(scope, preset, lang) {
    const d = dict(lang)
    const scopeLabel =
      scope === 'turn' ? d.scopeTurn : scope === 'context' ? d.scopeContext : d.scopeSession
    const presetLabel =
      preset === 'minimal'
        ? d.presetMinimal
        : preset === 'standard'
          ? d.presetStandard
          : preset === 'custom'
            ? d.presetCustom
            : d.presetFull
    return `${scopeLabel} · ${presetLabel}`
  }

  function formatReasoningSummary(tokensStr, pct, lang) {
    return lang === 'en' ? `Reasoning ${tokensStr} (${pct}%)` : `含思考 ${tokensStr} (${pct}%)`
  }

  function formatReasoningSummaryTitle(tokensStr, outputStr, pct, lang) {
    return lang === 'en'
      ? `Logged reasoning tokens: ${tokensStr} (${pct}% of ${outputStr} total output)`
      : `日志记录的思考 Token：${tokensStr}（占总输出 ${outputStr} 的 ${pct}%）`
  }

  function formatTurnReasoningBadge(tokensStr, pct, lang) {
    return lang === 'en' ? `Reasoning ${tokensStr} (${pct}%)` : `思考 ${tokensStr} (${pct}%)`
  }

  function formatTurnReasoningTitle(tokensStr, outputStr, pct, lang) {
    return lang === 'en'
      ? `Logged reasoning tokens on this turn: ${tokensStr} (${pct}% of ${outputStr} output)`
      : `本轮日志记录的思考 Token：${tokensStr}（占本轮输出 ${outputStr} 的 ${pct}%）`
  }

  function translateProjectName(projectKey, projectName, lang) {
    if (projectKey === '__unassigned__' || projectName === '未归属项目') {
      return dict(lang).unassignedProject
    }
    return projectName
  }

  function translateModelName(modelName, lang) {
    if (!modelName || modelName === '未知模型' || modelName === '__unknown__') {
      return dict(lang).unknownModel
    }
    return modelName
  }

  function translateSessionTitle(title, sessionId, lang) {
    const d = dict(lang)
    if (!title) return sessionId || d.untitledSession
    if (title === '未命名会话') return d.untitledSession
    if (title === '用户消息') return d.userMessage
    return title
  }

  root.TurnMetricsI18n = {
    DICT,
    normalizeLanguage,
    detectLanguageFromLocale,
    resolveLanguage,
    nextLanguagePreference,
    dict,
    formatRelativeTime,
    formatCacheShort,
    formatTurnsShort,
    formatSessionsTurns,
    formatStreakDays,
    formatHeatmapSummary,
    formatHistoryScopeNote,
    formatUnattributedNotice,
    resolvePricingRateSource,
    formatPricingCoverageSub,
    formatPricingCoverageTitle,
    formatOfficialModelRateShort,
    formatOfficialModelRateTitle,
    formatLiveCostSaved,
    formatLiveCostCoverageShort,
    formatLiveCostTooltip,
    formatProjectPartialCoverage,
    formatHeatmapDayTip,
    formatHeatmapDayTitle,
    formatDayModelTooltip,
    formatOtherLabelShort,
    formatOtherBucket,
    formatTurnSummary,
    formatSessionCount,
    formatEmptyWorkspaceTitle,
    formatUnsupportedAgentTitle,
    formatSessionMeta,
    formatLangButton,
    formatClockStopwatch,
    formatRuntimeStatusBar,
    formatRuntimeReadable,
    formatTurnWallDuration,
    formatCustomRatesBtn,
    formatEffortLabel,
    formatCustomRatePreview,
    formatCustomRateRowSummary,
    formatActiveTurnHeader,
    formatActiveTurnHeaderTitle,
    formatSessionActiveRuntime,
    formatSessionActiveRuntimeTitle,
    formatDurationShort,
    formatCacheStatusText,
    formatCacheTtlNote,
    formatCacheConfigTitle,
    formatCacheAdviceCompact,
    formatCacheResend,
    formatCacheCostCompare,
    formatTurnColdBadge,
    formatTurnColdTitle,
    formatTurnMissSummary,
    formatTurnMissSummaryTitle,
    formatTurnDeltaTitle,
    formatContextWindowUsage,
    formatContextWindowTitle,
    formatControlsSummary,
    formatReasoningSummary,
    formatReasoningSummaryTitle,
    formatTurnReasoningBadge,
    formatTurnReasoningTitle,
    translateProjectName,
    translateModelName,
    translateSessionTitle
  }
})(typeof globalThis !== 'undefined' ? globalThis : window)
