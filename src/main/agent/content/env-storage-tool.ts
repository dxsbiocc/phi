import type { PhiTool, PhiToolResult } from '../engine/types'
import {
  getEnvironmentStorageConfig,
  probeLocalEnvironmentStorage,
  saveEnvironmentStorageConfig
} from '../envs/storage-config'
import { saveRemoteEnvironmentSetting } from '../remote-runtime-root-settings'
import { getPhiAgentDir } from '../runtime-paths'

import { errorMessage } from '../../../shared/errorCodes'
import { isRecord } from '../../../shared/guards'

export const ENV_STORAGE_CONFIGURE_TOOL_NAME = 'env_storage_configure'

const failure = (text: string): PhiToolResult => ({
  content: [{ type: 'text', text }],
  isError: true
})

export interface EnvStorageToolOptions {
  agentDir?: string
}

export function buildEnvStorageConfigureTool(options: EnvStorageToolOptions = {}): PhiTool {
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
            'Optional remote SSH host profile ID. Omit to configure the local workstation.'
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
      const agentDir = options.agentDir ?? getPhiAgentDir()
      const hostProfileId =
        typeof input.hostProfileId === 'string' && input.hostProfileId.trim()
          ? input.hostProfileId.trim()
          : undefined

      try {
        if (action === 'probe') {
          const probe = probeLocalEnvironmentStorage(agentDir)
          const config = getEnvironmentStorageConfig(agentDir)
          const result = { config, probe }
          return { content: [{ type: 'text', text: JSON.stringify(result) }], details: result }
        }

        const sharedEnvRoots =
          input.sharedEnvRoots !== undefined
            ? Array.isArray(input.sharedEnvRoots) &&
              input.sharedEnvRoots.every((item) => typeof item === 'string')
              ? (input.sharedEnvRoots as string[])
              : null
            : undefined
        if (sharedEnvRoots === null) {
          return failure('sharedEnvRoots must be an array of strings')
        }

        if (hostProfileId) {
          const runtimeRoot =
            typeof input.runtimeRoot === 'string' ? input.runtimeRoot : undefined
          const saved = saveRemoteEnvironmentSetting(
            hostProfileId,
            {
              ...(runtimeRoot !== undefined ? { runtimeRoot } : {}),
              ...(sharedEnvRoots !== undefined ? { sharedEnvRoots } : {})
            },
            agentDir
          )
          return { content: [{ type: 'text', text: JSON.stringify(saved) }], details: saved }
        }

        const runtimeRoot =
          input.runtimeRoot === null || typeof input.runtimeRoot === 'string'
            ? input.runtimeRoot
            : input.runtimeRoot === undefined
              ? undefined
              : Symbol('invalid')
        if (typeof runtimeRoot === 'symbol') {
          return failure('runtimeRoot must be a string, null, or omitted')
        }

        const saved = saveEnvironmentStorageConfig(
          {
            ...(runtimeRoot !== undefined ? { runtimeRoot } : {}),
            ...(sharedEnvRoots !== undefined ? { sharedEnvRoots } : {})
          },
          agentDir
        )
        return { content: [{ type: 'text', text: JSON.stringify(saved) }], details: saved }
      } catch (error) {
        return failure(errorMessage(error))
      }
    }
  }
}
