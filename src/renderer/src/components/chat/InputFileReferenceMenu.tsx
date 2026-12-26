import { chatCopy } from '../../features/chat/lib/chatCopy'
import { useUiLanguage } from '../../lib/i18n'
import {
  Box,
  CircularProgress,
  ListItemButton,
  ListItemIcon,
  ListItemText,
  Paper,
  Typography
} from '@mui/material'
import {
  forwardRef,
  memo,
  useMemo,
  type CSSProperties,
  type MouseEvent,
  type ReactNode
} from 'react'
import { directoryIconForPath, fileIconForPath } from '../../icons'
import type { FileTreeEntry } from '../../types'
import {
  composerPopupPaperSx,
  composerPopupRowSx,
  resolveComposerPopupMaxHeight
} from './composerControlStyles'

const FILE_ROW_SX = composerPopupRowSx({ minHeight: 36, gap: 0.75 })
const FILE_STATUS_ROW_SX = {
  px: 1.25,
  py: 0.75,
  minHeight: 34,
  fontSize: '0.82rem',
  display: 'flex',
  alignItems: 'center',
  gap: 1
} as const
const FILE_MENU_HEADER_SX = { px: 1, pt: 0.25, pb: 0.5 } as const
const FILE_MENU_TITLE_SX = {
  fontSize: '0.75rem',
  fontWeight: 700,
  letterSpacing: '0.01em'
} as const
const FILE_ROW_TEXT_SLOT_PROPS = {
  primary: { noWrap: true, sx: { fontSize: '0.825rem', fontWeight: 650 } },
  secondary: { noWrap: true, sx: { fontSize: '0.74rem' } }
} as const

function preventMouseDownDefault(event: MouseEvent): void {
  event.preventDefault()
}

export type InputFileReferenceMenuState =
  | { status: 'loading'; query: string; directoryPath: string }
  | { status: 'ready'; query: string; directoryPath: string; entries: FileTreeEntry[] }
  | { status: 'error'; query: string; directoryPath: string; message: string }

type InputFileReferenceMenuProps = {
  state: InputFileReferenceMenuState
  maxHeightPx?: number | null
  style?: CSSProperties
  highlightedIndex: number
  onHighlight: (index: number) => void
  onSelect: (entry: FileTreeEntry) => void
}

function InputFileReferenceStatusRow({ children }: { children: ReactNode }): React.JSX.Element {
  return (
    <Typography variant="body2" color="text.secondary" sx={FILE_STATUS_ROW_SX}>
      {children}
    </Typography>
  )
}

const InputFileReferenceRow = memo(function InputFileReferenceRow({
  entry,
  index,
  highlighted,
  onHighlight,
  onSelect
}: {
  entry: FileTreeEntry
  index: number
  highlighted: boolean
  onHighlight: (index: number) => void
  onSelect: (entry: FileTreeEntry) => void
}): React.JSX.Element {
  const iconMeta =
    entry.kind === 'directory'
      ? directoryIconForPath(entry.path, false)
      : fileIconForPath(entry.path)
  const EntryIcon = iconMeta.Icon
  const iconSx = useMemo(() => ({ minWidth: 28, color: iconMeta.color }), [iconMeta.color])

  return (
    <ListItemButton
      dense
      role="option"
      aria-selected={highlighted}
      selected={highlighted}
      title={entry.displayPath}
      onMouseEnter={() => onHighlight(index)}
      onMouseDown={preventMouseDownDefault}
      onClick={() => onSelect(entry)}
      sx={FILE_ROW_SX}
    >
      <ListItemIcon sx={iconSx}>
        <EntryIcon fontSize="small" />
      </ListItemIcon>
      <ListItemText
        primary={entry.name}
        secondary={entry.displayPath}
        slotProps={FILE_ROW_TEXT_SLOT_PROPS}
      />
    </ListItemButton>
  )
})

export const InputFileReferenceMenu = memo(
  forwardRef<HTMLDivElement, InputFileReferenceMenuProps>(function InputFileReferenceMenu(
    { state, maxHeightPx, style, highlightedIndex, onHighlight, onSelect },
    ref
  ): React.JSX.Element {
    useUiLanguage()
    const paperSx = useMemo(
      () =>
        composerPopupPaperSx({
          width: '100%',
          mb: 1,
          maxHeight: resolveComposerPopupMaxHeight(maxHeightPx),
          overflowY: 'auto',
          overscrollBehavior: 'contain',
          p: 0.75
        }),
      [maxHeightPx]
    )

    return (
      <Paper
        ref={ref}
        variant="outlined"
        role="listbox"
        aria-label={chatCopy.referenceFilesInTheCurrentWorkingDirectory}
        style={style}
        sx={paperSx}
      >
        <Box sx={FILE_MENU_HEADER_SX}>
          <Typography variant="caption" color="text.secondary" sx={FILE_MENU_TITLE_SX}>
            @{state.query || chatCopy.currentWorkingDirectory}
          </Typography>
        </Box>
        {state.status === 'loading' ? (
          <InputFileReferenceStatusRow>
            <CircularProgress size={14} color="inherit" />
            {chatCopy.loadingFiles}
          </InputFileReferenceStatusRow>
        ) : null}
        {state.status === 'error' ? (
          <InputFileReferenceStatusRow>{state.message}</InputFileReferenceStatusRow>
        ) : null}
        {state.status === 'ready' && state.entries.length === 0 ? (
          <InputFileReferenceStatusRow>{chatCopy.noMatchingFiles}</InputFileReferenceStatusRow>
        ) : null}
        {state.status === 'ready'
          ? state.entries.map((entry, index) => (
              <InputFileReferenceRow
                key={entry.path}
                entry={entry}
                index={index}
                highlighted={index === highlightedIndex}
                onHighlight={onHighlight}
                onSelect={onSelect}
              />
            ))
          : null}
      </Paper>
    )
  })
)
