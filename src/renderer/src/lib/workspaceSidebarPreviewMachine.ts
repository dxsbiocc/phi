import type { WorkspaceSidebarMode } from './workspaceSidebar'

export const WORKSPACE_SIDEBAR_PREVIEW_OPEN_DELAY_MS = 700
export const WORKSPACE_SIDEBAR_PREVIEW_CLOSE_DELAY_MS = 350

export interface WorkspaceSidebarPreviewTarget<TAnchor = HTMLElement> {
  mode: WorkspaceSidebarMode
  anchorEl: TAnchor
}

export type WorkspaceSidebarPreviewTrigger = 'pointer' | 'keyboard' | 'explicit'

export type WorkspaceSidebarPreviewState<TAnchor = HTMLElement> =
  | { status: 'idle' }
  | {
      status: 'arming'
      target: WorkspaceSidebarPreviewTarget<TAnchor>
    }
  | {
      status: 'open'
      target: WorkspaceSidebarPreviewTarget<TAnchor>
      trigger: WorkspaceSidebarPreviewTrigger
      interactionLocked: boolean
      dialogActive: boolean
      dialogHidden: boolean
      closingPending: boolean
    }
  | {
      status: 'exiting'
      target: WorkspaceSidebarPreviewTarget<TAnchor>
      reopenable: boolean
    }

export type WorkspaceSidebarPreviewEvent<TAnchor = HTMLElement> =
  | {
      type: 'POINTER_ENTER_BUTTON'
      mode: WorkspaceSidebarMode
      anchorEl: TAnchor
    }
  | {
      type: 'POINTER_LEAVE_BUTTON'
      mode?: WorkspaceSidebarMode
      pointerInsidePreview: boolean
    }
  | { type: 'ARM_TIMEOUT' }
  | {
      type: 'OPEN_IMMEDIATE'
      mode: WorkspaceSidebarMode
      anchorEl: TAnchor
      trigger: WorkspaceSidebarPreviewTrigger
    }
  | { type: 'POINTER_ENTER_SURFACE' }
  | { type: 'REQUEST_SOFT_CLOSE'; pointerInsidePreview: boolean }
  | { type: 'CANCEL_SOFT_CLOSE' }
  | { type: 'CLOSE_TIMEOUT'; pointerInsidePreview: boolean }
  | {
      type: 'SET_INTERACTION_LOCKED'
      active: boolean
      pointerInsidePreview: boolean
    }
  | { type: 'SET_DIALOG_ACTIVE'; active: boolean }
  | {
      type: 'HARD_DISMISS'
      expectedTarget?: WorkspaceSidebarPreviewTarget<TAnchor> | null
    }
  | { type: 'EXIT_COMPLETE' }

export interface WorkspaceSidebarPreviewPolicy {
  canPreview: (mode: WorkspaceSidebarMode) => boolean
}

export const INITIAL_WORKSPACE_SIDEBAR_PREVIEW_STATE: WorkspaceSidebarPreviewState<never> = {
  status: 'idle'
}

function sameTarget<TAnchor>(
  a: WorkspaceSidebarPreviewTarget<TAnchor>,
  b: WorkspaceSidebarPreviewTarget<TAnchor>
): boolean {
  return a.mode === b.mode && a.anchorEl === b.anchorEl
}

export function isWorkspaceSidebarPreviewOpen<TAnchor>(
  state: WorkspaceSidebarPreviewState<TAnchor>
): boolean {
  return state.status === 'open'
}

export function activeWorkspaceSidebarPreviewTarget<TAnchor>(
  state: WorkspaceSidebarPreviewState<TAnchor>
): WorkspaceSidebarPreviewTarget<TAnchor> | null {
  return state.status === 'open' ? state.target : null
}

export function displayedWorkspaceSidebarPreview<TAnchor>(
  state: WorkspaceSidebarPreviewState<TAnchor>
): WorkspaceSidebarPreviewTarget<TAnchor> | null {
  return state.status === 'open' || state.status === 'exiting' ? state.target : null
}

export function isWorkspaceSidebarPreviewTargetValid<TAnchor>(
  state: WorkspaceSidebarPreviewState<TAnchor>,
  policy: WorkspaceSidebarPreviewPolicy
): boolean {
  if (state.status === 'arming' || state.status === 'open') {
    return policy.canPreview(state.target.mode)
  }
  return true
}

export function reduceWorkspaceSidebarPreview<TAnchor = HTMLElement>(
  state: WorkspaceSidebarPreviewState<TAnchor>,
  event: WorkspaceSidebarPreviewEvent<TAnchor>,
  policy: WorkspaceSidebarPreviewPolicy
): WorkspaceSidebarPreviewState<TAnchor> {
  switch (event.type) {
    case 'POINTER_ENTER_BUTTON': {
      if (!policy.canPreview(event.mode)) {
        return state.status === 'arming' ? { status: 'idle' } : state
      }
      if (state.status === 'open' && state.dialogActive) {
        return state
      }
      const target = { mode: event.mode, anchorEl: event.anchorEl }
      if (state.status === 'open' && sameTarget(state.target, target)) {
        return state.closingPending ? { ...state, closingPending: false } : state
      }
      if (state.status === 'arming' && sameTarget(state.target, target)) {
        return state
      }
      return { status: 'arming', target }
    }

    case 'POINTER_LEAVE_BUTTON': {
      if (state.status === 'arming') {
        if (!event.mode || state.target.mode === event.mode) {
          return { status: 'idle' }
        }
        return state
      }
      if (state.status === 'open') {
        if (event.mode && state.target.mode !== event.mode) {
          return state
        }
        if (state.interactionLocked || state.dialogActive || event.pointerInsidePreview) {
          return state.closingPending ? { ...state, closingPending: false } : state
        }
        return state.closingPending ? state : { ...state, closingPending: true }
      }
      return state
    }

    case 'ARM_TIMEOUT': {
      if (state.status !== 'arming') return state
      if (!policy.canPreview(state.target.mode)) {
        return { status: 'idle' }
      }
      return {
        status: 'open',
        target: state.target,
        trigger: 'pointer',
        interactionLocked: false,
        dialogActive: false,
        dialogHidden: false,
        closingPending: false
      }
    }

    case 'OPEN_IMMEDIATE': {
      if (!policy.canPreview(event.mode)) {
        if (state.status === 'open') {
          return { status: 'exiting', target: state.target, reopenable: false }
        }
        if (state.status === 'arming') {
          return { status: 'idle' }
        }
        return state
      }
      if (state.status === 'open' && state.dialogActive) {
        return state
      }
      return {
        status: 'open',
        target: { mode: event.mode, anchorEl: event.anchorEl },
        trigger: event.trigger,
        interactionLocked: false,
        dialogActive: false,
        dialogHidden: false,
        closingPending: false
      }
    }

    case 'POINTER_ENTER_SURFACE': {
      if (state.status === 'open') {
        return state.closingPending ? { ...state, closingPending: false } : state
      }
      if (state.status === 'exiting' && state.reopenable && policy.canPreview(state.target.mode)) {
        return {
          status: 'open',
          target: state.target,
          trigger: 'pointer',
          interactionLocked: false,
          dialogActive: false,
          dialogHidden: false,
          closingPending: false
        }
      }
      return state
    }

    case 'REQUEST_SOFT_CLOSE': {
      if (state.status !== 'open') return state
      if (state.interactionLocked || state.dialogActive || event.pointerInsidePreview) {
        return state.closingPending ? { ...state, closingPending: false } : state
      }
      return state.closingPending ? state : { ...state, closingPending: true }
    }

    case 'CANCEL_SOFT_CLOSE': {
      if (state.status === 'open' && state.closingPending) {
        return { ...state, closingPending: false }
      }
      return state
    }

    case 'CLOSE_TIMEOUT': {
      if (state.status !== 'open' || !state.closingPending) return state
      if (state.interactionLocked || state.dialogActive || event.pointerInsidePreview) {
        return { ...state, closingPending: false }
      }
      return {
        status: 'exiting',
        target: state.target,
        reopenable: true
      }
    }

    case 'SET_INTERACTION_LOCKED': {
      if (state.status !== 'open') return state
      if (event.active) {
        return { ...state, interactionLocked: true, closingPending: false }
      }
      if (state.dialogActive || event.pointerInsidePreview) {
        return { ...state, interactionLocked: false }
      }
      return { ...state, interactionLocked: false, closingPending: true }
    }

    case 'SET_DIALOG_ACTIVE': {
      if (state.status !== 'open') return state
      if (event.active) {
        return {
          ...state,
          dialogActive: true,
          dialogHidden: true,
          interactionLocked: true,
          closingPending: false
        }
      }
      if (!state.dialogActive) return state
      return {
        status: 'exiting',
        target: state.target,
        reopenable: false
      }
    }

    case 'HARD_DISMISS': {
      if (state.status === 'idle') return state
      if (event.expectedTarget && !sameTarget(state.target, event.expectedTarget)) {
        return state
      }
      if (state.status === 'arming') {
        return { status: 'idle' }
      }
      if (state.status === 'open') {
        return { status: 'exiting', target: state.target, reopenable: false }
      }
      return state.reopenable ? { ...state, reopenable: false } : state
    }

    case 'EXIT_COMPLETE': {
      return state.status === 'exiting' ? { status: 'idle' } : state
    }
  }
}
