import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import test from 'node:test'
import ts from 'typescript'
import {
  INITIAL_WORKSPACE_SIDEBAR_PREVIEW_STATE,
  activeWorkspaceSidebarPreviewTarget,
  displayedWorkspaceSidebarPreview,
  isWorkspaceSidebarPreviewOpen,
  isWorkspaceSidebarPreviewTargetValid,
  reduceWorkspaceSidebarPreview,
  type WorkspaceSidebarPreviewPolicy,
  type WorkspaceSidebarPreviewState
} from '../src/renderer/src/lib/workspaceSidebarPreviewMachine'
import type { WorkspaceSidebarMode } from '../src/renderer/src/lib/workspaceSidebar'

const ALL_MODES: readonly WorkspaceSidebarMode[] = [
  'conversations',
  'projects',
  'files',
  'runtime',
  'plugins',
  'skills',
  'mcp',
  'wrappers'
]

const allowAll: WorkspaceSidebarPreviewPolicy = { canPreview: () => true }
const blockAll: WorkspaceSidebarPreviewPolicy = { canPreview: () => false }

function anchor(id: string): { id: string } {
  return { id }
}

function openState(
  mode: WorkspaceSidebarMode,
  el = anchor(mode),
  trigger: 'pointer' | 'keyboard' | 'explicit' = 'pointer'
): WorkspaceSidebarPreviewState<{ id: string }> {
  return reduceWorkspaceSidebarPreview(
    INITIAL_WORKSPACE_SIDEBAR_PREVIEW_STATE,
    { type: 'OPEN_IMMEDIATE', mode, anchorEl: el, trigger },
    allowAll
  )
}

function actualCallback(path: string, name: string): string {
  const source = readFileSync(path, 'utf8')
  const syntax = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let statement: ts.VariableStatement | undefined
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableStatement(node) &&
      node.declarationList.declarations.some(
        (declaration) => ts.isIdentifier(declaration.name) && declaration.name.text === name
      )
    )
      statement = node
    ts.forEachChild(node, visit)
  }
  visit(syntax)
  assert.ok(statement, `${name} must exist in ${path}`)
  return `${
    ts.transpileModule(statement.getText(syntax), {
      compilerOptions: { target: ts.ScriptTarget.ES2022 }
    }).outputText
  }\n${name}`
}

test('pointer hover arms and opens after timeout, and leaving before timeout cancels to idle', () => {
  const el = anchor('files')
  const arming = reduceWorkspaceSidebarPreview(
    INITIAL_WORKSPACE_SIDEBAR_PREVIEW_STATE,
    { type: 'POINTER_ENTER_BUTTON', mode: 'files', anchorEl: el },
    allowAll
  )
  assert.equal(arming.status, 'arming')
  assert.equal(isWorkspaceSidebarPreviewOpen(arming), false)

  const cancelled = reduceWorkspaceSidebarPreview(
    arming,
    { type: 'POINTER_LEAVE_BUTTON', mode: 'files', pointerInsidePreview: false },
    allowAll
  )
  assert.equal(cancelled.status, 'idle')

  const opened = reduceWorkspaceSidebarPreview(arming, { type: 'ARM_TIMEOUT' }, allowAll)
  assert.equal(opened.status, 'open')
  assert.equal(isWorkspaceSidebarPreviewOpen(opened), true)
  assert.deepEqual(activeWorkspaceSidebarPreviewTarget(opened), { mode: 'files', anchorEl: el })
})

test('queued soft close rechecks pointer, interaction lock, and dialog before exiting', () => {
  const opened = openState('skills')
  const closing = reduceWorkspaceSidebarPreview(
    opened,
    { type: 'REQUEST_SOFT_CLOSE', pointerInsidePreview: false },
    allowAll
  )
  assert.equal(closing.status, 'open')
  assert.equal(closing.closingPending, true)

  // Pointer re-enters preview before timeout -> stays open, cancels close
  const keptByPointer = reduceWorkspaceSidebarPreview(
    closing,
    { type: 'CLOSE_TIMEOUT', pointerInsidePreview: true },
    allowAll
  )
  assert.equal(keptByPointer.status, 'open')
  assert.equal(keptByPointer.closingPending, false)

  // Pointer stays outside -> transitions to reopenable exiting
  const exiting = reduceWorkspaceSidebarPreview(
    closing,
    { type: 'CLOSE_TIMEOUT', pointerInsidePreview: false },
    allowAll
  )
  assert.equal(exiting.status, 'exiting')
  assert.equal(exiting.reopenable, true)
  assert.equal(isWorkspaceSidebarPreviewOpen(exiting), false)
  assert.deepEqual(displayedWorkspaceSidebarPreview(exiting)?.mode, 'skills')

  // Pointer entering the fading surface reopens soft-closed preview
  const reopened = reduceWorkspaceSidebarPreview(
    exiting,
    { type: 'POINTER_ENTER_SURFACE' },
    allowAll
  )
  assert.equal(reopened.status, 'open')
  assert.equal(reopened.target.mode, 'skills')

  // Exit completion settles back to idle
  const idle = reduceWorkspaceSidebarPreview(exiting, { type: 'EXIT_COMPLETE' }, allowAll)
  assert.equal(idle.status, 'idle')
  assert.equal(displayedWorkspaceSidebarPreview(idle), null)
})

test('hard dismiss closes even while hovered and blocks surface re-entry during exit', () => {
  const opened = openState('files')
  const dismissed = reduceWorkspaceSidebarPreview(opened, { type: 'HARD_DISMISS' }, allowAll)
  assert.equal(dismissed.status, 'exiting')
  assert.equal(dismissed.reopenable, false)

  const afterSurfaceEnter = reduceWorkspaceSidebarPreview(
    dismissed,
    { type: 'POINTER_ENTER_SURFACE' },
    allowAll
  )
  assert.equal(afterSurfaceEnter.status, 'exiting')
  assert.equal(afterSurfaceEnter.reopenable, false)

  const settled = reduceWorkspaceSidebarPreview(
    afterSurfaceEnter,
    { type: 'EXIT_COMPLETE' },
    allowAll
  )
  assert.equal(settled.status, 'idle')
})

test('hard dismiss cancels an in-flight arming state directly to idle', () => {
  const arming = reduceWorkspaceSidebarPreview(
    INITIAL_WORKSPACE_SIDEBAR_PREVIEW_STATE,
    { type: 'POINTER_ENTER_BUTTON', mode: 'files', anchorEl: anchor('files') },
    allowAll
  )
  const dismissed = reduceWorkspaceSidebarPreview(arming, { type: 'HARD_DISMISS' }, allowAll)
  assert.equal(dismissed.status, 'idle')
})

test('stale preview cannot resurrect across any of the 8 modes after policy invalidation', () => {
  for (const mode of ALL_MODES) {
    const opened = openState(mode)
    const expandedPolicy: WorkspaceSidebarPreviewPolicy = {
      canPreview: (candidate) => candidate !== mode
    }
    assert.equal(isWorkspaceSidebarPreviewTargetValid(opened, expandedPolicy), false)

    // Controller dispatches HARD_DISMISS upon invalidation (e.g. mode expanded or sidebar switched)
    const dismissed = reduceWorkspaceSidebarPreview(
      opened,
      { type: 'HARD_DISMISS' },
      expandedPolicy
    )
    assert.equal(dismissed.status, 'exiting')
    assert.equal(dismissed.reopenable, false)

    // Even when policy becomes valid again (e.g. sidebar switches to projects after sending a message),
    // the old preview stays closed and never resurrects.
    const afterSurfaceEnter = reduceWorkspaceSidebarPreview(
      dismissed,
      { type: 'POINTER_ENTER_SURFACE' },
      allowAll
    )
    assert.equal(afterSurfaceEnter.status, 'exiting')
    assert.equal(isWorkspaceSidebarPreviewOpen(afterSurfaceEnter), false)

    const idle = reduceWorkspaceSidebarPreview(
      afterSurfaceEnter,
      { type: 'EXIT_COMPLETE' },
      allowAll
    )
    assert.equal(idle.status, 'idle')
  }
})

test('blocked policy prevents arming and immediate opening', () => {
  const armAttempt = reduceWorkspaceSidebarPreview(
    INITIAL_WORKSPACE_SIDEBAR_PREVIEW_STATE,
    { type: 'POINTER_ENTER_BUTTON', mode: 'files', anchorEl: anchor('files') },
    blockAll
  )
  assert.equal(armAttempt.status, 'idle')

  const openAttempt = reduceWorkspaceSidebarPreview(
    INITIAL_WORKSPACE_SIDEBAR_PREVIEW_STATE,
    { type: 'OPEN_IMMEDIATE', mode: 'files', anchorEl: anchor('files'), trigger: 'keyboard' },
    blockAll
  )
  assert.equal(openAttempt.status, 'idle')
})

test('interaction lock keeps preview open until unlocked with pointer outside', () => {
  const opened = openState('projects')
  const locked = reduceWorkspaceSidebarPreview(
    opened,
    { type: 'SET_INTERACTION_LOCKED', active: true, pointerInsidePreview: false },
    allowAll
  )
  assert.equal(locked.status, 'open')
  assert.equal(locked.interactionLocked, true)

  const softCloseWhileLocked = reduceWorkspaceSidebarPreview(
    locked,
    { type: 'REQUEST_SOFT_CLOSE', pointerInsidePreview: false },
    allowAll
  )
  assert.equal(softCloseWhileLocked.status, 'open')
  assert.equal(softCloseWhileLocked.closingPending, false)

  const unlockedOutside = reduceWorkspaceSidebarPreview(
    locked,
    { type: 'SET_INTERACTION_LOCKED', active: false, pointerInsidePreview: false },
    allowAll
  )
  assert.equal(unlockedOutside.status, 'open')
  assert.equal(unlockedOutside.interactionLocked, false)
  assert.equal(unlockedOutside.closingPending, true)
})

test('embedded dialog locks and hides preview, blocks switches, and hard-dismisses on close', () => {
  const opened = openState('projects')
  const withDialog = reduceWorkspaceSidebarPreview(
    opened,
    { type: 'SET_DIALOG_ACTIVE', active: true },
    allowAll
  )
  assert.equal(withDialog.status, 'open')
  assert.equal(withDialog.dialogActive, true)
  assert.equal(withDialog.dialogHidden, true)
  assert.equal(withDialog.interactionLocked, true)

  const hoverAnother = reduceWorkspaceSidebarPreview(
    withDialog,
    { type: 'POINTER_ENTER_BUTTON', mode: 'files', anchorEl: anchor('files') },
    allowAll
  )
  assert.equal(hoverAnother, withDialog)

  const dialogClosed = reduceWorkspaceSidebarPreview(
    withDialog,
    { type: 'SET_DIALOG_ACTIVE', active: false },
    allowAll
  )
  assert.equal(dialogClosed.status, 'exiting')
  assert.equal(dialogClosed.reopenable, false)
})

test('expectedTarget guards prevent an older navigation from dismissing a newer preview or its timer', () => {
  const originalTarget = { mode: 'conversations' as const, anchorEl: anchor('conversations') }
  const newer = openState('mcp', anchor('mcp'))
  const closingNewer = reduceWorkspaceSidebarPreview(
    newer,
    { type: 'REQUEST_SOFT_CLOSE', pointerInsidePreview: false },
    allowAll
  )

  const ignored = reduceWorkspaceSidebarPreview(
    closingNewer,
    { type: 'HARD_DISMISS', expectedTarget: originalTarget },
    allowAll
  )
  assert.equal(ignored, closingNewer)
  assert.equal(ignored.status, 'open')
  assert.equal(ignored.closingPending, true)

  const matchingDismiss = reduceWorkspaceSidebarPreview(
    closingNewer,
    { type: 'HARD_DISMISS', expectedTarget: newer.status === 'open' ? newer.target : null },
    allowAll
  )
  assert.equal(matchingDismiss.status, 'exiting')
  assert.equal(matchingDismiss.reopenable, false)
})

const enterCode = actualCallback(
  'src/renderer/src/AppActivityBar.tsx',
  'handleWorkspaceSidebarPreviewEnter'
)

const leaveCode = actualCallback(
  'src/renderer/src/AppActivityBar.tsx',
  'handleWorkspaceSidebarPreviewLeave'
)

test('leaving the flyout updates pointer coordinates before requesting soft close', () => {
  let pointer = { x: 120, y: 180 }
  const inside = (): boolean => pointer.x < 340
  const pointerInsideRef = { current: true }
  const closes: boolean[] = []
  const invoke = runInNewContext(leaveCode, {
    useCallback: (action: unknown) => action,
    setWorkspaceSidebarPointerPosition: (next: { x: number; y: number }) => {
      pointer = next
    },
    isPointerWithinWorkspaceSidebarPreview: inside,
    previewPointerInsideRef: pointerInsideRef,
    requestSoftClose: (insideFlag: boolean) => closes.push(insideFlag)
  }) as (event: { clientX: number; clientY: number }) => void

  invoke({ clientX: 500, clientY: 180 })
  assert.equal(pointer.x, 500)
  assert.equal(pointer.y, 180)
  assert.equal(pointerInsideRef.current, false)
  assert.deepEqual(closes, [false])
})

for (const inside of [true, false]) {
  test(`enter events follow region containment even when a portal reports inside=${inside}`, () => {
    const pointerInsideRef = { current: false }
    let enters = 0
    const invoke = runInNewContext(enterCode, {
      useCallback: (action: unknown) => action,
      previewPointerInsideRef: pointerInsideRef,
      isPointerWithinWorkspaceSidebarPreview: () => inside,
      pointerEnterSurface: () => enters++
    }) as () => void
    invoke()
    assert.equal(pointerInsideRef.current, inside)
    assert.equal(enters, inside ? 1 : 0)
  })
}
