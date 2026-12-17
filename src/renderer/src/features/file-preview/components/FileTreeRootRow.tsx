import { Box, Typography } from '@mui/material'
import { PhiIcons, directoryIconForPath } from '../../../icons'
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

export function FileTreeRootRow({
  rootPath,
  rootName,
  isExpanded,
  isActive,
  visualState,
  isLoading = false,
  localDropTargetPath,
  onToggle
}: {
  rootPath: string
  rootName: string
  rootDisplayPath?: string
  isExpanded: boolean
  isActive: boolean
  visualState?: FileTreeRowVisualState
  isLoading?: boolean
  localDropTargetPath?: string
  onToggle: () => void
}): React.JSX.Element {
  const presentation = fileTreeRowPresentation(isActive, visualState, true)
  const RootChevronIcon = isExpanded ? CollapseIcon : ExpandIcon
  const rootIcon = directoryIconForPath(rootPath, isExpanded, true)
  const RootFolderIcon = rootIcon.Icon

  return (
    <Box
      component="button"
      type="button"
      data-phi-file-tree-root="true"
      data-phi-file-kind="directory"
      data-phi-file-selected={presentation.selectedAttr}
      data-phi-file-context-target={presentation.contextTargetAttr}
      data-phi-file-drop-target={localDropTargetPath ? 'remote-file-tree' : undefined}
      data-phi-file-drop-path={localDropTargetPath}
      aria-expanded={isExpanded}
      aria-current={presentation.currentAttr}
      aria-busy={isLoading || undefined}
      onClick={onToggle}
      sx={{
        width: '100%',
        maxWidth: '100%',
        minWidth: 0,
        boxSizing: 'border-box',
        minHeight: 34,
        px: 1,
        py: 0.45,
        border: 0,
        borderRadius: 1,
        bgcolor: (theme) => fileTreeRowBgColor(theme, presentation.visualState),
        boxShadow: (theme) => fileTreeRowBoxShadow(theme, presentation.visualState),
        color: presentation.textColor,
        display: 'flex',
        alignItems: 'center',
        gap: 0.75,
        font: 'inherit',
        textAlign: 'left',
        cursor: 'pointer',
        '&:hover': {
          bgcolor: (theme) => fileTreeRowHoverBgColor(theme, presentation.visualState)
        },
        '&:focus-visible': {
          outline: '2px solid',
          outlineColor: 'primary.main',
          outlineOffset: -2
        }
      }}
    >
      <RootChevronIcon fontSize="small" sx={{ color: 'text.secondary' }} />
      <RootFolderIcon fontSize="small" sx={{ color: rootIcon.color }} />
      <Typography
        variant="body2"
        sx={{
          minWidth: 0,
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
          fontWeight: presentation.fontWeight
        }}
      >
        {rootName}
      </Typography>
      {isLoading && <FileTreeLoadingIndicator label={rootName} />}
    </Box>
  )
}
