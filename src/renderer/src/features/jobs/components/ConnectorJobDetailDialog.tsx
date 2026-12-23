import { useUiLanguage } from '../../../lib/i18n'
import { resourceUi } from '../../../lib/resourceUi'
import { useWallClockNow } from '../../../lib/wallClockTicker'
import { connectorJobCopy } from '../lib/connectorJobCopy'
import { Button, Dialog, DialogActions, DialogContent, DialogTitle, Stack } from '@mui/material'
import { memo, useEffect, useRef, useState } from 'react'

import type { McpConnectorSetupProgress } from '../../../../../shared/mcpConnectorCatalog'
import {
  connectorJobDuration,
  connectorJobStatusLabel,
  isCancelledConnectorJob
} from '../lib/backgroundJobs'
import {
  buildConnectorJobDetailText,
  connectorJobStartedAtLabel,
  connectorJobToolsLabel
} from '../lib/connectorJobDetails'
import { ConnectorJobSetupGuide } from './ConnectorJobSetupGuide'
import { JobDetailField as DetailField } from './JobDetailField'

type DetailContentProps = {
  setup: McpConnectorSetupProgress
  nowMs?: number
  liveTick?: boolean
  copied: boolean
  retrying?: boolean
  onCopy: () => void
  onRetry: () => void
  onClose: () => void
  onOpenSetupAgent?: (prompt: string) => void
  onCopySetupCommand?: (command: string) => void
  onOpenSetupTerminal?: (command: string) => void
}

const ConnectorJobDurationField = memo(function ConnectorJobDurationField({
  setup,
  nowMs,
  liveTick = false
}: {
  setup: McpConnectorSetupProgress
  nowMs?: number
  liveTick?: boolean
}): React.JSX.Element {
  useUiLanguage()
  const liveNowMs = useWallClockNow(liveTick && setup.phase === 'starting' && nowMs === undefined)
  return (
    <DetailField
      label={connectorJobCopy.duration}
      value={connectorJobDuration(setup, nowMs ?? liveNowMs)}
    />
  )
})

/** The connector's fields and setup guide, without dialog chrome; also used in the jobs panel. */
export function ConnectorJobDetailBody({
  setup,
  nowMs,
  liveTick = false,
  retrying = false,
  onRetry,
  onOpenSetupAgent = () => undefined,
  onCopySetupCommand = () => undefined,
  onOpenSetupTerminal = () => undefined
}: Pick<
  DetailContentProps,
  | 'setup'
  | 'nowMs'
  | 'liveTick'
  | 'retrying'
  | 'onRetry'
  | 'onOpenSetupAgent'
  | 'onCopySetupCommand'
  | 'onOpenSetupTerminal'
>): React.JSX.Element {
  useUiLanguage()
  return (
    <Stack spacing={1.5} sx={{ pt: 0.5 }}>
      <DetailField label={connectorJobCopy.connectorName} value={setup.title ?? setup.id} />
      <DetailField label={resourceUi.status} value={connectorJobStatusLabel(setup)} />
      <DetailField label={connectorJobCopy.command} value={setup.summary ?? setup.id} mono />
      <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2}>
        <DetailField label={connectorJobCopy.startedAt} value={connectorJobStartedAtLabel(setup)} />
        <ConnectorJobDurationField setup={setup} nowMs={nowMs} liveTick={liveTick} />
      </Stack>
      <DetailField
        label={connectorJobCopy.error}
        value={setup.error ?? connectorJobCopy.noError}
        mono
      />
      <DetailField
        label={connectorJobCopy.processOutput}
        value={setup.detail ?? connectorJobCopy.noOutput}
        mono
        scroll
      />
      {setup.phase === 'ready' ? (
        <DetailField label={connectorJobCopy.toolList} value={connectorJobToolsLabel(setup)} />
      ) : null}
      {setup.phase === 'failed' && !isCancelledConnectorJob(setup) ? (
        <ConnectorJobSetupGuide
          setup={setup}
          retrying={retrying}
          onOpenAgent={onOpenSetupAgent}
          onCopyCommand={onCopySetupCommand}
          onOpenTerminal={onOpenSetupTerminal}
          onRetry={onRetry}
        />
      ) : null}
    </Stack>
  )
}

export function ConnectorJobDetailContent({
  setup,
  nowMs,
  liveTick = false,
  copied,
  retrying = false,
  onCopy,
  onRetry,
  onClose,
  onOpenSetupAgent = () => undefined,
  onCopySetupCommand = () => undefined,
  onOpenSetupTerminal = () => undefined
}: DetailContentProps): React.JSX.Element {
  useUiLanguage()
  return (
    <>
      <DialogTitle>{connectorJobCopy.title}</DialogTitle>
      <DialogContent>
        <ConnectorJobDetailBody
          setup={setup}
          nowMs={nowMs}
          liveTick={liveTick}
          retrying={retrying}
          onRetry={onRetry}
          onOpenSetupAgent={onOpenSetupAgent}
          onCopySetupCommand={onCopySetupCommand}
          onOpenSetupTerminal={onOpenSetupTerminal}
        />
      </DialogContent>
      <DialogActions>
        <Button onClick={onCopy}>
          {copied ? connectorJobCopy.copied : connectorJobCopy.copyDetails}
        </Button>
        {setup.phase === 'failed' ? (
          <Button disabled={retrying} onClick={onRetry}>
            {resourceUi.retry}
          </Button>
        ) : null}
        <Button variant="contained" onClick={onClose}>
          {resourceUi.close}
        </Button>
      </DialogActions>
    </>
  )
}

export function ConnectorJobDetailDialog({
  open,
  setup,
  retrying = false,
  nowMs,
  onRetry,
  onClose,
  onOpenSetupAgent,
  onOpenSetupTerminal
}: {
  open: boolean
  setup: McpConnectorSetupProgress
  retrying?: boolean
  nowMs?: number
  onRetry: () => void
  onClose: () => void
  onOpenSetupAgent?: (prompt: string) => void
  onOpenSetupTerminal?: (command: string) => void
}): React.JSX.Element {
  useUiLanguage()
  const [copied, setCopied] = useState(false)
  const copyTimerRef = useRef<number | null>(null)

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
    },
    []
  )

  const copyDetails = async (): Promise<void> => {
    await navigator.clipboard.writeText(buildConnectorJobDetailText(setup, nowMs ?? Date.now()))
    setCopied(true)
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null
      setCopied(false)
    }, 1200)
  }

  return (
    <Dialog open={open} onClose={onClose} maxWidth="sm" fullWidth>
      <ConnectorJobDetailContent
        setup={setup}
        nowMs={nowMs}
        liveTick={open}
        copied={copied}
        retrying={retrying}
        onCopy={() => void copyDetails().catch(() => undefined)}
        onRetry={onRetry}
        onOpenSetupAgent={onOpenSetupAgent}
        onCopySetupCommand={(command) => {
          void navigator.clipboard.writeText(command).catch(() => undefined)
        }}
        onOpenSetupTerminal={onOpenSetupTerminal}
        onClose={onClose}
      />
    </Dialog>
  )
}
