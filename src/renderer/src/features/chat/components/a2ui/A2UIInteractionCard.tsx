import { Alert, Box, Button, Paper, Stack, Typography } from '@mui/material'
import type React from 'react'
import { useMemo, useState } from 'react'
import type {
  A2UIButtonNode,
  A2UIDataValue,
  A2UISurfacePayload
} from '../../../../../../shared/a2uiTypes'
import { LabeledIconButton } from '../../../../components/LabeledIconButton'
import { PhiIcons } from '../../../../icons'
import { useUiLanguage } from '../../../../lib/i18n'
import type { AgentUserInteractionRequest } from '../../../../types'
import {
  createA2UISurfaceDraft,
  evaluateA2UIButtonAction,
  hasVisibleA2UIButtons,
  reduceA2UIDataChange,
  reduceA2UITabChange,
  resolveA2UIDraftForRequest,
  validateA2UISurfaceForRenderer,
  type A2UISurfaceDraftState
} from '../../lib/a2uiModel'
import { chatCopy } from '../../lib/chatCopy'
import {
  A2UIDegradedFallbackCard,
  A2UIErrorBoundary,
  type A2UIRespondHandler
} from './A2UIErrorBoundary'
import { A2UISurfaceRenderer } from './A2UISurfaceRenderer'

const INTERACTION_CARD_PAPER_SX = {
  width: '100%',
  mb: 1,
  borderRadius: 2,
  p: 1.25,
  borderColor: 'divider',
  bgcolor: 'background.paper',
  boxShadow: 'none',
  maxHeight: 'min(58vh, 520px)',
  overflowY: 'auto'
} as const

function A2UISurfaceHeader({
  title,
  description,
  onCancel
}: {
  title: string
  description?: string
  onCancel: () => void
}): React.JSX.Element {
  return (
    <Box sx={{ display: 'flex', alignItems: 'flex-start', gap: 1 }}>
      <Box sx={{ flex: 1, minWidth: 0 }}>
        <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
          {title}
        </Typography>
        {description ? (
          <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.25 }}>
            {description}
          </Typography>
        ) : null}
      </Box>
      <LabeledIconButton label={chatCopy.cancel} size="small" onClick={onCancel}>
        <PhiIcons.action.close size={16} aria-hidden />
      </LabeledIconButton>
    </Box>
  )
}

function A2UIDefaultActionFooter({
  visible,
  onCancel,
  onSubmit
}: {
  visible: boolean
  onCancel: () => void
  onSubmit: () => void
}): React.JSX.Element | null {
  if (!visible) return null
  return (
    <Box sx={{ display: 'flex', justifyContent: 'flex-end', gap: 1, pt: 0.25 }}>
      <Button size="small" variant="outlined" onClick={onCancel}>
        {chatCopy.cancel}
      </Button>
      <Button size="small" variant="contained" onClick={onSubmit}>
        {chatCopy.submit}
      </Button>
    </Box>
  )
}

function useA2UISurfaceController(
  requestId: string,
  surface: A2UISurfacePayload,
  providedInitialDraft: A2UISurfaceDraftState | null | undefined,
  onRespond: A2UIRespondHandler
): {
  draft: A2UISurfaceDraftState
  handleDataChange: (bindPath: string, value: A2UIDataValue) => void
  handleTabChange: (tabsKey: string, tabId: string) => void
  handleCancel: () => void
  handleAction: (button: A2UIButtonNode) => void
} {
  const fallbackDraft = useMemo(
    () => createA2UISurfaceDraft(requestId, surface),
    [requestId, surface]
  )
  const seedDraft =
    providedInitialDraft?.requestId === requestId ? providedInitialDraft : fallbackDraft
  const [draftState, setDraftState] = useState<A2UISurfaceDraftState | null>(
    providedInitialDraft ?? null
  )
  const draft = resolveA2UIDraftForRequest(requestId, surface, draftState ?? seedDraft)
  const updateDraft = (updater: (prev: A2UISurfaceDraftState) => A2UISurfaceDraftState): void => {
    setDraftState((prev) =>
      updater(resolveA2UIDraftForRequest(requestId, surface, prev ?? seedDraft))
    )
  }
  const handleCancel = (): void =>
    onRespond(requestId, { requestId, answers: [], cancelled: true }, true)
  const handleAction = (button: A2UIButtonNode): void => {
    const evaluation = evaluateA2UIButtonAction(draft, surface, button)
    if (evaluation.kind === 'cancel') return handleCancel()
    if (evaluation.kind === 'invalid') return setDraftState(evaluation.nextDraft)
    onRespond(
      requestId,
      {
        requestId,
        answers: [],
        a2uiResult: {
          actionId: evaluation.actionId,
          actionLabel: evaluation.actionLabel,
          dataModel: evaluation.dataModel,
          summaryEntries: evaluation.summaryEntries
        }
      },
      false
    )
  }
  return {
    draft,
    handleDataChange: (path, val) =>
      updateDraft((prev) => reduceA2UIDataChange(prev, surface, path, val)),
    handleTabChange: (key, id) => updateDraft((prev) => reduceA2UITabChange(prev, key, id)),
    handleCancel,
    handleAction
  }
}

function A2UIInteractiveSurfaceBody({
  requestId,
  surface,
  initialDraft,
  onRespond
}: {
  requestId: string
  surface: A2UISurfacePayload
  initialDraft?: A2UISurfaceDraftState | null
  onRespond: A2UIRespondHandler
}): React.JSX.Element {
  useUiLanguage()
  const { draft, handleDataChange, handleTabChange, handleCancel, handleAction } =
    useA2UISurfaceController(requestId, surface, initialDraft, onRespond)
  const hasErrors = Object.keys(draft.errorsByPath).length > 0
  const showFooter = !hasVisibleA2UIButtons(surface, draft.dataModel)

  return (
    <Paper
      variant="outlined"
      role="alert"
      data-testid="phi-a2ui-interaction-card"
      aria-label={chatCopy.awaitingUserInput}
      sx={INTERACTION_CARD_PAPER_SX}
    >
      <Stack spacing={1.25}>
        <A2UISurfaceHeader
          title={surface.title}
          description={surface.description}
          onCancel={handleCancel}
        />
        {draft.hasSubmittedAttempt && hasErrors ? (
          <Alert severity="error" variant="outlined" sx={{ py: 0.25 }}>
            {chatCopy.a2uiValidationBanner}
          </Alert>
        ) : null}
        <A2UISurfaceRenderer
          root={surface.root}
          dataModel={draft.dataModel}
          mode="interactive"
          errorsByPath={draft.errorsByPath}
          activeTabsByKey={draft.activeTabsByKey}
          onTabChange={handleTabChange}
          onDataChange={handleDataChange}
          onAction={handleAction}
        />
        <A2UIDefaultActionFooter
          visible={showFooter}
          onCancel={handleCancel}
          onSubmit={() =>
            handleAction({
              type: 'Button',
              label: chatCopy.submit,
              actionId: 'submit',
              variant: 'primary',
              requiresValid: true
            })
          }
        />
      </Stack>
    </Paper>
  )
}

export function A2UIInteractionCard({
  request,
  initialDraft,
  onRespond
}: {
  request: AgentUserInteractionRequest
  initialDraft?: A2UISurfaceDraftState | null
  onRespond: A2UIRespondHandler
}): React.JSX.Element {
  const validated = useMemo(() => validateA2UISurfaceForRenderer(request.a2ui), [request.a2ui])

  if (!validated.ok) {
    return (
      <A2UIDegradedFallbackCard
        requestId={request.requestId}
        rawPayload={request.a2ui}
        reason={validated.reason}
        onRespond={onRespond}
      />
    )
  }

  return (
    <A2UIErrorBoundary
      requestId={request.requestId}
      rawPayload={request.a2ui}
      onRespond={onRespond}
    >
      <A2UIInteractiveSurfaceBody
        requestId={request.requestId}
        surface={validated.surface}
        initialDraft={initialDraft}
        onRespond={onRespond}
      />
    </A2UIErrorBoundary>
  )
}
