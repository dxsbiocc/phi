import type { PhiTool, PhiToolResult } from '../engine/types'
import {
  getEnvironmentStorageConfig,
  probeLocalEnvironmentStorage,
  saveEnvironmentStorageConfig
} from '../envs/storage-config'
import { saveRemoteEnvironmentSetting } from '../remote-runtime-root-settings'
import { readHostRemoteEnvironmentPaths } from '../remote-environment-store'
import { readHostRuntimeRoot, readHostSharedEnvRoots } from '../remote-runtime-root-store'
import { getPhiAgentDir } from '../runtime-paths'
import type { SkillHostRequest } from './skill-tools'

import { errorMessage } from '../../../shared/errorCodes'
import { isRecord } from '../../../shared/guards'

export const ENV_STORAGE_CONFIGURE_TOOL_NAME = 'env_storage_configure'

const failure = (text: string): PhiToolResult => ({
  content: [{ type: 'text', text }],
  isError: true
})

export interface EnvStorageToolOptions {
  agentDir?: string
  runtimeSessionId?: string
}

export interface HandleEnvironmentStorageConfigureDeps {
  agentDir?: string
  /** Inferred SSH host profile ID when invoked from a remote SSH project session. */
  remoteHostProfileId?: string
}

/** Host RPC handler for `environments.storageConfigure`. Always runs on the desktop host. */
export function handleEnvironmentStorageConfigureRequest(
  params: unknown,
  deps: HandleEnvironmentStorageConfigureDeps = {}
): Record<string, unknown> {
  const input = isRecord(params) ? params : {}
  const action = input.action
  if (action !== 'probe' && action !== 'save') {
    throw new Error('action must be "probe" or "save"')
  }
  const agentDir = deps.agentDir ?? getPhiAgentDir()
  const explicitHostProfileId =
    typeof input.hostProfileId === 'string' && input.hostProfileId.trim()
      ? input.hostProfileId.trim()
      : undefined
  if (
    deps.remoteHostProfileId &&
    explicitHostProfileId &&
    explicitHostProfileId !== deps.remoteHostProfileId
  ) {
    throw new Error(
      `Remote session cannot access or modify a different SSH host profile (${explicitHostProfileId}).`
    )
  }
  const hostProfileId = deps.remoteHostProfileId ?? explicitHostProfileId

  if (action === 'probe') {
    if (hostProfileId) {
      const runtimeRoot = readHostRuntimeRoot(hostProfileId, agentDir)
      const sharedEnvRoots = readHostSharedEnvRoots(hostProfileId, agentDir)
      return {
        scope: 'remote',
        hostProfileId,
        config: {
          ...(runtimeRoot ? { runtimeRoot } : {}),
          sharedEnvRoots
        }
      }
    }
    const probe = probeLocalEnvironmentStorage(agentDir)
    const config = getEnvironmentStorageConfig(agentDir)
    return { config, probe }
  }

  const sharedEnvRoots =
    input.sharedEnvRoots !== undefined
      ? Array.isArray(input.sharedEnvRoots) &&
        input.sharedEnvRoots.every((item) => typeof item === 'string')
        ? (input.sharedEnvRoots as string[])
        : null
      : undefined
  if (sharedEnvRoots === null) {
    throw new Error('sharedEnvRoots must be an array of strings')
  }

  const runtimeRoot =
    input.runtimeRoot === null || typeof input.runtimeRoot === 'string'
      ? input.runtimeRoot
      : input.runtimeRoot === undefined
        ? undefined
        : Symbol('invalid')
  if (typeof runtimeRoot === 'symbol') {
    throw new Error('runtimeRoot must be a string, null, or omitted')
  }

  if (hostProfileId) {
    // Preserve existing runtimeRoot when omitted (only `null` resets to default) and always
    // preserve existing toolPaths (micromamba/jupyter/nextflow) so partial updates never wipe them.
    const existingRoot = readHostRuntimeRoot(hostProfileId, agentDir)
    const existingToolPaths = readHostRemoteEnvironmentPaths(hostProfileId, agentDir)
    const nextRuntimeRoot = runtimeRoot === null ? undefined : (runtimeRoot ?? existingRoot)
    return saveRemoteEnvironmentSetting(
      hostProfileId,
      {
        ...(nextRuntimeRoot !== undefined ? { runtimeRoot: nextRuntimeRoot } : {}),
        ...(sharedEnvRoots !== undefined ? { sharedEnvRoots } : {}),
        ...(Object.keys(existingToolPaths).length > 0 ? { toolPaths: existingToolPaths } : {})
      },
      agentDir
    ) as unknown as Record<string, unknown>
  }

  return saveEnvironmentStorageConfig(
    {
      ...(runtimeRoot !== undefined ? { runtimeRoot } : {}),
      ...(sharedEnvRoots !== undefined ? { sharedEnvRoots } : {})
    },
    agentDir
  ) as unknown as Record<string, unknown>
}

export function buildEnvStorageConfigureTool(
  requestHostOrOptions?: SkillHostRequest | EnvStorageToolOptions,
  maybeOptions: EnvStorageToolOptions = {}
): PhiTool {
  const requestHost = typeof requestHostOrOptions === 'function' ? requestHostOrOptions : undefined
  const options =
    typeof requestHostOrOptions === 'function' ? maybeOptions : (requestHostOrOptions ?? {})
  return {
    name: ENV_STORAGE_CONFIGURE_TOOL_NAME,
    label: 'Configure Environment Storage',
    description:
      'Inspect or save user-confirmed Phi environment installation root (runtimeRoot) and shared read-only environment search roots (sharedEnvRoots) on the local host or a remote SSH host profile, enabling cross-project and multi-user environment reuse without rebuilding. For write actions, ONLY call AFTER confirming the paths with the user via ask_user_question.',
    site: 'host',
    loadMode: 'essential',
    approval: 'write',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: ['probe', 'save'],
          description:
            '"probe" detects current runtimeRoot, sharedEnvRoots, and existing conda/mamba/Phi environments; "save" persists user-confirmed runtimeRoot and/or sharedEnvRoots.'
        },
        hostProfileId: {
          type: 'string',
          description:
            'Optional remote SSH host profile ID. Omit to configure the local workstation (or the active remote SSH host in a remote session).'
        },
        runtimeRoot: {
          type: ['string', 'null'],
          description:
            'Absolute path (or ~/...) for the primary writable runtime root; pass null to reset to default.'
        },
        sharedEnvRoots: {
          type: 'array',
          items: { type: 'string' },
          description:
            'List of shared read-only environment root directories searched before building new environments.'
        }
      }
    },
    async execute(_toolCallId, params, _onUpdate, _ctx, signal) {
      if (signal?.aborted) return failure('aborted')
      const input = isRecord(params) ? params : {}
      const action = input.action
      if (action !== 'probe' && action !== 'save') {
        return failure('action must be "probe" or "save"')
      }

      try {
        if (requestHost) {
          const payload: Record<string, unknown> = {
            ...(options.runtimeSessionId ? { runtimeSessionId: options.runtimeSessionId } : {}),
            action,
            ...(typeof input.hostProfileId === 'string' && input.hostProfileId.trim()
              ? { hostProfileId: input.hostProfileId.trim() }
              : {}),
            ...(input.runtimeRoot !== undefined ? { runtimeRoot: input.runtimeRoot } : {}),
            ...(input.sharedEnvRoots !== undefined ? { sharedEnvRoots: input.sharedEnvRoots } : {})
          }
          const result = await requestHost('environments.storageConfigure', payload)
          if (!isRecord(result)) {
            return failure('environments.storageConfigure returned an unexpected result')
          }
          return { content: [{ type: 'text', text: JSON.stringify(result) }], details: result }
        }

        const result = handleEnvironmentStorageConfigureRequest(input, {
          ...(options.agentDir ? { agentDir: options.agentDir } : {})
        })
        return { content: [{ type: 'text', text: JSON.stringify(result) }], details: result }
      } catch (error) {
        return failure(errorMessage(error))
      }
    }
  }
}
