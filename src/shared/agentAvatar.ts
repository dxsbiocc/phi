import { GENERAL_RUN_NAMES } from './agentDisplayName'

type GeneralRunName = (typeof GENERAL_RUN_NAMES)[number]

const GREEK_SYMBOL_BY_RUN_NAME = {
  Alpha: 'α',
  Beta: 'β',
  Gamma: 'γ',
  Delta: 'δ',
  Epsilon: 'ε',
  Zeta: 'ζ',
  Eta: 'η',
  Theta: 'θ',
  Iota: 'ι',
  Kappa: 'κ',
  Lambda: 'λ',
  Mu: 'μ',
  Nu: 'ν',
  Xi: 'ξ',
  Omicron: 'ο',
  Pi: 'π',
  Rho: 'ρ',
  Sigma: 'σ',
  Tau: 'τ',
  Upsilon: 'υ',
  Chi: 'χ',
  Psi: 'ψ',
  Omega: 'ω'
} as const satisfies Record<GeneralRunName, string>

const GENERAL_RUN_NAME_PATTERN = /^([A-Z][a-z]+)(?: ((?:[2-9]|[1-9]\d+)))?$/

export const SPECIALIST_BADGE_KEYS = [
  'microscope',
  'dna',
  'magnifier',
  'flask',
  'molecule',
  'chart',
  'petri',
  'quill',
  'gear',
  'telescope',
  'network',
  'crystal'
] as const

export type SpecialistBadgeKey = (typeof SPECIALIST_BADGE_KEYS)[number]

const PLACEHOLDER_AGENT_NAMES = new Set(['', 'agent', 'phi', 'unknown', 'general', 'subagent'])

const SPECIALIST_BADGE_RULES: ReadonlyArray<{
  key: SpecialistBadgeKey
  pattern: RegExp
}> = [
  {
    key: 'magnifier',
    pattern: /(audit|review|verify|verif|check|inspect|qc|validat|critic|fact)/i
  },
  {
    key: 'dna',
    pattern: /(dna|rna|gene|genom|seq|omics|transcript|crispr|variant|snp|atac)/i
  },
  {
    key: 'microscope',
    pattern: /(microscop|patholog|histolog|imag|stain|morpholog|slide)/i
  },
  {
    key: 'petri',
    pattern: /(cell|bio|immun|tissue|microb|cultur|organ|clini|med)/i
  },
  {
    key: 'molecule',
    pattern: /(mol|protein|struct|drug|ligand|dock|chem|compound|fold|bind)/i
  },
  {
    key: 'flask',
    pattern: /(lab|assay|wet|protocol|experiment|reagent|bench|sample)/i
  },
  {
    key: 'chart',
    pattern: /(stat|data|plot|fig|chart|viz|visual|metric|quant|eda|table|analys|analyz)/i
  },
  {
    key: 'quill',
    pattern: /(write|writer|paper|draft|doc|polish|manuscript|edit|copy|report|lit|cite|summary)/i
  },
  {
    key: 'gear',
    pattern: /(code|coder|dev|build|debug|test|script|pipelin|workflow|eng|refactor|fix|wrap|cli)/i
  },
  {
    key: 'telescope',
    pattern: /(search|explor|discover|research|survey|scout|find|browse|web|fetch)/i
  },
  {
    key: 'network',
    pattern: /(net|graph|pathway|model|ml|ai|neural|cluster|embed|train|agent|orchestr)/i
  },
  {
    key: 'crystal',
    pattern: /(math|calc|sim|physic|opt|core|plan|reason|logic|architect|synth)/i
  }
]

/** Deterministic FNV-1a 32-bit hash for stable cross-session badge assignment. */
function fnv1aHash(input: string): number {
  let hash = 0x811c9dc5
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}

/** Converts a generated General run name to the compact symbol used in user-facing copy. */
export function greekSymbolForRunName(name: string): string | undefined {
  const match = GENERAL_RUN_NAME_PATTERN.exec(name)
  if (!match) return undefined
  const baseName = match[1]
  if (!(baseName in GREEK_SYMBOL_BY_RUN_NAME)) return undefined
  const symbol = GREEK_SYMBOL_BY_RUN_NAME[baseName as GeneralRunName]
  return `${symbol}${match[2] ?? ''}`
}

/**
 * Resolves a deterministic Style-D specialist badge for non-General named subagents
 * without using any LLM tokens:
 * 1. Returns `undefined` for General Greek runs and generic placeholder names (falls back to Phi).
 * 2. Matches lightweight domain keywords when present.
 * 3. Falls back to a stable FNV-1a hash across the 12-badge pool.
 */
export function specialistBadgeForDisplayName(displayName: string): SpecialistBadgeKey | undefined {
  if (greekSymbolForRunName(displayName)) return undefined
  const normalized = displayName.trim().toLowerCase()
  if (PLACEHOLDER_AGENT_NAMES.has(normalized)) return undefined

  for (const rule of SPECIALIST_BADGE_RULES) {
    if (rule.pattern.test(normalized)) {
      return rule.key
    }
  }

  return SPECIALIST_BADGE_KEYS[fnv1aHash(normalized) % SPECIALIST_BADGE_KEYS.length]
}
