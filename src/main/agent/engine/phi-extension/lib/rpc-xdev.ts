import { classifyXdevCall, isPlanDraftWriteAllowed } from '../../../../../shared/tool-policy'
import { isRecord } from './common'

export {
  classifyXdevCall,
  isXdevDevicePath,
  type XdevCallClassification as RpcXdevCall
} from '../../../../../shared/tool-policy'

export function refusedXdevBoundaryDecision(
  toolName: string,
  input: unknown
):
  | {
      allowed: false
      reason: string
      approvable: false
      outsidePath: string
    }
  | undefined {
  if (classifyXdevCall(toolName, input)?.kind !== 'refused') return undefined
  if (isPlanDraftWriteAllowed(toolName, input)) return undefined
  const outsidePath =
    isRecord(input) && typeof input.path === 'string'
      ? input.path
      : isRecord(input) && typeof input.file_path === 'string'
        ? input.file_path
        : 'xd://'
  return {
    allowed: false,
    reason: `Phi refuses non-canonical xd:// device call on ${outsidePath}.`,
    approvable: false,
    outsidePath
  }
}
