import { useCallback, useEffect, useLayoutEffect, useReducer, useRef } from 'react'
import type { WorkspaceSidebarMode } from '../workspaceSidebar'
import {
  activeWorkspaceSidebarPreviewTarget,
  displayedWorkspaceSidebarPreview,
  INITIAL_WORKSPACE_SIDEBAR_PREVIEW_STATE,
  isWorkspaceSidebarPreviewOpen,
  isWorkspaceSidebarPreviewTargetValid,
  reduceWorkspaceSidebarPreview,
  WORKSPACE_SIDEBAR_PREVIEW_CLOSE_DELAY_MS,
  WORKSPACE_SIDEBAR_PREVIEW_OPEN_DELAY_MS,
  type WorkspaceSidebarPreviewEvent,
  type WorkspaceSidebarPreviewPolicy,
  type WorkspaceSidebarPreviewState,
  type WorkspaceSidebarPreviewTarget,
  type WorkspaceSidebarPreviewTrigger
} from '../workspaceSidebarPreviewMachine'
import {
  hasVisibleWorkspaceSidebarDialog,
  isPointerWithinWorkspaceSidebarPreview,
  isWorkspaceSidebarPreviewDialogActive
} from '../workspaceSidebarPreviewPointer'

export interface UseWorkspaceSidebarPreviewOptions {
  isBlocked: boolean
  isSidebarOpen: boolean
  workspaceSidebarMode: WorkspaceSidebarMode
  shouldUsePreview: (mode: WorkspaceSidebarMode) => boolean
}

export interface WorkspaceSidebarPreviewController {
  state: WorkspaceSidebarPreviewState
  isOpen: boolean
  activeTarget: WorkspaceSidebarPreviewTarget | null
  displayedTarget: WorkspaceSidebarPreviewTarget | null
  mode: WorkspaceSidebarMode
  interactionLocked: boolean
  dialogActive: boolean
  dialogHidden: boolean
  pointerEnterButton: (mode: WorkspaceSidebarMode, anchorEl: HTMLElement) => void
  pointerLeaveButton: (mode?: WorkspaceSidebarMode) => void
  openImmediate: (
    mode: WorkspaceSidebarMode,
    anchorEl: HTMLElement,
    trigger?: WorkspaceSidebarPreviewTrigger
  ) => void
  pointerEnterSurface: () => void
  requestSoftClose: (pointerInsideOverride?: boolean) => void
  cancelSoftClose: () => void
  setInteractionLocked: (active: boolean) => void
  setDialogActive: (active: boolean) => void
  hardDismiss: (expectedTarget?: WorkspaceSidebarPreviewTarget | null) => void
  notifyExitComplete: () => void
}

interface WorkspaceSidebarPreviewAction {
  event: WorkspaceSidebarPreviewEvent
  policy: WorkspaceSidebarPreviewPolicy
}

function reduceWorkspaceSidebarPreviewAction(
  current: WorkspaceSidebarPreviewState,
  action: WorkspaceSidebarPreviewAction
): WorkspaceSidebarPreviewState {
  return reduceWorkspaceSidebarPreview(current, action.event, action.policy)
}

export function useWorkspaceSidebarPreview({
  isBlocked,
  isSidebarOpen,
  workspaceSidebarMode,
  shouldUsePreview
}: UseWorkspaceSidebarPreviewOptions): WorkspaceSidebarPreviewController {
  const policyRef = useRef<WorkspaceSidebarPreviewPolicy>({
    canPreview: (mode) => shouldUsePreview(mode) && !hasVisibleWorkspaceSidebarDialog()
  })
  useLayoutEffect(() => {
    policyRef.current = {
      canPreview: (mode) => shouldUsePreview(mode) && !hasVisibleWorkspaceSidebarDialog()
    }
  }, [shouldUsePreview])

  const [state, dispatchRaw] = useReducer(
    reduceWorkspaceSidebarPreviewAction,
    INITIAL_WORKSPACE_SIDEBAR_PREVIEW_STATE
  )

  const dispatch = useCallback((event: WorkspaceSidebarPreviewEvent): void => {
    dispatchRaw({ event, policy: policyRef.current })
  }, [])

  // Single shared timer owned by the FSM: arming (700ms) or soft-close grace (350ms).
  const isClosingPending = state.status === 'open' && state.closingPending
  useEffect(() => {
    if (state.status === 'arming') {
      const timer = window.setTimeout(() => {
        dispatch({ type: 'ARM_TIMEOUT' })
      }, WORKSPACE_SIDEBAR_PREVIEW_OPEN_DELAY_MS)
      return () => window.clearTimeout(timer)
    }
    if (isClosingPending) {
      const timer = window.setTimeout(() => {
        dispatch({
          type: 'CLOSE_TIMEOUT',
          pointerInsidePreview:
            isWorkspaceSidebarPreviewDialogActive() || isPointerWithinWorkspaceSidebarPreview()
        })
      }, WORKSPACE_SIDEBAR_PREVIEW_CLOSE_DELAY_MS)
      return () => window.clearTimeout(timer)
    }
    return undefined
  }, [dispatch, state.status, isClosingPending])

  // Invalidate any preview whose preconditions no longer hold (blocked or target expanded).
  const targetValid =
    !isBlocked &&
    isWorkspaceSidebarPreviewTargetValid(state, {
      canPreview: shouldUsePreview
    })
  useEffect(() => {
    if (!targetValid) {
      dispatch({ type: 'HARD_DISMISS' })
    }
  }, [dispatch, targetValid])

  // Any committed sidebar open/mode transition hard-dismisses arming/open previews.
  // Batched navigate + restore inside onPreviewNavigate keeps the committed values unchanged.
  const prevSidebarRef = useRef({ isSidebarOpen, workspaceSidebarMode })
  useEffect(() => {
    const prev = prevSidebarRef.current
    if (
      prev.isSidebarOpen !== isSidebarOpen ||
      prev.workspaceSidebarMode !== workspaceSidebarMode
    ) {
      prevSidebarRef.current = { isSidebarOpen, workspaceSidebarMode }
      dispatch({ type: 'HARD_DISMISS' })
    }
  }, [dispatch, isSidebarOpen, workspaceSidebarMode])

  // Cancel any arming dwell timer if the window loses focus before it fires.
  useEffect(() => {
    if (state.status !== 'arming') return undefined
    const onBlur = (): void => {
      dispatch({ type: 'HARD_DISMISS' })
    }
    window.addEventListener('blur', onBlur)
    return () => window.removeEventListener('blur', onBlur)
  }, [dispatch, state.status])

  const pointerEnterButton = useCallback(
    (mode: WorkspaceSidebarMode, anchorEl: HTMLElement): void => {
      dispatch({ type: 'POINTER_ENTER_BUTTON', mode, anchorEl })
    },
    [dispatch]
  )

  const pointerLeaveButton = useCallback(
    (mode?: WorkspaceSidebarMode): void => {
      dispatch({
        type: 'POINTER_LEAVE_BUTTON',
        mode,
        pointerInsidePreview: isPointerWithinWorkspaceSidebarPreview()
      })
    },
    [dispatch]
  )

  const openImmediate = useCallback(
    (
      mode: WorkspaceSidebarMode,
      anchorEl: HTMLElement,
      trigger: WorkspaceSidebarPreviewTrigger = 'explicit'
    ): void => {
      dispatch({ type: 'OPEN_IMMEDIATE', mode, anchorEl, trigger })
    },
    [dispatch]
  )

  const pointerEnterSurface = useCallback((): void => {
    dispatch({ type: 'POINTER_ENTER_SURFACE' })
  }, [dispatch])

  const requestSoftClose = useCallback(
    (pointerInsideOverride?: boolean): void => {
      dispatch({
        type: 'REQUEST_SOFT_CLOSE',
        pointerInsidePreview: pointerInsideOverride ?? isPointerWithinWorkspaceSidebarPreview()
      })
    },
    [dispatch]
  )

  const cancelSoftClose = useCallback((): void => {
    dispatch({ type: 'CANCEL_SOFT_CLOSE' })
  }, [dispatch])

  const setInteractionLocked = useCallback(
    (active: boolean): void => {
      dispatch({
        type: 'SET_INTERACTION_LOCKED',
        active,
        pointerInsidePreview: isPointerWithinWorkspaceSidebarPreview()
      })
    },
    [dispatch]
  )

  const setDialogActive = useCallback(
    (active: boolean): void => {
      dispatch({ type: 'SET_DIALOG_ACTIVE', active })
    },
    [dispatch]
  )

  const hardDismiss = useCallback(
    (expectedTarget?: WorkspaceSidebarPreviewTarget | null): void => {
      dispatch({ type: 'HARD_DISMISS', expectedTarget })
    },
    [dispatch]
  )

  const notifyExitComplete = useCallback((): void => {
    dispatch({ type: 'EXIT_COMPLETE' })
  }, [dispatch])

  const activeTarget = activeWorkspaceSidebarPreviewTarget(state)
  const displayedTarget = displayedWorkspaceSidebarPreview(state)

  return {
    state,
    isOpen: isWorkspaceSidebarPreviewOpen(state),
    activeTarget,
    displayedTarget,
    mode: activeTarget?.mode ?? 'conversations',
    interactionLocked: state.status === 'open' && state.interactionLocked,
    dialogActive: state.status === 'open' && state.dialogActive,
    dialogHidden: state.status === 'open' && state.dialogHidden,
    pointerEnterButton,
    pointerLeaveButton,
    openImmediate,
    pointerEnterSurface,
    requestSoftClose,
    cancelSoftClose,
    setInteractionLocked,
    setDialogActive,
    hardDismiss,
    notifyExitComplete
  }
}
