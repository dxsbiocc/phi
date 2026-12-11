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

export function useEnvSetupState(): EnvSetupState {
  return useSyncExternalStore(subscribeEnvSetupState, getEnvSetupState, getEnvSetupState)
}
