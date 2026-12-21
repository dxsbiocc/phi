import { Box, Chip, IconButton, Tooltip } from '@mui/material'

import { PhiIcons } from '../../../icons'
import { defineCopy, useUiLanguage } from '../../../lib/i18n'
import type { ProactiveLearnSuggestion } from '../lib/proactiveLearnSuggestion'

const PromoteIcon = PhiIcons.action.quick
const CloseIcon = PhiIcons.action.close

const proactiveLearnCopy = defineCopy(
  {
    label: (failedCount: number) =>
      `Resolved ${failedCount} failure${failedCount > 1 ? 's' : ''} — distill reusable lessons (/learn)`,
    tooltip:
      'Prefill /learn in the composer to distill verified lessons into Memory, Skill, or Agent',
    dismiss: 'Dismiss learning suggestion'
  },
  {
    label: (failedCount: number) =>
      `已从 ${failedCount} 次报错中排障恢复 — 沉淀可复用经验（/learn）`,
    tooltip: '在输入框预填 /learn，将本轮已验证的排障经验沉淀为项目记忆、Skill 或 Agent',
    dismiss: '忽略本次沉淀提示'
  }
)

type ProactiveLearnChipProps = {
  suggestion: ProactiveLearnSuggestion
  onAccept: (prompt: string) => void
  onDismiss: (turnKey: string) => void
}

export function ProactiveLearnChip({
  suggestion,
  onAccept,
  onDismiss
}: ProactiveLearnChipProps): React.JSX.Element {
  useUiLanguage()

  return (
    <Box
      sx={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'flex-start',
        gap: 0.5,
        px: 0.5,
        mb: 0.75
      }}
    >
      <Tooltip title={proactiveLearnCopy.tooltip}>
        <Chip
          size="small"
          variant="outlined"
          color="primary"
          icon={<PromoteIcon fontSize="small" />}
          label={proactiveLearnCopy.label(suggestion.failedToolCount)}
          onClick={() => onAccept(suggestion.prompt)}
          sx={{
            maxWidth: '100%',
            borderRadius: 1.5,
            fontWeight: 500,
            '& .MuiChip-label': {
              overflow: 'hidden',
              textOverflow: 'ellipsis'
            }
          }}
        />
      </Tooltip>
      <Tooltip title={proactiveLearnCopy.dismiss}>
        <IconButton
          size="small"
          aria-label={proactiveLearnCopy.dismiss}
          onClick={() => onDismiss(suggestion.turnKey)}
          sx={{ p: 0.25, color: 'text.secondary' }}
        >
          <CloseIcon fontSize="small" />
        </IconButton>
      </Tooltip>
    </Box>
  )
}
