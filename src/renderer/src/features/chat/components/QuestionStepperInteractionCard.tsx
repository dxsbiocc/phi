import {
  Box,
  Button,
  Checkbox,
  Chip,
  FormControlLabel,
  MobileStepper,
  Paper,
  Radio,
  Stack,
  TextField,
  Typography
} from '@mui/material'
import type { Theme } from '@mui/material/styles'
import type React from 'react'
import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { LabeledIconButton } from '../../../components/LabeledIconButton'
import { composerPopupGlassStyles } from '../../../components/chat/composerControlStyles'
import { PhiIcons } from '../../../icons'
import { useUiLanguage } from '../../../lib/i18n'
import type { AgentUserInteractionRequest, AgentUserInteractionResponse } from '../../../types'
import {
  setCachedQuestionStepperAnswerState,
  setCachedQuestionStepperViewState
} from '../lib/a2uiDraftCache'
import { chatCopy } from '../lib/chatCopy'
import {
  buildQuestionStepperAnswers,
  reduceQuestionStepperActiveStep,
  reduceQuestionStepperCustomAnswer,
  reduceQuestionStepperMultiToggle,
  reduceQuestionStepperSingleSelect,
  resolveInitialQuestionStepperStates,
  selectedQuestionStepperPreviews,
  type QuestionStepperAnswerState,
  type QuestionStepperViewState
} from '../lib/questionStepperModel'
import { InteractionPreviewCard } from './InteractionPreviewCard'

const StepArrowIcon = PhiIcons.action.back
const EMPTY_MULTI_SELECTION: readonly string[] = Object.freeze([])

type QuestionItem = AgentUserInteractionRequest['questions'][number]

type QuestionRespondHandler = (
  requestId: string,
  response: AgentUserInteractionResponse,
  cancelled?: boolean
) => void

const STEPPER_PAPER_SX = (theme: Theme): Record<string, unknown> => ({
  ...composerPopupGlassStyles(theme),
  width: '100%',
  mb: 1,
  borderRadius: 2,
  p: 1.25,
  maxHeight: 'min(52vh, 460px)',
  overflowY: 'auto'
})

const QuestionOptionsList = memo(function QuestionOptionsList({
  question,
  disabled,
  hasCustomAnswer,
  selectedSingle,
  selectedMulti,
  onSelectSingle,
  onToggleMulti
}: {
  question: QuestionItem
  disabled: boolean
  hasCustomAnswer: boolean
  selectedSingle: string | undefined
  selectedMulti: readonly string[]
  onSelectSingle: (label: string) => void
  onToggleMulti: (label: string) => void
}): React.JSX.Element {
  return (
    <Stack spacing={0.5}>
      {question.options.map((option) => {
        const selected =
          !hasCustomAnswer &&
          (question.multiSelect
            ? selectedMulti.includes(option.label)
            : selectedSingle === option.label)
        return (
          <Box
            key={option.label}
            sx={{
              border: '1px solid',
              borderColor: selected ? 'primary.main' : 'divider',
              borderRadius: 1.25,
              bgcolor: selected ? 'action.selected' : 'transparent',
              px: 0.75,
              py: 0.25
            }}
          >
            <FormControlLabel
              disabled={disabled}
              control={
                question.multiSelect ? (
                  <Checkbox
                    size="small"
                    disabled={disabled}
                    checked={selected}
                    onChange={() => onToggleMulti(option.label)}
                  />
                ) : (
                  <Radio
                    size="small"
                    disabled={disabled}
                    checked={selected}
                    onChange={() => onSelectSingle(option.label)}
                  />
                )
              }
              label={
                <Box sx={{ minWidth: 0, py: 0.35 }}>
                  <Typography variant="body2" sx={{ fontWeight: 700, lineHeight: 1.35 }}>
                    {option.label}
                  </Typography>
                  <Typography
                    variant="caption"
                    color="text.secondary"
                    sx={{ display: 'block', lineHeight: 1.35, mt: 0.15 }}
                  >
                    {option.description}
                  </Typography>
                </Box>
              }
              sx={{ alignItems: 'flex-start', m: 0, width: '100%' }}
            />
          </Box>
        )
      })}
    </Stack>
  )
})

const QuestionCustomInput = memo(function QuestionCustomInput({
  value,
  disabled,
  hasCustomAnswer,
  onChange,
  onSubmitOrAdvance
}: {
  value: string
  disabled: boolean
  hasCustomAnswer: boolean
  onChange: (next: string) => void
  onSubmitOrAdvance: () => void
}): React.JSX.Element {
  return (
    <TextField
      fullWidth
      disabled={disabled}
      placeholder={chatCopy.customAnswer}
      value={value}
      onChange={(event) => onChange(event.target.value)}
      onKeyDown={(event) => {
        if (disabled || event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) {
          return
        }
        event.preventDefault()
        onSubmitOrAdvance()
      }}
      slotProps={{ htmlInput: { 'aria-label': chatCopy.customAnswer } }}
      sx={{
        '& .MuiOutlinedInput-root': {
          borderRadius: 1.25,
          minHeight: 48,
          ...(hasCustomAnswer
            ? {
                bgcolor: 'action.selected',
                '& .MuiOutlinedInput-notchedOutline, &:hover .MuiOutlinedInput-notchedOutline': {
                  borderColor: 'primary.main'
                }
              }
            : null)
        },
        '& .MuiOutlinedInput-input': { py: 1.5, fontSize: '0.875rem' }
      }}
    />
  )
})

const QuestionStepperFooter = memo(function QuestionStepperFooter({
  steps,
  activeStep,
  disabled,
  isFirst,
  isLast,
  onPrevious,
  onNext,
  onSubmit
}: {
  steps: number
  activeStep: number
  disabled: boolean
  isFirst: boolean
  isLast: boolean
  onPrevious: () => void
  onNext: () => void
  onSubmit: () => void
}): React.JSX.Element {
  return (
    <MobileStepper
      variant="text"
      steps={steps}
      position="static"
      activeStep={activeStep}
      sx={{
        bgcolor: 'transparent',
        px: 0,
        py: 0,
        minHeight: 36,
        '& .MuiMobileStepper-progress': {
          mx: 2,
          minWidth: 48,
          textAlign: 'center',
          color: 'text.primary',
          fontWeight: 600
        }
      }}
      backButton={
        <Button
          size="small"
          disabled={disabled || isFirst}
          onClick={onPrevious}
          startIcon={
            <StepArrowIcon sx={{ fontSize: 18, transform: 'rotate(180deg)', flexShrink: 0 }} />
          }
        >
          {chatCopy.previous}
        </Button>
      }
      nextButton={
        isLast ? (
          <Button size="small" variant="contained" disabled={disabled} onClick={onSubmit}>
            {chatCopy.submit}
          </Button>
        ) : (
          <Button
            size="small"
            variant="contained"
            disabled={disabled}
            onClick={onNext}
            endIcon={<StepArrowIcon sx={{ fontSize: 18, flexShrink: 0 }} />}
          >
            {chatCopy.next}
          </Button>
        )
      }
    />
  )
})

type StepperLiveSnapshot = {
  request: AgentUserInteractionRequest
  seedAnswers: QuestionStepperAnswerState
  seedView: QuestionStepperViewState
  answerState: QuestionStepperAnswerState
  activeQuestionIndex: number
  isLastQuestion: boolean
  submitting: boolean
  onRespond: QuestionRespondHandler
}

type StepperActionHandlers = {
  onSelectSingle: (label: string) => void
  onToggleMulti: (label: string) => void
  onCustomChange: (val: string) => void
  onSubmitOrAdvance: () => void
  onPrevious: () => void
  onNext: () => void
  onSubmit: () => void
  onCancel: () => void
}

function useStepperTerminalActions(
  latestRef: React.RefObject<StepperLiveSnapshot>,
  setSubmittedForId: React.Dispatch<React.SetStateAction<string | null>>
): { onSubmit: () => void; onCancel: () => void } {
  const onSubmit = useCallback((): void => {
    const cur = latestRef.current
    if (cur.submitting) return
    const requestId = cur.request.requestId
    setSubmittedForId(requestId)
    void Promise.resolve(
      cur.onRespond(
        requestId,
        {
          requestId,
          answers: buildQuestionStepperAnswers(cur.request, cur.answerState)
        },
        false
      )
    ).catch(() => {
      setSubmittedForId((prev) => (prev === requestId ? null : prev))
    })
  }, [latestRef, setSubmittedForId])
  const onCancel = useCallback((): void => {
    const cur = latestRef.current
    if (cur.submitting) return
    const requestId = cur.request.requestId
    setSubmittedForId(requestId)
    void Promise.resolve(
      cur.onRespond(requestId, { requestId, answers: [], cancelled: true }, true)
    ).catch(() => {
      setSubmittedForId((prev) => (prev === requestId ? null : prev))
    })
  }, [latestRef, setSubmittedForId])
  return { onSubmit, onCancel }
}

function useStableStepperActions(
  latestRef: React.RefObject<StepperLiveSnapshot>,
  setAnswerState: React.Dispatch<React.SetStateAction<QuestionStepperAnswerState>>,
  setViewState: React.Dispatch<React.SetStateAction<QuestionStepperViewState>>,
  setSubmittedForId: React.Dispatch<React.SetStateAction<string | null>>
): StepperActionHandlers {
  const updateAnswers = useCallback(
    (reducer: (base: QuestionStepperAnswerState, idx: number) => QuestionStepperAnswerState) => {
      const cur = latestRef.current
      if (cur.submitting) return
      setAnswerState((prev) => {
        const base = prev.requestId === cur.request.requestId ? prev : cur.seedAnswers
        const next = reducer(base, cur.activeQuestionIndex)
        if (next !== base) setCachedQuestionStepperAnswerState(next)
        return next
      })
    },
    [latestRef, setAnswerState]
  )
  const stepTo = useCallback(
    (delta: number) => {
      const cur = latestRef.current
      if (cur.submitting) return
      setViewState((prev) => {
        const base = prev.requestId === cur.request.requestId ? prev : cur.seedView
        const next = reduceQuestionStepperActiveStep(
          base,
          cur.activeQuestionIndex + delta,
          cur.request.questions.length
        )
        if (next !== base) setCachedQuestionStepperViewState(next)
        return next
      })
    },
    [latestRef, setViewState]
  )
  const { onSubmit, onCancel } = useStepperTerminalActions(latestRef, setSubmittedForId)
  const onSelectSingle = useCallback(
    (label: string) => updateAnswers((b, idx) => reduceQuestionStepperSingleSelect(b, idx, label)),
    [updateAnswers]
  )
  const onToggleMulti = useCallback(
    (label: string) => updateAnswers((b, idx) => reduceQuestionStepperMultiToggle(b, idx, label)),
    [updateAnswers]
  )
  const onCustomChange = useCallback(
    (val: string) => updateAnswers((b, idx) => reduceQuestionStepperCustomAnswer(b, idx, val)),
    [updateAnswers]
  )
  const onPrevious = useCallback(() => stepTo(-1), [stepTo])
  const onNext = useCallback(() => stepTo(1), [stepTo])
  const onSubmitOrAdvance = useCallback(() => {
    if (latestRef.current.isLastQuestion) onSubmit()
    else stepTo(1)
  }, [latestRef, onSubmit, stepTo])
  return {
    onSelectSingle,
    onToggleMulti,
    onCustomChange,
    onSubmitOrAdvance,
    onPrevious,
    onNext,
    onSubmit,
    onCancel
  }
}

type QuestionStepperControllerResult = StepperActionHandlers & {
  answerState: QuestionStepperAnswerState
  activeQuestionIndex: number
  activeQuestion: QuestionItem
  submitting: boolean
  isFirstQuestion: boolean
  isLastQuestion: boolean
  customValue: string
  hasCustomAnswer: boolean
  previews: string[]
}

function useQuestionStepperController(
  request: AgentUserInteractionRequest,
  onRespond: QuestionRespondHandler
): QuestionStepperControllerResult {
  const { seedAnswers, seedView } = useMemo(
    () => resolveInitialQuestionStepperStates(request),
    [request]
  )
  const [rawAnswers, setAnswerState] = useState<QuestionStepperAnswerState>(seedAnswers)
  const [rawView, setViewState] = useState<QuestionStepperViewState>(seedView)
  const [submittedForId, setSubmittedForId] = useState<string | null>(null)

  const submitting = submittedForId === request.requestId
  const answerState = rawAnswers.requestId === request.requestId ? rawAnswers : seedAnswers
  const viewState = rawView.requestId === request.requestId ? rawView : seedView
  const activeQuestionIndex = Math.min(
    viewState.activeQuestionIndex,
    Math.max(0, request.questions.length - 1)
  )
  const isLastQuestion = activeQuestionIndex === request.questions.length - 1
  const snapshot: StepperLiveSnapshot = {
    request,
    seedAnswers,
    seedView,
    answerState,
    activeQuestionIndex,
    isLastQuestion,
    submitting,
    onRespond
  }
  const latestRef = useRef<StepperLiveSnapshot>(snapshot)
  useLayoutEffect(() => {
    latestRef.current = snapshot
  })

  const actions = useStableStepperActions(
    latestRef,
    setAnswerState,
    setViewState,
    setSubmittedForId
  )
  const customValue = answerState.customByQuestion[activeQuestionIndex] ?? ''
  const previews = useMemo(
    () => selectedQuestionStepperPreviews(request, answerState, activeQuestionIndex),
    [request, answerState, activeQuestionIndex]
  )

  return {
    answerState,
    activeQuestionIndex,
    activeQuestion: request.questions[activeQuestionIndex]!,
    submitting,
    isFirstQuestion: activeQuestionIndex === 0,
    isLastQuestion,
    customValue,
    hasCustomAnswer: customValue.trim().length > 0,
    previews,
    ...actions
  }
}

export function QuestionStepperInteractionCard({
  request,
  onRespond
}: {
  request: AgentUserInteractionRequest
  onRespond: QuestionRespondHandler
}): React.JSX.Element {
  useUiLanguage()
  const ctrl = useQuestionStepperController(request, onRespond)
  const idx = ctrl.activeQuestionIndex

  return (
    <Paper
      variant="outlined"
      role="alert"
      aria-label={chatCopy.awaitingUserInput}
      sx={STEPPER_PAPER_SX}
    >
      <Stack spacing={1.25}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          <Typography variant="subtitle2" sx={{ fontWeight: 700, flex: 1, minWidth: 0 }}>
            {chatCopy.selectionNeeded}
          </Typography>
          <LabeledIconButton
            label={chatCopy.cancel}
            size="small"
            disabled={ctrl.submitting}
            onClick={ctrl.onCancel}
          >
            <PhiIcons.action.close size={16} aria-hidden />
          </LabeledIconButton>
        </Box>
        <Stack spacing={0.75}>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, flexWrap: 'wrap' }}>
            <Typography variant="caption" color="primary" sx={{ fontWeight: 700, lineHeight: 1.4 }}>
              {ctrl.activeQuestion.header}
            </Typography>
            {ctrl.activeQuestion.multiSelect && (
              <Chip size="small" label={chatCopy.selectMultiple} />
            )}
          </Box>
          <Typography variant="body2" sx={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
            {ctrl.activeQuestion.question}
          </Typography>
          <QuestionOptionsList
            question={ctrl.activeQuestion}
            disabled={ctrl.submitting}
            hasCustomAnswer={ctrl.hasCustomAnswer}
            selectedSingle={ctrl.answerState.selectedByQuestion[idx]}
            selectedMulti={ctrl.answerState.multiByQuestion[idx] ?? EMPTY_MULTI_SELECTION}
            onSelectSingle={ctrl.onSelectSingle}
            onToggleMulti={ctrl.onToggleMulti}
          />
          {ctrl.previews.map((preview) => (
            <InteractionPreviewCard key={preview} preview={preview} />
          ))}
          <QuestionCustomInput
            value={ctrl.customValue}
            disabled={ctrl.submitting}
            hasCustomAnswer={ctrl.hasCustomAnswer}
            onChange={ctrl.onCustomChange}
            onSubmitOrAdvance={ctrl.onSubmitOrAdvance}
          />
        </Stack>
        <QuestionStepperFooter
          steps={request.questions.length}
          activeStep={idx}
          disabled={ctrl.submitting}
          isFirst={ctrl.isFirstQuestion}
          isLast={ctrl.isLastQuestion}
          onPrevious={ctrl.onPrevious}
          onNext={ctrl.onNext}
          onSubmit={ctrl.onSubmit}
        />
      </Stack>
    </Paper>
  )
}
