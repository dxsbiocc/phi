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
import type React from 'react'
import { useMemo, useState } from 'react'
import { LabeledIconButton } from '../../../components/LabeledIconButton'
import { PhiIcons } from '../../../icons'
import { useUiLanguage } from '../../../lib/i18n'
import type {
  AgentUserInteractionAnswer,
  AgentUserInteractionRequest,
  AgentUserInteractionResponse
} from '../../../types'
import { chatCopy } from '../lib/chatCopy'
import { InteractionPreviewCard } from './InteractionPreviewCard'

const StepArrowIcon = PhiIcons.action.back

type QuestionItem = AgentUserInteractionRequest['questions'][number]

type QuestionRespondHandler = (
  requestId: string,
  response: AgentUserInteractionResponse,
  cancelled?: boolean
) => void

type DraftState = {
  requestId: string
  activeQuestionIndex: number
  selectedByQuestion: Record<number, string>
  multiByQuestion: Record<number, string[]>
  customByQuestion: Record<number, string>
}

const STEPPER_PAPER_SX = {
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

function defaultDraft(request: AgentUserInteractionRequest): DraftState {
  const selectedByQuestion: Record<number, string> = {}
  request.questions.forEach((question, index) => {
    if (!question.multiSelect) {
      selectedByQuestion[index] = question.options[0]?.label ?? ''
    }
  })
  return {
    requestId: request.requestId,
    activeQuestionIndex: 0,
    selectedByQuestion,
    multiByQuestion: {},
    customByQuestion: {}
  }
}

function trimmedOrUndefined(value: string | undefined): string | undefined {
  const trimmed = value?.trim() ?? ''
  return trimmed.length > 0 ? trimmed : undefined
}

function selectedPreviews(
  request: AgentUserInteractionRequest,
  draft: DraftState,
  questionIndex: number
): string[] {
  const question = request.questions[questionIndex]
  if (!question || trimmedOrUndefined(draft.customByQuestion[questionIndex])) return []
  const selectedLabels = question.multiSelect
    ? (draft.multiByQuestion[questionIndex] ?? [])
    : [draft.selectedByQuestion[questionIndex]].filter((label): label is string => Boolean(label))
  return selectedLabels.flatMap((label) => {
    const preview = question.options.find((option) => option.label === label)?.preview
    return preview ? [preview] : []
  })
}

function answersFromDraft(
  request: AgentUserInteractionRequest,
  draft: DraftState
): AgentUserInteractionAnswer[] {
  return request.questions.map((question, questionIndex) => {
    const custom = trimmedOrUndefined(draft.customByQuestion[questionIndex])
    if (custom) {
      return { questionIndex, question: question.question, kind: 'custom', answer: custom }
    }
    if (question.multiSelect) {
      return {
        questionIndex,
        question: question.question,
        kind: 'multi',
        answer: null,
        selected: draft.multiByQuestion[questionIndex] ?? []
      }
    }
    const selected = draft.selectedByQuestion[questionIndex] ?? question.options[0]?.label ?? null
    const option = question.options.find((item) => item.label === selected)
    return {
      questionIndex,
      question: question.question,
      kind: 'option',
      answer: selected,
      ...(option?.preview ? { preview: option.preview } : {})
    }
  })
}

function toggleMultiDraftOption(curr: DraftState, idx: number, label: string): DraftState {
  const hadCustom = Boolean(trimmedOrUndefined(curr.customByQuestion[idx]))
  const selected = hadCustom ? [] : (curr.multiByQuestion[idx] ?? [])
  const next = selected.includes(label)
    ? selected.filter((item) => item !== label)
    : [...selected, label]
  return {
    ...curr,
    multiByQuestion: { ...curr.multiByQuestion, [idx]: next },
    customByQuestion: { ...curr.customByQuestion, [idx]: '' }
  }
}

function QuestionOptionsList({
  question,
  hasCustomAnswer,
  selectedSingle,
  selectedMulti,
  onSelectSingle,
  onToggleMulti
}: {
  question: QuestionItem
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
              bgcolor: selected ? 'action.selected' : 'background.paper',
              px: 0.75,
              py: 0.25
            }}
          >
            <FormControlLabel
              control={
                question.multiSelect ? (
                  <Checkbox
                    size="small"
                    checked={selected}
                    onChange={() => onToggleMulti(option.label)}
                  />
                ) : (
                  <Radio
                    size="small"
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
}

function QuestionCustomInput({
  value,
  hasCustomAnswer,
  onChange,
  onSubmitOrAdvance
}: {
  value: string
  hasCustomAnswer: boolean
  onChange: (next: string) => void
  onSubmitOrAdvance: () => void
}): React.JSX.Element {
  return (
    <TextField
      fullWidth
      placeholder={chatCopy.customAnswer}
      value={value}
      onChange={(event) => onChange(event.target.value)}
      onKeyDown={(event) => {
        if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return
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
}

function QuestionStepperFooter({
  steps,
  activeStep,
  isFirst,
  isLast,
  onPrevious,
  onNext,
  onSubmit
}: {
  steps: number
  activeStep: number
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
          disabled={isFirst}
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
          <Button size="small" variant="contained" onClick={onSubmit}>
            {chatCopy.submit}
          </Button>
        ) : (
          <Button
            size="small"
            variant="contained"
            onClick={onNext}
            endIcon={<StepArrowIcon sx={{ fontSize: 18, flexShrink: 0 }} />}
          >
            {chatCopy.next}
          </Button>
        )
      }
    />
  )
}

type QuestionStepperController = {
  draft: DraftState
  activeQuestionIndex: number
  activeQuestion: QuestionItem
  isFirstQuestion: boolean
  isLastQuestion: boolean
  customValue: string
  hasCustomAnswer: boolean
  previews: string[]
  setActiveQuestion: (idx: number) => void
  setSingleSelection: (idx: number, label: string) => void
  toggleMultiSelection: (idx: number, label: string) => void
  setCustomAnswer: (idx: number, val: string) => void
  submit: () => void
  cancel: () => void
}

function useQuestionStepperController(
  request: AgentUserInteractionRequest,
  onRespond: QuestionRespondHandler
): QuestionStepperController {
  const initialDraft = useMemo(() => defaultDraft(request), [request])
  const [draftState, setDraftState] = useState<DraftState | null>(null)
  const draft = draftState?.requestId === request.requestId ? draftState : initialDraft
  const activeQuestionIndex = Math.min(draft.activeQuestionIndex, request.questions.length - 1)
  const activeQuestion = request.questions[activeQuestionIndex]!
  const customValue = draft.customByQuestion[activeQuestionIndex] ?? ''
  const updateDraft = (updater: (curr: DraftState) => DraftState): void => {
    setDraftState((curr) =>
      updater(curr?.requestId === request.requestId ? curr : defaultDraft(request))
    )
  }

  return {
    draft,
    activeQuestionIndex,
    activeQuestion,
    isFirstQuestion: activeQuestionIndex === 0,
    isLastQuestion: activeQuestionIndex === request.questions.length - 1,
    customValue,
    hasCustomAnswer: customValue.trim().length > 0,
    previews: selectedPreviews(request, draft, activeQuestionIndex),
    setActiveQuestion: (idx: number) => {
      const clamped = Math.max(0, Math.min(idx, request.questions.length - 1))
      updateDraft((curr) => ({ ...curr, activeQuestionIndex: clamped }))
    },
    setSingleSelection: (idx: number, label: string) =>
      updateDraft((curr) => ({
        ...curr,
        selectedByQuestion: { ...curr.selectedByQuestion, [idx]: label },
        customByQuestion: { ...curr.customByQuestion, [idx]: '' }
      })),
    toggleMultiSelection: (idx: number, label: string) =>
      updateDraft((curr) => toggleMultiDraftOption(curr, idx, label)),
    setCustomAnswer: (idx: number, val: string) =>
      updateDraft((curr) => ({
        ...curr,
        customByQuestion: { ...curr.customByQuestion, [idx]: val }
      })),
    submit: () =>
      onRespond(
        request.requestId,
        { requestId: request.requestId, answers: answersFromDraft(request, draft) },
        false
      ),
    cancel: () =>
      onRespond(
        request.requestId,
        { requestId: request.requestId, answers: [], cancelled: true },
        true
      )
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
          <LabeledIconButton label={chatCopy.cancel} size="small" onClick={ctrl.cancel}>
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
            hasCustomAnswer={ctrl.hasCustomAnswer}
            selectedSingle={ctrl.draft.selectedByQuestion[idx]}
            selectedMulti={ctrl.draft.multiByQuestion[idx] ?? []}
            onSelectSingle={(label) => ctrl.setSingleSelection(idx, label)}
            onToggleMulti={(label) => ctrl.toggleMultiSelection(idx, label)}
          />
          {ctrl.previews.map((preview) => (
            <InteractionPreviewCard key={preview} preview={preview} />
          ))}
          <QuestionCustomInput
            value={ctrl.customValue}
            hasCustomAnswer={ctrl.hasCustomAnswer}
            onChange={(val) => ctrl.setCustomAnswer(idx, val)}
            onSubmitOrAdvance={() =>
              ctrl.isLastQuestion ? ctrl.submit() : ctrl.setActiveQuestion(idx + 1)
            }
          />
        </Stack>
        <QuestionStepperFooter
          steps={request.questions.length}
          activeStep={idx}
          isFirst={ctrl.isFirstQuestion}
          isLast={ctrl.isLastQuestion}
          onPrevious={() => ctrl.setActiveQuestion(idx - 1)}
          onNext={() => ctrl.setActiveQuestion(idx + 1)}
          onSubmit={ctrl.submit}
        />
      </Stack>
    </Paper>
  )
}
