import { isRecord } from '../../../../shared/guards'
import { buildProjectLearnTool } from '../../memory/learn-tool'
import type { PhiTool } from '../types'
import { requestHost } from './ipc'

export function buildDesktopProjectLearnTool(sessionId: string, cwd: string): PhiTool {
  return buildProjectLearnTool(
    async (input, signal) => {
      signal?.throwIfAborted()
      const result = await requestHost(
        'memory.learn',
        { runtimeSessionId: sessionId, cwd, input },
        { originSessionId: sessionId }
      )
      signal?.throwIfAborted()
      if (!isRecord(result) || typeof result.stored !== 'number') {
        throw new Error('Project memory host returned an invalid result')
      }
      return { stored: result.stored }
    },
    async (empiricalInput, signal) => {
      signal?.throwIfAborted()
      const result = await requestHost(
        'memory.learn',
        {
          runtimeSessionId: sessionId,
          cwd,
          input: { category: 'empirical', ...empiricalInput }
        },
        { originSessionId: sessionId }
      )
      signal?.throwIfAborted()
      if (!isRecord(result) || typeof result.stored !== 'number') {
        throw new Error('Project memory host returned an invalid result')
      }
      return { stored: result.stored }
    }
  )
}
