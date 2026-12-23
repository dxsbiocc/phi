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
import type { AgentUserInteractionRequest, AgentUserInteractionResponse } from '../../../../types'
import {
  deleteCachedA2UIDraft,
  getCachedA2UISurfaceDraft,
  setCachedA2UISurfaceDraft
} from '../../lib/a2uiDraftCache'
import {
  evaluateA2UIButtonAction,
  reduceA2UIDataChange,
  reduceA2UISectionToggle,
  reduceA2UITabChange,
  resolveA2UIDraftForRequest,
  resolveA2UIFooterSubmitStateWithEffectiveModel,
  resolveVisibleA2UIDataModel,
  validateA2UISurfaceForRenderer,
  type A2UIButtonActionEvaluation,
  type A2UIFooterSubmitState,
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
  disabled,
  onCancel
}: {
  title: string
  description?: string
  disabled: boolean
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
}

function A2UIDefaultActionFooter({
  visible,
  cancelDisabled,
  submitDisabled,
  onCancel,
  onSubmit
}: {
  visible: boolean
  cancelDisabled: boolean
  submitDisabled: boolean
  onCancel: () => void
  onSubmit: () => void
}): React.JSX.Element | null {
  if (!visible) return null
  return (
    <Box sx={{ display: 'flex', justifyContent: 'flex-end', gap: 1, pt: 0.25 }}>
      <Button size="small" variant="outlined" disabled={cancelDisabled} onClick={onCancel}>
        {chatCopy.cancel}
      </Button>
      <Button size="small" variant="contained" disabled={submitDisabled} onClick={onSubmit}>
        {chatCopy.submit}
      </Button>
    </Box>
  )
}

function buildA2UISubmitResponse(
  requestId: string,
  evaluation: Extract<A2UIButtonActionEvaluation, { kind: 'submit' }>
): AgentUserInteractionResponse {
  return {
    requestId,
    answers: [],
    a2uiResult: {
      actionId: evaluation.actionId,
      actionLabel: evaluation.actionLabel,
      dataModel: evaluation.dataModel,
      summaryEntries: evaluation.summaryEntries
    }
  }
}

function useA2UISurfaceController(
  requestId: string,
  surface: A2UISurfacePayload,
  providedInitialDraft: A2UISurfaceDraftState | null | undefined,
  onRespond: A2UIRespondHandler
): {
  draft: A2UISurfaceDraftState
  submitting: boolean
  handleDataChange: (bindPath: string, value: A2UIDataValue) => void
  handleTabChange: (tabsKey: string, tabId: string) => void
  handleSectionToggle: (sectionKey: string, expanded: boolean) => void
  handleCancel: () => void
  handleAction: (button: A2UIButtonNode) => void
} {
  const seedCandidate =
    providedInitialDraft?.requestId === requestId
      ? providedInitialDraft
      : getCachedA2UISurfaceDraft(requestId)
  const seedDraft = useMemo(
    () => resolveA2UIDraftForRequest(requestId, surface, seedCandidate),
    [requestId, surface, seedCandidate]
  )
  const [draftState, setDraftState] = useState<A2UISurfaceDraftState | null>(seedDraft)
  const [submittedForId, setSubmittedForId] = useState<string | null>(null)
  const submitting = submittedForId === requestId
  const draft = draftState?.requestId === requestId ? draftState : seedDraft

  const updateDraft = (updater: (prev: A2UISurfaceDraftState) => A2UISurfaceDraftState): void => {
    setDraftState((prev) => {
      const next = updater(prev?.requestId === requestId ? prev : seedDraft)
      setCachedA2UISurfaceDraft(next)
      return next
    })
  }
  const handleCancel = (): void => {
    if (submitting) return
    setSubmittedForId(requestId)
    deleteCachedA2UIDraft(requestId)
    onRespond(requestId, { requestId, answers: [], cancelled: true }, true)
  }
  const handleAction = (button: A2UIButtonNode): void => {
    if (submitting) return
    const evaluation = evaluateA2UIButtonAction(draft, surface, button)
    if (evaluation.kind === 'cancel') return handleCancel()
    if (evaluation.kind === 'invalid') {
      setCachedA2UISurfaceDraft(evaluation.nextDraft)
      return setDraftState(evaluation.nextDraft)
    }
    setSubmittedForId(requestId)
    deleteCachedA2UIDraft(requestId)
    onRespond(requestId, buildA2UISubmitResponse(requestId, evaluation), false)
  }
  return {
    draft,
    submitting,
    handleDataChange: (path, val) =>
      updateDraft((prev) => reduceA2UIDataChange(prev, surface, path, val)),
    handleTabChange: (key, id) => updateDraft((prev) => reduceA2UITabChange(prev, key, id)),
    handleSectionToggle: (key, exp) =>
      updateDraft((prev) => reduceA2UISectionToggle(prev, key, exp)),
    handleCancel,
    handleAction
  }
}

function useA2UIDerivedFooterAndModel(
  surface: A2UISurfacePayload,
  draft: A2UISurfaceDraftState
): {
  effectiveDataModel: ReturnType<typeof resolveVisibleA2UIDataModel>
  footerState: A2UIFooterSubmitState
  hasErrors: boolean
} {
  const effectiveDataModel = useMemo(
    () => resolveVisibleA2UIDataModel(surface.root, draft.dataModel),
    [surface.root, draft.dataModel]
  )
  const footerState = useMemo(
    () =>
      resolveA2UIFooterSubmitStateWithEffectiveModel(
        surface,
        effectiveDataModel,
        draft.activeTabsByKey,
        draft.expandedSectionsByKey
      ),
    [surface, effectiveDataModel, draft.activeTabsByKey, draft.expandedSectionsByKey]
  )
  return {
    effectiveDataModel,
    footerState,
    hasErrors: Object.keys(draft.errorsByPath).length > 0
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
  const ctrl = useA2UISurfaceController(requestId, surface, initialDraft, onRespond)
  const { effectiveDataModel, footerState, hasErrors } = useA2UIDerivedFooterAndModel(
    surface,
    ctrl.draft
  )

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
          disabled={ctrl.submitting}
          onCancel={ctrl.handleCancel}
        />
        {ctrl.draft.hasSubmittedAttempt && hasErrors ? (
          <Alert severity="error" variant="outlined" sx={{ py: 0.25 }}>
            {chatCopy.a2uiValidationBanner}
          </Alert>
        ) : null}
        <A2UISurfaceRenderer
          root={surface.root}
          dataModel={ctrl.draft.dataModel}
          effectiveDataModel={effectiveDataModel}
          mode="interactive"
          submitting={ctrl.submitting}
          errorsByPath={ctrl.draft.errorsByPath}
          activeTabsByKey={ctrl.draft.activeTabsByKey}
          expandedSectionsByKey={ctrl.draft.expandedSectionsByKey}
          onTabChange={ctrl.handleTabChange}
          onSectionToggle={ctrl.handleSectionToggle}
          onDataChange={ctrl.handleDataChange}
          onAction={ctrl.handleAction}
        />
        <A2UIDefaultActionFooter
          visible={footerState.showFooter}
          cancelDisabled={ctrl.submitting}
          submitDisabled={ctrl.submitting || footerState.submitDisabled}
          onCancel={ctrl.handleCancel}
          onSubmit={() => {
            if (footerState.submitDisabled) return
            ctrl.handleAction(
              footerState.targetButton ?? {
                type: 'Button',
                label: chatCopy.submit,
                actionId: 'submit',
                variant: 'primary',
                requiresValid: true
              }
            )
          }}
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
        key={request.requestId}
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
        key={request.requestId}
        requestId={request.requestId}
        surface={validated.surface}
        initialDraft={initialDraft}
        onRespond={onRespond}
      />
    </A2UIErrorBoundary>
  )
}
