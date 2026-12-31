import { glassInsetSurfaceSx } from '../../../lib/minimalGlassStyles'
import { projectCopy } from '../lib/projectCopy'
import { useUiLanguage } from '../../../lib/i18n'
import { Box, Button, IconButton, Stack, TextField, Tooltip } from '@mui/material'
import { useCallback, useEffect, useRef, useState } from 'react'

import type { RemoteDirectoryListing } from '../../../../../shared/remoteDirectoryBrowser'
import { PhiIcons } from '../../../icons'
import type { DirectoryListing } from '../../../types'
import { ProjectFileTree } from '../../file-preview/components/ProjectFileTree'
import {
  normalizeAbsoluteTreePath,
  resolveFuzzyTreePath
} from '../../file-preview/lib/fileTreeReveal'
import { useRemoteFolderCreator } from '../hooks/useRemoteFolderCreator'
import { projectFieldSx, projectToolbarButtonSx } from '../lib/projectControlStyles'
import { RemoteNewFolderBar } from './RemoteNewFolderBar'

const AddIcon = PhiIcons.action.add
const RefreshIcon = PhiIcons.action.refresh
const DIRECTORY_REVEAL_DELAY_MS = 400

function directoryListing(result: RemoteDirectoryListing): DirectoryListing {
  return {
    path: result.path,
    name: result.path === '/' ? '/' : (result.path.split('/').filter(Boolean).pop() ?? result.path),
    displayPath: result.path,
    rootPath: '/',
    rootLabel: '/',
    entries: result.directories.map((entry) => ({
      path: entry.path,
      name: entry.name,
      displayPath: entry.path,
      kind: 'directory'
    })),
    truncated: result.truncated
  }
}

export function RemoteDirectoryTree({
  hostProfileId,
  selectedPath,
  onSelectPath
}: {
  hostProfileId: string
  selectedPath: string
  onSelectPath: (path: string) => void
}): React.JSX.Element {
  useUiLanguage()
  const [locatedPath, setLocatedPath] = useState(
    () => normalizeAbsoluteTreePath(selectedPath) ?? ''
  )
  const [reloadRequest, setReloadRequest] = useState<{ path: string; token: number } | null>(null)
  const [cacheRevision, setCacheRevision] = useState(0)
  const listingRequestsRef = useRef(new Map<string, Promise<DirectoryListing>>())
  const resolutionRef = useRef(0)
  const reloadTokenRef = useRef(0)

  const handleRefresh = useCallback(() => {
    listingRequestsRef.current.clear()
    setCacheRevision((current) => current + 1)
  }, [])

  const handleFolderCreated = useCallback(
    ({
      parentPath,
      path,
      requestedParent
    }: {
      parentPath: string
      path: string
      requestedParent: string
    }) => {
      listingRequestsRef.current.delete(`${hostProfileId}\0${requestedParent}`)
      listingRequestsRef.current.delete(`${hostProfileId}\0${parentPath}`)
      setReloadRequest({ path: parentPath, token: ++reloadTokenRef.current })
      setLocatedPath(path)
      onSelectPath(path)
    },
    [hostProfileId, onSelectPath]
  )

  const folderCreator = useRemoteFolderCreator({
    hostProfileId,
    selectedPath,
    locatedPath,
    onCreated: handleFolderCreated
  })

  const listDirectory = useCallback(
    (path: string): Promise<DirectoryListing> => {
      const key = `${hostProfileId}\0${path}`
      const existing = listingRequestsRef.current.get(key)
      if (existing) return existing
      const request = window.api
        .listRemoteProjectDirectories({
          hostProfileId,
          path
        })
        .then(directoryListing)
        .finally(() => {
          if (listingRequestsRef.current.get(key) === request) {
            listingRequestsRef.current.delete(key)
          }
        })
      listingRequestsRef.current.set(key, request)
      return request
    },
    [hostProfileId]
  )

  useEffect(() => {
    const resolution = ++resolutionRef.current
    const timer = window.setTimeout(() => {
      const normalized = normalizeAbsoluteTreePath(selectedPath)
      if (!normalized) {
        setLocatedPath('')
        return
      }
      void resolveFuzzyTreePath(normalized, async (path) => {
        const listing = await listDirectory(path)
        return listing.entries.map((entry) => ({ name: entry.name, path: entry.path }))
      })
        .then((path) => {
          if (resolution === resolutionRef.current) setLocatedPath(path)
        })
        .catch(() => {
          // ProjectFileTree renders transport and permission failures at the exact directory row.
        })
    }, DIRECTORY_REVEAL_DELAY_MS)
    return () => {
      resolutionRef.current += 1
      window.clearTimeout(timer)
    }
  }, [listDirectory, selectedPath])

  const inputPathIsInvalid = Boolean(selectedPath) && !normalizeAbsoluteTreePath(selectedPath)

  return (
    <Stack spacing={1}>
      <TextField
        size="small"
        fullWidth
        label={projectCopy.projectDirectoryOnServer}
        value={selectedPath}
        onChange={(event) => onSelectPath(event.target.value)}
        placeholder="/cluster/lab/project"
        error={inputPathIsInvalid}
        helperText={
          inputPathIsInvalid ? projectCopy.enterAnAbsoluteServerPathStartingWith : undefined
        }
        sx={projectFieldSx}
      />
      <Box
        sx={(theme) => ({
          ...glassInsetSurfaceSx(theme),
          height: folderCreator.isOpen ? 308 : 248,
          minHeight: 210,
          borderRadius: '14px',
          bgcolor:
            theme.palette.mode === 'dark'
              ? 'rgba(255, 255, 255, 0.045)'
              : 'rgba(255, 255, 255, 0.28)'
        })}
      >
        <ProjectFileTree
          key={hostProfileId}
          rootPath="/"
          activePath={locatedPath}
          genericDirectoryIcons
          onOpenFile={() => undefined}
          onSelectDirectory={(path) => {
            setLocatedPath(path)
            onSelectPath(path)
            folderCreator.setParentOnTreeSelect(path)
          }}
          onListDirectory={listDirectory}
          cacheRevision={cacheRevision}
          reloadRequest={reloadRequest}
          revealPath={locatedPath}
          searchPlaceholder={projectCopy.filterFolders}
          stateKey={`remote-project:${hostProfileId}`}
          toolbarAction={
            <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center', flexShrink: 0 }}>
              <Tooltip title={projectCopy.refreshFolders}>
                <IconButton
                  size="small"
                  aria-label={projectCopy.refreshFolders}
                  onClick={handleRefresh}
                  sx={{
                    width: 30,
                    height: 30,
                    borderRadius: '8px',
                    border: 1,
                    borderColor: 'divider',
                    color: 'text.secondary',
                    '&:hover': {
                      borderColor: 'text.primary',
                      color: 'text.primary',
                      bgcolor: 'action.hover'
                    }
                  }}
                >
                  <RefreshIcon size={14} />
                </IconButton>
              </Tooltip>
              <Button
                size="small"
                variant="outlined"
                color="inherit"
                startIcon={<AddIcon size={15} />}
                onClick={folderCreator.open}
                sx={{
                  ...projectToolbarButtonSx,
                  borderColor: 'divider',
                  color: 'text.primary',
                  '&:hover': {
                    borderColor: 'text.primary',
                    bgcolor: 'action.hover'
                  }
                }}
              >
                {projectCopy.newFolder}
              </Button>
            </Stack>
          }
          subHeader={
            folderCreator.isOpen ? (
              <RemoteNewFolderBar
                parentPath={folderCreator.parentPath}
                folderName={folderCreator.folderName}
                busy={folderCreator.busy}
                error={folderCreator.error}
                onFolderNameChange={folderCreator.setFolderName}
                onSubmit={() => void folderCreator.submit()}
                onCancel={folderCreator.close}
              />
            ) : null
          }
          variant="standalone"
        />
      </Box>
    </Stack>
  )
}
