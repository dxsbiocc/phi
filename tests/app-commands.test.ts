import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import {
  applyShortcut,
  type AppCommandDeps
} from '../src/renderer/src/lib/app-shell/useAppCommands'

type ShortcutContext = Pick<
  AppCommandDeps,
  | 'activeView'
  | 'isSettingsOpen'
  | 'isProviderDialogOpen'
  | 'isNewProjectDialogOpen'
  | 'closeProviderDialog'
  | 'setIsSettingsOpen'
  | 'setIsNewProjectDialogOpen'
  | 'navigateToView'
  | 'onNewChat'
  | 'onToggleSearch'
>

function harness(overrides: Partial<ShortcutContext> = {}): {
  context: ShortcutContext
  calls: string[]
} {
  const calls: string[] = []
  return {
    calls,
    context: {
      activeView: 'chat',
      isSettingsOpen: false,
      isProviderDialogOpen: false,
      isNewProjectDialogOpen: false,
      closeProviderDialog: () => calls.push('closeProvider'),
      setIsSettingsOpen: (open) => calls.push(`settings:${open}`),
      setIsNewProjectDialogOpen: (open) => calls.push(`newProject:${open}`),
      navigateToView: (view) => calls.push(`view:${view}`),
      onNewChat: () => {
        calls.push('newChat')
      },
      onToggleSearch: () => {
        calls.push('toggleSearch')
      },
      ...overrides
    }
  }
}

function keydown(init: KeyboardEventInit & { key: string }): {
  event: KeyboardEvent
  prevented: () => boolean
} {
  let prevented = false
  const event = {
    ...init,
    preventDefault: () => {
      prevented = true
    }
  } as KeyboardEvent
  return { event, prevented: () => prevented }
}

afterEach(() => {
  Reflect.deleteProperty(globalThis, 'document')
})

test('new chat navigates first and dispatches the new chat', () => {
  const { context, calls } = harness()
  const shortcut = keydown({ key: 'n', metaKey: true })
  applyShortcut(shortcut.event, context)
  assert.equal(shortcut.prevented(), true)
  assert.deepEqual(calls, ['view:chat', 'newChat'])
})

test('close dialogs only acts when a dialog is actually open', () => {
  const closed = harness()
  const ignored = keydown({ key: 'Escape' })
  applyShortcut(ignored.event, closed.context)
  assert.equal(ignored.prevented(), false)
  assert.deepEqual(closed.calls, [])

  for (const open of [
    { isSettingsOpen: true },
    { isProviderDialogOpen: true },
    { isNewProjectDialogOpen: true }
  ]) {
    const { context, calls } = harness(open)
    const event = keydown({ key: 'Escape' })
    applyShortcut(event.event, context)
    assert.equal(event.prevented(), true)
    assert.deepEqual(calls, ['settings:false', 'closeProvider', 'newProject:false'])
  }
})

test('Cmd/Ctrl+K toggles the global search modal across views', () => {
  const chat = harness()
  const chatShortcut = keydown({ key: 'k', ctrlKey: true })
  applyShortcut(chatShortcut.event, chat.context)
  assert.equal(chatShortcut.prevented(), true)
  assert.deepEqual(chat.calls, ['toggleSearch'])

  const settings = harness({ activeView: 'settings' })
  const settingsShortcut = keydown({ key: 'k', metaKey: true })
  applyShortcut(settingsShortcut.event, settings.context)
  assert.equal(settingsShortcut.prevented(), true)
  assert.deepEqual(settings.calls, ['toggleSearch'])
})

test('modified or composing shortcuts are ignored', () => {
  const { context, calls } = harness()
  for (const init of [
    { key: 'n', metaKey: true, shiftKey: true },
    { key: 'n', metaKey: true, isComposing: true },
    { key: 'p', metaKey: true }
  ]) {
    const event = keydown(init as KeyboardEventInit & { key: string })
    applyShortcut(event.event, context)
    assert.equal(event.prevented(), false)
  }
  assert.deepEqual(calls, [])
})
