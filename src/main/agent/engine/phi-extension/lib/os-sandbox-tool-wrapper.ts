import { resolve } from 'node:path'
import { isRecord } from './common'
import {
  appendSandboxDenialHint,
  type OsSandboxRuntime,
  type OsSandboxWrapOptions
} from './os-sandbox'

export type OwnershipToolName = 'bash' | 'powershell' | 'eval'

export type ExecutionAwareTool = {
  name?: string
  execute: (
    toolCallId: string,
    args: unknown,
    signal?: AbortSignal,
    onUpdate?: unknown,
    context?: unknown
  ) => unknown
}

export interface ProcessOwnershipToolSession {
  getToolByName: (name: string) => unknown
}

export interface OsSandboxToolWrapperOptions {
  readonly osSandbox?: OsSandboxRuntime
  readonly isOsSandboxEnabled?: () => boolean
  readonly consumeSandboxOverride?: (toolCallId: string) => OsSandboxWrapOptions | undefined
}

export function resolveExecutionTarget(tool: unknown): ExecutionAwareTool | undefined {
  let current: unknown = tool
  for (let depth = 0; depth < 4; depth += 1) {
    if (!isRecord(current)) return undefined
    const inner = (current as { tool?: unknown }).tool
    if (isRecord(inner) && typeof inner.execute === 'function') {
      current = inner
      continue
    }
    break
  }
  return isRecord(current) && typeof current.execute === 'function'
    ? (current as unknown as ExecutionAwareTool)
    : undefined
}

function extractSandboxShellCommand(
  toolName: OwnershipToolName,
  executionArgs: unknown,
  options?: OsSandboxToolWrapperOptions
): string | undefined {
  if (toolName !== 'bash' && toolName !== 'powershell') return undefined
  if (!options?.osSandbox?.available || options.isOsSandboxEnabled?.() === false) return undefined
  if (!isRecord(executionArgs) || typeof executionArgs.command !== 'string') return undefined
  return executionArgs.command.length > 0 ? executionArgs.command : undefined
}

export function applyOsSandboxToShellExecution(
  toolName: OwnershipToolName,
  toolCallId: string,
  executionArgs: unknown,
  options?: OsSandboxToolWrapperOptions
): { args: unknown; sandboxApplied: boolean } {
  const command = extractSandboxShellCommand(toolName, executionArgs, options)
  const osSandbox = options?.osSandbox
  if (!command || !osSandbox || !isRecord(executionArgs)) {
    return { args: executionArgs, sandboxApplied: false }
  }
  const baseWrapOptions = options?.consumeSandboxOverride?.(toolCallId)
  const rawCwd =
    typeof executionArgs.cwd === 'string' && executionArgs.cwd.trim().length > 0
      ? executionArgs.cwd.trim()
      : undefined
  const resolvedCwd = rawCwd ? resolve(osSandbox.policy.cwd, rawCwd) : undefined
  const wrapOptions = resolvedCwd ? { ...baseWrapOptions, cwd: resolvedCwd } : baseWrapOptions
  const wrapped =
    toolName === 'powershell'
      ? osSandbox.wrapPowershellCommand?.(command, wrapOptions)
      : osSandbox.wrapBashCommand(command, wrapOptions)
  if (!wrapped) return { args: executionArgs, sandboxApplied: false }
  return { args: { ...executionArgs, command: wrapped.command }, sandboxApplied: true }
}

export function attachSandboxDenialDiagnostics(result: unknown): unknown {
  if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
    return (result as PromiseLike<unknown>).then((resolved) => appendSandboxDenialHint(resolved))
  }
  return appendSandboxDenialHint(result)
}

const installedOsSandboxTools = new WeakMap<
  ExecutionAwareTool,
  { options: OsSandboxToolWrapperOptions }
>()

/**
 * Idempotently wraps registered `bash` and `powershell` tools at the execution
 * boundary with OS-level sandboxing only (without injecting process-ownership
 * shell headers). Used by the remote SSH RPC extension where `tool_call` hooks
 * must keep arguments untouched for signed execution/approval verification.
 */
export function installOsSandboxToolWrapper(
  session: ProcessOwnershipToolSession,
  options: OsSandboxToolWrapperOptions
): OwnershipToolName[] {
  if (!options.osSandbox?.available) return []
  const wrappedNames: OwnershipToolName[] = []
  for (const toolName of ['bash', 'powershell'] as const) {
    const registered = session.getToolByName(toolName)
    const target = resolveExecutionTarget(registered)
    if (!target) continue
    wrappedNames.push(toolName)
    const existing = installedOsSandboxTools.get(target)
    if (existing) {
      existing.options = options
      continue
    }
    const state = { options }
    const originalExecute = target.execute.bind(target)
    target.execute = (toolCallId, args, signal, onUpdate, context) => {
      const sandboxed = applyOsSandboxToShellExecution(toolName, toolCallId, args, state.options)
      const result = originalExecute(toolCallId, sandboxed.args, signal, onUpdate, context)
      return sandboxed.sandboxApplied ? attachSandboxDenialDiagnostics(result) : result
    }
    installedOsSandboxTools.set(target, state)
  }
  return wrappedNames
}
