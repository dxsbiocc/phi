import { Settings } from '@oh-my-pi/pi-coding-agent'
import { register } from '@oh-my-pi/pi-coding-agent/config/registry'
import {
  resolveConfiguredModelPatterns,
  rolePriorityDefaults
} from '@oh-my-pi/pi-coding-agent/config/model-resolver'
import { cfgPythonInterpreter } from '@oh-my-pi/pi-coding-agent/eval/settings'
import {
  cfgExtensionHandlersToolCallTimeoutMs,
  cfgExtensions,
  cfgSkillsEnableAgentsUser
} from '@oh-my-pi/pi-coding-agent/extensibility/settings'
import { sessions } from './state'
import {
  cfgMcpEnableProjectConfig,
  cfgMcpEvalNamespaces,
  cfgMcpNotifications,
  cfgMcpShared
} from '@oh-my-pi/pi-coding-agent/mcp/settings'
import { cfgMemoryBackend } from '@oh-my-pi/pi-coding-agent/memory-backend/settings'
import {
  cfgCompactionAsyncEnabled,
  cfgCompactionEnabled,
  cfgCompactionMethodOrder,
  cfgCompactionModelThresholds,
  cfgCompactionModelThresholdsEnabled,
  cfgCompactionThresholdPercent,
  cfgCompactionThresholdTokens
} from '@oh-my-pi/pi-coding-agent/session/context-settings'
import { cfgPersonality, cfgRetryFallbackChains } from '@oh-my-pi/pi-coding-agent/session/settings'
import {
  cfgLaunchEnabled,
  cfgTodoEager,
  cfgToolsCommands
} from '@oh-my-pi/pi-coding-agent/tools/settings'
import { isRegisteredSearchEngine } from '@oh-my-pi/pi-coding-agent/web/search/provider'
import {
  cfgSearxngBasicPassword,
  cfgSearxngBasicUsername,
  cfgSearxngEndpoint,
  cfgSearxngEngines,
  cfgSearxngToken
} from '@oh-my-pi/pi-coding-agent/web/settings'
import {
  DEFAULT_COMPACTION_METHOD_ORDER,
  disableNativeTaskTool as disableOmpNativeTaskTool,
  resolveCompactionMethodOrder
} from '../omp-internals'
import { SEARCH_PROVIDER_CHOICES } from '../omp-web-search'
import { resolveBoundPythonInterpreter, type ManagedEcosystemResolution } from '../phi-extension'

import type {
  PhiCompactionMethod,
  PhiCompactionSettings,
  PhiSettings,
  PhiWebSearchProvider
} from '../types'

const CURSOR_AGENT_API = 'cursor-agent'
const CURSOR_TEXT_COMPACTION_FALLBACK: readonly PhiCompactionMethod[] = ['handoff', 'soft']

const autoCompactionBaselines = new WeakMap<Settings, PhiCompactionSettings>()
const autoCompactionOverrideInputs = new WeakMap<
  Settings,
  { enabled?: boolean; thresholdPercent?: number }
>()
const providerIds = SEARCH_PROVIDER_CHOICES.map(({ value }) => value)
const providerIdSet = new Set<string>(providerIds)

// OMP's role chain stores effective candidates, losing Phi's preferred prefix
// and explicit exclusions. Keep their exact shape only while that chain matches.
const cfgPhiWebSearch = register({
  id: 'phi.webSearch',
  type: 'record',
  default: {} as Record<string, string[]>
})

function providerSelectors(provider: PhiWebSearchProvider): string[] {
  switch (provider) {
    case 'gemini':
      return [
        'google-gemini-cli/gemini-2.5-flash',
        'google-antigravity/gemini-2.5-flash',
        'google/gemini-2.5-flash'
      ]
    case 'anthropic':
      return ['anthropic/claude-haiku-4-5']
    case 'codex':
      return ['openai-codex/gpt-5.6-luna']
    case 'xai':
      return ['xai/grok-4.5']
    default:
      return isRegisteredSearchEngine(provider) ? [`web/${provider}`] : []
  }
}

function selectorProvider(selector: string): PhiWebSearchProvider | undefined {
  const [provider, modelWithThinking] = selector.split('/')
  const model = modelWithThinking?.split(':')[0]
  if (provider === 'web' && model && providerIdSet.has(model)) return model as PhiWebSearchProvider
  if (
    provider === 'google-gemini-cli' ||
    provider === 'google-antigravity' ||
    provider === 'google'
  )
    return 'gemini'
  if (provider === 'anthropic') return 'anthropic'
  if (provider === 'openai-codex') return 'codex'
  if (provider === 'xai' || provider === 'xai-oauth') return 'xai'
  return undefined
}

function webSelectors(settings: Settings): string[] {
  const role = settings.getModelRole('web')
  const fallbacks = cfgRetryFallbackChains.get(settings).web ?? rolePriorityDefaults('web')
  // Each comma list is one SDK attempt's availability alternatives, not a
  // retry sequence. Phi displays all configured providers before auth filtering.
  return resolveConfiguredModelPatterns([...(role ? [role] : []), ...fallbacks], settings)
}

function knownProviders(value: unknown): value is PhiWebSearchProvider[] {
  return (
    Array.isArray(value) && value.every((id) => typeof id === 'string' && providerIdSet.has(id))
  )
}

function readWebSearchProviders(settings: Settings): {
  order: PhiWebSearchProvider[]
  excluded: PhiWebSearchProvider[]
} {
  const selectors = webSelectors(settings)
  const saved = cfgPhiWebSearch.get(settings)
  if (
    knownProviders(saved.order) &&
    knownProviders(saved.excluded) &&
    Array.isArray(saved.selectors) &&
    saved.selectors.length === selectors.length &&
    saved.selectors.every((selector, index) => selector === selectors[index])
  ) {
    return { order: [...saved.order], excluded: [...saved.excluded] }
  }
  if (
    !settings.getModelRole('web') &&
    !Object.hasOwn(cfgRetryFallbackChains.get(settings), 'web')
  ) {
    return { order: [], excluded: [] }
  }
  // The SDK has already migrated legacy keys by this point. Reflect the
  // surviving configured candidates (including alias/comma alternatives); the
  // original prefix cannot be recovered without the retired source values.
  const order = [...new Set(selectors.flatMap((selector) => selectorProvider(selector) ?? []))]
  return { order, excluded: providerIds.filter((provider) => !order.includes(provider)) }
}

function globalFallbackChains(settings: Settings): Record<string, string[]> {
  const retry = settings.getGlobalSettings().retry
  if (!retry || typeof retry !== 'object' || Array.isArray(retry) || !('fallbackChains' in retry))
    return {}
  const chains = retry.fallbackChains
  return chains && typeof chains === 'object' && !Array.isArray(chains)
    ? (chains as Record<string, string[]>)
    : {}
}

function readRawCompactionSettings(settings: Settings): PhiCompactionSettings {
  return {
    enabled: cfgCompactionEnabled.get(settings),
    thresholdPercent: cfgCompactionThresholdPercent.get(settings),
    thresholdTokens: cfgCompactionThresholdTokens.get(settings),
    methodOrder: [...cfgCompactionMethodOrder.get(settings)]
  }
}

export function createPhiSettings(settings: Settings): PhiSettings {
  return {
    compaction: {
      read: () => {
        const values = readRawCompactionSettings(settings)
        return { ...values, methodOrder: resolveCompactionMethodOrder(values.methodOrder) }
      },
      override: (values) => {
        cfgCompactionEnabled.override(settings, values.enabled)
        cfgCompactionThresholdPercent.override(settings, values.thresholdPercent)
        cfgCompactionThresholdTokens.override(settings, values.thresholdTokens)
        cfgCompactionMethodOrder.override(settings, [...values.methodOrder])
      }
    },
    webSearch: {
      read: () => ({
        ...readWebSearchProviders(settings),
        endpoint: cfgSearxngEndpoint.get(settings),
        engines: cfgSearxngEngines.get(settings)
      }),
      write: (values) => {
        const excluded = new Set(values.excluded)
        const allowed = [...new Set([...values.order, ...providerIds])].filter(
          (id) => !excluded.has(id)
        )
        const selectors = allowed.flatMap(providerSelectors)
        if (!selectors.length) throw new Error('Select at least one web search provider')
        settings.setModelRole('web', selectors[0])
        cfgRetryFallbackChains.set(settings, {
          ...globalFallbackChains(settings),
          web: selectors.slice(1)
        })
        cfgPhiWebSearch.set(settings, {
          order: [...values.order],
          excluded: [...values.excluded],
          selectors
        })
        cfgSearxngEndpoint.set(settings, values.endpoint)
        cfgSearxngEngines.set(settings, values.engines)
      },
      readSearxngCredentials: () => ({
        endpoint: cfgSearxngEndpoint.get(settings),
        token: cfgSearxngToken.get(settings),
        basicUsername: cfgSearxngBasicUsername.get(settings),
        basicPassword: cfgSearxngBasicPassword.get(settings)
      })
    },
    mcp: {
      read: () => ({
        enableProjectConfig: cfgMcpEnableProjectConfig.get(settings) ?? true,
        notifications: cfgMcpNotifications.get(settings)
      })
    },
    extensions: {
      read: () => ({
        configured: [...cfgExtensions.get(settings)],
        sourceLevel: settings.extensionsSourceLevel()
      })
    },
    memory: { useLocalBackend: () => cfgMemoryBackend.override(settings, 'local') },
    flush: () => settings.flush()
  }
}

// Largest delay setTimeout accepts; anything above it fires immediately.
const APPROVAL_WAIT_HANDLER_TIMEOUT_MS = 2_147_483_647

/**
 * Phi's approval gate waits for the user inside a tool_call handler. OMP's
 * 30s handler budget would block the call as an extension timeout while the
 * approval card stays open, and the model then retries the same action.
 */
export function allowApprovalWaits(settings: Settings): void {
  cfgExtensionHandlersToolCallTimeoutMs.override(settings, APPROVAL_WAIT_HANDLER_TIMEOUT_MS)
}

/**
 * OMP can live-scan ~/.agents skills. Phi keeps that off; users copy selected
 * skills in through the Settings import flow instead.
 */
export function applyForeignHomeSkillsPolicy(settings: Settings): void {
  cfgSkillsEnableAgentsUser.override(settings, false)
}

/** Re-apply the foreign home skill gate and refresh every live session for `agentDir`. */
export async function refreshForeignHomeSkillsPolicy(agentDir: string): Promise<void> {
  await Promise.all(
    [...sessions.values()]
      .filter((entry) => entry.agentDir === agentDir && entry.resourceLoader)
      .map(async (entry) => {
        applyForeignHomeSkillsPolicy(entry.result.session.settings)
        await entry.resourceLoader!.reload()
        await entry.result.session.refreshSkills()
      })
  )
}

/** Phi owns all model-initiated delegation, so the main local session cannot spawn OMP tasks. */
export function disableNativeTaskTool(settings: Settings): void {
  disableOmpNativeTaskTool(settings)
}

/**
 * Phi tracks background bash commands via `asyncJobManager` and session ownership cleanup;
 * OMP's separate daemon broker (`launch.enabled`) bypasses both UI job listing and session abort.
 */
export function disableNativeServiceLaunch(settings: Settings): void {
  cfgLaunchEnabled.override(settings, false)
}

/**
 * Phi manages MCP and deferred capability discovery via CapabilityActivationController;
 * OMP's `tools.commands` and `mcp.evalNamespaces` divert MCP tools into bash/eval surfaces
 * instead of top-level `mcp__*` tool calling, and `mcp.shared` spawns stdio servers inside
 * OMP's shared daemon outside Phi's `OwnedStdioTransportScope` and managed environment leases.
 */
export function disableMcpSurfaceRedirection(settings: Settings): void {
  cfgToolsCommands.override(settings, false)
  cfgMcpEvalNamespaces.override(settings, false)
  cfgMcpShared.override(settings, false)
}

export function applyPhiSessionSettingDefaults(settings: Settings): void {
  disableSpeculativeCompactionDeferral(settings)
  allowApprovalWaits(settings)
  applyForeignHomeSkillsPolicy(settings)
  disableNativeTaskTool(settings)
  disableNativeServiceLaunch(settings)
  disableMcpSurfaceRedirection(settings)
  disableBundledSdkPersonality(settings)
}

/** Suppresses the SDK's terse-engineer personality preset; Phi injects its own role and persona. */
export function disableBundledSdkPersonality(settings: Settings): void {
  cfgPersonality.override(settings, 'none')
}

/**
 * Defaults main sessions to OMP's non-forcing `preferred` eager-todo prelude when no
 * explicit `todo.eager` policy is set, placing a concise first-turn reminder at high
 * recency attention without forcing `todo` on simple questions or overriding user config.
 */
export function applyMainTodoEagerDefault(settings: Settings): void {
  if (cfgTodoEager.get(settings) === 'default') {
    cfgTodoEager.override(settings, 'preferred')
  }
}

/**
 * OMP's async speculative compaction defers threshold compaction by a 12.5% grace band
 * (leaving 256K sessions uncompacted up to 95.6% at turn end, and retrying failed background
 * speculations every turn). Phi sessions compact deterministically at the configured threshold.
 */
export function disableSpeculativeCompactionDeferral(settings: Settings): void {
  cfgCompactionAsyncEnabled.override(settings, false)
}

export function readAutoCompactionBaseline(settings: Settings): PhiCompactionSettings {
  const raw = autoCompactionBaselines.get(settings) ?? readRawCompactionSettings(settings)
  return { ...raw, methodOrder: resolveCompactionMethodOrder(raw.methodOrder) }
}

/**
 * Cursor's bidirectional HTTP/2 agent stream (`cursor-agent`) stalls for the full
 * idle timeout after tool-result callbacks when `snapcompact` attaches multi-page
 * PNG archive frames to `selectedContext.selectedImages`. Keep `cursor-agent`
 * compaction on text-based methods instead.
 */
export function resolveCompactionMethodOrderForModel(
  methodOrder: readonly PhiCompactionMethod[],
  modelApi: string | undefined
): PhiCompactionMethod[] {
  if (modelApi !== CURSOR_AGENT_API) return [...methodOrder]
  const filtered = methodOrder.filter((method) => method !== 'snapcompact')
  if (filtered.length > 0 || methodOrder.length === 0) return filtered
  return [...CURSOR_TEXT_COMPACTION_FALLBACK]
}

export function applyAutoCompactionOverrides(
  settings: Settings,
  overrides: { enabled?: boolean; thresholdPercent?: number },
  modelApi?: string
): void {
  let baseline = autoCompactionBaselines.get(settings)
  if (!baseline) {
    baseline = readRawCompactionSettings(settings)
    autoCompactionBaselines.set(settings, baseline)
  }
  autoCompactionOverrideInputs.set(settings, { ...overrides })

  const rawMethodOrder =
    overrides.enabled === true && resolveCompactionMethodOrder(baseline.methodOrder).length === 0
      ? [...DEFAULT_COMPACTION_METHOD_ORDER]
      : [...baseline.methodOrder]
  const methodOrder = resolveCompactionMethodOrderForModel(rawMethodOrder, modelApi)
  createPhiSettings(settings).compaction.override({
    enabled: overrides.enabled ?? baseline.enabled,
    thresholdPercent: overrides.thresholdPercent ?? baseline.thresholdPercent,
    thresholdTokens: overrides.thresholdPercent === undefined ? baseline.thresholdTokens : -1,
    methodOrder
  })
}

export function syncAutoCompactionPolicyForModel(
  settings: Settings,
  modelApi: string | undefined
): void {
  applyAutoCompactionOverrides(settings, autoCompactionOverrideInputs.get(settings) ?? {}, modelApi)
}

/** Controlled RPC policy cannot silently discard desktop model-specific threshold rules. */
export function assertRpcCompactionPolicySupported(settings: Settings): void {
  if (
    cfgCompactionModelThresholdsEnabled.get(settings) &&
    Object.keys(cfgCompactionModelThresholds.get(settings)).length
  )
    throw new Error('RPC compaction does not yet support inherited per-model thresholds')
}

export function applyEvalPythonInterpreterOverride(
  settings: Settings,
  binding?: { readonly ref?: string; readonly variables: Readonly<Record<string, string>> },
  syncManagedShims?: () => { readonly resolutions: readonly ManagedEcosystemResolution[] }
): string | undefined {
  const interpreter = resolveBoundPythonInterpreter(binding, syncManagedShims)
  if (interpreter) cfgPythonInterpreter.override(settings, interpreter)
  return interpreter
}

export function readTodoEagerSetting(settings: Settings): string {
  return cfgTodoEager.get(settings)
}
