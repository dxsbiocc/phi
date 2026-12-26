import { chatCopy } from '../lib/chatCopy'
import { useUiLanguage } from '../../../lib/i18n'
import { IconButton, Popover, Tooltip } from '@mui/material'
import { memo, useCallback, useId, useMemo, useState } from 'react'
import type { ContextUsageSnapshot } from '../../../../../shared/contextUsageTypes'
import {
  SCROLL_UNROLL_TIMEOUT,
  ScrollUnrollUpTransition
} from '../../../components/ScrollUnrollTransition'
import {
  compactComposerIconButtonSx,
  composerPopupPaperSx
} from '../../../components/chat/composerControlStyles'
import { contextUsageCategories } from '../lib/contextUsageBreakdown'
import { contextUsagePresentation } from '../lib/contextUsagePresentation'
import { ContextMeterDial } from './ContextMeterDial'
import { ContextUsageBreakdownPanel } from './ContextUsageBreakdownPanel'

const COMPACT_DIAL_SIZE = 22
const COMPACT_DIAL_TICKS = 24

const TRIGGER_BUTTON_SX = {
  ...compactComposerIconButtonSx,
  color: 'text.secondary',
  transition: 'transform 180ms cubic-bezier(0.22, 1, 0.36, 1)',
  '&:active': { transform: 'scale(0.94)' },
  '@media (prefers-reduced-motion: reduce)': { transition: 'none' }
} as const

const POPOVER_PAPER_SX = composerPopupPaperSx({
  borderRadius: '20px',
  mb: 1,
  overflow: 'hidden'
})

const POPOVER_SLOTS = { transition: ScrollUnrollUpTransition } as const
const POPOVER_ANCHOR_ORIGIN = { vertical: 'top', horizontal: 'right' } as const
const POPOVER_TRANSFORM_ORIGIN = { vertical: 'bottom', horizontal: 'right' } as const

function useContextUsagePopoverState(): {
  anchorEl: HTMLButtonElement | null
  open: boolean
  mounted: boolean
  close: () => void
  handleToggle: (event: React.MouseEvent<HTMLButtonElement>) => void
  handleExited: () => void
} {
  const [anchorEl, setAnchorEl] = useState<HTMLButtonElement | null>(null)
  const [open, setOpen] = useState(false)
  const mounted = open || anchorEl !== null
  const close = useCallback((): void => setOpen(false), [])
  const handleToggle = useCallback(
    (event: React.MouseEvent<HTMLButtonElement>): void => {
      if (open) {
        setOpen(false)
        return
      }
      setAnchorEl(event.currentTarget)
      setOpen(true)
    },
    [open]
  )
  const handleExited = useCallback((): void => setAnchorEl(null), [])
  return { anchorEl, open, mounted, close, handleToggle, handleExited }
}

interface ContextUsageIndicatorProps {
  usage: ContextUsageSnapshot | null
  loading: boolean
  compacting?: boolean
  compactDisabled?: boolean
  onCompact?: () => void
}

export const ContextUsageIndicator = memo(function ContextUsageIndicator({
  usage,
  loading,
  compacting = false,
  compactDisabled = false,
  onCompact
}: ContextUsageIndicatorProps): React.JSX.Element {
  useUiLanguage()
  const presentation = contextUsagePresentation(usage, loading)
  const categories = useMemo(() => contextUsageCategories(usage), [usage])
  const { anchorEl, open, mounted, close, handleToggle, handleExited } =
    useContextUsagePopoverState()
  const detailId = useId()
  const detailsLabel = chatCopy.contextUsageDetails
  const popoverSlotProps = useMemo(
    () => ({
      transition: { onExited: handleExited },
      paper: {
        id: detailId,
        role: 'dialog',
        'aria-label': detailsLabel,
        sx: POPOVER_PAPER_SX
      }
    }),
    [detailId, detailsLabel, handleExited]
  )

  return (
    <>
      <Tooltip
        title={chatCopy.valueClickForDetails(presentation.label)}
        placement="top"
        open={open ? false : undefined}
      >
        <IconButton
          type="button"
          size="small"
          aria-label={chatCopy.contextUsageValueClickForDetails(presentation.label)}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={open ? detailId : undefined}
          data-phi-context-usage={presentation.progress === null ? 'unavailable' : 'available'}
          onClick={handleToggle}
          sx={TRIGGER_BUTTON_SX}
        >
          <ContextMeterDial
            usage={usage}
            items={categories}
            size={COMPACT_DIAL_SIZE}
            tickCount={COMPACT_DIAL_TICKS}
            loading={loading}
            progressValue={presentation.progress}
          />
        </IconButton>
      </Tooltip>
      {mounted ? (
        <Popover
          open={open && Boolean(anchorEl)}
          anchorEl={anchorEl}
          onClose={close}
          slots={POPOVER_SLOTS}
          transitionDuration={SCROLL_UNROLL_TIMEOUT}
          anchorOrigin={POPOVER_ANCHOR_ORIGIN}
          transformOrigin={POPOVER_TRANSFORM_ORIGIN}
          slotProps={popoverSlotProps}
        >
          <ContextUsageBreakdownPanel
            usage={usage}
            loading={loading}
            compacting={compacting}
            compactDisabled={compactDisabled}
            onCompact={onCompact}
            onClose={close}
          />
        </Popover>
      ) : null}
    </>
  )
})
