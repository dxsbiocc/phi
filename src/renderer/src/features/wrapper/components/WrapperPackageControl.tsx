import { useUiLanguage } from '../../../lib/i18n'
import { resourceUi } from '../../../lib/resourceUi'
import { wrapperCopy } from '../lib/wrapperCopy'
import { useEffect, useRef, useState } from 'react'
import { Alert, Chip, FormControlLabel, Stack, Switch, Tooltip, Typography } from '@mui/material'
import { FiCheck, FiCopy } from 'react-icons/fi'

import type { WrapperCompositionCatalogItem } from '../../../../../shared/wrapperCompositionManifestTypes'

export interface WrapperPackageControlProps {
  wrapper: WrapperCompositionCatalogItem
  busy?: boolean
  onSetEnabled?: (packageId: string, enabled: boolean) => void
}

/** Compact monospace package chip (click-to-copy) for the Header metadata row. */
export function WrapperPackageBadge({
  wrapper
}: {
  wrapper: WrapperCompositionCatalogItem
}): React.JSX.Element {
  useUiLanguage()
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const resetTimerRef = useRef<number | null>(null)

  useEffect(() => {
    return () => {
      if (resetTimerRef.current !== null) {
        window.clearTimeout(resetTimerRef.current)
        resetTimerRef.current = null
      }
    }
  }, [wrapper.packageId])

  if (!wrapper.packageId) {
    return <Chip size="small" variant="outlined" label={wrapperCopy.userDefined} />
  }

  const packageId = wrapper.packageId
  const copied = copiedId === packageId
  const handleCopy = (): void => {
    const write = navigator.clipboard?.writeText(packageId)
    if (!write) return
    void write
      .then(() => {
        setCopiedId(packageId)
        if (resetTimerRef.current !== null) window.clearTimeout(resetTimerRef.current)
        resetTimerRef.current = window.setTimeout(() => {
          setCopiedId(null)
          resetTimerRef.current = null
        }, 1500)
      })
      .catch(() => undefined)
  }

  return (
    <Tooltip title={copied ? wrapperCopy.copiedPackageId : wrapperCopy.copyPackageId}>
      <Chip
        size="small"
        variant="outlined"
        clickable
        onClick={handleCopy}
        label={wrapperCopy.packageLabel(packageId, wrapper.packageVersion)}
        icon={copied ? <FiCheck size={12} /> : <FiCopy size={12} />}
        sx={{
          fontFamily: 'var(--font-mono)',
          '& .MuiChip-icon': { ml: 0.75, mr: -0.25, opacity: 0.7 }
        }}
      />
    </Tooltip>
  )
}

/** Top-right enablement switch for the Wrapper Header action slot. */
export function WrapperPackageToggle({
  wrapper,
  busy = false,
  onSetEnabled
}: WrapperPackageControlProps): React.JSX.Element | null {
  useUiLanguage()
  if (!wrapper.packageId) return null

  const packageId = wrapper.packageId
  const enabled = wrapper.packageEnabled !== false
  return (
    <FormControlLabel
      sx={{ m: 0 }}
      control={
        <Switch
          size="small"
          checked={enabled}
          disabled={busy || !onSetEnabled}
          onChange={(_event, checked) => onSetEnabled?.(packageId, checked)}
          slotProps={{ input: { 'aria-label': wrapperCopy.enablePackage(packageId) } }}
        />
      }
      label={
        <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 500 }}>
          {enabled ? resourceUi.enabled : resourceUi.disabled}
        </Typography>
      }
    />
  )
}

/** Package ownership and enablement stay separate from the large wrapper detail view. */
export function WrapperPackageControl({
  wrapper,
  busy = false,
  onSetEnabled
}: WrapperPackageControlProps): React.JSX.Element {
  useUiLanguage()
  if (!wrapper.packageId) {
    return <Chip size="small" variant="outlined" label={wrapperCopy.userDefined} />
  }

  return (
    <Stack spacing={1.25}>
      <Stack direction="row" spacing={1} sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
        <WrapperPackageBadge wrapper={wrapper} />
        <WrapperPackageToggle wrapper={wrapper} busy={busy} onSetEnabled={onSetEnabled} />
      </Stack>
      {wrapper.hiddenReason ? <Alert severity="warning">{wrapper.hiddenReason}</Alert> : null}
    </Stack>
  )
}
