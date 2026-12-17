import { filePreviewCopy } from '../lib/filePreviewUiCopy'
import { useUiLanguage } from '../../../lib/i18n'
import { Box, IconButton, Typography } from '@mui/material'
import type { KeyboardEvent, MouseEvent } from 'react'
import {
  PhiIcons,
  directoryIconForPath,
  fileIconForPath,
  genericDirectoryIcon
} from '../../../icons'
import type { FileTreeEntry } from '../../../types'
import {
  fileTreeRowBgColor,
  fileTreeRowBoxShadow,
  fileTreeRowHoverBgColor,
  fileTreeRowPresentation,
  type FileTreeRowVisualState
} from '../lib/fileTreeSelection'
import { FileTreeLoadingIndicator } from './FileTreeStatusRows'

const CollapseIcon = PhiIcons.action.expand
const ExpandIcon = PhiIcons.action.back

export function FileTreeRow({
  entry,
  depth,
  isExpanded,
  isActive,
  visualState,
  isLoading = false,
  genericDirectoryIcons = false,
  localDropTargetPath,
  onClick,
  onContextMenu,
  onKeyDown,
  onDownload
}: {
  entry: FileTreeEntry
  depth: number
  isExpanded: boolean
  isActive: boolean
  visualState?: FileTreeRowVisualState
  isLoading?: boolean
  genericDirectoryIcons?: boolean
  localDropTargetPath?: string
  onClick: () => void
  onContextMenu?: (event: MouseEvent<HTMLElement>) => void
  onKeyDown?: (event: KeyboardEvent<HTMLElement>) => void
  onDownload?: () => void
}): React.JSX.Element {
  useUiLanguage()
  const presentation = fileTreeRowPresentation(isActive, visualState)
  const isDirectory = entry.kind === 'directory'
  const entryIcon = isDirectory
    ? genericDirectoryIcons
      ? genericDirectoryIcon(isExpanded)
      : directoryIconForPath(entry.path, isExpanded)
    : fileIconForPath(entry.path)
  const EntryIcon = entryIcon.Icon
  const ChevronIcon = isExpanded ? CollapseIcon : ExpandIcon

  return (
    <Box
      onContextMenu={onContextMenu}
      onKeyDown={onKeyDown}
      sx={{
        display: 'flex',
        alignItems: 'center',
        minWidth: 0,
        width: '100%',
        borderRadius: 1,
        bgcolor: (theme) => fileTreeRowBgColor(theme, presentation.visualState),
        boxShadow: (theme) => fileTreeRowBoxShadow(theme, presentation.visualState),
        '&:hover': {
          bgcolor: (theme) => fileTreeRowHoverBgColor(theme, presentation.visualState)
        },
        '&:hover .phi-file-download': {
          opacity: 1,
          pointerEvents: 'auto'
        }
      }}
    >
      <Box
        component="button"
        type="button"
        data-phi-file-kind={entryIcon.kind}
        data-phi-file-path={entry.path}
        data-phi-file-selected={presentation.selectedAttr}
        data-phi-file-context-target={presentation.contextTargetAttr}
        data-phi-file-drop-target={localDropTargetPath ? 'remote-file-tree' : undefined}
        data-phi-file-drop-path={localDropTargetPath}
        aria-current={presentation.currentAttr}
        aria-busy={isLoading || undefined}
        onClick={onClick}
        sx={{
          flex: 1,
          maxWidth: '100%',
          minWidth: 0,
          boxSizing: 'border-box',
          minHeight: 32,
          px: 1,
          py: 0.45,
          pl: 1 + depth * 1.75,
          border: 0,
          borderRadius: 1,
          bgcolor: 'transparent',
          color: presentation.textColor,
          display: 'flex',
          alignItems: 'center',
          gap: 0.75,
          font: 'inherit',
          textAlign: 'left',
          cursor: 'pointer',
          '&:focus-visible': {
            outline: '2px solid',
            outlineColor: 'primary.main',
            outlineOffset: -2
          }
        }}
      >
        {isDirectory ? (
          <ChevronIcon fontSize="small" sx={{ color: 'text.secondary' }} />
        ) : (
          <Box sx={{ width: '1.25rem', flexShrink: 0 }} />
        )}
        <EntryIcon
          fontSize="small"
          sx={{ color: entryIcon.color, opacity: isDirectory ? 0.9 : 1 }}
        />
        <Typography
          variant="body2"
          sx={{
            minWidth: 0,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            fontWeight: presentation.fontWeight,
            fontFamily: entry.name.startsWith('.') ? 'var(--font-mono)' : undefined
          }}
        >
          {entry.name}
        </Typography>
        {isLoading && <FileTreeLoadingIndicator label={entry.name} />}
      </Box>
      {onDownload && (
        <IconButton
          size="small"
          className="phi-file-download"
          aria-label={filePreviewCopy.downloadNamed(entry.name)}
          onClick={onDownload}
          sx={{
            opacity: 0,
            pointerEvents: 'none',
            width: 26,
            height: 26,
            mr: 0.5,
            flexShrink: 0,
            color: 'text.secondary',
            '@media (hover: none)': { opacity: 1, pointerEvents: 'auto' }
          }}
        >
          <PhiIcons.action.download sx={{ fontSize: 16 }} />
        </IconButton>
      )}
    </Box>
  )
}
