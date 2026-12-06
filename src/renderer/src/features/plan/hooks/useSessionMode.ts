import { useCallback, useLayoutEffect, useRef, useState } from 'react'

import type { ManualCompactionTarget } from '../../../../../shared/contextUsageTypes'
import type {
  SessionMode,
  SessionPermissionMode,
  WorkMode
} from '../../../../../shared/sessionMode'
import type { CurrentSession } from '../../../types'

export type SessionModeApi = {
  updateCurrentSessionMode: (
    mode: SessionMode,
    target: ManualCompactionTarget
  ) => Promise<CurrentSession>
}

export type PermissionModeApi = {
  updateCurrentSessionPermissionMode: (
    permissionMode: SessionPermissionMode,
    target: ManualCompactionTarget
  ) => Promise<CurrentSession>
}

export type WorkModeApi = {
  updateCurrentSessionWorkMode: (
    workMode: WorkMode,
    target: ManualCompactionTarget
  ) => Promise<CurrentSession>
}

export function requestSessionModeUpdate(
  api: SessionModeApi,
  mode: SessionMode,
  target: ManualCompactionTarget
): Promise<CurrentSession> {
  return api.updateCurrentSessionMode(mode, target)
}

export function requestPermissionModeUpdate(
  api: PermissionModeApi,
  permissionMode: SessionPermissionMode,
  target: ManualCompactionTarget
): Promise<CurrentSession> {
  return api.updateCurrentSessionPermissionMode(permissionMode, target)
}

export function requestWorkModeUpdate(
  api: WorkModeApi,
  workMode: WorkMode,
  target: ManualCompactionTarget
): Promise<CurrentSession> {
  return api.updateCurrentSessionWorkMode(workMode, target)
}

async function applyModeUpdate<TMode>({
  request,
  mode,
  target,
  isCurrentTarget,
  onUpdated,
  onError
}: {
  request: (mode: TMode, target: ManualCompactionTarget) => Promise<CurrentSession>
  mode: TMode
  target: ManualCompactionTarget
  isCurrentTarget: () => boolean
  onUpdated: (current: CurrentSession) => void
  onError: (error: unknown) => void
}): Promise<void> {
  try {
    const current = await request(mode, target)
    if (isCurrentTarget()) onUpdated(current)
  } catch (error) {
    if (isCurrentTarget()) onError(error)
  }
}

export async function applySessionModeUpdate({
  api,
  mode,
  target,
  isCurrentTarget,
  onUpdated,
  onError
}: {
  api: SessionModeApi
  mode: SessionMode
  target: ManualCompactionTarget
  isCurrentTarget: () => boolean
  onUpdated: (current: CurrentSession) => void
  onError: (error: unknown) => void
}): Promise<void> {
  return applyModeUpdate({
    request: (nextMode, nextTarget) => requestSessionModeUpdate(api, nextMode, nextTarget),
    mode,
    target,
    isCurrentTarget,
    onUpdated,
    onError
  })
}

export async function applyPermissionModeUpdate({
  api,
  mode,
  target,
  isCurrentTarget,
  onUpdated,
  onError
}: {
  api: PermissionModeApi
  mode: SessionPermissionMode
  target: ManualCompactionTarget
  isCurrentTarget: () => boolean
  onUpdated: (current: CurrentSession) => void
  onError: (error: unknown) => void
}): Promise<void> {
  return applyModeUpdate({
    request: (nextMode, nextTarget) => requestPermissionModeUpdate(api, nextMode, nextTarget),
    mode,
    target,
    isCurrentTarget,
    onUpdated,
    onError
  })
}

export async function applyWorkModeUpdate({
  api,
  mode,
  target,
  isCurrentTarget,
  onUpdated,
  onError
}: {
  api: WorkModeApi
  mode: WorkMode
  target: ManualCompactionTarget
  isCurrentTarget: () => boolean
  onUpdated: (current: CurrentSession) => void
  onError: (error: unknown) => void
}): Promise<void> {
  return applyModeUpdate({
    request: (nextMode, nextTarget) => requestWorkModeUpdate(api, nextMode, nextTarget),
    mode,
    target,
    isCurrentTarget,
    onUpdated,
    onError
  })
}

function sameTarget(left: ManualCompactionTarget, right: ManualCompactionTarget): boolean {
  return (
    left.sessionPath === right.sessionPath &&
    left.phiSessionId === right.phiSessionId &&
    left.sessionGeneration === right.sessionGeneration
  )
}

function useModeUpdater<TMode>({
  request,
  mode,
  target,
  disabled = false,
  onUpdated,
  onError
}: {
  request: (mode: TMode, target: ManualCompactionTarget) => Promise<CurrentSession>
  mode: TMode
  target: ManualCompactionTarget
  disabled?: boolean
  onUpdated: (current: CurrentSession) => void
  onError: (error: unknown) => void
}): {
  mode: TMode
  updating: boolean
  selectMode: (mode: TMode) => Promise<void>
} {
  const [updating, setUpdating] = useState(false)
  const updatingRef = useRef(false)
  const targetRef = useRef(target)
  useLayoutEffect(() => {
    targetRef.current = target
  }, [target])
  const selectMode = useCallback(
    async (nextMode: TMode): Promise<void> => {
      if (disabled || updatingRef.current || nextMode === mode) return
      updatingRef.current = true
      setUpdating(true)
      try {
        await applyModeUpdate({
          request,
          mode: nextMode,
          target,
          isCurrentTarget: () => sameTarget(target, targetRef.current),
          onUpdated,
          onError
        })
      } finally {
        updatingRef.current = false
        setUpdating(false)
      }
    },
    [disabled, mode, onError, onUpdated, request, target]
  )
  return { mode, updating, selectMode }
}

export function useSessionMode({
  api,
  mode,
  target,
  disabled = false,
  onUpdated,
  onError
}: {
  api: SessionModeApi
  mode: SessionMode
  target: ManualCompactionTarget
  disabled?: boolean
  onUpdated: (current: CurrentSession) => void
  onError: (error: unknown) => void
}): {
  mode: SessionMode
  updating: boolean
  selectMode: (mode: SessionMode) => Promise<void>
} {
  const request = useCallback(
    (nextMode: SessionMode, nextTarget: ManualCompactionTarget) =>
      requestSessionModeUpdate(api, nextMode, nextTarget),
    [api]
  )
  return useModeUpdater({ request, mode, target, disabled, onUpdated, onError })
}

export function usePermissionMode({
  api,
  mode,
  target,
  disabled = false,
  onUpdated,
  onError
}: {
  api: PermissionModeApi
  mode: SessionPermissionMode
  target: ManualCompactionTarget
  disabled?: boolean
  onUpdated: (current: CurrentSession) => void
  onError: (error: unknown) => void
}): {
  mode: SessionPermissionMode
  updating: boolean
  selectMode: (mode: SessionPermissionMode) => Promise<void>
} {
  const request = useCallback(
    (nextMode: SessionPermissionMode, nextTarget: ManualCompactionTarget) =>
      requestPermissionModeUpdate(api, nextMode, nextTarget),
    [api]
  )
  return useModeUpdater({ request, mode, target, disabled, onUpdated, onError })
}

export function useWorkMode({
  api,
  mode,
  target,
  disabled = false,
  onUpdated,
  onError
}: {
  api: WorkModeApi
  mode: WorkMode
  target: ManualCompactionTarget
  disabled?: boolean
  onUpdated: (current: CurrentSession) => void
  onError: (error: unknown) => void
}): {
  mode: WorkMode
  updating: boolean
  selectMode: (mode: WorkMode) => Promise<void>
} {
  const request = useCallback(
    (nextMode: WorkMode, nextTarget: ManualCompactionTarget) =>
      requestWorkModeUpdate(api, nextMode, nextTarget),
    [api]
  )
  return useModeUpdater({ request, mode, target, disabled, onUpdated, onError })
}
