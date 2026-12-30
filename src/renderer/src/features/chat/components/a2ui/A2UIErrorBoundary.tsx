import { Alert, Box, Button, Paper, Stack, TextField, Typography } from '@mui/material'
import type { Theme } from '@mui/material/styles'
import type React from 'react'
import {
  Component,
  memo,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ErrorInfo,
  type ReactNode
} from 'react'
import { A2UI_MAX_FALLBACK_TEXT_LENGTH } from '../../../../../../shared/kernel-protocol/a2ui-guards'
import { LabeledIconButton } from '../../../../components/LabeledIconButton'
import { composerPopupGlassStyles } from '../../../../components/chat/composerControlStyles'
import { PhiIcons } from '../../../../icons'
import { useUiLanguage } from '../../../../lib/i18n'
import type { AgentUserInteractionResponse } from '../../../../types'
import { getCachedA2UIFallbackText, setCachedA2UIFallbackText } from '../../lib/a2uiDraftCache'
import { summarizeDegradedA2UIPayload } from '../../lib/a2uiModel'
import { chatCopy } from '../../lib/chatCopy'

export type A2UIRespondHandler = (
  requestId: string,
  response: AgentUserInteractionResponse,
  cancelled?: boolean
) => void

const FALLBACK_PAPER_SX = (theme: Theme): Record<string, unknown> => ({
  ...composerPopupGlassStyles(theme),
  width: '100%',
  mb: 1.25,
  borderRadius: 2,
  maxHeight: 'min(66vh, 600px)',
  display: 'flex',
  flexDirection: 'column',
  overflow: 'hidden'
})

const FALLBACK_HEADER_SX = {
  display: 'flex',
  alignItems: 'center',
  gap: 1.5,
  px: 2.25,
  py: 1.5,
  borderBottom: '1px solid',
  borderColor: 'divider',
  flexShrink: 0
} as const

const FALLBACK_BODY_SX = {
  flex: 1,
  minHeight: 0,
  overflowY: 'auto',
  px: 2.25,
  py: 2
} as const

const FALLBACK_FOOTER_SX = {
  display: 'flex',
  justifyContent: 'flex-end',
  alignItems: 'center',
  gap: 1.25,
  px: 2.25,
  py: 1.5,
  borderTop: '1px solid',
  borderColor: 'divider',
  flexShrink: 0
} as const

const FALLBACK_BUTTON_SX = {
  minHeight: 36,
  px: 2,
  borderRadius: 1.25,
  textTransform: 'none',
  fontWeight: 600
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

const DegradedFallbackHeader = memo(function DegradedFallbackHeader({
  title,
  disabled,
  onCancel
}: {
  title: string
  disabled: boolean
  onCancel: () => void
}): React.JSX.Element {
  return (
    <Box sx={FALLBACK_HEADER_SX}>
      <Typography
        variant="subtitle2"
        sx={{ fontWeight: 700, flex: 1, minWidth: 0, lineHeight: 1.4 }}
      >
        {title}
      </Typography>
      <LabeledIconButton
        label={chatCopy.cancel}
        size="small"
        disabled={disabled}
        onClick={onCancel}
      >
        <PhiIcons.action.close size={16} aria-hidden />
      </LabeledIconButton>
    </Box>
  )
})

const DegradedSummaryLines = memo(function DegradedSummaryLines({
  lines
}: {
  lines: readonly string[]
}): React.JSX.Element | null {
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
})

type FallbackLiveSnapshot = {
  requestId: string
  text: string
  submitting: boolean
  canSubmit: boolean
  onRespond: A2UIRespondHandler
}

type FallbackControllerResult = {
  text: string
  submitting: boolean
  canSubmit: boolean
  handleInputChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => void
  handleInputKeyDown: (event: React.KeyboardEvent) => void
  submitFallback: () => void
  cancelFallback: () => void
}

function useStableFallbackCallbacks(
  latestRef: React.RefObject<FallbackLiveSnapshot>,
  setDraft: React.Dispatch<React.SetStateAction<{ requestId: string; text: string }>>,
  setSubmittedForId: React.Dispatch<React.SetStateAction<string | null>>
): Omit<FallbackControllerResult, 'text' | 'submitting' | 'canSubmit'> {
  const handleInputChange = useCallback(
    (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>): void => {
      const cur = latestRef.current
      if (cur.submitting) return
      const raw = event.target.value
      const cleaned = raw.includes('\0') ? raw.replace(/\0/gu, '') : raw
      const nextText =
        cleaned.length > A2UI_MAX_FALLBACK_TEXT_LENGTH
          ? cleaned.slice(0, A2UI_MAX_FALLBACK_TEXT_LENGTH)
          : cleaned
      setCachedA2UIFallbackText(cur.requestId, nextText)
      setDraft({ requestId: cur.requestId, text: nextText })
    },
    [latestRef, setDraft]
  )
  const submitFallback = useCallback((): void => {
    const cur = latestRef.current
    if (!cur.canSubmit) return
    const requestId = cur.requestId
    setSubmittedForId(requestId)
    void Promise.resolve(
      cur.onRespond(requestId, buildFallbackSubmitResponse(requestId, cur.text), false)
    ).catch(() => {
      setSubmittedForId((prev) => (prev === requestId ? null : prev))
    })
  }, [latestRef, setSubmittedForId])
  const cancelFallback = useCallback((): void => {
    const cur = latestRef.current
    if (cur.submitting) return
    const requestId = cur.requestId
    setSubmittedForId(requestId)
    void Promise.resolve(
      cur.onRespond(requestId, { requestId, answers: [], cancelled: true }, true)
    ).catch(() => {
      setSubmittedForId((prev) => (prev === requestId ? null : prev))
    })
  }, [latestRef, setSubmittedForId])
  const handleInputKeyDown = useCallback(
    (event: React.KeyboardEvent): void => {
      if (
        (event.metaKey || event.ctrlKey) &&
        event.key === 'Enter' &&
        !event.nativeEvent.isComposing
      ) {
        event.preventDefault()
        submitFallback()
      }
    },
    [submitFallback]
  )
  return { handleInputChange, handleInputKeyDown, submitFallback, cancelFallback }
}

function useDegradedFallbackController(
  requestId: string,
  onRespond: A2UIRespondHandler
): FallbackControllerResult {
  const seedText = useMemo(() => getCachedA2UIFallbackText(requestId) ?? '', [requestId])
  const [draft, setDraft] = useState<{ requestId: string; text: string }>({
    requestId,
    text: seedText
  })
  const [submittedForId, setSubmittedForId] = useState<string | null>(null)
  const submitting = submittedForId === requestId
  const text = draft.requestId === requestId ? draft.text : seedText
  const canSubmit =
    !submitting && (text.includes('\0') ? text.replace(/\0/gu, '') : text).trim().length > 0

  const snapshot: FallbackLiveSnapshot = { requestId, text, submitting, canSubmit, onRespond }
  const latestRef = useRef<FallbackLiveSnapshot>(snapshot)
  useLayoutEffect(() => {
    latestRef.current = snapshot
  })

  const callbacks = useStableFallbackCallbacks(latestRef, setDraft, setSubmittedForId)
  return { text, submitting, canSubmit, ...callbacks }
}

function resolveDegradedFallbackKind(
  reason: string | undefined
): 'render_error' | 'validation_error' | undefined {
  if (!reason) return undefined
  return reason.startsWith('render_error:') ? 'render_error' : 'validation_error'
}

export const A2UIDegradedFallbackCard = memo(function A2UIDegradedFallbackCard({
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
  const summary = useMemo(() => summarizeDegradedA2UIPayload(rawPayload), [rawPayload])

  return (
    <Paper
      variant="outlined"
      role="alert"
      data-testid="phi-a2ui-degraded-fallback"
      data-phi-a2ui-fallback-kind={resolveDegradedFallbackKind(reason)}
      aria-label={chatCopy.awaitingUserInput}
      sx={FALLBACK_PAPER_SX}
    >
      <DegradedFallbackHeader
        title={summary.title}
        disabled={ctrl.submitting}
        onCancel={ctrl.cancelFallback}
      />
      <Box sx={FALLBACK_BODY_SX}>
        <Stack spacing={1.75}>
          <Alert severity="warning" variant="outlined" sx={{ py: 0.5, borderRadius: 1.25 }}>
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
            onChange={ctrl.handleInputChange}
            onKeyDown={ctrl.handleInputKeyDown}
            sx={{ '& .MuiOutlinedInput-root': { borderRadius: 1.25 } }}
            slotProps={{
              htmlInput: {
                'aria-label': chatCopy.a2uiFallbackInputPlaceholder,
                maxLength: A2UI_MAX_FALLBACK_TEXT_LENGTH
              }
            }}
          />
        </Stack>
      </Box>
      <Box sx={FALLBACK_FOOTER_SX}>
        <Button
          size="small"
          variant="outlined"
          disabled={ctrl.submitting}
          onClick={ctrl.cancelFallback}
          sx={FALLBACK_BUTTON_SX}
        >
          {chatCopy.cancel}
        </Button>
        <Button
          size="small"
          variant="contained"
          disabled={ctrl.submitting || !ctrl.canSubmit}
          onClick={ctrl.submitFallback}
          sx={FALLBACK_BUTTON_SX}
        >
          {chatCopy.submit}
        </Button>
      </Box>
    </Paper>
  )
})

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
