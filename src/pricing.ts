import {
  normalizeModelName,
  type ModelPricePerM,
  type PricingCoverage,
  type SessionCostModelBreakdown,
  type SessionCostSummary,
  type SessionMetrics
} from './protocol.ts'

export type { ModelPricePerM, SessionCostModelBreakdown, SessionCostSummary }

/**
 * Private proxy/group/local prefixes that NEVER have official public API rates.
 * Checked before stripping provider/router prefixes so e.g. `group/nyro-gpt` or
 * `ollama/qwen2.5` are always honestly treated as unpriced.
 */
const PRIVATE_OR_LOCAL_PREFIX_RE = /(?:^|\/)(?:group|private|local|ollama|lmstudio|vllm|custom)\//i

/**
 * Internal agent component IDs, custom proxy/router aliases, free/promo/stealth aliases,
 * or synthetic placeholders that lack standalone official vendor API rate cards and must
 * NEVER be guessed.
 */
const UNPRICED_ALIAS_OR_COMPONENT_RE =
  /(?:^|[-_/: ])(?:worker|orchestrator|nyro|opencode-go|hungerg|seaglass|synthetic|unknown|promo)(?:$|[-_/: ])|(?:^|[-_:])free$/i

/**
 * Verified official published vendor API list prices (USD per 1M tokens).
 * Ordered from most specific to least specific within each provider family.
 */
export const MODEL_PRICING: Array<{ pattern: RegExp; price: ModelPricePerM }> = [
  // Anthropic Claude (official claude.com / anthropic.com API list prices)
  { pattern: /^claude[-_ ]?opus[-_ ]?5[.-]5[-_ ]?fast\b/i, price: { input: 8, cached: 0.4, cacheWrite: 10, output: 40 } },
  { pattern: /^claude[-_ ]?opus[-_ ]?5[.-]5\b|^claude[-_ ]?5[.-]5[-_ ]?opus\b/i, price: { input: 4, cached: 0.2, cacheWrite: 5, output: 20 } },
  { pattern: /^claude[-_ ]?opus[-_ ]?5(?:[.-]0)?(?:$|[-_ ](?:latest|thinking|fast|medium|high|low)\b)|^claude[-_ ]?5(?:[.-]0)?[-_ ]?opus\b/i, price: { input: 5, cached: 0.5, cacheWrite: 6.25, output: 25 } },
  { pattern: /^claude[-_ ]?fable[-_ ]?5[.-]2\b|^claude[-_ ]?5[.-]2[-_ ]?fable\b/i, price: { input: 8, cached: 0.2, cacheWrite: 10, output: 40 } },
  { pattern: /^claude[-_ ]?sonnet[-_ ]?5[.-]5\b|^claude[-_ ]?5[.-]5[-_ ]?sonnet\b/i, price: { input: 2, cached: 0.1, cacheWrite: 2.5, output: 10 } },
  { pattern: /^claude[-_ ]?sonnet[-_ ]?5(?:[.-]0)?(?:$|[-_ ](?:latest|thinking|fast|medium|high|low)\b)|^claude[-_ ]?5(?:[.-]0)?[-_ ]?sonnet\b/i, price: { input: 2, cached: 0.2, cacheWrite: 2.5, output: 10 } },
  { pattern: /^claude[-_ ]?haiku[-_ ]?5[.-]5\b|^claude[-_ ]?5[.-]5[-_ ]?haiku\b/i, price: { input: 0.1, cached: 0.01, cacheWrite: 0.125, output: 0.5 } },
  { pattern: /^claude[-_ ]?opus[-_ ]?4[.-][5-8]\b|^claude[-_ ]?4[.-][5-8][-_ ]?opus\b/i, price: { input: 5, cached: 0.5, cacheWrite: 6.25, output: 25 } },
  { pattern: /^claude[-_ ]?opus[-_ ]?4(?:[.-][01])?(?:$|[-_ ](?:latest|thinking|fast|medium|high|low)\b)|^claude[-_ ]?4(?:[.-][01])?[-_ ]?opus\b/i, price: { input: 15, cached: 1.5, cacheWrite: 18.75, output: 75 } },
  {
    pattern: /^claude[-_ ]?sonnet[-_ ]?4(?:[.-][056])?(?:$|[-_ ](?:latest|thinking|fast|medium|high|low)\b)|^claude[-_ ]?4(?:[.-][056])?[-_ ]?sonnet\b|^claude[-_ ]?3[.-][57][-_ ]?sonnet\b/i,
    price: { input: 3, cached: 0.3, cacheWrite: 3.75, output: 15 }
  },
  { pattern: /^claude[-_ ]?haiku[-_ ]?4[.-]5\b|^claude[-_ ]?4[.-]5[-_ ]?haiku\b/i, price: { input: 1, cached: 0.1, cacheWrite: 1.25, output: 5 } },
  {
    pattern: /^claude[-_ ]?haiku[-_ ]?4(?:[.-]0)?(?:$|[-_ ](?:latest|thinking)\b)|^claude[-_ ]?3[.-]5[-_ ]?haiku\b/i,
    price: { input: 0.8, cached: 0.08, cacheWrite: 1, output: 4 }
  },

  // OpenAI (official openai.com API list prices)
  { pattern: /^gpt[-_ ]?6[.-][23][-_ ]?astra\b/i, price: { input: 8, cached: 0.4, cacheWrite: 10, output: 40 } },
  { pattern: /^gpt[-_ ]?6(?:[.-]0)?[-_ ]?astra\b/i, price: { input: 10, cached: 1, cacheWrite: 10, output: 50 } },
  { pattern: /^gpt[-_ ]?6(?:[.-][012])?[-_ ]?sol\b/i, price: { input: 2, cached: 0.1, cacheWrite: 2.5, output: 10 } },
  { pattern: /^gpt[-_ ]?6(?:[.-][01])?[-_ ]?terra\b/i, price: { input: 1, cached: 0.05, cacheWrite: 1.25, output: 5 } },
  { pattern: /^gpt[-_ ]?6(?:[.-]0)?[-_ ]?luna\b/i, price: { input: 0.1, cached: 0.01, cacheWrite: 0.125, output: 0.5 } },
  { pattern: /^gpt[-_ ]?5[.-]6[-_ ]?sol\b/i, price: { input: 5, cached: 0.5, cacheWrite: 5, output: 30 } },
  { pattern: /^gpt[-_ ]?5[.-]6[-_ ]?terra\b/i, price: { input: 2, cached: 0.2, cacheWrite: 2, output: 12 } },
  { pattern: /^gpt[-_ ]?5[.-]6[-_ ]?luna\b/i, price: { input: 0.2, cached: 0.02, cacheWrite: 0.2, output: 1.2 } },
  { pattern: /^gpt[-_ ]?5[.-][45][-_ ]?pro\b/i, price: { input: 30, cached: 30, cacheWrite: 30, output: 180 } },
  { pattern: /^gpt[-_ ]?5[.-]5(?:$|[-_ ](?:codex|chat|latest|high|medium|low)\b)/i, price: { input: 5, cached: 0.5, cacheWrite: 5, output: 30 } },
  { pattern: /^gpt[-_ ]?5[.-]4[-_ ]?nano\b/i, price: { input: 0.2, cached: 0.02, cacheWrite: 0.2, output: 1.25 } },
  { pattern: /^gpt[-_ ]?5[.-]4[-_ ]?mini\b/i, price: { input: 0.75, cached: 0.075, cacheWrite: 0.75, output: 4.5 } },
  { pattern: /^gpt[-_ ]?5[.-]4(?:$|[-_ ](?:codex|chat|latest|high|medium|low)\b)/i, price: { input: 2.5, cached: 0.25, cacheWrite: 2.5, output: 15 } },
  { pattern: /^gpt[-_ ]?5[.-]2[-_ ]?pro\b/i, price: { input: 21, cached: 21, cacheWrite: 21, output: 168 } },
  { pattern: /^gpt[-_ ]?5[.-][23](?:$|[-_ ](?:codex|chat|latest|high|medium|low)\b)(?![-_ ]?(?:mini|nano|pro)\b)/i, price: { input: 1.75, cached: 0.175, cacheWrite: 1.75, output: 14 } },
  { pattern: /^gpt[-_ ]?5[-_ ]?pro\b/i, price: { input: 15, cached: 15, cacheWrite: 15, output: 120 } },
  { pattern: /^gpt[-_ ]?5(?:[.-]1)?[-_ ]?(?:codex[-_ ]?)?nano\b/i, price: { input: 0.05, cached: 0.005, cacheWrite: 0.05, output: 0.4 } },
  { pattern: /^gpt[-_ ]?5(?:[.-]1)?[-_ ]?(?:codex[-_ ]?)?mini\b/i, price: { input: 0.25, cached: 0.025, cacheWrite: 0.25, output: 2 } },
  { pattern: /^gpt[-_ ]?5(?:[.-]1)?(?:$|[-_ ](?:codex|chat|turbo|latest|high|medium|low)\b)(?![-_ ]?(?:mini|nano|pro)\b)|^codex[-_ ]?mini\b/i, price: { input: 1.25, cached: 0.125, cacheWrite: 1.25, output: 10 } },
  { pattern: /^gpt[-_ ]?4\.1[-_ ]?nano\b/i, price: { input: 0.1, cached: 0.025, cacheWrite: 0.1, output: 0.4 } },
  { pattern: /^gpt[-_ ]?4\.1[-_ ]?mini\b/i, price: { input: 0.4, cached: 0.1, cacheWrite: 0.4, output: 1.6 } },
  { pattern: /^gpt[-_ ]?4\.1\b/i, price: { input: 2, cached: 0.5, cacheWrite: 2, output: 8 } },
  { pattern: /^gpt[-_ ]?4o[-_ ]?mini\b/i, price: { input: 0.15, cached: 0.075, cacheWrite: 0.15, output: 0.6 } },
  { pattern: /^(?:chatgpt[-_ ]?)?gpt[-_ ]?4o\b|^chatgpt[-_ ]?4o\b/i, price: { input: 2.5, cached: 1.25, cacheWrite: 2.5, output: 10 } },
  { pattern: /^o4[-_ ]?mini\b/i, price: { input: 1.1, cached: 0.275, cacheWrite: 1.1, output: 4.4 } },
  { pattern: /^o3[-_ ]?mini\b/i, price: { input: 1.1, cached: 0.55, cacheWrite: 1.1, output: 4.4 } },
  { pattern: /^o3(?:$|[-_ ](?:high|medium|low)\b)/i, price: { input: 2, cached: 0.5, cacheWrite: 2, output: 8 } },
  { pattern: /^o1(?:$|[-_ ](?:preview|high|medium|low)\b)/i, price: { input: 15, cached: 7.5, cacheWrite: 15, output: 60 } },

  // Google Gemini (official ai.google.dev API list prices)
  { pattern: /^gemini[-_ ]?4[-_ ]?carbon\b/i, price: { input: 4, cached: 0.2, cacheWrite: 4, output: 20 } },
  { pattern: /^gemini[-_ ]?4[-_ ]?neon\b/i, price: { input: 3, cached: 0.15, cacheWrite: 3, output: 15 } },
  { pattern: /^gemini[-_ ]?4[-_ ]?hydrogen\b/i, price: { input: 1.5, cached: 0.075, cacheWrite: 1.5, output: 7.5 } },
  { pattern: /^gemini[-_ ]?(?:4[-_ ]?)?helium\b/i, price: { input: 1.5, cached: 0.075, cacheWrite: 1.5, output: 7.5 } },
  { pattern: /^gemini[-_ ]?3\.8[-_ ]?flash\b/i, price: { input: 0.75, cached: 0.075, cacheWrite: 0.75, output: 3.75 } },
  { pattern: /^gemini[-_ ]?3(?:\.[01])?[-_ ]?pro\b/i, price: { input: 2, cached: 0.2, cacheWrite: 2, output: 12 } },
  { pattern: /^gemini[-_ ]?3(?:\.0)?[-_ ]?flash\b/i, price: { input: 0.5, cached: 0.05, cacheWrite: 0.5, output: 3 } },
  { pattern: /^gemini[-_ ]?2(?:\.0|\.5)?[-_ ]?flash[-_ ]?lite\b/i, price: { input: 0.1, cached: 0.025, cacheWrite: 0.1, output: 0.4 } },
  { pattern: /^gemini[-_ ]?2\.0[-_ ]?flash\b/i, price: { input: 0.1, cached: 0.025, cacheWrite: 0.1, output: 0.4 } },
  { pattern: /^gemini[-_ ]?2\.5[-_ ]?flash\b/i, price: { input: 0.3, cached: 0.03, cacheWrite: 0.3, output: 2.5 } },
  { pattern: /^gemini[-_ ]?2\.5[-_ ]?pro\b/i, price: { input: 1.25, cached: 0.125, cacheWrite: 1.25, output: 10 } },

  // DeepSeek (official api-docs.deepseek.com standard list prices)
  { pattern: /^deepseek[-_ ]?v4(?:\.\d+)?[-_ ]?pro\b/i, price: { input: 1.32, cached: 0.044, cacheWrite: 1.32, output: 3.96 } },
  { pattern: /^deepseek[-_ ]?(?:v4(?:\.\d+)?[-_ ]?)?flash\b/i, price: { input: 0.3, cached: 0.006, cacheWrite: 0.3, output: 1.2 } },
  { pattern: /^deepseek[-_ ]?(?:r1|reasoner)\b/i, price: { input: 0.55, cached: 0.14, cacheWrite: 0.55, output: 2.19 } },
  { pattern: /^deepseek[-_ ]?(?:v3(?:[.-][12])?|chat|coder)\b/i, price: { input: 0.27, cached: 0.07, cacheWrite: 0.27, output: 1.1 } },

  // Alibaba Qwen (official Model Studio / DashScope API list prices)
  { pattern: /^qwen[-_ ]?(?:turbo|flash)\b|^qwen3\.8[-_ ]?flash\b/i, price: { input: 0.15, cached: 0.03, cacheWrite: 0.15, output: 0.47 } },
  { pattern: /^qwen4[-_ ]?max\b/i, price: { input: 1.5, cached: 0.3, cacheWrite: 1.5, output: 4.5 } },
  { pattern: /^qwen3\.8[-_ ]?max\b/i, price: { input: 2, cached: 0.4, cacheWrite: 2, output: 6 } },
  { pattern: /^qwen(?:2\.5|3)?[-_ ]?coder\b/i, price: { input: 0.3, cached: 0.06, cacheWrite: 0.3, output: 1.2 } },
  { pattern: /^qwen(?:3)?[-_ ]?max\b/i, price: { input: 1.6, cached: 0.32, cacheWrite: 1.6, output: 6.4 } },
  { pattern: /^(?:qwen(?:2\.5|3|[-_ ]?plus)|qwq)\b/i, price: { input: 0.4, cached: 0.08, cacheWrite: 0.4, output: 1.6 } },

  // Zhipu GLM (official Z.ai API list prices)
  { pattern: /^glm[-_ ]?5[.-]3[-_ ]?flashx\b/i, price: { input: 0.37, cached: 0.075, cacheWrite: 0.37, output: 1.25 } },
  { pattern: /^glm[-_ ]?5[.-]3[-_ ]?flash\b/i, price: { input: 0.15, cached: 0.03, cacheWrite: 0.15, output: 0.5 } },
  { pattern: /^glm[-_ ]?5[.-]3(?:$|[-_ ](?:plus|pro|latest|thinking)\b)/i, price: { input: 1.4, cached: 0.26, cacheWrite: 1.4, output: 4.4 } },
  { pattern: /^glm[-_ ]?5(?:$|[-_ ](?:plus|pro|latest|thinking)\b)/i, price: { input: 1, cached: 0.2, cacheWrite: 1, output: 3.2 } },
  { pattern: /^glm[-_ ]?4(?:[.-]5)?[-_ ]?(?:air|flash)\b/i, price: { input: 0.2, cached: 0.04, cacheWrite: 0.2, output: 1.1 } },
  { pattern: /^glm[-_ ]?4(?:[.-][567]|[-_ ]?plus)?(?:$|[-_ ](?:plus|pro|latest|thinking)\b)/i, price: { input: 0.6, cached: 0.11, cacheWrite: 0.6, output: 2.2 } },

  // Moonshot Kimi (official Moonshot API list prices)
  { pattern: /^kimi[-_ ]?k2[.-][67]\b/i, price: { input: 0.95, cached: 0.19, cacheWrite: 0.95, output: 4 } },
  { pattern: /^(?:kimi[-_ ]?k2(?:\.5)?|moonshot[-_ ]?v1)\b/i, price: { input: 0.6, cached: 0.15, cacheWrite: 0.6, output: 2.5 } },

  // MiniMax (official MiniMax API list prices)
  { pattern: /^minimax[-_ ]?m3(?:\.[015])?[-_ ]?flash\b/i, price: { input: 0.15, cached: 0.015, cacheWrite: 0.15, output: 0.6 } },
  { pattern: /^minimax[-_ ]?(?:m[123](?:\.[15])?|text)(?:$|[-_ ](?:pro|plus|latest|highspeed)\b)/i, price: { input: 0.3, cached: 0.03, cacheWrite: 0.3, output: 1.2 } },

  // xAI Grok (official xAI API list prices)
  { pattern: /^grok[-_ ]?4[.-]7\b/i, price: { input: 2, cached: 0.5, cacheWrite: 2, output: 6 } },
  { pattern: /^grok[-_ ]?(?:3[-_ ]?mini|4[-_ ]?fast)\b/i, price: { input: 0.3, cached: 0.075, cacheWrite: 0.3, output: 0.5 } },
  { pattern: /^grok[-_ ]?[234]\b/i, price: { input: 3, cached: 0.75, cacheWrite: 3, output: 15 } },

  // Mistral (official Mistral API list prices)
  { pattern: /^(?:codestral|devstral)\b/i, price: { input: 0.3, cached: 0.3, cacheWrite: 0.3, output: 0.9 } },
  { pattern: /^mistral[-_ ]?small\b/i, price: { input: 0.1, cached: 0.1, cacheWrite: 0.1, output: 0.3 } },
  { pattern: /^mistral[-_ ]?large\b/i, price: { input: 2, cached: 2, cacheWrite: 2, output: 6 } },

  // ByteDance Doubao / Seed (official Volcengine Ark API list prices)
  { pattern: /^(?:doubao[-_ ]?(?:seed|1[.-]5[-_ ]?pro)|seed[-_ ]?1[.-]6)\b/i, price: { input: 0.12, cached: 0.024, cacheWrite: 0.12, output: 0.3 } },

  // Amazon Nova (official AWS Bedrock API list prices)
  { pattern: /^nova[-_ ]?micro\b/i, price: { input: 0.035, cached: 0.00875, cacheWrite: 0.035, output: 0.14 } },
  { pattern: /^nova[-_ ]?lite\b/i, price: { input: 0.06, cached: 0.015, cacheWrite: 0.06, output: 0.24 } },
  { pattern: /^nova[-_ ]?pro\b/i, price: { input: 0.8, cached: 0.2, cacheWrite: 0.8, output: 3.2 } }
]

function normalizePricingCandidate(raw: string | undefined): string | null {
  let s = String(raw || '').trim()
  if (!s || s === '<synthetic>' || s === 'unknown' || s === '未知模型' || s === '__unknown__') {
    return null
  }
  if (PRIVATE_OR_LOCAL_PREFIX_RE.test(s)) return null
  if (UNPRICED_ALIAS_OR_COMPONENT_RE.test(s)) return null

  // Strip provider/router prefixes (e.g. openrouter/anthropic/claude-sonnet-4-5, openai/gpt-5, zhipu/glm-4.7)
  if (s.includes('/')) {
    const parts = s.split('/').filter(Boolean)
    s = parts[parts.length - 1] || s
  }
  // Strip Bedrock/Vertex region/vendor dot prefixes (e.g. us.anthropic.claude-sonnet-4-5-v1:0, google.gemini-4-helium)
  s = s.replace(/^(?:(?:us|eu|ap|global)\.)?(?:anthropic|amazon|google|meta|mistral|deepseek)\./i, '')
  s = s
    .replace(/\[\d+[km]\]$/i, '')
    .replace(/@[a-z0-9-]+$/i, '')
    .replace(/:(?:beta|latest|thinking|\d+)$/i, '')
    .replace(/-v\d+$/i, '')
    .replace(/-\d{4}-\d{2}-\d{2}$/, '')
    .replace(/-20\d{6}$/, '')
    .trim()

  if (!s || UNPRICED_ALIAS_OR_COMPONENT_RE.test(s)) return null
  return s
}

export type CustomModelRateMap = Map<string, ModelPricePerM>

export const THINKING_EFFORT_LEVELS = [
  'all',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max'
] as const

export type ThinkingEffort = (typeof THINKING_EFFORT_LEVELS)[number]
export type SpecificThinkingEffort = Exclude<ThinkingEffort, 'all'>

const SPECIFIC_EFFORT_SET = new Set<string>(['minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
const TRAILING_THINKING_EFFORT_RE = /^(.+?)[-_ ](minimal|low|medium|high|xhigh|max)$/i

export interface CustomModelRateEntry {
  /** Exact preserved key from input (or canonical `modelName` / `${modelName}-${effort}` for newly created entries). */
  key: string
  /** Optional raw key preserved verbatim when parsed from user-authored customModelRates. */
  rawKey?: string
  /** Base model name without trailing thinking effort suffix (vendor prefixes stripped, private prefixes preserved). */
  modelName: string
  effort: ThinkingEffort
  input: number
  cached: number
  cacheWrite: number
  explicitCacheWrite: boolean
  output: number
}

export interface ResolvedModelPrice {
  price: ModelPricePerM
  isCustom: boolean
}

export function normalizeThinkingEffort(raw?: string | null): ThinkingEffort {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (s === 'all' || SPECIFIC_EFFORT_SET.has(s)) {
    return s as ThinkingEffort
  }
  return 'all'
}

/**
 * Strips a trailing thinking effort suffix (`-minimal`, `-low`, `-medium`, `-high`, `-xhigh`, `-max`)
 * if present. Returns null when no effort suffix is detected.
 */
export function stripTrailingThinkingEffort(
  raw: string
): { baseModel: string; effort: SpecificThinkingEffort } | null {
  const trimmed = String(raw || '').trim()
  if (!trimmed) return null
  const m = trimmed.match(TRAILING_THINKING_EFFORT_RE)
  if (!m) return null
  const baseModel = m[1].trim()
  const effort = m[2].toLowerCase() as SpecificThinkingEffort
  if (!baseModel || !SPECIFIC_EFFORT_SET.has(effort)) return null
  return { baseModel, effort }
}

function cleanCustomModelNameInput(raw: string): string {
  let s = String(raw || '').trim()
  if (!s) return ''
  // Normalize via normalizeModelName (strips public vendor prefixes like google/, antigravity/, openai/
  // and date suffixes while preserving private/local prefixes like group/, local/, ollama/, custom/).
  const norm = normalizeModelName(s)
  if (norm) s = norm
  // Strip Bedrock/Vertex vendor dot prefixes (e.g. google.gemini-4-helium)
  s = s.replace(/^(?:(?:us|eu|ap|global)\.)?(?:anthropic|amazon|google|meta|mistral|deepseek)\./i, '').trim()
  return s
}

/**
 * Splits a detected or user-entered model ID into `(baseModel, effort)`.
 * Examples:
 *   `gemini-4-helium-high`        -> `{ baseModel: 'gemini-4-helium', effort: 'high' }`
 *   `google/gemini-4-helium-xhigh`-> `{ baseModel: 'gemini-4-helium', effort: 'xhigh' }`
 *   `my-model`                    -> `{ baseModel: 'my-model', effort: 'all' }`
 */
export function splitModelThinkingEffort(raw?: string | null): {
  baseModel: string
  effort: ThinkingEffort
} {
  const cleaned = cleanCustomModelNameInput(String(raw || ''))
  if (!cleaned) return { baseModel: '', effort: 'all' }
  const stripped = stripTrailingThinkingEffort(cleaned)
  if (stripped) {
    return { baseModel: stripped.baseModel, effort: stripped.effort }
  }
  return { baseModel: cleaned, effort: 'all' }
}

export function buildCustomModelRateKey(modelName: string, effort: ThinkingEffort = 'all'): string {
  const eff = normalizeThinkingEffort(effort)
  const cleaned = cleanCustomModelNameInput(modelName)
  if (!cleaned) return ''
  const stripped = stripTrailingThinkingEffort(cleaned)
  const base = stripped ? stripped.baseModel : cleaned
  if (!base) return ''
  return eff === 'all' ? base : `${base}-${eff}`
}

function parseNonNegFinite(v: unknown): number | null {
  if (typeof v === 'number') {
    return Number.isFinite(v) && v >= 0 ? v : null
  }
  if (typeof v === 'string') {
    const t = v.trim()
    if (!t) return null
    const n = Number(t)
    return Number.isFinite(n) && n >= 0 ? n : null
  }
  return null
}

function formatRateNum(n: number): string {
  return Number(n.toFixed(6)).toString()
}

function coerceCustomRateValueWithMeta(raw: unknown): {
  price: ModelPricePerM
  explicitCacheWrite: boolean
} | null {
  if (Array.isArray(raw)) {
    if (raw.length !== 3 && raw.length !== 4) return null
    const nums = raw.map(parseNonNegFinite)
    if (nums.some((n) => n === null)) return null
    const [inp, cached, third, fourth] = nums as number[]
    if (raw.length === 4) {
      return {
        price: { input: inp, cached, cacheWrite: third, output: fourth },
        explicitCacheWrite: true
      }
    }
    return {
      price: { input: inp, cached, cacheWrite: inp, output: third },
      explicitCacheWrite: false
    }
  }
  if (!raw || typeof raw !== 'object') return null
  const rec = raw as Record<string, unknown>
  const input = parseNonNegFinite(rec.input ?? rec.in)
  const output = parseNonNegFinite(rec.output ?? rec.out)
  if (input === null || output === null) return null

  const rawCached = rec.cacheRead ?? rec.cached ?? rec.cache_read
  const cached = rawCached === undefined ? input : parseNonNegFinite(rawCached)
  const rawWrite = rec.cacheWrite ?? rec.cache_write ?? rec.cacheCreation ?? rec.cache_creation
  const hasExplicitWrite = rawWrite !== undefined
  const cacheWrite = !hasExplicitWrite ? input : parseNonNegFinite(rawWrite)
  if (cached === null || cacheWrite === null) return null

  return {
    price: { input, cached, cacheWrite, output },
    explicitCacheWrite: hasExplicitWrite && Math.abs(cacheWrite - input) > 1e-9
  }
}

function coerceCustomRateValue(raw: unknown): ModelPricePerM | null {
  return coerceCustomRateValueWithMeta(raw)?.price ?? null
}

/**
 * Parses `customModelRates` (JSON or shorthand) into structured editable entries
 * preserving order (last duplicate key wins) and thinking-effort classification.
 */
export function parseCustomModelRateEntries(raw?: string | null): CustomModelRateEntry[] {
  if (typeof raw !== 'string') return []
  const trimmed = raw.trim()
  if (!trimmed) return []

  const byKey = new Map<string, CustomModelRateEntry>()
  const pushEntry = (
    rawKey: string,
    price: ModelPricePerM,
    explicitCacheWrite: boolean
  ): void => {
    const trimmedKey = rawKey.trim()
    if (!trimmedKey) return
    const { baseModel, effort } = splitModelThinkingEffort(trimmedKey)
    if (!baseModel) return
    const mapKey = trimmedKey.toLowerCase()
    byKey.delete(mapKey)
    byKey.set(mapKey, {
      key: trimmedKey,
      rawKey: trimmedKey,
      modelName: baseModel,
      effort,
      input: price.input,
      cached: price.cached,
      cacheWrite: price.cacheWrite,
      explicitCacheWrite: explicitCacheWrite || Math.abs(price.cacheWrite - price.input) > 1e-9,
      output: price.output
    })
  }

  if (trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          const coerced = coerceCustomRateValueWithMeta(v)
          if (coerced) pushEntry(k, coerced.price, coerced.explicitCacheWrite)
        }
        return [...byKey.values()]
      }
    } catch {
      // Fall through to forgiving shorthand parser
    }
  }

  for (const segment of trimmed.split(/[\r\n;]+/)) {
    const line = segment.trim()
    if (!line || line.startsWith('#') || line.startsWith('//')) continue
    const eqIdx = line.indexOf('=')
    if (eqIdx <= 0) continue
    const rawKey = line.slice(0, eqIdx).trim()
    const rawVals = line.slice(eqIdx + 1).trim()
    if (!rawKey || !rawVals) continue
    const parts = rawVals.split(',').map((s) => s.trim())
    if (parts.length !== 3 && parts.length !== 4) continue
    if (parts.some((s) => s.length === 0)) continue
    const coerced = coerceCustomRateValueWithMeta(parts)
    if (coerced) pushEntry(rawKey, coerced.price, coerced.explicitCacheWrite)
  }

  return [...byKey.values()]
}

/**
 * Serializes structured custom model rate entries into canonical `customModelRates` string.
 * Uses concise `; ` shorthand (`model=in,cached,out` or `model=in,cached,cacheWrite,out`)
 * when all keys are shorthand-safe, falling back to JSON only if a legacy key contains `=`, `;`, or `,`.
 */
export function serializeCustomModelRateEntries(
  entries: ReadonlyArray<
    Pick<CustomModelRateEntry, 'modelName' | 'effort' | 'input' | 'cached' | 'output'> & {
      rawKey?: string
      cacheWrite?: number
      explicitCacheWrite?: boolean
    }
  >
): string {
  if (!Array.isArray(entries) || entries.length === 0) return ''

  const normalized = new Map<string, CustomModelRateEntry>()
  for (const item of entries) {
    if (!item || typeof item !== 'object') continue
    const effort = normalizeThinkingEffort(item.effort)
    const preservedRawKey =
      typeof item.rawKey === 'string' && item.rawKey.trim() ? item.rawKey.trim() : ''
    const key = preservedRawKey || buildCustomModelRateKey(item.modelName, effort)
    if (!key) continue
    const input = parseNonNegFinite(item.input)
    const output = parseNonNegFinite(item.output)
    const cached = item.cached === undefined ? 0 : parseNonNegFinite(item.cached)
    const rawWrite = item.cacheWrite === undefined ? input : parseNonNegFinite(item.cacheWrite)
    if (input === null || output === null || cached === null || rawWrite === null) continue
    const explicitCacheWrite = Boolean(
      item.explicitCacheWrite || Math.abs(rawWrite - input) > 1e-9
    )
    const { baseModel } = splitModelThinkingEffort(key)
    const mapKey = key.toLowerCase()
    normalized.delete(mapKey)
    normalized.set(mapKey, {
      key,
      rawKey: key,
      modelName: baseModel || key,
      effort,
      input,
      cached,
      cacheWrite: explicitCacheWrite ? rawWrite : input,
      explicitCacheWrite,
      output
    })
  }

  const list = [...normalized.values()]
  if (!list.length) return ''

  const needsJson = list.some((e) => /[=;\r\n,]/.test(e.key))
  if (needsJson) {
    const obj: Record<string, Record<string, number>> = {}
    for (const e of list) {
      obj[e.key] = e.explicitCacheWrite
        ? { input: e.input, cacheRead: e.cached, cacheWrite: e.cacheWrite, output: e.output }
        : { input: e.input, cacheRead: e.cached, output: e.output }
    }
    return JSON.stringify(obj)
  }

  return list
    .map((e) =>
      e.explicitCacheWrite
        ? `${e.key}=${formatRateNum(e.input)},${formatRateNum(e.cached)},${formatRateNum(e.cacheWrite)},${formatRateNum(e.output)}`
        : `${e.key}=${formatRateNum(e.input)},${formatRateNum(e.cached)},${formatRateNum(e.output)}`
    )
    .join('; ')
}

/**
 * Parses offline user-supplied custom per-1M token API rates.
 * Supports either:
 *   1) JSON object: {"gpt-6.5": {"input": 2.5, "cacheRead": 0.25, "output": 15}}
 *      (optional cacheWrite; also accepts "cached" or [in, cacheRead, out] / [in, cacheRead, cacheWrite, out])
 *   2) Shorthand lines/semicolons:
 *      model=in,cacheRead,out  OR  model=in,cacheRead,cacheWrite,out
 * Invalid or malformed entries are ignored safely without throwing.
 */
export function parseCustomModelRates(raw?: string | null): CustomModelRateMap {
  const out: CustomModelRateMap = new Map()
  if (typeof raw !== 'string') return out
  const trimmed = raw.trim()
  if (!trimmed) return out

  const exactKeys = new Set<string>()
  const register = (rawKey: string, rate: ModelPricePerM): void => {
    const key = rawKey.trim()
    if (!key) return
    const exactLower = key.toLowerCase()
    exactKeys.add(exactLower)
    out.set(exactLower, rate)
    const norm = normalizeModelName(key)?.toLowerCase()
    if (norm && norm !== exactLower && !exactKeys.has(norm)) {
      out.set(norm, rate)
    }
    const pricingCand = normalizePricingCandidate(key)?.toLowerCase()
    if (pricingCand && pricingCand !== exactLower && !exactKeys.has(pricingCand)) {
      out.set(pricingCand, rate)
    }
  }

  if (trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          const rate = coerceCustomRateValue(v)
          if (rate) register(k, rate)
        }
        return out
      }
    } catch {
      // Fall through to forgiving line/semicolon parser so partial shorthand still works safely
    }
  }

  for (const segment of trimmed.split(/[\r\n;]+/)) {
    const line = segment.trim()
    if (!line || line.startsWith('#') || line.startsWith('//')) continue
    const eqIdx = line.indexOf('=')
    if (eqIdx <= 0) continue
    const rawKey = line.slice(0, eqIdx).trim()
    const rawVals = line.slice(eqIdx + 1).trim()
    if (!rawKey || !rawVals) continue
    const parts = rawVals.split(',').map((s) => s.trim())
    if (parts.length !== 3 && parts.length !== 4) continue
    if (parts.some((s) => s.length === 0)) continue
    const rate = coerceCustomRateValue(parts)
    if (rate) register(rawKey, rate)
  }

  return out
}

export function lookupModelPriceDetail(
  model: string | undefined,
  customRates?: CustomModelRateMap | null
): ResolvedModelPrice | null {
  if (customRates && customRates.size > 0 && typeof model === 'string') {
    const raw = model.trim()
    if (raw && raw !== '<synthetic>' && raw !== 'unknown' && raw !== '未知模型' && raw !== '__unknown__') {
      const rawLower = raw.toLowerCase()
      const norm = normalizeModelName(raw)?.toLowerCase()
      const cand = normalizePricingCandidate(raw)?.toLowerCase()

      // 1. Exact custom match on full normalized model (including specific effort suffix)
      const exactHit = customRates.get(rawLower)
      if (exactHit) return { price: exactHit, isCustom: true }
      if (norm) {
        const normHit = customRates.get(norm)
        if (normHit) return { price: normHit, isCustom: true }
      }
      if (cand) {
        const candHit = customRates.get(cand)
        if (candHit) return { price: candHit, isCustom: true }
      }

      // 2. Base-model custom match where an 'all'/generic rule exists
      // (strip trailing thinking-effort suffix so `model` matches `model-minimal/-low/-medium/-high/-xhigh/-max`)
      const baseCandidates = new Set<string>()
      for (const variant of [rawLower, norm, cand]) {
        if (!variant) continue
        const stripped = stripTrailingThinkingEffort(variant)
        if (stripped) baseCandidates.add(stripped.baseModel.toLowerCase())
      }
      for (const base of baseCandidates) {
        const baseHit = customRates.get(base)
        if (baseHit) return { price: baseHit, isCustom: true }
      }
    }
  }

  // 3. Built-in official MODEL_PRICING table
  const candidate = normalizePricingCandidate(model)
  if (!candidate) return null
  const matched = MODEL_PRICING.find((p) => p.pattern.test(candidate))
  return matched ? { price: matched.price, isCustom: false } : null
}

export function lookupModelPrice(
  model: string | undefined,
  customRates?: CustomModelRateMap | null
): ModelPricePerM | null {
  return lookupModelPriceDetail(model, customRates)?.price ?? null
}

export function hasPublicModelRate(
  model: string | undefined,
  customRates?: CustomModelRateMap | null
): boolean {
  return lookupModelPrice(model, customRates) !== null
}

export function computePricingCoverage(
  pricedTokens: number,
  unpricedTokens: number,
  unpricedModelCount: number
): PricingCoverage {
  const priced = Math.max(0, Number.isFinite(pricedTokens) ? pricedTokens : 0)
  const unpriced = Math.max(0, Number.isFinite(unpricedTokens) ? unpricedTokens : 0)
  const total = priced + unpriced
  let coveragePct = 0
  if (total > 0) {
    if (unpriced === 0) {
      coveragePct = 100
    } else if (priced === 0) {
      coveragePct = 0
    } else {
      coveragePct = Math.min(99, Math.max(1, Math.round((priced / total) * 100)))
    }
  }
  return {
    pricedTokens: priced,
    unpricedTokens: unpriced,
    unpricedModelCount: Math.max(0, Math.round(unpricedModelCount)),
    coveragePct
  }
}

export function estimateCostUsd(
  model: string | undefined,
  input: number,
  cached: number,
  cacheWrite: number,
  output: number,
  customRates?: CustomModelRateMap | null
): number | null {
  const price = lookupModelPrice(model, customRates)
  if (!price) return null
  const usd =
    (Math.max(0, input) * price.input +
      Math.max(0, cached) * price.cached +
      Math.max(0, cacheWrite) * price.cacheWrite +
      Math.max(0, output) * price.output) /
    1_000_000
  return Number.isFinite(usd) ? usd : null
}

export interface ColdVsWarmCostEstimate {
  coldCostUsd: number
  warmCostUsd: number
  extraCostUsd: number
  isCustomRate?: boolean
}

export function estimateColdVsWarmCost(
  model: string | undefined,
  tokens: number,
  customRates?: CustomModelRateMap | null
): ColdVsWarmCostEstimate | null {
  if (!model || !Number.isFinite(tokens) || tokens <= 0) return null
  const resolved = lookupModelPriceDetail(model, customRates)
  if (!resolved) return null
  const { price, isCustom } = resolved
  const coldCostUsd = (tokens * price.input) / 1_000_000
  const warmCostUsd = (tokens * price.cached) / 1_000_000
  if (!Number.isFinite(coldCostUsd) || !Number.isFinite(warmCostUsd)) return null
  return {
    coldCostUsd,
    warmCostUsd,
    extraCostUsd: Math.max(0, coldCostUsd - warmCostUsd),
    ...(isCustom ? { isCustomRate: true } : {})
  }
}

const UNKNOWN_SESSION_MODEL_KEY = '未知模型'

/**
 * Computes consumed official vendor API cost for a single live session with exact parity
 * to Usage History (`src/history.ts`): aggregates per-model across `usageBuckets`
 * (pre-truncation, full session) plus any `unattributedUsage` residual, computes cache-read
 * savings vs standard input price, and returns honest pricing coverage (never $0.00 when unpriced).
 */
export function computeSessionCostSummary(
  session: SessionMetrics | null | undefined,
  customRates?: CustomModelRateMap | null
): SessionCostSummary | null {
  if (!session) return null

  const byModel = new Map<
    string,
    { input: number; cached: number; cacheWrite: number; output: number }
  >()
  const addSlice = (
    rawModel: string | undefined,
    input: number,
    cached: number,
    cacheWrite: number,
    output: number
  ): void => {
    const sIn = Math.max(0, Number.isFinite(input) ? input : 0)
    const sCached = Math.max(0, Number.isFinite(cached) ? cached : 0)
    const sWrite = Math.max(0, Number.isFinite(cacheWrite) ? cacheWrite : 0)
    const sOut = Math.max(0, Number.isFinite(output) ? output : 0)
    if (sIn + sCached + sWrite + sOut <= 0) return
    const key = normalizeModelName(rawModel) || UNKNOWN_SESSION_MODEL_KEY
    let acc = byModel.get(key)
    if (!acc) {
      acc = { input: 0, cached: 0, cacheWrite: 0, output: 0 }
      byModel.set(key, acc)
    }
    acc.input += sIn
    acc.cached += sCached
    acc.cacheWrite += sWrite
    acc.output += sOut
  }

  const fallbackModel = session.model || session.latestTurn?.model
  const addUnattributed = (u: NonNullable<SessionMetrics['unattributedUsage']>): void => {
    if (Array.isArray(u.byModel) && u.byModel.length > 0) {
      let sumIn = 0
      let sumCached = 0
      let sumWrite = 0
      let sumOut = 0
      for (const m of u.byModel) {
        const mIn = Math.max(0, Number(m.input || 0))
        const mCached = Math.max(0, Number(m.cached || 0))
        const mWrite = Math.max(0, Number(m.cacheWrite || 0))
        const mOut = Math.max(0, Number(m.output || 0))
        sumIn += mIn
        sumCached += mCached
        sumWrite += mWrite
        sumOut += mOut
        addSlice(m.model || fallbackModel, mIn, mCached, mWrite, mOut)
      }
      addSlice(
        fallbackModel,
        Math.max(0, (u.input || 0) - sumIn),
        Math.max(0, (u.cached || 0) - sumCached),
        Math.max(0, (u.cacheWrite || 0) - sumWrite),
        Math.max(0, (u.output || 0) - sumOut)
      )
      return
    }
    addSlice(fallbackModel, u.input, u.cached, u.cacheWrite, u.output)
  }

  if (Array.isArray(session.usageBuckets)) {
    for (const b of session.usageBuckets) {
      addSlice(b.model, b.input, b.cached, b.cacheWrite, b.output)
    }
    if (session.unattributedUsage && session.unattributedUsage.totalTokens > 0) {
      addUnattributed(session.unattributedUsage)
    }
  } else if (Array.isArray(session.turns) && session.turns.length > 0) {
    let sumIn = 0
    let sumCached = 0
    let sumWrite = 0
    let sumOut = 0
    for (const t of session.turns) {
      const tIn = Math.max(0, t.input || 0)
      const tCached = Math.max(0, t.cached || 0)
      const tWrite = Math.max(0, t.cacheWrite || 0)
      const tOut = Math.max(0, t.output || 0)
      sumIn += tIn
      sumCached += tCached
      sumWrite += tWrite
      sumOut += tOut
      addSlice(t.model || session.model, tIn, tCached, tWrite, tOut)
    }
    if (session.unattributedUsage && session.unattributedUsage.totalTokens > 0) {
      addUnattributed(session.unattributedUsage)
    } else if (session.totals) {
      const remIn = Math.max(0, (session.totals.input || 0) - sumIn)
      const remCached = Math.max(0, (session.totals.cached || 0) - sumCached)
      const remWrite = Math.max(0, (session.totals.cacheWrite || 0) - sumWrite)
      const remOut = Math.max(0, (session.totals.output || 0) - sumOut)
      addSlice(fallbackModel, remIn, remCached, remWrite, remOut)
    }
  } else if (session.totals) {
    addSlice(
      fallbackModel,
      session.totals.input,
      session.totals.cached,
      session.totals.cacheWrite,
      session.totals.output
    )
  }

  const models: SessionCostModelBreakdown[] = []
  let totalCostUsd = 0
  let totalSavedUsd = 0
  let pricedTokens = 0
  let unpricedTokens = 0
  let unpricedModelCount = 0

  let hasCustomRates = false
  let hasOfficialRates = false
  for (const [model, acc] of byModel.entries()) {
    const tok = acc.input + acc.cached + acc.cacheWrite + acc.output
    if (tok <= 0) continue
    const resolved = model === UNKNOWN_SESSION_MODEL_KEY ? null : lookupModelPriceDetail(model, customRates)
    const price = resolved?.price ?? null
    const isCustom = Boolean(resolved?.isCustom)
    const cost = price ? estimateCostUsd(model, acc.input, acc.cached, acc.cacheWrite, acc.output, customRates) : null
    const saved =
      price && acc.cached > 0
        ? (acc.cached * Math.max(0, price.input - price.cached)) / 1_000_000
        : 0
    if (cost != null) {
      totalCostUsd += cost
      totalSavedUsd += saved
      pricedTokens += tok
      if (isCustom) hasCustomRates = true
      else hasOfficialRates = true
    } else {
      unpricedTokens += tok
      unpricedModelCount += 1
    }
    models.push({
      model,
      totalTokens: tok,
      estimatedCostUsd: cost,
      savedUsd: Number.isFinite(saved) ? saved : 0,
      hasPublicRate: Boolean(price),
      ...(isCustom ? { isCustomRate: true } : {}),
      officialRate: price
    })
  }

  models.sort((a, b) => {
    if (b.totalTokens !== a.totalTokens) return b.totalTokens - a.totalTokens
    return a.model.localeCompare(b.model)
  })

  const totalTokens = pricedTokens + unpricedTokens
  const pricingCoverage = computePricingCoverage(pricedTokens, unpricedTokens, unpricedModelCount)
  const primaryPriced = models.find((m) => m.hasPublicRate && m.officialRate)

  const pricingRateSource =
    hasCustomRates && hasOfficialRates
      ? 'mixed'
      : hasCustomRates
        ? 'custom'
        : hasOfficialRates
          ? 'official'
          : 'none'

  return {
    estimatedCostUsd: pricedTokens > 0 ? totalCostUsd : null,
    savedUsd: pricedTokens > 0 && Number.isFinite(totalSavedUsd) ? totalSavedUsd : 0,
    pricedTokens,
    totalTokens,
    pricingCoverage,
    hasUnpricedModels: unpricedModelCount > 0,
    ...(hasCustomRates ? { hasCustomRates: true } : {}),
    ...(hasOfficialRates ? { hasOfficialRates: true } : {}),
    pricingRateSource,
    officialRate: primaryPriced?.officialRate ?? null,
    ...(primaryPriced?.isCustomRate ? { primaryRateIsCustom: true } : {}),
    ...(primaryPriced ? { primaryModel: primaryPriced.model } : {}),
    models
  }
}
