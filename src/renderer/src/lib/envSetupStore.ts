import { useSyncExternalStore } from 'react'

import type {
  EnvSetupRuntimeKind,
  EnvSetupStage,
  EnvSetupState
} from '../../../shared/envSetupTypes'

export type { EnvSetupRuntimeKind, EnvSetupStage, EnvSetupState }

const IDLE_STATE: EnvSetupState = {
  stage: 'idle',
  envName: '',
  runtime: 'python',
  percent: 0,
  message: ''
}

let currentState: EnvSetupState = IDLE_STATE
const stateListeners = new Set<() => void>()
const completionListeners = new Set<(state: EnvSetupState) => void>()

export function getEnvSetupState(): EnvSetupState {
  return currentState
}

export function publishEnvSetupState(next: EnvSetupState): void {
  const prevStage = currentState.stage
  currentState = next
  for (const listener of stateListeners) listener()
  if (prevStage === 'preparing' && (next.stage === 'done' || next.stage === 'error')) {
    for (const listener of completionListeners) listener(next)
  }
}

export function resetEnvSetupState(): void {
  publishEnvSetupState(IDLE_STATE)
}

export function subscribeEnvSetupState(listener: () => void): () => void {
  stateListeners.add(listener)
  return () => {
    stateListeners.delete(listener)
  }
}

export function subscribeEnvSetupCompletion(listener: (state: EnvSetupState) => void): () => void {
  completionListeners.add(listener)
  return () => {
    completionListeners.delete(listener)
  }
}

export function isEnvSetupActive(state: EnvSetupState): boolean {
  return state.stage === 'preparing'
}

const RAW_TECHNICAL_ENV_ERROR_PATTERN =
  /\n|dyld\[|Library not loaded|exited with \d+|\/(?:Users|Library|Applications|opt|usr|var|tmp|home)\/|[A-Za-z]:\\|Rscript|traceback/iu

export function isRawTechnicalEnvError(message: string): boolean {
  return RAW_TECHNICAL_ENV_ERROR_PATTERN.test(message)
}

function runtimeDisplayName(runtime: EnvSetupState['runtime']): string {
  return runtime === 'r' ? 'R' : 'Python'
}

export function formatEnvSetupPillLabel(state: EnvSetupState, isZh: boolean): string {
  const rt = runtimeDisplayName(state.runtime)
  if (state.stage === 'preparing') {
    const pct = Math.max(0, Math.min(100, Math.round(state.percent)))
    return isZh ? `准备 ${rt} 环境 ${pct}%` : `Preparing ${rt} ${pct}%`
  }
  if (state.stage === 'done') {
    return isZh ? `${rt} 环境就绪` : `${rt} ready`
  }
  if (state.stage === 'error') {
    return isZh ? `${rt} 环境失败` : `${rt} failed`
  }
  return ''
}

export function summarizeEnvSetupError(
  rawMessage: string,
  runtime: EnvSetupState['runtime'],
  isZh: boolean
): string {
  const rt = runtimeDisplayName(runtime)
  const trimmed = rawMessage.trim()
  if (/dyld\[|Library not loaded|libR\.dylib|image not found/iu.test(trimmed)) {
    return isZh ? `${rt} 运行时动态库加载失败` : `Failed to load ${rt} runtime library`
  }
  if (/No compatible portable or system R runtime/iu.test(trimmed)) {
    return isZh ? '未找到兼容的 R 运行时' : 'No compatible R runtime found'
  }
  if (/failed to download|ETIMEDOUT|ENOTFOUND|ECONNRESET|HTTP [45]\d\d/iu.test(trimmed)) {
    return isZh ? `${rt} 环境依赖下载失败` : `Failed to download ${rt} environment packages`
  }
  if (trimmed && trimmed.length <= 100 && !isRawTechnicalEnvError(trimmed)) {
    return trimmed
  }
  return isZh ? `${rt} 环境准备失败` : `${rt} environment setup failed`
}

export function formatEnvSetupTooltip(state: EnvSetupState, isZh: boolean): string {
  if (state.stage === 'error') {
    const summary = summarizeEnvSetupError(state.message, state.runtime, isZh)
    return isZh
      ? `${summary}，点击在消息中查看详情`
      : `${summary}. Click to view details in Messages`
  }
  const singleLine = state.message.split(/\r?\n/, 1)[0]?.trim() ?? ''
  if (singleLine && singleLine.length <= 120) return singleLine
  return formatEnvSetupPillLabel(state, isZh)
}

export function useEnvSetupState(): EnvSetupState {
  return useSyncExternalStore(subscribeEnvSetupState, getEnvSetupState, getEnvSetupState)
}
