import { Alert, Box, Button, Paper, Stack, TextField, Typography } from '@mui/material'
import { Component, useState, type ErrorInfo, type ReactNode } from 'react'
import { LabeledIconButton } from '../../../../components/LabeledIconButton'
import { PhiIcons } from '../../../../icons'
import { useUiLanguage } from '../../../../lib/i18n'
import type { AgentUserInteractionResponse } from '../../../../types'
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
  const trimmed = rawText.trim()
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
      {lines.map((line) => (
        <Typography key={line} variant="caption" color="text.secondary">
          {line}
        </Typography>
      ))}
    </Stack>
  )
}

export function A2UIDegradedFallbackCard({
  requestId,
  rawPayload,
  onRespond
}: {
  requestId: string
  rawPayload: unknown
  reason?: string
  onRespond: A2UIRespondHandler
}): React.JSX.Element {
  useUiLanguage()
  const [draft, setDraft] = useState<{ requestId: string; text: string }>({ requestId, text: '' })
  const text = draft.requestId === requestId ? draft.text : ''
  const summary = summarizeDegradedA2UIPayload(rawPayload)
  const submitFallback = (): void =>
    onRespond(requestId, buildFallbackSubmitResponse(requestId, text), false)
  const cancelFallback = (): void =>
    onRespond(requestId, { requestId, answers: [], cancelled: true }, true)

  return (
    <Paper
      variant="outlined"
      role="alert"
      data-testid="phi-a2ui-degraded-fallback"
      aria-label={chatCopy.awaitingUserInput}
      sx={FALLBACK_PAPER_SX}
    >
      <Stack spacing={1.25}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          <Typography variant="subtitle2" sx={{ fontWeight: 700, flex: 1, minWidth: 0 }}>
            {summary.title}
          </Typography>
          <LabeledIconButton label={chatCopy.cancel} size="small" onClick={cancelFallback}>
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
          placeholder={chatCopy.a2uiFallbackInputPlaceholder}
          value={text}
          onChange={(event) => setDraft({ requestId, text: event.target.value })}
          slotProps={{ htmlInput: { 'aria-label': chatCopy.a2uiFallbackInputPlaceholder } }}
        />
        <Box sx={{ display: 'flex', justifyContent: 'flex-end', gap: 1 }}>
          <Button size="small" variant="text" onClick={cancelFallback}>
            {chatCopy.cancel}
          </Button>
          <Button size="small" variant="contained" onClick={submitFallback}>
            {chatCopy.submit}
          </Button>
        </Box>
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
