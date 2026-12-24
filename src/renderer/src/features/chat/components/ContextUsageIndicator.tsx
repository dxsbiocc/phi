import { chatCopy } from '../lib/chatCopy'
import { useUiLanguage } from '../../../lib/i18n'
import { MOTION_POPOVER_ENTER_MS, MOTION_POPOVER_EXIT_MS } from '../../../lib/motionTokens'
import { IconButton, Popover, Tooltip } from '@mui/material'
import { useId, useMemo, useState } from 'react'
import type { ContextUsageSnapshot } from '../../../../../shared/contextUsageTypes'
import { compactComposerIconButtonSx } from '../../../components/chat/composerControlStyles'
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

const POPOVER_PAPER_SX = {
  bgcolor: 'transparent',
  backgroundImage: 'none',
  boxShadow: 'none',
  overflow: 'visible',
  borderRadius: '22px',
  mb: 1
} as const

interface ContextUsageIndicatorProps {
  usage: ContextUsageSnapshot | null
  loading: boolean
  compacting?: boolean
  compactDisabled?: boolean
  onCompact?: () => void
}

export function ContextUsageIndicator({
  usage,
  loading,
  compacting = false,
  compactDisabled = false,
  onCompact
}: ContextUsageIndicatorProps): React.JSX.Element {
  useUiLanguage()
  const presentation = contextUsagePresentation(usage, loading)
  const categories = useMemo(() => contextUsageCategories(usage), [usage])
  const [anchorEl, setAnchorEl] = useState<HTMLButtonElement | null>(null)
  const detailId = useId()
  const open = Boolean(anchorEl)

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
          onClick={(event) => setAnchorEl(event.currentTarget)}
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
      <Popover
        open={open}
        anchorEl={anchorEl}
        onClose={() => setAnchorEl(null)}
        transitionDuration={{ enter: MOTION_POPOVER_ENTER_MS, exit: MOTION_POPOVER_EXIT_MS }}
        anchorOrigin={{ vertical: 'top', horizontal: 'right' }}
        transformOrigin={{ vertical: 'bottom', horizontal: 'right' }}
        slotProps={{
          paper: {
            id: detailId,
            role: 'dialog',
            'aria-label': chatCopy.contextUsageDetails,
            sx: POPOVER_PAPER_SX
          }
        }}
      >
        <ContextUsageBreakdownPanel
          usage={usage}
          loading={loading}
          compacting={compacting}
          compactDisabled={compactDisabled}
          onCompact={onCompact}
          onClose={() => setAnchorEl(null)}
        />
      </Popover>
    </>
  )
}
