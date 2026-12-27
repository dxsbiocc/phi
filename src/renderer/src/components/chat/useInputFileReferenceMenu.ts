import { chatCopy } from '../../features/chat/lib/chatCopy'
import { formatUserFacingError } from '../../lib/userFacingError'
import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  filterInputFileReferenceCandidates,
  findActiveInputFileReference,
  formatInputFileReferenceTarget,
  inputFileReferenceDirectoryPath,
  inputFileReferenceLeafQuery,
  replaceInputReferenceRange,
  type InputReferenceCursor,
  type InputReferenceKeyboardEvent
} from '../../lib/inputReferences'
import type { DirectoryListing, FileTreeEntry } from '../../types'
import type { InputFileReferenceMenuState } from './InputFileReferenceMenu'

type UseInputFileReferenceMenuOptions = {
  input: string
  cwd: string
  onListInputDirectory?: (path: string) => Promise<DirectoryListing>
  onInsertReference: (value: string, cursor: number) => void
}

type UseInputFileReferenceMenuResult = {
  menuState: InputFileReferenceMenuState | null
  highlightedIndex: number
  onHighlight: (index: number) => void
  onInputChanged: (inputElement: InputReferenceCursor | null) => void
  onInputCursorChanged: (inputElement: InputReferenceCursor | null) => void
  onKeyDown: (event: InputReferenceKeyboardEvent) => boolean
  onSelect: (entry: FileTreeEntry) => void
}

export function useInputFileReferenceMenu({
  input,
  cwd,
  onListInputDirectory,
  onInsertReference
}: UseInputFileReferenceMenuOptions): UseInputFileReferenceMenuResult {
  const [inputCursor, setInputCursor] = useState(() => input.length)
  const [dismissedReferenceKey, setDismissedReferenceKey] = useState<string | null>(null)
  const [loadedDirectoryState, setLoadedDirectoryState] = useState<
    | { status: 'ready'; directoryPath: string; entries: FileTreeEntry[] }
    | { status: 'error'; directoryPath: string; message: string }
    | null
  >(null)
  const [highlightedIndex, setHighlightedIndex] = useState(0)
  const effectiveInputCursor = Math.min(inputCursor, input.length)
  const activeQuery = useMemo(
    () => findActiveInputFileReference(input, effectiveInputCursor),
    [effectiveInputCursor, input]
  )
  const activeKey = activeQuery
    ? `${activeQuery.start}:${activeQuery.end}:${activeQuery.query}`
    : null
  const visibleQuery = activeKey && activeKey !== dismissedReferenceKey ? activeQuery : null
  const isMenuOpen = Boolean(visibleQuery)
  const directoryPath = visibleQuery
    ? inputFileReferenceDirectoryPath(cwd, visibleQuery.query)
    : null
  const leafQuery = visibleQuery ? inputFileReferenceLeafQuery(visibleQuery.query) : ''
  const menuState = useMemo<InputFileReferenceMenuState | null>(() => {
    if (!visibleQuery || !directoryPath || !onListInputDirectory) return null
    if (loadedDirectoryState?.directoryPath === directoryPath) {
      if (loadedDirectoryState.status === 'error') {
        return {
          status: 'error',
          query: visibleQuery.query,
          directoryPath,
          message: loadedDirectoryState.message
        }
      }
      return {
        status: 'ready',
        query: visibleQuery.query,
        directoryPath,
        entries: filterInputFileReferenceCandidates(loadedDirectoryState.entries, leafQuery)
      }
    }
    return {
      status: 'loading',
      query: visibleQuery.query,
      directoryPath
    }
  }, [directoryPath, leafQuery, loadedDirectoryState, onListInputDirectory, visibleQuery])

  useEffect(() => {
    if (!isMenuOpen || !directoryPath || !onListInputDirectory) {
      return undefined
    }

    let cancelled = false

    void onListInputDirectory(directoryPath)
      .then((listing) => {
        if (cancelled) return
        setLoadedDirectoryState({
          status: 'ready',
          directoryPath,
          entries: listing.entries
        })
      })
      .catch((error) => {
        if (cancelled) return
        setLoadedDirectoryState({
          status: 'error',
          directoryPath,
          message: formatUserFacingError(error, chatCopy.unableToReadDirectory)
        })
      })

    return () => {
      cancelled = true
    }
  }, [directoryPath, isMenuOpen, onListInputDirectory])

  const updateInputCursor = useCallback(
    (inputElement: InputReferenceCursor | null): void => {
      setInputCursor(inputElement?.selectionStart ?? input.length)
    },
    [input.length]
  )

  const handleInputChanged = useCallback(
    (inputElement: InputReferenceCursor | null): void => {
      setDismissedReferenceKey(null)
      setHighlightedIndex(0)
      updateInputCursor(inputElement)
    },
    [updateInputCursor]
  )

  const selectEntry = useCallback(
    (entry: FileTreeEntry): void => {
      if (!activeQuery) return

      const replacement = replaceInputReferenceRange(
        input,
        activeQuery,
        formatInputFileReferenceTarget(entry)
      )
      setLoadedDirectoryState(null)
      setDismissedReferenceKey(null)
      setHighlightedIndex(0)
      setInputCursor(replacement.cursor)
      onInsertReference(replacement.value, replacement.cursor)
    },
    [activeQuery, input, onInsertReference]
  )

  const handleKeyDown = useCallback(
    (event: InputReferenceKeyboardEvent): boolean => {
      if (event.nativeEvent.isComposing) return false
      if (!visibleQuery || !menuState) return false

      const entries = menuState.status === 'ready' ? menuState.entries : []

      if (event.key === 'Escape') {
        event.preventDefault()
        if (activeKey) {
          setDismissedReferenceKey(activeKey)
        }
        setLoadedDirectoryState(null)
        return true
      }

      if (entries.length === 0) return false

      if (event.key === 'ArrowDown') {
        event.preventDefault()
        setHighlightedIndex((index) => (index + 1) % entries.length)
        return true
      }

      if (event.key === 'ArrowUp') {
        event.preventDefault()
        setHighlightedIndex((index) => (index - 1 + entries.length) % entries.length)
        return true
      }

      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault()
        const selectedEntry = entries[Math.min(highlightedIndex, entries.length - 1)]
        if (selectedEntry) {
          selectEntry(selectedEntry)
        }
        return true
      }

      return false
    },
    [activeKey, highlightedIndex, menuState, selectEntry, visibleQuery]
  )

  return {
    menuState,
    highlightedIndex,
    onHighlight: setHighlightedIndex,
    onInputChanged: handleInputChanged,
    onInputCursorChanged: updateInputCursor,
    onKeyDown: handleKeyDown,
    onSelect: selectEntry
  }
}
