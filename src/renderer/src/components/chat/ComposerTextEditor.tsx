import { chatCopy } from '../../features/chat/lib/chatCopy'
import { useUiLanguage } from '../../lib/i18n'
import { Box } from '@mui/material'
import {
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject
} from 'react'

import type { ChatResourceMention } from '../../lib/chatResourceMentions'
import type { InlineComposerReference } from '../../lib/composerReferences'
import type { ComposerCodeMirrorEditorProps } from './ComposerCodeMirrorEditor'

export type ComposerTextEditorHandle = {
  readonly value: string
  readonly selectionStart: number
  readonly selectionEnd: number
  focus: (options?: FocusOptions) => void
  setSelectionRange: (from: number, to: number) => void
  replaceRange: (from: number, to: number, text: string) => void
}

export type ComposerTextEditorProps = {
  resetKey?: string
  value: string
  resources: readonly ChatResourceMention[]
  resolveReferences?: (text: string) => InlineComposerReference[]
  disabled?: boolean
  ariaLabel?: string
  focusKey?: string
  autoFocus?: boolean
  onOpenWebUrl?: (url: string) => void
  placeholder?: string
  placeholderKind?: string
  onChange: (value: string, cursor: number) => void
  onCursorChange?: (cursor: number) => void
  onKeyDown?: (event: KeyboardEvent, handle: ComposerTextEditorHandle) => boolean
  inputRef: RefObject<ComposerTextEditorHandle | null>
}

export type ComposerPendingFocus = {
  options?: FocusOptions
}

export type ComposerSelectionRange = {
  from: number
  to: number
}

export type ComposerHandoffSnapshot = {
  selection: ComposerSelectionRange | null
  focus: ComposerPendingFocus | null
}

type PreMountKeyDownOptions = {
  disabled: boolean
  handle: ComposerTextEditorHandle
  onKeyDown?: (event: KeyboardEvent, handle: ComposerTextEditorHandle) => boolean
}

type ComposerCodeMirrorComponent = ComponentType<ComposerCodeMirrorEditorProps>

/**
 * Buffers imperative selection, range edits, and focus requests during the brief
 * async window before CodeMirror finishes loading after first paint.
 */
export class ComposerEditorHandoff {
  private currentValue: string
  private anchor = 0
  private head = 0
  private explicitSelection = false
  private pendingFocus: ComposerPendingFocus | null = null

  constructor(initialValue = '') {
    this.currentValue = initialValue
  }

  static isComposingEvent(event: Pick<KeyboardEvent, 'isComposing' | 'keyCode'>): boolean {
    return event.isComposing || event.keyCode === 229
  }

  static handlePreMountKeyDown(
    event: KeyboardEvent,
    { disabled, handle, onKeyDown }: PreMountKeyDownOptions
  ): boolean {
    if (ComposerEditorHandoff.isComposingEvent(event) || disabled) return false
    if (onKeyDown?.(event, handle)) return true
    if (event.key === 'Enter') {
      event.preventDefault()
      handle.replaceRange(handle.selectionStart, handle.selectionEnd, '\n')
      return true
    }
    if (event.key === 'Backspace') {
      event.preventDefault()
      const start =
        handle.selectionStart === handle.selectionEnd
          ? Math.max(0, handle.selectionStart - 1)
          : handle.selectionStart
      handle.replaceRange(start, handle.selectionEnd, '')
      return true
    }
    if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault()
      handle.replaceRange(handle.selectionStart, handle.selectionEnd, event.key)
      return true
    }
    return false
  }

  get value(): string {
    return this.currentValue
  }

  get selectionStart(): number {
    return Math.min(this.clamp(this.anchor), this.clamp(this.head))
  }

  get selectionEnd(): number {
    return Math.max(this.clamp(this.anchor), this.clamp(this.head))
  }

  get hasExplicitSelection(): boolean {
    return this.explicitSelection
  }

  get hasPendingFocus(): boolean {
    return this.pendingFocus !== null
  }

  clamp(offset: number): number {
    if (!Number.isFinite(offset)) return 0
    return Math.max(0, Math.min(Math.trunc(offset), this.currentValue.length))
  }

  syncValue(nextValue: string): void {
    if (nextValue === this.currentValue) return
    this.currentValue = nextValue
    this.anchor = this.clamp(this.anchor)
    this.head = this.clamp(this.head)
  }

  setSelectionRange(from: number, to: number): ComposerSelectionRange {
    const clampedFrom = this.clamp(from)
    const clampedTo = this.clamp(to)
    this.anchor = clampedFrom
    this.head = clampedTo
    this.explicitSelection = true
    return { from: clampedFrom, to: clampedTo }
  }

  replaceRange(
    from: number,
    to: number,
    text: string,
    readOnly = false
  ): { value: string; cursor: number } | null {
    if (readOnly) return null
    const clampedFrom = this.clamp(from)
    const clampedTo = this.clamp(to)
    const start = Math.min(clampedFrom, clampedTo)
    const end = Math.max(clampedFrom, clampedTo)
    const nextValue = this.currentValue.slice(0, start) + text + this.currentValue.slice(end)
    const cursor = start + text.length
    this.currentValue = nextValue
    this.anchor = cursor
    this.head = cursor
    this.explicitSelection = true
    return { value: nextValue, cursor }
  }

  queueFocus(options?: FocusOptions): void {
    this.pendingFocus = options ? { options } : {}
  }

  clearPendingFocus(): void {
    this.pendingFocus = null
  }

  consume(): ComposerHandoffSnapshot {
    const selection = this.explicitSelection
      ? { from: this.clamp(this.anchor), to: this.clamp(this.head) }
      : null
    const focus = this.pendingFocus
    this.explicitSelection = false
    this.pendingFocus = null
    return { selection, focus }
  }
}

let cachedEditor: ComposerCodeMirrorComponent | null = null
let loadingPromise: Promise<ComposerCodeMirrorComponent> | null = null

function loadComposerCodeMirror(): Promise<ComposerCodeMirrorComponent> {
  if (cachedEditor) return Promise.resolve(cachedEditor)
  if (!loadingPromise) {
    loadingPromise = import('./ComposerCodeMirrorEditor')
      .then((module) => {
        cachedEditor = module.ComposerCodeMirrorEditor
        return cachedEditor
      })
      .catch((error) => {
        loadingPromise = null
        throw error
      })
  }
  return loadingPromise
}

function useDeferredCodeMirrorLoader(
  autoFocus: boolean,
  hasInitialContent: boolean
): {
  LoadedEditor: ComposerCodeMirrorComponent | null
  editorLoadedRef: RefObject<boolean>
  immediateLoadRef: RefObject<(() => void) | null>
} {
  const [LoadedEditor, setLoadedEditor] = useState<ComposerCodeMirrorComponent | null>(
    () => cachedEditor
  )
  const editorLoadedRef = useRef(cachedEditor !== null)
  const immediateLoadRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    if (LoadedEditor) return undefined
    let active = true
    let frameId: number | null = null
    const loadNow = (): void => {
      if (frameId !== null) {
        window.cancelAnimationFrame(frameId)
        frameId = null
      }
      void loadComposerCodeMirror().then(
        (Editor) => {
          if (!active) return
          editorLoadedRef.current = true
          setLoadedEditor(() => Editor)
        },
        () => undefined
      )
    }
    immediateLoadRef.current = loadNow
    if (autoFocus || hasInitialContent || cachedEditor) {
      loadNow()
    } else if (
      typeof window !== 'undefined' &&
      typeof window.requestAnimationFrame === 'function'
    ) {
      frameId = window.requestAnimationFrame(loadNow)
    } else {
      loadNow()
    }
    return () => {
      active = false
      immediateLoadRef.current = null
      if (frameId !== null) window.cancelAnimationFrame(frameId)
    }
  }, [LoadedEditor, autoFocus, hasInitialContent])

  return { LoadedEditor, editorLoadedRef, immediateLoadRef }
}

type ComposerFacadeHostProps = {
  hostRef: RefObject<HTMLDivElement | null>
  disabled?: boolean
  ariaLabel?: string
  focusKey?: string
  placeholderKind?: string
  handoffRef: RefObject<ComposerEditorHandoff>
  editorLoadedRef: RefObject<boolean>
  immediateLoadRef: RefObject<(() => void) | null>
  proxyHandle: ComposerTextEditorHandle
  onKeyDown?: (event: KeyboardEvent, handle: ComposerTextEditorHandle) => boolean
}

function ComposerFacadeHost({
  hostRef,
  disabled,
  ariaLabel,
  focusKey,
  placeholderKind,
  handoffRef,
  editorLoadedRef,
  immediateLoadRef,
  proxyHandle,
  onKeyDown
}: ComposerFacadeHostProps): React.JSX.Element {
  return (
    <Box
      ref={hostRef}
      tabIndex={disabled ? undefined : 0}
      role="textbox"
      aria-multiline="true"
      aria-label={ariaLabel ?? chatCopy.messageInput}
      aria-disabled={disabled ? 'true' : 'false'}
      data-phi-focus={focusKey ?? 'chat-input'}
      data-phi-composer-editor="codemirror"
      data-phi-placeholder-kind={placeholderKind ?? 'default'}
      onPointerDown={() => {
        if (disabled) return
        handoffRef.current.queueFocus()
        if (!handoffRef.current.hasExplicitSelection && handoffRef.current.value.length > 0) {
          const end = handoffRef.current.value.length
          handoffRef.current.setSelectionRange(end, end)
        }
        immediateLoadRef.current?.()
      }}
      onFocus={() => {
        if (disabled) return
        handoffRef.current.queueFocus()
        immediateLoadRef.current?.()
      }}
      onBlur={() => {
        if (editorLoadedRef.current) return
        handoffRef.current.clearPendingFocus()
      }}
      onKeyDown={(reactEvent: ReactKeyboardEvent<HTMLDivElement>) => {
        const handled = ComposerEditorHandoff.handlePreMountKeyDown(reactEvent.nativeEvent, {
          disabled: Boolean(disabled),
          handle: proxyHandle,
          onKeyDown
        })
        if (handled && !reactEvent.isDefaultPrevented()) reactEvent.preventDefault()
      }}
      sx={{ width: '100%', minWidth: 0, minHeight: '35px', cursor: 'text', outline: 'none' }}
    />
  )
}

function focusComposerProxy(args: {
  live: ComposerTextEditorHandle | null
  host: HTMLDivElement | null
  handoff: ComposerEditorHandoff
  props: ComposerTextEditorProps
  triggerLoad: (() => void) | null
  options?: FocusOptions
}): void {
  const { live, host, handoff, props, triggerLoad, options } = args
  if (live) {
    live.focus(options)
    return
  }
  if (props.disabled) return
  handoff.queueFocus(options)
  host?.focus(options)
  triggerLoad?.()
}

function selectComposerProxyRange(
  live: ComposerTextEditorHandle | null,
  handoff: ComposerEditorHandoff,
  props: ComposerTextEditorProps,
  from: number,
  to: number
): void {
  if (live) {
    live.setSelectionRange(from, to)
    return
  }
  const range = handoff.setSelectionRange(from, to)
  props.onCursorChange?.(range.to)
}

function replaceComposerProxyRange(args: {
  live: ComposerTextEditorHandle | null
  handoff: ComposerEditorHandoff
  props: ComposerTextEditorProps
  from: number
  to: number
  text: string
}): void {
  const { live, handoff, props, from, to, text } = args
  if (live) {
    live.replaceRange(from, to, text)
    return
  }
  const next = handoff.replaceRange(from, to, text, Boolean(props.disabled))
  if (!next) return
  props.onChange(next.value, next.cursor)
  props.onCursorChange?.(next.cursor)
}

/**
 * Lightweight zero-CodeMirror facade so cold renderer startup paints immediately,
 * while hydrating the full CodeMirror composer right after first paint or on interaction.
 */
export function ComposerTextEditor(props: ComposerTextEditorProps): React.JSX.Element {
  useUiLanguage()
  const { inputRef, value, disabled, ariaLabel, focusKey, autoFocus, placeholderKind, onKeyDown } =
    props
  const { LoadedEditor, editorLoadedRef, immediateLoadRef } = useDeferredCodeMirrorLoader(
    Boolean(autoFocus),
    value.length > 0
  )
  const hostRef = useRef<HTMLDivElement | null>(null)
  const innerEditorRef = useRef<ComposerTextEditorHandle | null>(null)
  const handoffRef = useRef(new ComposerEditorHandoff(value))
  const latestPropsRef = useRef(props)
  const prevValueRef = useRef(value)
  const prevResetKeyRef = useRef(props.resetKey)

  const proxyHandle = useMemo<ComposerTextEditorHandle>(
    () => ({
      get value() {
        return innerEditorRef.current?.value ?? handoffRef.current.value
      },
      get selectionStart() {
        return innerEditorRef.current?.selectionStart ?? handoffRef.current.selectionStart
      },
      get selectionEnd() {
        return innerEditorRef.current?.selectionEnd ?? handoffRef.current.selectionEnd
      },
      focus: (options) =>
        focusComposerProxy({
          live: innerEditorRef.current,
          host: hostRef.current,
          handoff: handoffRef.current,
          props: latestPropsRef.current,
          triggerLoad: immediateLoadRef.current,
          options
        }),
      setSelectionRange: (from, to) =>
        selectComposerProxyRange(
          innerEditorRef.current,
          handoffRef.current,
          latestPropsRef.current,
          from,
          to
        ),
      replaceRange: (from, to, text) =>
        replaceComposerProxyRange({
          live: innerEditorRef.current,
          handoff: handoffRef.current,
          props: latestPropsRef.current,
          from,
          to,
          text
        })
    }),
    [immediateLoadRef]
  )
  useImperativeHandle(inputRef, () => proxyHandle, [proxyHandle])

  useLayoutEffect(() => {
    latestPropsRef.current = props
    if (prevResetKeyRef.current !== props.resetKey) {
      prevResetKeyRef.current = props.resetKey
      prevValueRef.current = value
      handoffRef.current = new ComposerEditorHandoff(value)
      return
    }
    if (prevValueRef.current !== value) {
      prevValueRef.current = value
      handoffRef.current.syncValue(value)
    }
  }, [props, props.resetKey, value])

  if (LoadedEditor) {
    return <LoadedEditor {...props} inputRef={innerEditorRef} initialHandoffRef={handoffRef} />
  }

  return (
    <ComposerFacadeHost
      hostRef={hostRef}
      disabled={disabled}
      ariaLabel={ariaLabel}
      focusKey={focusKey}
      placeholderKind={placeholderKind}
      handoffRef={handoffRef}
      editorLoadedRef={editorLoadedRef}
      immediateLoadRef={immediateLoadRef}
      proxyHandle={proxyHandle}
      onKeyDown={onKeyDown}
    />
  )
}
