import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction
} from 'react'

import { updateNotebookCell, type NotebookDocument } from '../../../../../shared/notebookDocument'
import type { AnalysisNotebookCompletionResult, AnalysisNotebookFile } from '../../../types'
import type { SyntaxLanguage } from '../../../lib/syntaxHighlight'
import type { NotebookCanvasProps } from '../lib/notebookCanvasTypes'
import { notebookSyntaxLanguage } from '../lib/notebookViewModel'

import { formatUserFacingError } from '../../../lib/userFacingError'
type NotebookSourceServicesOptions = {
  notebookFile?: AnalysisNotebookFile | null
  draftDocument: NotebookDocument | null
  setDraftDocument: Dispatch<SetStateAction<NotebookDocument | null>>
  onCompleteNotebookCell?: NotebookCanvasProps['onCompleteNotebookCell']
  onFormatNotebookCell?: NotebookCanvasProps['onFormatNotebookCell']
}

export type NotebookSourceServices = {
  canUseCompletionProvider: boolean
  formattingError: string | null
  isFormattingNotebook: boolean
  onCompleteCellSource: (
    cellId: string,
    source: string,
    cursorPosition: number
  ) => Promise<AnalysisNotebookCompletionResult | null>
  onFormatCellSource: (cellId: string, source: string, language?: SyntaxLanguage) => Promise<void>
  onFormatNotebook: () => Promise<void>
}

export function useNotebookSourceServices({
  notebookFile,
  draftDocument,
  setDraftDocument,
  onCompleteNotebookCell,
  onFormatNotebookCell
}: NotebookSourceServicesOptions): NotebookSourceServices {
  const [formattingError, setFormattingError] = useState<string | null>(null)
  const [isFormattingNotebook, setIsFormattingNotebook] = useState(false)
  const canUseCompletionProvider = Boolean(notebookFile && draftDocument && onCompleteNotebookCell)
  const latestRef = useRef({
    notebookFile,
    draftDocument,
    onCompleteNotebookCell,
    onFormatNotebookCell
  })
  useLayoutEffect(() => {
    latestRef.current = {
      notebookFile,
      draftDocument,
      onCompleteNotebookCell,
      onFormatNotebookCell
    }
  }, [draftDocument, notebookFile, onCompleteNotebookCell, onFormatNotebookCell])

  const onCompleteCellSource = useCallback(
    async (
      cellId: string,
      source: string,
      cursorPosition: number
    ): Promise<AnalysisNotebookCompletionResult | null> => {
      const {
        notebookFile: currentFile,
        draftDocument: currentDocument,
        onCompleteNotebookCell: complete
      } = latestRef.current
      if (!currentFile || !currentDocument || !complete) {
        return null
      }
      return complete(currentFile, currentDocument, cellId, source, cursorPosition)
    },
    []
  )

  const onFormatCellSource = useCallback(
    async (cellId: string, source: string, language?: SyntaxLanguage): Promise<void> => {
      const {
        notebookFile: currentFile,
        draftDocument: currentDocument,
        onFormatNotebookCell: format
      } = latestRef.current
      if (!currentFile || !currentDocument || !format) return
      const targetPath = currentFile.path
      setFormattingError(null)
      try {
        const result = await format(currentFile, currentDocument, cellId, source, language)
        if (latestRef.current.notebookFile?.path !== targetPath) return
        if (result.message && result.formatter === 'none') {
          setFormattingError(result.message)
        }
        if (!result.changed) return
        setDraftDocument((document) => {
          if (!document || latestRef.current.notebookFile?.path !== targetPath) return document
          const currentCell = document.cells.find((candidate) => candidate.id === cellId)
          if (!currentCell || currentCell.source !== source) return document
          return updateNotebookCell(document, cellId, { source: result.source })
        })
      } catch (error) {
        if (latestRef.current.notebookFile?.path === targetPath) {
          setFormattingError(formatUserFacingError(error))
        }
      }
    },
    [setDraftDocument]
  )

  const onFormatNotebook = useCallback(async (): Promise<void> => {
    if (!draftDocument || !notebookFile || !onFormatNotebookCell || isFormattingNotebook) return
    const targetPath = notebookFile.path
    setIsFormattingNotebook(true)
    setFormattingError(null)
    try {
      let workingDocument = draftDocument
      let lastMessage: string | undefined
      const formattedByCellId = new Map<string, { original: string; formatted: string }>()
      const language = notebookSyntaxLanguage(draftDocument)
      for (const cell of draftDocument.cells) {
        if (cell.cellType !== 'code') continue
        if (latestRef.current.notebookFile?.path !== targetPath) return
        const result = await onFormatNotebookCell(
          notebookFile,
          workingDocument,
          cell.id,
          cell.source,
          language
        )
        if (latestRef.current.notebookFile?.path !== targetPath) return
        if (result.message && result.formatter === 'none') {
          lastMessage = result.message
        }
        if (result.changed) {
          workingDocument = updateNotebookCell(workingDocument, cell.id, { source: result.source })
          formattedByCellId.set(cell.id, { original: cell.source, formatted: result.source })
        }
      }
      if (latestRef.current.notebookFile?.path !== targetPath) return
      if (formattedByCellId.size > 0) {
        setDraftDocument((current) => {
          if (!current || latestRef.current.notebookFile?.path !== targetPath) return current
          let updated = current
          for (const [cellId, change] of formattedByCellId) {
            const liveCell = updated.cells.find((candidate) => candidate.id === cellId)
            if (liveCell && liveCell.source === change.original) {
              updated = updateNotebookCell(updated, cellId, { source: change.formatted })
            }
          }
          return updated
        })
      } else if (lastMessage) {
        setFormattingError(lastMessage)
      }
    } catch (error) {
      if (latestRef.current.notebookFile?.path === targetPath) {
        setFormattingError(formatUserFacingError(error))
      }
    } finally {
      setIsFormattingNotebook(false)
    }
  }, [draftDocument, isFormattingNotebook, notebookFile, onFormatNotebookCell, setDraftDocument])

  return {
    canUseCompletionProvider,
    formattingError,
    isFormattingNotebook,
    onCompleteCellSource,
    onFormatCellSource,
    onFormatNotebook
  }
}
