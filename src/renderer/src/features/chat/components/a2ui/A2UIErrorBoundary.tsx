import { Alert, Box, Button, Paper, Stack, TextField, Typography } from '@mui/material'
import { Component, useState, type ErrorInfo, type ReactNode } from 'react'
import { A2UI_MAX_FALLBACK_TEXT_LENGTH } from '../../../../../../shared/kernel-protocol/a2ui-guards'
import { LabeledIconButton } from '../../../../components/LabeledIconButton'
import { PhiIcons } from '../../../../icons'
import { useUiLanguage } from '../../../../lib/i18n'
import type { AgentUserInteractionResponse } from '../../../../types'
import {
  deleteCachedA2UIDraft,
  getCachedA2UIFallbackText,
  setCachedA2UIFallbackText
} from '../../lib/a2uiDraftCache'
import { summarizeDegradedA2UIPayload } from '../../lib/a2uiModel'
import { chatCopy } from '../../lib/chatCopy'

export type A2UIRespondHandler = (
  requestId: string,
  response: AgentUserInteractionResponse,
  cancelled?: boolean
) => void

const FALLBACK_PAPER_SX = {
  width: '100%',
  mb: 1,
  borderRadius: 2,
  p: 1.25,
  borderColor: 'divider',
  bgcolor: 'background.paper',
  boxShadow: 'none',
  maxHeight: 'min(52vh, 460px)',
  overflowY: 'auto'
} as const

function buildFallbackSubmitResponse(
  requestId: string,
  rawText: string
): AgentUserInteractionResponse {
  const trimmed = rawText.replace(/\0/gu, '').trim().slice(0, A2UI_MAX_FALLBACK_TEXT_LENGTH)
  return {
    requestId,
    answers: [],
    a2uiResult: {
      actionId: 'fallback_submit',
      actionLabel: chatCopy.submit,
      dataModel: {},
      ...(trimmed.length > 0 ? { fallbackText: trimmed } : {})
    }
  }
}

function DegradedSummaryLines({ lines }: { lines: readonly string[] }): React.JSX.Element | null {
  if (lines.length === 0) return null
  return (
    <Stack spacing={0.25} sx={{ px: 0.25 }}>
      {lines.map((line, idx) => (
        <Typography key={`${idx}-${line}`} variant="caption" color="text.secondary">
          {line}
        </Typography>
      ))}
    </Stack>
  )
}

function useDegradedFallbackController(
  requestId: string,
  onRespond: A2UIRespondHandler
): {
  text: string
  submitting: boolean
  canSubmit: boolean
  updateText: (raw: string) => void
  submitFallback: () => void
  cancelFallback: () => void
} {
  const cachedText = getCachedA2UIFallbackText(requestId) ?? ''
  const [draft, setDraft] = useState<{ requestId: string; text: string }>({
    requestId,
    text: cachedText
  })
  const [submittedForId, setSubmittedForId] = useState<string | null>(null)
  const submitting = submittedForId === requestId
  const text = draft.requestId === requestId ? draft.text : cachedText
  const canSubmit = !submitting && text.replace(/\0/gu, '').trim().length > 0
  return {
    text,
    submitting,
    canSubmit,
    updateText: (raw) => {
      const nextText = raw.replace(/\0/gu, '').slice(0, A2UI_MAX_FALLBACK_TEXT_LENGTH)
      setCachedA2UIFallbackText(requestId, nextText)
      setDraft({ requestId, text: nextText })
    },
    submitFallback: () => {
      if (!canSubmit) return
      setSubmittedForId(requestId)
      deleteCachedA2UIDraft(requestId)
      onRespond(requestId, buildFallbackSubmitResponse(requestId, text), false)
    },
    cancelFallback: () => {
      if (submitting) return
      setSubmittedForId(requestId)
      deleteCachedA2UIDraft(requestId)
      onRespond(requestId, { requestId, answers: [], cancelled: true }, true)
    }
  }
}

function resolveDegradedFallbackKind(
  reason: string | undefined
): 'render_error' | 'validation_error' | undefined {
  if (!reason) return undefined
  return reason.startsWith('render_error:') ? 'render_error' : 'validation_error'
}

function DegradedFallbackActions({
  submitting,
  canSubmit,
  onCancel,
  onSubmit
}: {
  submitting: boolean
  canSubmit: boolean
  onCancel: () => void
  onSubmit: () => void
}): React.JSX.Element {
  return (
    <Box sx={{ display: 'flex', justifyContent: 'flex-end', gap: 1 }}>
      <Button size="small" variant="text" disabled={submitting} onClick={onCancel}>
        {chatCopy.cancel}
      </Button>
      <Button size="small" variant="contained" disabled={!canSubmit} onClick={onSubmit}>
        {chatCopy.submit}
      </Button>
    </Box>
  )
}

export function A2UIDegradedFallbackCard({
  requestId,
  rawPayload,
  reason,
  onRespond
}: {
  requestId: string
  rawPayload: unknown
  reason?: string
  onRespond: A2UIRespondHandler
}): React.JSX.Element {
  useUiLanguage()
  const ctrl = useDegradedFallbackController(requestId, onRespond)
  const summary = summarizeDegradedA2UIPayload(rawPayload)
  const onInputKeyDown = (event: React.KeyboardEvent): void => {
    if (
      (event.metaKey || event.ctrlKey) &&
      event.key === 'Enter' &&
      !event.nativeEvent.isComposing
    ) {
      event.preventDefault()
      ctrl.submitFallback()
    }
  }

  return (
    <Paper
      variant="outlined"
      role="alert"
      data-testid="phi-a2ui-degraded-fallback"
      data-phi-a2ui-fallback-kind={resolveDegradedFallbackKind(reason)}
      aria-label={chatCopy.awaitingUserInput}
      sx={FALLBACK_PAPER_SX}
    >
      <Stack spacing={1.25}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          <Typography variant="subtitle2" sx={{ fontWeight: 700, flex: 1, minWidth: 0 }}>
            {summary.title}
          </Typography>
          <LabeledIconButton
            label={chatCopy.cancel}
            size="small"
            disabled={ctrl.submitting}
            onClick={ctrl.cancelFallback}
          >
            <PhiIcons.action.close size={16} aria-hidden />
          </LabeledIconButton>
        </Box>
        <Alert severity="warning" variant="outlined" sx={{ py: 0.25 }}>
          {chatCopy.a2uiFallbackBanner}
        </Alert>
        <DegradedSummaryLines lines={summary.lines} />
        <TextField
          fullWidth
          multiline
          minRows={2}
          maxRows={5}
          size="small"
          disabled={ctrl.submitting}
          placeholder={chatCopy.a2uiFallbackInputPlaceholder}
          value={ctrl.text}
          onChange={(event) => ctrl.updateText(event.target.value)}
          onKeyDown={onInputKeyDown}
          slotProps={{
            htmlInput: {
              'aria-label': chatCopy.a2uiFallbackInputPlaceholder,
              maxLength: A2UI_MAX_FALLBACK_TEXT_LENGTH
            }
          }}
        />
        <DegradedFallbackActions
          submitting={ctrl.submitting}
          canSubmit={ctrl.canSubmit}
          onCancel={ctrl.cancelFallback}
          onSubmit={ctrl.submitFallback}
        />
      </Stack>
    </Paper>
  )
}

type BoundaryProps = {
  requestId: string
  rawPayload: unknown
  onRespond: A2UIRespondHandler
  children: ReactNode
}

type BoundaryState = {
  requestId: string
  errorMessage: string | null
}

export class A2UIErrorBoundary extends Component<BoundaryProps, BoundaryState> {
  constructor(props: BoundaryProps) {
    super(props)
    this.state = { requestId: props.requestId, errorMessage: null }
  }

  static getDerivedStateFromProps(
    nextProps: BoundaryProps,
    prevState: BoundaryState
  ): BoundaryState | null {
    if (nextProps.requestId !== prevState.requestId) {
      return { requestId: nextProps.requestId, errorMessage: null }
    }
    return null
  }

  static getDerivedStateFromError(error: unknown): Partial<BoundaryState> {
    return {
      errorMessage: error instanceof Error ? error.message : 'A2UI runtime render error'
    }
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.warn('[Phi A2UI] Surface render error, activating text fallback:', error, info)
  }

  render(): ReactNode {
    if (this.state.errorMessage !== null) {
      return (
        <A2UIDegradedFallbackCard
          requestId={this.props.requestId}
          rawPayload={this.props.rawPayload}
          reason={`render_error: ${this.state.errorMessage}`}
          onRespond={this.props.onRespond}
        />
      )
    }
    return this.props.children
  }
}
