import { chatCopy } from '../../features/chat/lib/chatCopy'
import { useUiLanguage } from '../../lib/i18n'
import { defaultKeymap, history, historyKeymap, insertNewline } from '@codemirror/commands'
import {
  Annotation,
  Compartment,
  EditorSelection,
  EditorState,
  Prec,
  StateEffect,
  Transaction,
  type Extension
} from '@codemirror/state'
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  drawSelection,
  keymap,
  placeholder as editorPlaceholder,
  type DecorationSet,
  type ViewUpdate
} from '@codemirror/view'
import { Box } from '@mui/material'
import { ThemeProvider, useTheme, type Theme } from '@mui/material/styles'
import {
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  type RefObject
} from 'react'
import { createRoot, type Root } from 'react-dom/client'

import { ComposerReferenceChip } from './ComposerReferenceChip'
import type {
  ComposerEditorHandoff,
  ComposerHandoffSnapshot,
  ComposerTextEditorHandle,
  ComposerTextEditorProps
} from './ComposerTextEditor'
import {
  findInlineComposerReferences,
  type InlineComposerReference
} from '../../lib/composerReferences'

export type ComposerCodeMirrorEditorProps = ComposerTextEditorProps & {
  initialHandoffRef?: RefObject<ComposerEditorHandoff>
}

type EditorConfiguration = Omit<ComposerTextEditorProps, 'inputRef'> & { theme: Theme }

const externalValue = Annotation.define<boolean>()
const refreshReferences = StateEffect.define<null>()
const widgetRoots = new WeakMap<HTMLElement, Root>()

function hasFilePayload(data: DataTransfer | null): boolean {
  return Boolean(
    data &&
    (Array.from(data.types).includes('Files') ||
      Array.from(data.items).some((item) => item.kind === 'file'))
  )
}

function ReferenceWidgetContent({
  reference,
  view,
  theme,
  disabled
}: {
  reference: InlineComposerReference
  view: EditorView
  theme: Theme
  disabled: boolean
}): React.JSX.Element {
  useUiLanguage()
  useLayoutEffect(() => {
    view.requestMeasure()
  }, [reference, view])
  return (
    <ThemeProvider theme={theme}>
      <ComposerReferenceChip
        reference={reference}
        disabled={disabled}
        onRemove={() => {
          if (view.state.readOnly) return
          if (view.state.sliceDoc(reference.from, reference.to) !== reference.text) return
          view.dispatch({
            changes: { from: reference.from, to: reference.to },
            selection: EditorSelection.cursor(reference.from),
            userEvent: 'delete'
          })
          view.focus()
        }}
      />
    </ThemeProvider>
  )
}

class ReferenceWidget extends WidgetType {
  constructor(
    readonly reference: InlineComposerReference,
    readonly theme: Theme,
    readonly disabled: boolean
  ) {
    super()
  }

  eq(other: ReferenceWidget): boolean {
    const left = this.reference
    const right = other.reference
    return (
      this.theme === other.theme &&
      this.disabled === other.disabled &&
      left.from === right.from &&
      left.to === right.to &&
      left.kind === right.kind &&
      left.text === right.text &&
      left.name === right.name &&
      left.icon?.key === right.icon?.key &&
      left.available === right.available &&
      left.onOpen === right.onOpen
    )
  }

  private renderInto(root: Root, view: EditorView): void {
    root.render(
      <ReferenceWidgetContent
        reference={this.reference}
        view={view}
        theme={this.theme}
        disabled={this.disabled}
      />
    )
  }

  toDOM(view: EditorView): HTMLElement {
    const dom = document.createElement('span')
    dom.className = 'phi-composer-inline-reference'
    dom.dataset.phiInlineReference = this.reference.kind
    dom.contentEditable = 'false'
    const root = createRoot(dom)
    widgetRoots.set(dom, root)
    this.renderInto(root, view)
    return dom
  }

  updateDOM(dom: HTMLElement, view: EditorView): boolean {
    const root = widgetRoots.get(dom)
    if (!root) return false
    dom.dataset.phiInlineReference = this.reference.kind
    this.renderInto(root, view)
    return true
  }

  ignoreEvent(): boolean {
    return true
  }

  destroy(dom: HTMLElement): void {
    const root = widgetRoots.get(dom)
    widgetRoots.delete(dom)
    // Destruction may run during the outer React root's effects.
    if (root) queueMicrotask(() => root.unmount())
  }
}

function referenceDecorations(view: EditorView, config: EditorConfiguration): DecorationSet {
  const cursor = view.state.selection.main
  const text = view.state.doc.toString()
  const references = config.resolveReferences
    ? config.resolveReferences(text)
    : findInlineComposerReferences(text, config.resources, config.onOpenWebUrl)
  return Decoration.set(
    references
      .filter(
        (reference) =>
          !reference.text.includes('\n') &&
          !(
            reference.kind === 'web' &&
            view.hasFocus &&
            cursor.empty &&
            cursor.head >= reference.from &&
            cursor.head <= reference.to
          )
      )
      .map((reference) =>
        Decoration.replace({
          widget: new ReferenceWidget(reference, config.theme, Boolean(config.disabled))
        }).range(reference.from, reference.to)
      ),
    true
  )
}

function createComposerTheme(theme: Theme): Extension {
  return EditorView.theme({
    '&': {
      color: theme.palette.text.primary,
      backgroundColor: 'transparent',
      fontFamily: theme.typography.fontFamily ?? 'sans-serif',
      fontSize: '0.95rem',
      lineHeight: '26px',
      minHeight: '26px'
    },
    '&.cm-focused': { outline: 'none' },
    '.cm-scroller': {
      fontFamily: 'inherit',
      lineHeight: 'inherit',
      maxHeight: '13.5em',
      overflowY: 'auto',
      overflowX: 'hidden'
    },
    '.cm-content': {
      padding: '9px 9px 0 0',
      color: theme.palette.text.primary,
      caretColor: 'transparent'
    },
    '.cm-line': { padding: '0', lineHeight: '26px' },
    '.cm-placeholder': {
      color: theme.palette.text.secondary,
      display: 'inline-block',
      maxWidth: '100%',
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      whiteSpace: 'nowrap',
      verticalAlign: 'top'
    },
    '.cm-cursor': {
      borderLeftWidth: '1.5px',
      borderLeftStyle: 'solid',
      // Centered with a negative margin, the empty caret sits on the
      // clipped left edge and only half of it shows.
      borderLeftColor: 'currentColor !important',
      marginLeft: '0'
    },
    '.cm-selectionBackground, &.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground':
      { backgroundColor: theme.palette.action.selected },
    '.phi-composer-inline-reference': {
      display: 'inline-flex',
      alignItems: 'center',
      height: '22px',
      lineHeight: '1',
      maxWidth: '100%',
      verticalAlign: 'middle',
      margin: '0 2px'
    }
  })
}

function useComposerVisualExtensions(
  props: Omit<ComposerTextEditorProps, 'inputRef'>,
  theme: Theme
): Extension[] {
  const { placeholder, placeholderKind, disabled, ariaLabel, focusKey } = props
  const accessibleLabel = ariaLabel ?? chatCopy.messageInput
  return useMemo(
    () => [
      editorPlaceholder(placeholder ?? ''),
      // An empty line only contains the placeholder widget, so the native caret
      // grows to the whole line. Draw it from the same font box used beside text.
      drawSelection(),
      EditorView.editable.of(!disabled),
      EditorState.readOnly.of(Boolean(disabled)),
      EditorView.contentAttributes.of({
        'data-phi-focus': focusKey ?? 'chat-input',
        role: 'textbox',
        'aria-multiline': 'true',
        'aria-label': accessibleLabel,
        'aria-disabled': disabled ? 'true' : 'false',
        'data-phi-placeholder-kind': placeholderKind ?? 'default',
        spellcheck: 'true'
      }),
      EditorView.darkTheme.of(theme.palette.mode === 'dark'),
      createComposerTheme(theme)
    ],
    [placeholder, placeholderKind, disabled, accessibleLabel, focusKey, theme]
  )
}

function createReferencesPlugin(configuration: RefObject<EditorConfiguration>): Extension {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet

      constructor(view: EditorView) {
        this.decorations = referenceDecorations(view, configuration.current)
      }

      update(update: ViewUpdate): void {
        if (update.view.compositionStarted) {
          this.decorations = this.decorations.map(update.changes)
        } else if (
          update.docChanged ||
          update.selectionSet ||
          update.focusChanged ||
          update.transactions.some((transaction) =>
            transaction.effects.some((effect) => effect.is(refreshReferences))
          )
        ) {
          this.decorations = referenceDecorations(update.view, configuration.current)
        }
      }
    },
    {
      decorations: (plugin) => plugin.decorations,
      provide: (plugin) =>
        EditorView.atomicRanges.of((view) => view.plugin(plugin)?.decorations ?? Decoration.none)
    }
  )
}

function createComposerEventHandlers(
  configuration: RefObject<EditorConfiguration>,
  viewRef: RefObject<EditorView | null>,
  handle: ComposerTextEditorHandle
): Extension {
  return Prec.high(
    EditorView.domEventHandlers({
      keydown(event, view) {
        if (
          event.isComposing ||
          event.keyCode === 229 ||
          view.composing ||
          view.state.readOnly ||
          view.compositionStarted ||
          (event.target instanceof Element && event.target.closest('[data-phi-inline-reference]'))
        )
          return false
        return configuration.current.onKeyDown?.(event, handle) ?? false
      },
      paste: (event) => hasFilePayload(event.clipboardData),
      drop: (event) => hasFilePayload(event.dataTransfer),
      compositionend(_event, current) {
        queueMicrotask(() => {
          if (viewRef.current === current) current.dispatch({ effects: refreshReferences.of(null) })
        })
        return false
      }
    })
  )
}

function createComposerUpdateListener(configuration: RefObject<EditorConfiguration>): Extension {
  return EditorView.updateListener.of((update) => {
    const external = update.transactions.some((transaction) =>
      transaction.annotation(externalValue)
    )
    if (external) return
    const cursor = update.state.selection.main.head
    if (update.docChanged) configuration.current.onChange(update.state.doc.toString(), cursor)
    if (update.selectionSet || update.docChanged) configuration.current.onCursorChange?.(cursor)
  })
}

function focusCodeMirrorView(
  view: EditorView | null,
  config: EditorConfiguration,
  handoff: ComposerEditorHandoff | undefined,
  options?: FocusOptions
): void {
  if (!view) {
    if (!config.disabled) handoff?.queueFocus(options)
    return
  }
  view.contentDOM.focus(options)
  view.focus()
}

function selectCodeMirrorRange(
  view: EditorView | null,
  config: EditorConfiguration,
  handoff: ComposerEditorHandoff | undefined,
  from: number,
  to: number
): void {
  if (!view) {
    const range = handoff?.setSelectionRange(from, to)
    if (range) config.onCursorChange?.(range.to)
    return
  }
  const length = view.state.doc.length
  view.dispatch({
    selection: EditorSelection.range(
      Math.max(0, Math.min(from, length)),
      Math.max(0, Math.min(to, length))
    ),
    scrollIntoView: true
  })
}

function readValue(
  view: EditorView | null,
  config: EditorConfiguration,
  handoff?: ComposerEditorHandoff
): string {
  return view?.state.doc.toString() ?? handoff?.value ?? config.value
}

function readEdge(
  view: EditorView | null,
  handoff: ComposerEditorHandoff | undefined,
  edge: 'from' | 'to'
): number {
  return view
    ? view.state.selection.main[edge]
    : edge === 'from'
      ? (handoff?.selectionStart ?? 0)
      : (handoff?.selectionEnd ?? 0)
}

function replaceCodeMirrorRange(
  view: EditorView | null,
  config: EditorConfiguration,
  handoff: ComposerEditorHandoff | undefined,
  range: { from: number; to: number; text: string }
): void {
  const { from, to, text } = range
  if (!view) {
    const next = handoff?.replaceRange(from, to, text, Boolean(config.disabled))
    if (!next) return
    config.onChange(next.value, next.cursor)
    config.onCursorChange?.(next.cursor)
    return
  }
  if (view.state.readOnly) return
  const length = view.state.doc.length
  const start = Math.max(0, Math.min(from, to, length))
  const end = Math.max(start, Math.min(Math.max(from, to), length))
  view.dispatch({
    changes: { from: start, to: end, insert: text },
    selection: EditorSelection.cursor(start + text.length),
    scrollIntoView: true,
    userEvent: 'input'
  })
}

function applyInitialEditorHandoff(
  view: EditorView,
  config: EditorConfiguration,
  handoff: ComposerHandoffSnapshot | null
): void {
  const length = view.state.doc.length
  if (handoff?.selection) {
    view.dispatch({
      selection: EditorSelection.range(
        Math.max(0, Math.min(handoff.selection.from, length)),
        Math.max(0, Math.min(handoff.selection.to, length))
      ),
      scrollIntoView: true
    })
  } else if (config.autoFocus && !config.disabled) {
    view.dispatch({ selection: EditorSelection.cursor(length) })
  }
  if (!config.disabled && (handoff?.focus || config.autoFocus)) {
    view.contentDOM.focus(handoff?.focus?.options)
    view.focus()
  }
}

function syncExternalDocumentValue(view: EditorView, after: string): void {
  const before = view.state.doc.toString()
  if (before === after) return
  let from = 0
  let suffix = 0
  while (from < before.length && from < after.length && before[from] === after[from]) from++
  while (
    suffix < before.length - from &&
    suffix < after.length - from &&
    before[before.length - suffix - 1] === after[after.length - suffix - 1]
  )
    suffix++
  view.dispatch({
    changes: {
      from,
      to: before.length - suffix,
      insert: after.slice(from, after.length - suffix)
    },
    annotations: [externalValue.of(true), Transaction.addToHistory.of(false)]
  })
}

function mountCodeMirrorView(args: {
  parent: HTMLDivElement
  configuration: RefObject<EditorConfiguration>
  viewRef: RefObject<EditorView | null>
  appearance: Compartment
  historyCompartment: Compartment
  visualExtensions: Extension[]
  handle: ComposerTextEditorHandle
  initialHandoffRef?: RefObject<ComposerEditorHandoff>
}): EditorView {
  const view = new EditorView({
    parent: args.parent,
    state: EditorState.create({
      doc: args.configuration.current.value,
      extensions: [
        args.historyCompartment.of(history()),
        keymap.of([
          { key: 'Enter', run: insertNewline, shift: insertNewline },
          ...defaultKeymap,
          ...historyKeymap
        ]),
        EditorView.lineWrapping,
        createReferencesPlugin(args.configuration),
        args.appearance.of(args.visualExtensions),
        createComposerEventHandlers(args.configuration, args.viewRef, args.handle),
        createComposerUpdateListener(args.configuration)
      ]
    })
  })
  args.viewRef.current = view
  applyInitialEditorHandoff(
    view,
    args.configuration.current,
    args.initialHandoffRef?.current.consume() ?? null
  )
  return view
}

/** Rich references decorate the source document; editing and submission keep its original text. */
export function ComposerCodeMirrorEditor({
  inputRef,
  initialHandoffRef,
  ...props
}: ComposerCodeMirrorEditorProps): React.JSX.Element {
  useUiLanguage()
  const hostRef = useRef<HTMLDivElement | null>(null)
  const viewRef = useRef<EditorView | null>(null)
  const theme = useTheme()
  const configuration = useRef<EditorConfiguration>({ ...props, theme })
  const appearance = useRef(new Compartment())
  const historyCompartment = useRef(new Compartment())
  const prevResetKeyRef = useRef(props.resetKey)
  const visualExtensions = useComposerVisualExtensions(props, theme)
  const handle = useMemo<ComposerTextEditorHandle>(
    () => ({
      get value() {
        return readValue(viewRef.current, configuration.current, initialHandoffRef?.current)
      },
      get selectionStart() {
        return readEdge(viewRef.current, initialHandoffRef?.current, 'from')
      },
      get selectionEnd() {
        return readEdge(viewRef.current, initialHandoffRef?.current, 'to')
      },
      focus(options) {
        const handoff = initialHandoffRef?.current
        focusCodeMirrorView(viewRef.current, configuration.current, handoff, options)
      },
      setSelectionRange(from, to) {
        const handoff = initialHandoffRef?.current
        selectCodeMirrorRange(viewRef.current, configuration.current, handoff, from, to)
      },
      replaceRange(from, to, text) {
        const handoff = initialHandoffRef?.current
        replaceCodeMirrorRange(viewRef.current, configuration.current, handoff, { from, to, text })
      }
    }),
    [initialHandoffRef]
  )
  useImperativeHandle(inputRef, () => handle, [handle])

  // Native editor events must see the callbacks from the latest React commit.
  useLayoutEffect(() => {
    configuration.current = { ...props, theme }
  })
  useLayoutEffect(() => {
    viewRef.current?.dispatch({
      effects: [appearance.current.reconfigure(visualExtensions)]
    })
  }, [visualExtensions])
  useLayoutEffect(() => {
    viewRef.current?.dispatch({
      effects: [refreshReferences.of(null)]
    })
  }, [props.resources, props.resolveReferences, props.onOpenWebUrl])

  useEffect(() => {
    if (!hostRef.current) return undefined
    const view = mountCodeMirrorView({
      parent: hostRef.current,
      configuration,
      viewRef,
      appearance: appearance.current,
      historyCompartment: historyCompartment.current,
      visualExtensions,
      handle,
      initialHandoffRef
    })
    return () => {
      viewRef.current = null
      view.destroy()
    }
    // Configuration and theme updates reconfigure the persistent view above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [handle, initialHandoffRef])

  useLayoutEffect(() => {
    const view = viewRef.current
    const resetChanged = prevResetKeyRef.current !== props.resetKey
    prevResetKeyRef.current = props.resetKey
    if (!view) return
    syncExternalDocumentValue(view, props.value)
    if (resetChanged) {
      const end = view.state.doc.length
      view.dispatch({
        selection: EditorSelection.cursor(end),
        effects: [historyCompartment.current.reconfigure(history()), refreshReferences.of(null)],
        annotations: [externalValue.of(true), Transaction.addToHistory.of(false)]
      })
    }
  }, [props.resetKey, props.value])

  return (
    <Box
      ref={hostRef}
      data-phi-composer-editor="codemirror"
      data-phi-placeholder-kind={props.placeholderKind ?? 'default'}
      sx={{ width: '100%', minWidth: 0, cursor: 'text' }}
    />
  )
}
