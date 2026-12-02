import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import { createElement, createRef } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTheme, ThemeProvider } from '@mui/material'

import {
  ComposerEditorHandoff,
  ComposerTextEditor,
  type ComposerTextEditorHandle
} from '../src/renderer/src/components/chat/ComposerTextEditor'

function createKeyEvent(overrides: Partial<KeyboardEvent> & { key: string }): {
  event: KeyboardEvent
  isDefaultPrevented: () => boolean
} {
  let prevented = false
  const event = {
    isComposing: false,
    keyCode: 0,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    preventDefault: () => {
      prevented = true
    },
    ...overrides
  } as KeyboardEvent
  return { event, isDefaultPrevented: () => prevented }
}

function createMemoryHandle(
  handoff: ComposerEditorHandoff,
  disabled = false
): {
  handle: ComposerTextEditorHandle
  changes: Array<{ value: string; cursor: number }>
} {
  const changes: Array<{ value: string; cursor: number }> = []
  const handle: ComposerTextEditorHandle = {
    get value() {
      return handoff.value
    },
    get selectionStart() {
      return handoff.selectionStart
    },
    get selectionEnd() {
      return handoff.selectionEnd
    },
    focus(options) {
      handoff.queueFocus(options)
    },
    setSelectionRange(from, to) {
      handoff.setSelectionRange(from, to)
    },
    replaceRange(from, to, text) {
      const next = handoff.replaceRange(from, to, text, disabled)
      if (next) changes.push(next)
    }
  }
  return { handle, changes }
}

test('ComposerTextEditor defers CodeMirror with zero static @codemirror or @lezer imports', () => {
  const facadeSource = readFileSync(
    resolve(process.cwd(), 'src/renderer/src/components/chat/ComposerTextEditor.tsx'),
    'utf8'
  )
  assert.doesNotMatch(facadeSource, /from\s+['"]@codemirror\//)
  assert.doesNotMatch(facadeSource, /from\s+['"]@lezer\//)
  assert.match(facadeSource, /import\(['"]\.\/ComposerCodeMirrorEditor['"]\)/)
  assert.match(facadeSource, /event\.isComposing/)
  assert.match(facadeSource, /data-phi-composer-editor="codemirror"/)
})

test('electron.vite.config.ts guards CodeMirror and Lezer out of the startup bundle', () => {
  const viteConfigSource = readFileSync(resolve(process.cwd(), 'electron.vite.config.ts'), 'utf8')
  assert.match(viteConfigSource, /node_modules\/@codemirror\//)
  assert.match(viteConfigSource, /node_modules\/@lezer\//)
  assert.match(viteConfigSource, /ComposerCodeMirrorEditor\.tsx/)
  assert.match(viteConfigSource, /return\s+['"]codemirror['"]/)
})

test('ComposerEditorHandoff handles replaceRange math, clamping, and readOnly safety', () => {
  const handoff = new ComposerEditorHandoff('hello world')

  assert.equal(handoff.replaceRange(0, 5, 'ignored', true), null)
  assert.equal(handoff.value, 'hello world')

  // Replace with reversed bounds (to < from)
  const replaced = handoff.replaceRange(11, 6, 'phi')
  assert.deepEqual(replaced, { value: 'hello phi', cursor: 9 })
  assert.equal(handoff.value, 'hello phi')
  assert.equal(handoff.selectionStart, 9)
  assert.equal(handoff.selectionEnd, 9)

  // Clamp out-of-bounds and non-finite offsets
  const clamped = handoff.replaceRange(-10, 999, 'reset')
  assert.deepEqual(clamped, { value: 'reset', cursor: 5 })
  const nanInsert = handoff.replaceRange(Number.NaN, 0, '!')
  assert.deepEqual(nanInsert, { value: '!reset', cursor: 1 })
})

test('ComposerEditorHandoff clamps selections, tracks value sync, and consumes focus once', () => {
  const handoff = new ComposerEditorHandoff('abcdef')

  const reversed = handoff.setSelectionRange(99, 2)
  assert.deepEqual(reversed, { from: 6, to: 2 })
  assert.equal(handoff.selectionStart, 2)
  assert.equal(handoff.selectionEnd, 6)

  // External truncation clamps stored selection bounds cleanly
  handoff.syncValue('abc')
  assert.equal(handoff.selectionStart, 2)
  assert.equal(handoff.selectionEnd, 3)

  handoff.queueFocus({ preventScroll: true })
  assert.equal(handoff.hasPendingFocus, true)

  const snapshot = handoff.consume()
  assert.deepEqual(snapshot, {
    selection: { from: 3, to: 2 },
    focus: { options: { preventScroll: true } }
  })
  assert.equal(handoff.hasPendingFocus, false)
  assert.deepEqual(handoff.consume(), { selection: null, focus: null })

  handoff.queueFocus()
  handoff.clearPendingFocus()
  assert.equal(handoff.hasPendingFocus, false)
})

test('ComposerEditorHandoff guards IME composition and buffers pre-mount typing', () => {
  const handoff = new ComposerEditorHandoff('ab')
  handoff.setSelectionRange(2, 2)
  const { handle, changes } = createMemoryHandle(handoff)

  let keyDownCalls = 0
  const composing = createKeyEvent({ key: 'Enter', isComposing: true })
  assert.equal(
    ComposerEditorHandoff.handlePreMountKeyDown(composing.event, {
      disabled: false,
      handle,
      onKeyDown: () => {
        keyDownCalls += 1
        return true
      }
    }),
    false
  )
  assert.equal(keyDownCalls, 0)
  assert.equal(handoff.value, 'ab')

  const imeKeyCode = createKeyEvent({ key: 'a', keyCode: 229 })
  assert.equal(
    ComposerEditorHandoff.handlePreMountKeyDown(imeKeyCode.event, {
      disabled: false,
      handle
    }),
    false
  )
  assert.equal(handoff.value, 'ab')

  // Printable character buffers cleanly
  const charKey = createKeyEvent({ key: 'c' })
  assert.equal(
    ComposerEditorHandoff.handlePreMountKeyDown(charKey.event, {
      disabled: false,
      handle
    }),
    true
  )
  assert.equal(charKey.isDefaultPrevented(), true)
  assert.equal(handoff.value, 'abc')

  // Enter inserts newline when not intercepted by onKeyDown
  const enterKey = createKeyEvent({ key: 'Enter', shiftKey: true })
  assert.equal(
    ComposerEditorHandoff.handlePreMountKeyDown(enterKey.event, {
      disabled: false,
      handle,
      onKeyDown: () => false
    }),
    true
  )
  assert.equal(handoff.value, 'abc\n')

  // Backspace deletes character before caret
  const backspaceKey = createKeyEvent({ key: 'Backspace' })
  assert.equal(
    ComposerEditorHandoff.handlePreMountKeyDown(backspaceKey.event, {
      disabled: false,
      handle
    }),
    true
  )
  assert.equal(handoff.value, 'abc')

  // Modifier shortcut does not insert literal text
  const shortcut = createKeyEvent({ key: 'k', metaKey: true })
  assert.equal(
    ComposerEditorHandoff.handlePreMountKeyDown(shortcut.event, {
      disabled: false,
      handle
    }),
    false
  )
  assert.equal(handoff.value, 'abc')

  // Custom onKeyDown interception short-circuits built-in insertion
  const intercepted = createKeyEvent({ key: 'Enter' })
  assert.equal(
    ComposerEditorHandoff.handlePreMountKeyDown(intercepted.event, {
      disabled: false,
      handle,
      onKeyDown: () => true
    }),
    true
  )
  assert.equal(handoff.value, 'abc')
  assert.equal(changes.length, 3)
})

test('ComposerTextEditor facade preserves SSR attributes without leaking draft or placeholder text', () => {
  const inputRef = createRef<ComposerTextEditorHandle>()
  const markup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(ComposerTextEditor, {
        value: 'secret draft <script>alert(1)</script>',
        resources: [],
        placeholder: '输入消息，Enter 发送',
        placeholderKind: 'suggested-next-action',
        focusKey: 'chat-input',
        ariaLabel: '消息输入框',
        inputRef,
        onChange: () => assert.fail('SSR must not emit document changes')
      })
    )
  )
  assert.match(markup, /data-phi-composer-editor="codemirror"/)
  assert.match(markup, /data-phi-placeholder-kind="suggested-next-action"/)
  assert.match(markup, /data-phi-focus="chat-input"/)
  assert.doesNotMatch(markup, /secret draft|<script|<textarea|输入消息，Enter 发送/)
  assert.equal(inputRef.current, null)
})
