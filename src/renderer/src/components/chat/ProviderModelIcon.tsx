import * as ReactModule from 'react'
import { Box } from '@mui/material'
import type { IconBaseProps, IconType } from 'react-icons'
import {
  SiAnthropic,
  SiClaude,
  SiCursor,
  SiDeepseek,
  SiGithubcopilot,
  SiGoogle,
  SiGooglegemini,
  SiMetaai,
  SiMistralai,
  SiMoonshotai,
  SiOllama,
  SiOpenrouter,
  SiPerplexity,
  SiQwen,
  SiX
} from 'react-icons/si'
import { TbBrandOpenai } from 'react-icons/tb'
import { GoDependabot } from 'react-icons/go'
import { accentAt } from '../../theme'
import { COMPOSER_ICON_SIZE } from './composerControlStyles'

const safeMemo: typeof ReactModule.memo =
  typeof ReactModule.memo === 'function'
    ? ReactModule.memo
    : (((component: unknown) => component) as typeof ReactModule.memo)

/** Home mark from typesafe.ai, kept monochrome so it follows the surrounding text color. */
function TypeSafeIcon({
  size = '1em',
  color = 'currentColor',
  ...props
}: IconBaseProps): React.JSX.Element {
  return (
    <svg viewBox="0 0 16.487 24" width={size} height={size} fill={color} aria-hidden {...props}>
      <path
        fill="currentColor"
        d="M 12.756 2.928 L 12.756 7.067 L 16.486 9.487 L 16.487 18.652 L 8.244 24 L 3.732 21.073 L 3.732 16.82 L 0 14.399 L 0 5.35 L 0.355 5.118 L 8.244 0 Z M 5.94 20.65 L 8.242 22.144 L 14.275 18.227 L 11.975 16.735 Z M 9.022 10.332 L 9.022 14.4 L 5.29 16.822 L 5.29 19.216 L 11.197 15.383 L 11.197 8.921 Z M 12.756 15.384 L 14.928 16.794 L 14.928 10.332 L 12.756 8.922 Z M 2.21 13.976 L 4.511 15.47 L 6.812 13.976 L 4.512 12.485 Z M 1.559 6.193 L 1.559 12.544 L 3.731 11.134 L 3.731 7.066 L 7.464 4.643 L 7.464 2.36 L 1.56 6.193 Z M 5.291 11.132 L 7.463 12.542 L 7.463 10.332 L 5.292 8.921 L 5.292 11.132 Z M 5.94 7.487 L 8.244 8.981 L 10.544 7.488 L 8.244 5.994 Z M 9.024 4.643 L 11.196 6.054 L 11.196 3.774 L 9.024 2.359 Z"
      />
    </svg>
  )
}

/** Official WorkBuddy brand mark, kept monochrome so it follows the surrounding text color. */
function WorkBuddyIcon({
  size = '1em',
  color = 'currentColor',
  ...props
}: IconBaseProps): React.JSX.Element {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill={color}
      fillRule="evenodd"
      aria-hidden
      {...props}
    >
      <path d="M18.777 1.647c.28-.02.536.114.972.51 1.018.926 2.437 2.828 3.318 4.452l.34.631.482.24.11.06v3.638a5.206 5.206 0 00-5.32-1.23c-.491.166-1.021.471-2.08 1.082l-6.09 3.516c-1.057.61-1.586.916-1.975 1.259a5.208 5.208 0 00-1.493 5.572c.165.49.471 1.02 1.082 2.08l.315.543h-3.26c-.685 0-1.34-.135-1.939-.377-.169-.956-.009-1.789.469-2.335.158-.18.164-.189.13-.493a11.846 11.846 0 01-.057-1.711l.02-.444-.667-1.18C2.1 15.622 1.445 14.078 1.192 12.9c-.133-.647-.125-.934.04-1.146.1-.128.427-.261.822-.334.994-.175 3.162-.017 5.575.41l.25.043.551-.487c.915-.81 1.522-1.264 2.641-1.962 1.167-.73 2.484-1.331 3.967-1.807l.476-.152.261-.688c.937-2.471 1.896-4.293 2.58-4.9.235-.21.25-.22.422-.23z" />
      <path d="M12.139 18.2a1.203 1.203 0 011.642.44l1.296 2.243a1.204 1.204 0 01-2.083 1.203l-1.296-2.243a1.203 1.203 0 01.44-1.644zM18.629 14.452a1.203 1.203 0 011.642.44l1.295 2.244a1.203 1.203 0 11-2.083 1.203l-1.295-2.243a1.203 1.203 0 01.44-1.644z" />
    </svg>
  )
}

type ProviderIconMeta = {
  readonly key: string
  readonly label: string
  readonly color: string
  readonly Icon: IconType
}

const GENERIC_PROVIDER_ICON_META: ProviderIconMeta = {
  key: 'generic',
  label: 'Model Provider',
  color: 'text.secondary',
  Icon: GoDependabot
}

const PROVIDER_ICON_RULES: ReadonlyArray<
  ProviderIconMeta & { readonly matches: readonly string[] }
> = [
  {
    key: 'openai',
    label: 'OpenAI',
    color: '#10A37F',
    Icon: TbBrandOpenai,
    matches: ['openai', 'codex', 'chatgpt']
  },
  {
    key: 'deepseek',
    label: 'DeepSeek',
    color: '#4D6BFE',
    Icon: SiDeepseek,
    matches: ['deepseek']
  },
  {
    key: 'moonshot',
    label: 'Moonshot',
    color: '#6D5DF6',
    Icon: SiMoonshotai,
    matches: ['moonshot', 'kimi']
  },
  {
    key: 'anthropic',
    label: 'Anthropic',
    color: '#D97757',
    Icon: SiAnthropic,
    matches: ['anthropic']
  },
  {
    key: 'claude',
    label: 'Claude',
    color: '#D97757',
    Icon: SiClaude,
    matches: ['claude']
  },
  {
    key: 'gemini',
    label: 'Gemini',
    color: '#4285F4',
    Icon: SiGooglegemini,
    matches: ['gemini']
  },
  {
    key: 'google',
    label: 'Google',
    color: '#4285F4',
    Icon: SiGoogle,
    matches: ['google']
  },
  {
    key: 'qwen',
    label: 'Qwen',
    color: '#615CED',
    Icon: SiQwen,
    matches: ['qwen', 'dashscope', 'alibaba']
  },
  {
    key: 'workbuddy',
    label: 'WorkBuddy',
    color: '#00A870',
    Icon: WorkBuddyIcon,
    matches: ['workbuddy', 'codebuddy']
  },
  {
    key: 'openrouter',
    label: 'OpenRouter',
    color: '#6C5CE7',
    Icon: SiOpenrouter,
    matches: ['openrouter']
  },
  {
    key: 'ollama',
    label: 'Ollama',
    color: '#111827',
    Icon: SiOllama,
    matches: ['ollama']
  },
  {
    key: 'mistral',
    label: 'Mistral',
    color: '#FA520F',
    Icon: SiMistralai,
    matches: ['mistral']
  },
  {
    key: 'meta',
    label: 'Meta',
    color: '#0668E1',
    Icon: SiMetaai,
    matches: ['meta', 'llama']
  },
  {
    key: 'perplexity',
    label: 'Perplexity',
    color: '#1FB8CD',
    Icon: SiPerplexity,
    matches: ['perplexity']
  },
  {
    key: 'xai',
    label: 'xAI',
    color: '#111827',
    Icon: SiX,
    matches: ['xai', 'grok']
  },
  {
    key: 'cursor',
    label: 'Cursor',
    color: 'text.primary',
    Icon: SiCursor,
    matches: ['cursor']
  },
  {
    key: 'typesafe',
    label: 'TypeSafe',
    color: 'text.primary',
    Icon: TypeSafeIcon,
    matches: ['typesafe']
  },
  {
    key: 'copilot',
    label: 'GitHub Copilot',
    color: '#6E5494',
    Icon: SiGithubcopilot,
    matches: ['copilot', 'github']
  }
]

/** Dedicated abstract geometric marks for custom providers — never reused from app UI icons. */
function createGeometricMark(key: string, renderPaths: () => React.JSX.Element): IconType {
  const GeometricMark = ({
    size = '1em',
    color = 'currentColor',
    ...props
  }: IconBaseProps): React.JSX.Element => (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      color={color}
      aria-hidden
      data-phi-custom-mark={key}
      {...props}
    >
      {renderPaths()}
    </svg>
  )
  return GeometricMark
}

const CUSTOM_PROVIDER_ICON_POOL: ReadonlyArray<{ key: string; Icon: IconType }> = [
  {
    key: 'custom-prism',
    Icon: createGeometricMark('prism', () => (
      <>
        <path
          d="M12 2.5L21 19.5H3L12 2.5Z"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinejoin="round"
        />
        <path d="M12 2.5V19.5M7.5 11.2L16.5 11.2" stroke="currentColor" strokeWidth="1.6" />
      </>
    ))
  },
  {
    key: 'custom-hex-core',
    Icon: createGeometricMark('hex-core', () => (
      <>
        <polygon
          points="12,2.5 20,7.2 20,16.8 12,21.5 4,16.8 4,7.2"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinejoin="round"
        />
        <circle cx="12" cy="12" r="3" fill="currentColor" />
      </>
    ))
  },
  {
    key: 'custom-orbit',
    Icon: createGeometricMark('orbit', () => (
      <>
        <ellipse
          cx="12"
          cy="12"
          rx="9.2"
          ry="4.2"
          transform="rotate(-35 12 12)"
          stroke="currentColor"
          strokeWidth="1.9"
        />
        <ellipse
          cx="12"
          cy="12"
          rx="9.2"
          ry="4.2"
          transform="rotate(35 12 12)"
          stroke="currentColor"
          strokeWidth="1.9"
        />
        <circle cx="12" cy="12" r="2.2" fill="currentColor" />
      </>
    ))
  },
  {
    key: 'custom-diamond-grid',
    Icon: createGeometricMark('diamond-grid', () => (
      <>
        <rect
          x="7"
          y="7"
          width="10"
          height="10"
          rx="1.5"
          transform="rotate(45 12 12)"
          stroke="currentColor"
          strokeWidth="2"
        />
        <circle cx="12" cy="12" r="2.4" fill="currentColor" />
      </>
    ))
  },
  {
    key: 'custom-aperture',
    Icon: createGeometricMark('aperture', () => (
      <>
        <circle cx="12" cy="12" r="8.8" stroke="currentColor" strokeWidth="2" />
        <path
          d="M12 3.5L15.8 12L12 20.5L8.2 12L12 3.5Z"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinejoin="round"
        />
      </>
    ))
  },
  {
    key: 'custom-interlock',
    Icon: createGeometricMark('interlock', () => (
      <>
        <circle cx="9.2" cy="12" r="5.6" stroke="currentColor" strokeWidth="2" />
        <circle cx="14.8" cy="12" r="5.6" stroke="currentColor" strokeWidth="2" />
      </>
    ))
  },
  {
    key: 'custom-triad',
    Icon: createGeometricMark('triad', () => (
      <>
        <circle cx="12" cy="6.2" r="3.2" stroke="currentColor" strokeWidth="2" />
        <circle cx="6.8" cy="16.4" r="3.2" stroke="currentColor" strokeWidth="2" />
        <circle cx="17.2" cy="16.4" r="3.2" stroke="currentColor" strokeWidth="2" />
      </>
    ))
  },
  {
    key: 'custom-wave-bar',
    Icon: createGeometricMark('wave-bar', () => (
      <>
        <path
          d="M3.5 9C6 5.5 9 5.5 12 9C15 12.5 18 12.5 20.5 9"
          stroke="currentColor"
          strokeWidth="2.2"
          strokeLinecap="round"
        />
        <path
          d="M3.5 15C6 11.5 9 11.5 12 15C15 18.5 18 18.5 20.5 15"
          stroke="currentColor"
          strokeWidth="2.2"
          strokeLinecap="round"
        />
      </>
    ))
  },
  {
    key: 'custom-facet',
    Icon: createGeometricMark('facet', () => (
      <>
        <path
          d="M12 2.5L21 9.5L17.5 20.5H6.5L3 9.5L12 2.5Z"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinejoin="round"
        />
        <path d="M3 9.5H21M12 2.5L9 20.5M12 2.5L15 20.5" stroke="currentColor" strokeWidth="1.5" />
      </>
    ))
  },
  {
    key: 'custom-quad-node',
    Icon: createGeometricMark('quad-node', () => (
      <>
        <rect x="4" y="4" width="6.5" height="6.5" rx="2" fill="currentColor" />
        <rect
          x="13.5"
          y="4"
          width="6.5"
          height="6.5"
          rx="2"
          stroke="currentColor"
          strokeWidth="1.9"
        />
        <rect
          x="4"
          y="13.5"
          width="6.5"
          height="6.5"
          rx="2"
          stroke="currentColor"
          strokeWidth="1.9"
        />
        <rect x="13.5" y="13.5" width="6.5" height="6.5" rx="2" fill="currentColor" />
      </>
    ))
  }
]

const MAX_PROVIDER_ICON_CACHE = 256
const providerIconMetaCache = new Map<string, ProviderIconMeta>()

function hashProviderId(value: string): number {
  let hash = 2166136261
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

function providerIconMeta(providerId?: string): ProviderIconMeta {
  const trimmed = providerId?.trim() ?? ''
  if (!trimmed) return GENERIC_PROVIDER_ICON_META
  const cached = providerIconMetaCache.get(trimmed)
  if (cached !== undefined) return cached

  const normalizedProviderId = trimmed.toLowerCase()
  let computed: ProviderIconMeta
  const matched = PROVIDER_ICON_RULES.find((rule) =>
    rule.matches.some((match) => normalizedProviderId.includes(match))
  )
  if (matched) {
    computed = {
      key: matched.key,
      label: matched.label,
      color: matched.color,
      Icon: matched.Icon
    }
  } else {
    const hash = hashProviderId(normalizedProviderId)
    const picked = CUSTOM_PROVIDER_ICON_POOL[hash % CUSTOM_PROVIDER_ICON_POOL.length]
    computed = {
      key: picked.key,
      label: trimmed,
      color: accentAt(hash),
      Icon: picked.Icon
    }
  }

  if (providerIconMetaCache.size >= MAX_PROVIDER_ICON_CACHE) {
    const oldest = providerIconMetaCache.keys().next().value
    if (oldest !== undefined) providerIconMetaCache.delete(oldest)
  }
  providerIconMetaCache.set(trimmed, computed)
  return computed
}

export const ProviderModelIcon = safeMemo(function ProviderModelIcon({
  providerId,
  disabled = false,
  tone = 'default',
  size = COMPOSER_ICON_SIZE
}: {
  providerId?: string
  disabled?: boolean
  tone?: 'default' | 'error'
  size?: number
}): React.JSX.Element {
  const meta = providerIconMeta(providerId)
  const color = disabled ? 'action.disabled' : tone === 'error' ? 'error.main' : meta.color
  const BrandIcon = meta.Icon

  return (
    <Box
      component="span"
      data-phi-provider-icon={meta.key}
      aria-label={meta.label}
      title={meta.label}
      sx={{
        alignItems: 'center',
        color,
        display: 'inline-flex',
        flexShrink: 0,
        fontSize: size,
        height: '1em',
        justifyContent: 'center',
        lineHeight: 0,
        width: '1em'
      }}
    >
      <BrandIcon color="currentColor" focusable="false" size="1em" />
    </Box>
  )
})
