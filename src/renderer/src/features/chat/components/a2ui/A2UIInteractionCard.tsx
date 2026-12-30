import { Alert, Box, Button, Paper, Stack, Typography } from '@mui/material'
import type React from 'react'
import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type {
  A2UIButtonNode,
  A2UIDataModel,
  A2UIDataValue,
  A2UISurfacePayload
} from '../../../../../../shared/a2uiTypes'
import { LabeledIconButton } from '../../../../components/LabeledIconButton'
import { PhiIcons } from '../../../../icons'
import { useUiLanguage } from '../../../../lib/i18n'
import type { AgentUserInteractionRequest, AgentUserInteractionResponse } from '../../../../types'
import {
  getCachedA2UIFormState,
  getCachedA2UIViewState,
  setCachedA2UIFormState,
  setCachedA2UIViewState
} from '../../lib/a2uiDraftCache'
import {
  EMPTY_A2UI_ERRORS,
  evaluateA2UIFormButtonAction,
  reduceA2UIFormDataChange,
  reduceA2UIViewSectionToggle,
  reduceA2UIViewTabChange,
  reduceA2UIViewTableSort,
  resolveA2UIFooterSubmitStateWithEffectiveModel,
  resolveA2UIFormStateForRequest,
  resolveA2UIViewStateForRequest,
  resolveA2UIVisibilityEvalModel,
  splitA2UISurfaceDraft,
  validateA2UISurfaceForRenderer,
  type A2UIFooterSubmitState,
  type A2UIFormButtonActionEvaluation,
  type A2UISurfaceDraftState,
  type A2UISurfaceFormState,
  type A2UISurfaceViewState
} from '../../lib/a2uiModel'
import { chatCopy } from '../../lib/chatCopy'
import type { Theme } from '@mui/material/styles'
import { composerPopupGlassStyles } from '../../../../components/chat/composerControlStyles'
import {
  A2UIDegradedFallbackCard,
  A2UIErrorBoundary,
  type A2UIRespondHandler
} from './A2UIErrorBoundary'
import { A2UISurfaceRenderer } from './A2UISurfaceRenderer'

const INTERACTION_CARD_PAPER_SX = (theme: Theme): Record<string, unknown> => ({
  ...composerPopupGlassStyles(theme),
  width: '100%',
  mb: 1.25,
  borderRadius: 2,
  maxHeight: 'min(66vh, 600px)',
  display: 'flex',
  flexDirection: 'column',
  overflow: 'hidden'
})

const INTERACTION_CARD_HEADER_SX = {
  display: 'flex',
  alignItems: 'flex-start',
  gap: 1.5,
  px: 2.25,
  py: 1.5,
  borderBottom: '1px solid',
  borderColor: 'divider',
  flexShrink: 0
} as const

const INTERACTION_CARD_BODY_SX = {
  flex: 1,
  minHeight: 0,
  overflowY: 'auto',
  px: 2.25,
  py: 2
} as const

const INTERACTION_CARD_FOOTER_SX = {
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

const FOOTER_BUTTON_SX = {
  minHeight: 36,
  px: 2,
  borderRadius: 1.25,
  textTransform: 'none',
  fontWeight: 600
} as const

const A2UISurfaceHeader = memo(function A2UISurfaceHeader({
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
    <Box sx={INTERACTION_CARD_HEADER_SX}>
      <Box sx={{ flex: 1, minWidth: 0 }}>
        <Typography variant="subtitle2" sx={{ fontWeight: 700, lineHeight: 1.4 }}>
          {title}
        </Typography>
        {description ? (
          <Typography
            variant="caption"
            color="text.secondary"
            sx={{ display: 'block', mt: 0.35, lineHeight: 1.45 }}
          >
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
})

const A2UIDefaultActionFooter = memo(function A2UIDefaultActionFooter({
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
    <Box sx={INTERACTION_CARD_FOOTER_SX}>
      <Button
        size="small"
        variant="outlined"
        disabled={cancelDisabled}
        onClick={onCancel}
        sx={FOOTER_BUTTON_SX}
      >
        {chatCopy.cancel}
      </Button>
      <Button
        size="small"
        variant="contained"
        disabled={submitDisabled}
        onClick={onSubmit}
        sx={FOOTER_BUTTON_SX}
      >
        {chatCopy.submit}
      </Button>
    </Box>
  )
})

function buildA2UISubmitResponse(
  requestId: string,
  evaluation: Extract<A2UIFormButtonActionEvaluation, { kind: 'submit' }>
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

function useInitialSplitStates(
  requestId: string,
  surface: A2UISurfacePayload,
  providedInitialDraft: A2UISurfaceDraftState | null | undefined
): {
  seedForm: A2UISurfaceFormState
  seedView: A2UISurfaceViewState
} {
  return useMemo(() => {
    const provided =
      providedInitialDraft?.requestId === requestId
        ? splitA2UISurfaceDraft(providedInitialDraft)
        : undefined
    return {
      seedForm: resolveA2UIFormStateForRequest(
        requestId,
        surface,
        provided?.formState ?? getCachedA2UIFormState(requestId)
      ),
      seedView: resolveA2UIViewStateForRequest(
        requestId,
        provided?.viewState ?? getCachedA2UIViewState(requestId)
      )
    }
  }, [requestId, surface, providedInitialDraft])
}

type ControllerLiveSnapshot = {
  requestId: string
  surface: A2UISurfacePayload
  seedForm: A2UISurfaceFormState
  seedView: A2UISurfaceViewState
  formState: A2UISurfaceFormState
  viewState: A2UISurfaceViewState
  submitting: boolean
  onRespond: A2UIRespondHandler
}

type SurfaceActionHandlers = {
  handleDataChange: (bindPath: string, value: A2UIDataValue) => void
  handleTabChange: (tabsKey: string, tabId: string) => void
  handleSectionToggle: (sectionKey: string, expanded: boolean) => void
  handleTableSortChange: (tableKey: string, columnKey: string) => void
  handleCancel: () => void
  handleAction: (button: A2UIButtonNode) => void
}

function useStableViewCallbacks(
  latestRef: React.RefObject<ControllerLiveSnapshot>,
  setViewState: React.Dispatch<React.SetStateAction<A2UISurfaceViewState>>
): Pick<
  SurfaceActionHandlers,
  'handleTabChange' | 'handleSectionToggle' | 'handleTableSortChange'
> {
  const applyViewUpdate = useCallback(
    (reducer: (base: A2UISurfaceViewState) => A2UISurfaceViewState): void => {
      const cur = latestRef.current
      setViewState((prev) => {
        const base = prev.requestId === cur.requestId ? prev : cur.seedView
        const next = reducer(base)
        if (next !== base) setCachedA2UIViewState(next)
        return next
      })
    },
    [latestRef, setViewState]
  )
  const handleTabChange = useCallback(
    (key: string, id: string) => applyViewUpdate((b) => reduceA2UIViewTabChange(b, key, id)),
    [applyViewUpdate]
  )
  const handleSectionToggle = useCallback(
    (key: string, exp: boolean) => applyViewUpdate((b) => reduceA2UIViewSectionToggle(b, key, exp)),
    [applyViewUpdate]
  )
  const handleTableSortChange = useCallback(
    (tKey: string, cKey: string) => applyViewUpdate((b) => reduceA2UIViewTableSort(b, tKey, cKey)),
    [applyViewUpdate]
  )
  return { handleTabChange, handleSectionToggle, handleTableSortChange }
}

function useStableSurfaceActions(
  latestRef: React.RefObject<ControllerLiveSnapshot>,
  setFormState: React.Dispatch<React.SetStateAction<A2UISurfaceFormState>>,
  setViewState: React.Dispatch<React.SetStateAction<A2UISurfaceViewState>>,
  setSubmittedForId: React.Dispatch<React.SetStateAction<string | null>>
): SurfaceActionHandlers {
  const viewCallbacks = useStableViewCallbacks(latestRef, setViewState)
  const handleDataChange = useCallback(
    (path: string, val: A2UIDataValue): void => {
      const cur = latestRef.current
      if (cur.submitting) return
      setFormState((prev) => {
        const base = prev.requestId === cur.requestId ? prev : cur.seedForm
        const next = reduceA2UIFormDataChange(base, cur.surface, path, val)
        if (next !== base) setCachedA2UIFormState(next)
        return next
      })
    },
    [latestRef, setFormState]
  )
  const handleCancel = useCallback((): void => {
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
  const handleAction = useCallback(
    (button: A2UIButtonNode): void => {
      const cur = latestRef.current
      if (cur.submitting) return
      const evaluation = evaluateA2UIFormButtonAction(
        cur.formState,
        cur.viewState,
        cur.surface,
        button
      )
      if (evaluation.kind === 'cancel') return handleCancel()
      if (evaluation.kind === 'invalid') {
        setCachedA2UIFormState(evaluation.nextFormState)
        setFormState(evaluation.nextFormState)
        if (evaluation.nextViewState !== cur.viewState) {
          setCachedA2UIViewState(evaluation.nextViewState)
          setViewState(evaluation.nextViewState)
        }
        return
      }
      const requestId = cur.requestId
      setSubmittedForId(requestId)
      void Promise.resolve(
        cur.onRespond(requestId, buildA2UISubmitResponse(requestId, evaluation), false)
      ).catch(() => {
        setSubmittedForId((prev) => (prev === requestId ? null : prev))
      })
    },
    [handleCancel, latestRef, setFormState, setSubmittedForId, setViewState]
  )
  return { handleDataChange, ...viewCallbacks, handleCancel, handleAction }
}

type SurfaceControllerResult = SurfaceActionHandlers & {
  formState: A2UISurfaceFormState
  viewState: A2UISurfaceViewState
  submitting: boolean
}

function useA2UISurfaceController(
  requestId: string,
  surface: A2UISurfacePayload,
  providedInitialDraft: A2UISurfaceDraftState | null | undefined,
  onRespond: A2UIRespondHandler
): SurfaceControllerResult {
  const { seedForm, seedView } = useInitialSplitStates(requestId, surface, providedInitialDraft)
  const [rawFormState, setFormState] = useState<A2UISurfaceFormState>(seedForm)
  const [rawViewState, setViewState] = useState<A2UISurfaceViewState>(seedView)
  const [submittedForId, setSubmittedForId] = useState<string | null>(null)

  const submitting = submittedForId === requestId
  const formState = rawFormState.requestId === requestId ? rawFormState : seedForm
  const viewState = rawViewState.requestId === requestId ? rawViewState : seedView
  const snapshot: ControllerLiveSnapshot = {
    requestId,
    surface,
    seedForm,
    seedView,
    formState,
    viewState,
    submitting,
    onRespond
  }
  const latestRef = useRef<ControllerLiveSnapshot>(snapshot)
  useLayoutEffect(() => {
    latestRef.current = snapshot
  })

  const actions = useStableSurfaceActions(latestRef, setFormState, setViewState, setSubmittedForId)
  return { formState, viewState, submitting, ...actions }
}

function useA2UIDerivedFooterAndModel(
  surface: A2UISurfacePayload,
  formState: A2UISurfaceFormState,
  viewState: A2UISurfaceViewState
): {
  effectiveDataModel: A2UIDataModel
  footerState: A2UIFooterSubmitState
  hasErrors: boolean
} {
  const effectiveDataModel = useMemo(
    () => resolveA2UIVisibilityEvalModel(surface, formState.dataModel),
    [surface, formState.dataModel]
  )
  const footerState = useMemo(
    () =>
      resolveA2UIFooterSubmitStateWithEffectiveModel(
        surface,
        effectiveDataModel,
        viewState.activeTabsByKey,
        viewState.expandedSectionsByKey
      ),
    [surface, effectiveDataModel, viewState.activeTabsByKey, viewState.expandedSectionsByKey]
  )
  const hasErrors =
    formState.errorsByPath !== EMPTY_A2UI_ERRORS && Object.keys(formState.errorsByPath).length > 0
  return { effectiveDataModel, footerState, hasErrors }
}

function useFooterSubmitCallback(
  footerState: A2UIFooterSubmitState,
  onAction: (button: A2UIButtonNode) => void
): () => void {
  const latestFooterRef = useRef<{
    footerState: A2UIFooterSubmitState
    onAction: (button: A2UIButtonNode) => void
  }>({ footerState, onAction })
  useLayoutEffect(() => {
    latestFooterRef.current = { footerState, onAction }
  })
  return useCallback((): void => {
    const { footerState: curFooter, onAction: curAction } = latestFooterRef.current
    if (curFooter.submitDisabled) return
    curAction({
      type: 'Button',
      actionId: 'submit',
      label: chatCopy.submit,
      variant: 'primary',
      requiresValid: true
    })
  }, [])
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
    ctrl.formState,
    ctrl.viewState
  )
  const handleFooterSubmit = useFooterSubmitCallback(footerState, ctrl.handleAction)

  return (
    <Paper
      variant="outlined"
      role="alert"
      data-testid="phi-a2ui-interaction-card"
      aria-label={chatCopy.awaitingUserInput}
      sx={INTERACTION_CARD_PAPER_SX}
    >
      <A2UISurfaceHeader
        title={surface.title}
        description={surface.description}
        disabled={ctrl.submitting}
        onCancel={ctrl.handleCancel}
      />
      <Box sx={INTERACTION_CARD_BODY_SX}>
        <Stack spacing={2}>
          {ctrl.formState.hasSubmittedAttempt && hasErrors ? (
            <Alert severity="error" variant="outlined" sx={{ py: 0.5, borderRadius: 1.25 }}>
              {chatCopy.a2uiValidationBanner}
            </Alert>
          ) : null}
          <A2UISurfaceRenderer
            root={surface.root}
            dataModel={ctrl.formState.dataModel}
            effectiveDataModel={effectiveDataModel}
            mode="interactive"
            submitting={ctrl.submitting}
            errorsByPath={ctrl.formState.errorsByPath}
            activeTabsByKey={ctrl.viewState.activeTabsByKey}
            expandedSectionsByKey={ctrl.viewState.expandedSectionsByKey}
            tableSortByKey={ctrl.viewState.tableSortByKey}
            onTabChange={ctrl.handleTabChange}
            onSectionToggle={ctrl.handleSectionToggle}
            onTableSortChange={ctrl.handleTableSortChange}
            onDataChange={ctrl.handleDataChange}
            onAction={ctrl.handleAction}
          />
        </Stack>
      </Box>
      <A2UIDefaultActionFooter
        visible={footerState.showFooter}
        cancelDisabled={ctrl.submitting}
        submitDisabled={ctrl.submitting || footerState.submitDisabled}
        onCancel={ctrl.handleCancel}
        onSubmit={handleFooterSubmit}
      />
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
