import { memo } from 'react'
import { Box, Chip, IconButton, Stack, Tooltip, Typography } from '@mui/material'

import { PhiIcons } from '../../../icons'
import { useUiLanguage } from '../../../lib/i18n'
import type { EmpiricalMemoryEntry } from '../../../../../shared/projectMemoryTypes'
import { memoryUi } from '../lib/memoryUi'
import { empiricalStatusChipColor, formatMemoryTimestamp } from '../lib/projectMemoryViewState'

const DeleteIcon = PhiIcons.action.delete
const PromoteIcon = PhiIcons.action.quick
const WarningIcon = PhiIcons.state.warning

const EMPTY_STALE_PATHS: readonly string[] = []
const EMPTY_STALE_SET: ReadonlySet<string> = new Set()

type EmpiricalMemoryListProps = {
  entries: readonly EmpiricalMemoryEntry[]
  loading: boolean
  onDelete: (entry: EmpiricalMemoryEntry) => void
  onPromote?: (entry: EmpiricalMemoryEntry) => void
}

function renderEvidencePaths(
  evidencePaths: readonly string[],
  staleSet: ReadonlySet<string>
): React.JSX.Element | null {
  if (evidencePaths.length === 0) return null
  return (
    <Stack
      direction="row"
      spacing={0.5}
      sx={{ alignItems: 'center', flexWrap: 'wrap', rowGap: 0.5, pt: 0.25 }}
    >
      <Typography variant="caption" color="text.secondary" sx={{ mr: 0.25 }}>
        {memoryUi.evidenceLabel}:
      </Typography>
      {evidencePaths.map((evidencePath) => {
        const stale = staleSet.has(evidencePath)
        return (
          <Chip
            key={evidencePath}
            size="small"
            variant="outlined"
            color={stale ? 'warning' : 'default'}
            label={evidencePath}
            sx={{
              height: 22,
              maxWidth: '100%',
              fontFamily: 'var(--font-mono)',
              fontSize: '0.72rem',
              bgcolor: 'action.hover',
              ...(stale ? { fontWeight: 600, borderStyle: 'dashed' } : { color: 'text.secondary' })
            }}
          />
        )
      })}
    </Stack>
  )
}

function renderEmpiricalEntry(
  entry: EmpiricalMemoryEntry,
  loading: boolean,
  onDelete: (entry: EmpiricalMemoryEntry) => void,
  onPromote?: (entry: EmpiricalMemoryEntry) => void
): React.JSX.Element {
  const stalePaths = entry.stalePaths ?? EMPTY_STALE_PATHS
  const hasStale = stalePaths.length > 0
  const staleSet = hasStale ? new Set(stalePaths) : EMPTY_STALE_SET
  const updated = formatMemoryTimestamp(entry.updatedAt)

  return (
    <Box
      key={entry.id}
      sx={{
        p: 1.5,
        border: 1,
        borderColor: hasStale ? 'warning.main' : 'divider',
        borderRadius: 1
      }}
    >
      <Stack direction="row" spacing={1} sx={{ alignItems: 'flex-start' }}>
        <Stack spacing={0.75} sx={{ flex: 1, minWidth: 0 }}>
          <Stack
            direction="row"
            spacing={0.75}
            sx={{ alignItems: 'center', flexWrap: 'wrap', rowGap: 0.5 }}
          >
            <Chip
              size="small"
              color={empiricalStatusChipColor(entry.status)}
              label={memoryUi.empiricalStatus(entry.status)}
              sx={{ height: 22, fontSize: '0.72rem', fontWeight: 600 }}
            />
            <Chip
              size="small"
              variant="outlined"
              label={memoryUi.empiricalKind(entry.kind)}
              sx={{ height: 22, fontSize: '0.72rem' }}
            />
            {hasStale && (
              <Tooltip title={memoryUi.staleSourceTooltip(stalePaths)}>
                <Chip
                  size="small"
                  color="warning"
                  icon={<WarningIcon fontSize="small" />}
                  label={memoryUi.staleSourceLabel}
                  sx={{ height: 22, fontSize: '0.72rem', fontWeight: 600 }}
                />
              </Tooltip>
            )}
          </Stack>

          <Typography variant="body2" sx={{ lineHeight: 1.55, overflowWrap: 'anywhere' }}>
            {entry.statement}
          </Typography>

          {renderEvidencePaths(entry.evidencePaths, staleSet)}

          {updated && (
            <Typography variant="caption" color="text.secondary">
              {memoryUi.updatedAt(updated)}
            </Typography>
          )}
        </Stack>

        <Stack direction="row" spacing={0.25} sx={{ flexShrink: 0 }}>
          {onPromote && (
            <Tooltip title={memoryUi.promoteToCapabilityTooltip}>
              <span>
                <IconButton
                  size="small"
                  aria-label={memoryUi.promoteToCapability}
                  disabled={loading}
                  onClick={() => onPromote(entry)}
                >
                  <PromoteIcon fontSize="small" />
                </IconButton>
              </span>
            </Tooltip>
          )}
          <Tooltip title={memoryUi.deleteEmpiricalFinding}>
            <span>
              <IconButton
                size="small"
                aria-label={memoryUi.deleteEmpiricalFinding}
                disabled={loading}
                onClick={() => onDelete(entry)}
              >
                <DeleteIcon fontSize="small" />
              </IconButton>
            </span>
          </Tooltip>
        </Stack>
      </Stack>
    </Box>
  )
}

export const EmpiricalMemoryList = memo(function EmpiricalMemoryList({
  entries,
  loading,
  onDelete,
  onPromote
}: EmpiricalMemoryListProps): React.JSX.Element {
  useUiLanguage()

  if (entries.length === 0) {
    return (
      <Typography variant="body2" color="text.secondary" sx={{ py: 0.5 }}>
        {memoryUi.noEmpiricalFindings}
      </Typography>
    )
  }

  return (
    <Stack spacing={1}>
      {entries.map((entry) => renderEmpiricalEntry(entry, loading, onDelete, onPromote))}
    </Stack>
  )
})
