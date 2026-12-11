import { useCallback, useEffect, useRef, useState, type DragEvent } from 'react'
import {
  formatInputFileReferences,
  inputFileReferencePathsFromDroppedFiles
} from '../../lib/inputReferences'

type ComposerFileDropHandlers = {
  onDragEnter: (event: DragEvent<HTMLElement>) => void
  onDragOver: (event: DragEvent<HTMLElement>) => void
  onDragLeave: (event: DragEvent<HTMLElement>) => void
  onDrop: (event: DragEvent<HTMLElement>) => void
}

export type ComposerFileDropState = {
  isDragActive: boolean
  dragHandlers: ComposerFileDropHandlers
}

export function useComposerFileDrop({
  cwd,
  enabled = true,
  onGetPathForFile,
  onInputFilesDropped,
  onInsertReference
}: {
  cwd: string
  enabled?: boolean
  onGetPathForFile?: (file: File) => string
  onInputFilesDropped?: (
    cb: (
      paths: string[],
      target: { kind: 'chat-composer' | 'wrapper-input' | 'remote-file-tree'; path?: string }
    ) => void
  ) => () => void
  onInsertReference: (reference: string) => void
}): ComposerFileDropState {
  const [isDragActive, setIsDragActive] = useState(false)
  const [prevEnabled, setPrevEnabled] = useState(enabled)
  if (enabled !== prevEnabled) {
    setPrevEnabled(enabled)
    if (!enabled && isDragActive) setIsDragActive(false)
  }
  const dragDepthRef = useRef(0)

  const resetDragState = useCallback((): void => {
    dragDepthRef.current = 0
    setIsDragActive(false)
  }, [])

  useEffect(() => {
    if (!enabled) {
      dragDepthRef.current = 0
    }
  }, [enabled])

  const insertDroppedFileReferences = useCallback(
    (files: File[]): void => {
      const paths = inputFileReferencePathsFromDroppedFiles(files, onGetPathForFile)
      const reference = formatInputFileReferences(paths, cwd)
      if (reference) {
        onInsertReference(reference)
      }
    },
    [cwd, onGetPathForFile, onInsertReference]
  )
  const insertDroppedFilePaths = useCallback(
    (paths: string[]): void => {
      const reference = formatInputFileReferences(paths, cwd)
      if (reference) {
        onInsertReference(reference)
      }
    },
    [cwd, onInsertReference]
  )

  useEffect(() => {
    if (!enabled || !onInputFilesDropped) return undefined

    return onInputFilesDropped((paths, target) => {
      if (target.kind !== 'chat-composer') return
      if (paths.length === 0) return
      resetDragState()
      insertDroppedFilePaths(paths)
    })
  }, [enabled, insertDroppedFilePaths, onInputFilesDropped, resetDragState])

  const onDragEnter = useCallback(
    (event: DragEvent<HTMLElement>): void => {
      if (!enabled || !dataTransferHasFiles(event.dataTransfer)) return
      event.preventDefault()
      event.stopPropagation()
      event.dataTransfer.dropEffect = 'copy'
      dragDepthRef.current += 1
      setIsDragActive(true)
    },
    [enabled]
  )

  const onDragOver = useCallback(
    (event: DragEvent<HTMLElement>): void => {
      if (!enabled || !dataTransferHasFiles(event.dataTransfer)) return
      event.preventDefault()
      event.stopPropagation()
      event.dataTransfer.dropEffect = 'copy'
      setIsDragActive(true)
    },
    [enabled]
  )

  const onDragLeave = useCallback(
    (event: DragEvent<HTMLElement>): void => {
      if (!enabled || !dataTransferHasFiles(event.dataTransfer)) return
      event.preventDefault()
      event.stopPropagation()
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
      if (dragDepthRef.current === 0) {
        setIsDragActive(false)
      }
    },
    [enabled]
  )

  const onDrop = useCallback(
    (event: DragEvent<HTMLElement>): void => {
      if (!enabled || !dataTransferHasFiles(event.dataTransfer)) return
      event.preventDefault()
      event.stopPropagation()
      const files = Array.from(event.dataTransfer.files)
      resetDragState()
      insertDroppedFileReferences(files)
    },
    [enabled, insertDroppedFileReferences, resetDragState]
  )

  return {
    isDragActive: enabled && isDragActive,
    dragHandlers: {
      onDragEnter,
      onDragOver,
      onDragLeave,
      onDrop
    }
  }
}

function dataTransferHasFiles(dataTransfer: DataTransfer): boolean {
  const types = Array.from(dataTransfer.types)
  if (types.includes('Files')) return true
  return Array.from(dataTransfer.items).some((item) => item.kind === 'file')
}
