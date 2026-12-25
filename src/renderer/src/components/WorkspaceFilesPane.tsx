import { memo } from 'react'
import { Box, Typography } from '@mui/material'
import { PhiIcons } from '../icons'
import { useUiLanguage } from '../lib/i18n'
import { windowUiCopy } from '../lib/windowUiCopy'
import type { DirectoryListing } from '../types'
import type { FileTreeActions } from '../features/file-preview/lib/fileTreeActions'
import type { FileDownloadState } from '../features/file-preview/lib/filePreviewState'
import { ResultDownloadStatus } from '../features/file-preview/components/ResultDownloadStatus'
import { ProjectFileTree } from '../features/file-preview/components/ProjectFileTree'

const DirectoryTreeIcon = PhiIcons.entity.directoryTree

export const WorkspaceFilesPane = memo(function WorkspaceFilesPane({
  rootPath,
  activePath,
  treeRevision,
  remoteConnectionUnavailable = false,
  onOpenFile,
  onSelectDirectory,
  onDropLocalPaths,
  onListDirectory,
  fileActions,
  downloadState,
  onCancelDownload
}: {
  rootPath?: string | null
  activePath?: string | null
  treeRevision: number
  remoteConnectionUnavailable?: boolean
  onOpenFile?: (path: string) => void
  onSelectDirectory?: (path: string) => void
  onDropLocalPaths?: (paths: string[], destinationPath: string) => void
  fileActions?: FileTreeActions
  downloadState?: FileDownloadState | null
  onCancelDownload?: () => void
  onListDirectory?: (path: string) => Promise<DirectoryListing>
}): React.JSX.Element {
  useUiLanguage()

  if (!rootPath || !onOpenFile || !onListDirectory) {
    return (
      <Box
        sx={{
          flex: 1,
          minHeight: 0,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          px: 2.5,
          textAlign: 'center'
        }}
      >
        <Box sx={{ maxWidth: 260 }}>
          <DirectoryTreeIcon sx={{ fontSize: 28, color: 'text.disabled', mb: 1 }} />
          <Typography variant="body2" sx={{ fontWeight: 800 }}>
            {windowUiCopy.noWorkspace}
          </Typography>
          <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.5 }}>
            {windowUiCopy.selectWorkspace}
          </Typography>
        </Box>
      </Box>
    )
  }

  return (
    <Box sx={{ flex: 1, minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      <ResultDownloadStatus state={downloadState} onCancel={onCancelDownload} />
      <ProjectFileTree
        key={`${rootPath}:${treeRevision}`}
        rootPath={rootPath}
        activePath={activePath ?? rootPath}
        cacheRevision={treeRevision}
        remoteConnectionUnavailable={remoteConnectionUnavailable}
        onOpenFile={onOpenFile}
        onSelectDirectory={onSelectDirectory}
        onDropLocalPaths={onDropLocalPaths}
        onListDirectory={onListDirectory}
        fileActions={fileActions}
        variant="standalone"
      />
    </Box>
  )
})
