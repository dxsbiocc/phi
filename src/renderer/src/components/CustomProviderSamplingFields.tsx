import { Box, Button, Collapse, Stack, TextField, Typography } from '@mui/material'
import { useState } from 'react'
import {
  normalizeCustomModelSampling,
  type CustomModelSamplingParams
} from '../../../shared/customProviderTypes'
import { settingsUi } from '../features/settings/lib/settingsUi'
import { PhiIcons } from '../icons'

export interface SamplingDraft {
  temperature: string
  topP: string
  presencePenalty: string
  repetitionPenalty: string
}

export function createSamplingDraft(sampling?: CustomModelSamplingParams): SamplingDraft {
  return {
    temperature: sampling?.temperature !== undefined ? String(sampling.temperature) : '',
    topP: sampling?.topP !== undefined ? String(sampling.topP) : '',
    presencePenalty:
      sampling?.presencePenalty !== undefined ? String(sampling.presencePenalty) : '',
    repetitionPenalty:
      sampling?.repetitionPenalty !== undefined ? String(sampling.repetitionPenalty) : ''
  }
}

function parseOptionalFloat(raw: string): number | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const parsed = Number(trimmed)
  return Number.isFinite(parsed) ? parsed : undefined
}

export function samplingDraftToParams(draft: SamplingDraft): CustomModelSamplingParams | undefined {
  return normalizeCustomModelSampling({
    temperature: parseOptionalFloat(draft.temperature),
    topP: parseOptionalFloat(draft.topP),
    presencePenalty: parseOptionalFloat(draft.presencePenalty),
    repetitionPenalty: parseOptionalFloat(draft.repetitionPenalty)
  })
}

export function hasSamplingDraftValues(draft: SamplingDraft): boolean {
  return Boolean(
    draft.temperature.trim() ||
      draft.topP.trim() ||
      draft.presencePenalty.trim() ||
      draft.repetitionPenalty.trim()
  )
}

export function CustomProviderSamplingFields({
  draft,
  toggleLabel,
  hint,
  onChange
}: {
  draft: SamplingDraft
  toggleLabel: string
  hint: string
  onChange: (patch: Partial<SamplingDraft>) => void
}): React.JSX.Element {
  const ChevronIcon = PhiIcons.action.back
  const [open, setOpen] = useState(() => hasSamplingDraftValues(draft))

  const fields: ReadonlyArray<{
    key: keyof SamplingDraft
    label: string
    placeholder: string
    min: number
    max: number
    step: number
  }> = [
    {
      key: 'temperature',
      label: settingsUi.customTemperatureLabel,
      placeholder: '0.6',
      min: 0,
      max: 2,
      step: 0.05
    },
    {
      key: 'topP',
      label: settingsUi.customTopPLabel,
      placeholder: '0.95',
      min: 0,
      max: 1,
      step: 0.05
    },
    {
      key: 'presencePenalty',
      label: settingsUi.customPresencePenaltyLabel,
      placeholder: '0.8',
      min: -2,
      max: 2,
      step: 0.1
    },
    {
      key: 'repetitionPenalty',
      label: settingsUi.customRepetitionPenaltyLabel,
      placeholder: '1.05',
      min: 0,
      max: 100,
      step: 0.05
    }
  ]

  return (
    <Box>
      <Button
        type="button"
        size="small"
        color="inherit"
        onClick={() => setOpen((prev) => !prev)}
        sx={{ px: 0.5, py: 0.25, color: 'text.secondary', textTransform: 'none', gap: 0.5 }}
      >
        <ChevronIcon
          size={14}
          aria-hidden
          style={{
            transform: open ? 'rotate(-90deg)' : 'rotate(180deg)',
            transition: 'transform 150ms'
          }}
        />
        {toggleLabel}
      </Button>
      <Collapse in={open}>
        <Stack spacing={1.5} sx={{ pt: 1 }}>
          <Typography variant="caption" color="text.secondary">
            {hint}
          </Typography>
          <Box
            sx={{
              display: 'grid',
              gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr' },
              gap: 1.5
            }}
          >
            {fields.map((field) => (
              <TextField
                key={field.key}
                size="small"
                fullWidth
                type="number"
                label={field.label}
                placeholder={field.placeholder}
                value={draft[field.key]}
                onChange={(event) => onChange({ [field.key]: event.target.value })}
                slotProps={{
                  htmlInput: { min: field.min, max: field.max, step: field.step },
                  input: { sx: { fontFamily: 'var(--font-mono)' } }
                }}
              />
            ))}
          </Box>
        </Stack>
      </Collapse>
    </Box>
  )
}
