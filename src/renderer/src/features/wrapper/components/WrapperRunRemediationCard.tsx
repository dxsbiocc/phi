import { Box, Button, Collapse, Stack, Typography } from '@mui/material'
import { alpha } from '@mui/material/styles'
import { useEffect, useRef, useState } from 'react'

import type { EnvironmentRemediationOption } from '../../../../../shared/environmentTypes'
import type { WrapperRun } from '../../../../../shared/wrapperTypes'
import { useUiLanguage } from '../../../lib/i18n'
import { wrapperCopy } from '../lib/wrapperCopy'

function RemediationOptionItem({
  option,
  index,
  copied,
  onCopy
}: {
  option: EnvironmentRemediationOption
  index: number
  copied: boolean
  onCopy: (optionId: string, commandText: string) => void
}): React.JSX.Element {
  return (
    <Box sx={{ pl: 1, borderLeft: 2, borderColor: 'divider' }}>
      <Typography variant="caption" sx={{ fontWeight: 600, display: 'block' }}>
        {index + 1}. {option.title}
        {option.recommended ? ` (${wrapperCopy.remediationRecommended})` : ''}
      </Typography>
      <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
        {option.summary}
      </Typography>
      {option.steps.map((step) => (
        <Typography
          key={step}
          variant="caption"
          color="text.secondary"
          sx={{ display: 'block', pl: 1 }}
        >
          • {step}
        </Typography>
      ))}
      {option.commands && option.commands.length > 0 && (
        <Stack direction="row" spacing={1} sx={{ alignItems: 'center', mt: 0.25 }}>
          <Typography
            variant="caption"
            sx={(theme) => ({
              fontFamily: 'var(--font-mono)',
              bgcolor: alpha(
                theme.palette.text.primary,
                theme.palette.mode === 'dark' ? 0.1 : 0.055
              ),
              borderRadius: 0.75,
              px: 0.75,
              py: 0.15
            })}
          >
            {option.commands.join(' && ')}
          </Typography>
          <Button size="small" onClick={() => onCopy(option.id, option.commands!.join('\n'))}>
            {copied ? wrapperCopy.remediationCopied : wrapperCopy.remediationCopyCommand}
          </Button>
        </Stack>
      )}
    </Box>
  )
}

export function WrapperRunRemediationCard({ run }: { run: WrapperRun }): React.JSX.Element | null {
  useUiLanguage()
  const [showDetail, setShowDetail] = useState(false)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const copyTimerRef = useRef<number | null>(null)
  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
        copyTimerRef.current = null
      }
    },
    []
  )
  const guidance = run.failureGuidance
  if (run.state !== 'failed' || !guidance) return null

  const copyCommand = (optionId: string, commandText: string): void => {
    void navigator.clipboard?.writeText(commandText).catch(() => undefined)
    setCopiedId(optionId)
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current)
    }
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null
      setCopiedId((current) => (current === optionId ? null : current))
    }, 1500)
  }

  return (
    <Stack
      spacing={0.75}
      sx={(theme) => ({
        border: '1px solid',
        borderColor: alpha(theme.palette.error.main, theme.palette.mode === 'dark' ? 0.3 : 0.22),
        borderRadius: 1.25,
        p: 1.25,
        bgcolor: alpha(theme.palette.error.main, theme.palette.mode === 'dark' ? 0.1 : 0.055)
      })}
    >
      <Typography variant="caption" sx={{ fontWeight: 700, color: 'error.main' }}>
        {guidance.summary}
      </Typography>
      <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 600 }}>
        {wrapperCopy.remediationTitle}
      </Typography>
      {guidance.options.map((option, index) => (
        <RemediationOptionItem
          key={option.id}
          option={option}
          index={index}
          copied={copiedId === option.id}
          onCopy={copyCommand}
        />
      ))}
      <Box>
        <Button size="small" onClick={() => setShowDetail((prev) => !prev)}>
          {showDetail
            ? wrapperCopy.remediationHideTechnicalDetail
            : wrapperCopy.remediationShowTechnicalDetail}
        </Button>
        <Collapse in={showDetail}>
          <Typography
            variant="caption"
            sx={{
              display: 'block',
              fontFamily: 'var(--font-mono)',
              color: 'text.secondary',
              overflowWrap: 'anywhere',
              mt: 0.5
            }}
          >
            {guidance.detail}
          </Typography>
        </Collapse>
      </Box>
    </Stack>
  )
}
