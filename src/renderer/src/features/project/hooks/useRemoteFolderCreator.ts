import { useCallback, useRef, useState } from 'react'

import { projectCopy } from '../lib/projectCopy'
import { formatUserFacingError } from '../../../lib/userFacingError'
import { resolveRemoteNewFolderDraft, validateRemoteFolderName } from '../lib/remoteNewFolderDraft'

export interface RemoteFolderCreatorController {
  isOpen: boolean
  parentPath: string
  folderName: string
  busy: boolean
  error: string
  open: () => void
  close: () => void
  setParentOnTreeSelect: (path: string) => void
  setFolderName: (value: string) => void
  submit: () => Promise<void>
}

export function useRemoteFolderCreator({
  hostProfileId,
  selectedPath,
  locatedPath,
  onCreated
}: {
  hostProfileId: string
  selectedPath: string
  locatedPath: string
  onCreated: (result: { parentPath: string; path: string; requestedParent: string }) => void
}): RemoteFolderCreatorController {
  const [isOpen, setIsOpen] = useState(false)
  const [parentPath, setParentPath] = useState('/')
  const [folderName, setFolderNameState] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const requestIdRef = useRef(0)

  const open = useCallback(() => {
    const draft = resolveRemoteNewFolderDraft(selectedPath, locatedPath)
    setParentPath(draft.parentPath)
    setFolderNameState(draft.initialName)
    setError('')
    setIsOpen(true)
  }, [locatedPath, selectedPath])

  const close = useCallback(() => {
    if (busy) return
    setIsOpen(false)
    setError('')
  }, [busy])

  const setParentOnTreeSelect = useCallback(
    (path: string) => {
      if (!isOpen || busy) return
      setParentPath(path)
      setError('')
    },
    [busy, isOpen]
  )

  const setFolderName = useCallback((value: string) => {
    setFolderNameState(value)
    setError('')
  }, [])

  const submit = useCallback(async () => {
    if (busy) return
    const validation = validateRemoteFolderName(folderName)
    if (validation) return setError(validation)
    const name = folderName.trim()
    const requestedParent = parentPath
    const requestId = ++requestIdRef.current
    setBusy(true)
    setError('')
    try {
      const created = await window.api.createRemoteProjectDirectory({
        hostProfileId,
        parentPath: requestedParent,
        name
      })
      if (requestId !== requestIdRef.current) return
      setIsOpen(false)
      setFolderNameState('')
      onCreated({ parentPath: created.parentPath, path: created.path, requestedParent })
    } catch (cause) {
      if (requestId !== requestIdRef.current) return
      setError(formatUserFacingError(cause, projectCopy.unableToCreateFolderTryAgain))
    } finally {
      if (requestId === requestIdRef.current) setBusy(false)
    }
  }, [busy, folderName, hostProfileId, onCreated, parentPath])

  return {
    isOpen,
    parentPath,
    folderName,
    busy,
    error,
    open,
    close,
    setParentOnTreeSelect,
    setFolderName,
    submit
  }
}
