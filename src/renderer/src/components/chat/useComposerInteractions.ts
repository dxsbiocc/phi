import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  type MouseEvent,
  type RefObject
} from 'react'
import { inlineReferenceInsertion } from '../../lib/composerReferences'
import {
  composeInputWithFileReferences,
  findActiveInputInvocationReference,
  mergeInputFileReferences,
  parseInputFileReferences
} from '../../lib/inputReferences'
import type { DirectoryListing, PromptAgentSummary, SkillSummary } from '../../types'
import { type ComposerTextEditorHandle } from './ComposerTextEditor'
import { useComposerFileDrop } from './useComposerFileDrop'
import { useInputFileReferenceMenu } from './useInputFileReferenceMenu'
import { useInputInvocationReferenceMenu } from './useInputInvocationReferenceMenu'

export type ComposerFileDropCallback = (
  cb: (
    paths: string[],
    target: { kind: 'chat-composer' | 'wrapper-input' | 'remote-file-tree'; path?: string }
  ) => void
) => () => void

export type UseComposerInteractionsOptions = {
  inputRef: RefObject<ComposerTextEditorHandle | null>
  value: string
  cwd: string
  skills: SkillSummary[]
  promptAgents: PromptAgentSummary[]
  disabled?: boolean
  fileDropEnabled?: boolean
  onChange: (value: string) => void
  onGetPathForInputFile?: (file: File) => string
  onInputFilesDropped?: ComposerFileDropCallback
  onListInputDirectory?: (path: string) => Promise<DirectoryListing>
  onKeyDown?: (event: KeyboardEvent, editor: ComposerTextEditorHandle) => boolean
}

export type ComposerInteractions = {
  fileReferences: string[]
  editorBody: string
  fileReferenceMenu: ReturnType<typeof useInputFileReferenceMenu>
  invocationReferenceMenu: ReturnType<typeof useInputInvocationReferenceMenu>
  insertReference: (reference: string) => void
  removeFileReference: (index: number) => void
  isDragActive: boolean
  dragHandlers: ReturnType<typeof useComposerFileDrop>['dragHandlers']
  focusInputFromComposerSurface: (event: MouseEvent<HTMLElement>) => void
  handleEditorChange: (nextBody: string, cursor: number) => void
  handleCursorChange: (cursor: number) => void
  handleKeyDown: (event: KeyboardEvent, editor: ComposerTextEditorHandle) => boolean
}

export function useComposerInteractions({
  inputRef,
  value,
  cwd,
  skills,
  promptAgents,
  disabled = false,
  fileDropEnabled = true,
  onChange,
  onGetPathForInputFile,
  onInputFilesDropped,
  onListInputDirectory,
  onKeyDown
}: UseComposerInteractionsOptions): ComposerInteractions {
  const parsedInput = useMemo(() => parseInputFileReferences(value), [value])
  const fileReferences = parsedInput.references
  const editorBody = parsedInput.body
  const latestInputRef = useRef(parsedInput)
  const disabledRef = useRef(disabled)
  const mountedRef = useRef(true)
  const focusRafRef = useRef<number | null>(null)

  const scheduleInputFocus = useCallback((callback: () => void): void => {
    if (focusRafRef.current !== null) {
      window.cancelAnimationFrame(focusRafRef.current)
    }
    focusRafRef.current = window.requestAnimationFrame(() => {
      focusRafRef.current = null
      if (!mountedRef.current || disabledRef.current) return
      callback()
    })
  }, [])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (focusRafRef.current !== null) {
        window.cancelAnimationFrame(focusRafRef.current)
        focusRafRef.current = null
      }
    }
  }, [])

  useLayoutEffect(() => {
    latestInputRef.current = parsedInput
    disabledRef.current = disabled
  })

  const applyFileReferenceInput = useCallback(
    (nextValue: string, cursor: number): void => {
      if (!mountedRef.current || disabledRef.current) return
      const parsedNextValue = parseInputFileReferences(nextValue)
      const nextReferences = mergeInputFileReferences(
        latestInputRef.current.references,
        parsedNextValue.references
      )
      latestInputRef.current = { references: nextReferences, body: parsedNextValue.body }
      const nextFullValue = composeInputWithFileReferences(nextReferences, parsedNextValue.body)
      onChange(nextFullValue)

      scheduleInputFocus(() => {
        const inputElement = inputRef.current
        inputElement?.focus({ preventScroll: true })
        const nextCursor = Math.min(cursor, parsedNextValue.body.length)
        inputElement?.setSelectionRange(nextCursor, nextCursor)
      })
    },
    [inputRef, onChange, scheduleInputFocus]
  )

  const applyInvocationReferenceInput = useCallback(
    (_nextBody: string, referenceText: string): void => {
      if (!mountedRef.current || disabledRef.current) return
      const editor = inputRef.current
      if (!editor) return
      const query = findActiveInputInvocationReference(editor.value, editor.selectionStart)
      const insertion = inlineReferenceInsertion(
        editor.value,
        query?.start ?? editor.selectionStart,
        query?.end ?? editor.selectionEnd,
        referenceText
      )
      editor.replaceRange(insertion.from, insertion.to, insertion.insert)
      editor.setSelectionRange(insertion.cursor, insertion.cursor)
      editor.focus({ preventScroll: true })
    },
    [inputRef]
  )

  const fileReferenceMenu = useInputFileReferenceMenu({
    input: editorBody,
    cwd,
    onListInputDirectory,
    onInsertReference: applyFileReferenceInput
  })

  const invocationReferenceMenu = useInputInvocationReferenceMenu({
    input: editorBody,
    skills,
    promptAgents,
    onInsertReference: applyInvocationReferenceInput
  })

  const insertReference = useCallback(
    (reference: string): void => {
      if (!mountedRef.current || disabledRef.current) return
      const parsed = parseInputFileReferences(reference)
      if (parsed.references.length && !parsed.body) {
        const nextReferences = mergeInputFileReferences(
          latestInputRef.current.references,
          parsed.references
        )
        const currentBody = latestInputRef.current.body
        latestInputRef.current = { references: nextReferences, body: currentBody }
        const next = composeInputWithFileReferences(nextReferences, currentBody)
        onChange(next)
        scheduleInputFocus(() => {
          inputRef.current?.focus({ preventScroll: true })
        })
        return
      }
      const editor = inputRef.current
      if (!editor) return
      const insertion = inlineReferenceInsertion(
        editor.value,
        editor.selectionStart,
        editor.selectionEnd,
        reference
      )
      editor.replaceRange(insertion.from, insertion.to, insertion.insert)
      editor.setSelectionRange(insertion.cursor, insertion.cursor)
      editor.focus({ preventScroll: true })
    },
    [inputRef, onChange, scheduleInputFocus]
  )

  const removeFileReference = useCallback(
    (index: number): void => {
      if (!mountedRef.current || disabledRef.current) return
      const nextReferences = latestInputRef.current.references.filter(
        (_, itemIndex) => itemIndex !== index
      )
      const currentBody = latestInputRef.current.body
      latestInputRef.current = { references: nextReferences, body: currentBody }
      const nextValue = composeInputWithFileReferences(nextReferences, currentBody)
      onChange(nextValue)
      scheduleInputFocus(() => {
        inputRef.current?.focus({ preventScroll: true })
      })
    },
    [inputRef, onChange, scheduleInputFocus]
  )

  const { isDragActive, dragHandlers } = useComposerFileDrop({
    cwd,
    enabled: fileDropEnabled && !disabled,
    onGetPathForFile: onGetPathForInputFile,
    onInputFilesDropped,
    onInsertReference: insertReference
  })

  const focusInputFromComposerSurface = useCallback(
    (event: MouseEvent<HTMLElement>): void => {
      if (disabledRef.current) return
      const target = event.target
      if (!(target instanceof HTMLElement)) {
        inputRef.current?.focus({ preventScroll: true })
        return
      }

      if (
        target.closest(
          'button, a, input, textarea, select, [contenteditable="true"], .cm-editor, [role="button"], [role="menuitem"], [aria-haspopup="true"], [data-phi-composer-surface-ignore="true"]'
        )
      ) {
        return
      }

      event.preventDefault()
      inputRef.current?.focus({ preventScroll: true })
    },
    [inputRef]
  )

  const handleEditorChange = useCallback(
    (nextBody: string, cursor: number): void => {
      if (!mountedRef.current || disabledRef.current) return
      const selection = { selectionStart: cursor }
      fileReferenceMenu.onInputChanged(selection)
      invocationReferenceMenu.onInputChanged(selection)
      const currentReferences = latestInputRef.current.references
      latestInputRef.current = { references: currentReferences, body: nextBody }
      onChange(composeInputWithFileReferences(currentReferences, nextBody))
    },
    [fileReferenceMenu, invocationReferenceMenu, onChange]
  )

  const handleCursorChange = useCallback(
    (cursor: number): void => {
      const selection = { selectionStart: cursor }
      fileReferenceMenu.onInputCursorChanged(selection)
      invocationReferenceMenu.onInputCursorChanged(selection)
    },
    [fileReferenceMenu, invocationReferenceMenu]
  )

  const handleKeyDown = useCallback(
    (event: KeyboardEvent, editor: ComposerTextEditorHandle): boolean => {
      if (disabledRef.current) return false
      const menuEvent = {
        key: event.key,
        nativeEvent: event,
        preventDefault: () => event.preventDefault()
      }
      if (fileReferenceMenu.onKeyDown(menuEvent)) {
        return true
      }
      if (!fileReferenceMenu.menuState && invocationReferenceMenu.onKeyDown(menuEvent)) {
        return true
      }
      return onKeyDown ? onKeyDown(event, editor) : false
    },
    [fileReferenceMenu, invocationReferenceMenu, onKeyDown]
  )

  return {
    fileReferences,
    editorBody,
    fileReferenceMenu,
    invocationReferenceMenu,
    insertReference,
    removeFileReference,
    isDragActive,
    dragHandlers,
    focusInputFromComposerSurface,
    handleEditorChange,
    handleCursorChange,
    handleKeyDown
  }
}
