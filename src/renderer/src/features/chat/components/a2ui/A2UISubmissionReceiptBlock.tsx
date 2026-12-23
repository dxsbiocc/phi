import { Box, Chip, Paper, Stack, Typography } from '@mui/material'
import type React from 'react'
import { memo } from 'react'
import type { A2UIReceiptDetails, A2UIReceiptEntry } from '../../../../../../shared/a2uiTypes'
import { useUiLanguage } from '../../../../lib/i18n'
import { classifyA2UIReceiptStatus, formatA2UIReceiptStatusLabel } from '../../lib/a2uiModel'
import { chatCopy } from '../../lib/chatCopy'

const RECEIPT_PAPER_SX = {
  mb: 1.25,
  p: 1,
  borderRadius: 1.5,
  borderColor: 'divider',
  bgcolor: 'action.hover',
  boxShadow: 'none'
} as const

const RECEIPT_HEADER_SX = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 1,
  flexWrap: 'wrap'
} as const

const RECEIPT_GRID_SX = {
  display: 'grid',
  gridTemplateColumns: 'minmax(110px, max-content) 1fr',
  columnGap: 1.5,
  rowGap: 0.4,
  alignItems: 'baseline'
} as const

const ENTRY_LABEL_SX = { fontWeight: 600, overflowWrap: 'anywhere' } as const
const ENTRY_VALUE_SX = {
  fontFamily: 'var(--font-mono)',
  fontSize: '0.8rem',
  overflowWrap: 'anywhere'
} as const

const A2UIReceiptEntriesGrid = memo(function A2UIReceiptEntriesGrid({
  entries
}: {
  entries: readonly A2UIReceiptEntry[]
}): React.JSX.Element | null {
  if (entries.length === 0) return null
  return (
    <Box sx={RECEIPT_GRID_SX}>
      {entries.map((entry, idx) => (
        <Box key={`${entry.path}-${idx}`} sx={{ display: 'contents' }}>
          <Typography variant="caption" color="text.secondary" sx={ENTRY_LABEL_SX}>
            {entry.label}
          </Typography>
          <Typography variant="body2" sx={ENTRY_VALUE_SX}>
            {entry.value}
          </Typography>
        </Box>
      ))}
    </Box>
  )
})

export const A2UISubmissionReceiptBlock = memo(function A2UISubmissionReceiptBlock({
  receipt
}: {
  receipt: A2UIReceiptDetails | undefined
}): React.JSX.Element | null {
  useUiLanguage()
  if (!receipt) return null
  const status = classifyA2UIReceiptStatus(receipt)
  const statusLabel = formatA2UIReceiptStatusLabel(receipt)
  const chipColor =
    status === 'cancelled' ? 'default' : status === 'fallback' ? 'warning' : 'success'

  return (
    <Paper variant="outlined" data-testid="phi-a2ui-receipt-block" sx={RECEIPT_PAPER_SX}>
      <Stack spacing={0.75}>
        <Box sx={RECEIPT_HEADER_SX}>
          <Box sx={{ minWidth: 0 }}>
            <Typography variant="caption" sx={{ color: 'text.secondary', fontWeight: 600 }}>
              {chatCopy.a2uiReceiptSummaryHeader}
            </Typography>
            <Typography variant="body2" sx={{ fontWeight: 700 }}>
              {receipt.title}
            </Typography>
          </Box>
          <Chip size="small" color={chipColor} variant="outlined" label={statusLabel} />
        </Box>
        {receipt.fallbackText ? (
          <Typography
            variant="body2"
            sx={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', color: 'text.primary' }}
          >
            {receipt.fallbackText}
          </Typography>
        ) : null}
        {!receipt.cancelled ? <A2UIReceiptEntriesGrid entries={receipt.entries} /> : null}
      </Stack>
    </Paper>
  )
})
