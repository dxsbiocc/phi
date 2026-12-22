import { chatCopy } from '../features/chat/lib/chatCopy'
import { useUiLanguage } from '../lib/i18n'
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
import { useMemo, useState } from 'react'
import { PhiIcons } from '../icons'
import { PlanReviewPanel } from '../features/plan/components/PlanReviewPanel'
import { McpAuthPromptCard } from '../features/chat/components/McpAuthPromptCard'
import { MissingToolPromptCard } from '../features/chat/components/MissingToolPromptCard'
import { InteractionPreviewCard } from '../features/chat/components/InteractionPreviewCard'
import { A2UIInteractionCard } from '../features/chat/components/a2ui/A2UIInteractionCard'
import { LabeledIconButton } from './LabeledIconButton'
import type {
  AgentUserInteractionAnswer,
  AgentUserInteractionRequest,
  AgentUserInteractionResponse
} from '../types'

const StepArrowIcon = PhiIcons.action.back

type UserInteractionPanelProps = {
  request: AgentUserInteractionRequest | null
  onRespond: (
    requestId: string,
    response: AgentUserInteractionResponse,
    cancelled?: boolean
  ) => void
}

type DraftState = {
  requestId: string
  activeQuestionIndex: number
  selectedByQuestion: Record<number, string>
  multiByQuestion: Record<number, string[]>
  customByQuestion: Record<number, string>
}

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
  if (!question) return []
  if (trimmedOrUndefined(draft.customByQuestion[questionIndex])) return []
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
      return {
        questionIndex,
        question: question.question,
        kind: 'custom',
        answer: custom
      }
    }

    if (question.multiSelect) {
      const selected = draft.multiByQuestion[questionIndex] ?? []
      return {
        questionIndex,
        question: question.question,
        kind: 'multi',
        answer: null,
        selected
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

function UserInteractionPanel({
  request,
  onRespond
}: UserInteractionPanelProps): React.JSX.Element {
  useUiLanguage()
  const initialDraft = useMemo(() => (request ? defaultDraft(request) : null), [request])
  const [draftState, setDraftState] = useState<DraftState | null>(null)

  if (request?.planReview) return <PlanReviewPanel request={request} onRespond={onRespond} />
  const missingTool = request?.missingTool
  if (request && missingTool) {
    return (
      <MissingToolPromptCard
        request={{ requestId: request.requestId, ...missingTool }}
        onRespond={onRespond}
      />
    )
  }
  const mcpAuth = request?.mcpAuth
  if (request && mcpAuth) {
    return (
      <McpAuthPromptCard
        request={{ requestId: request.requestId, ...mcpAuth }}
        onRespond={onRespond}
      />
    )
  }
  if (request && request.a2ui !== undefined) {
    return <A2UIInteractionCard key={request.requestId} request={request} onRespond={onRespond} />
  }

  if (!request || !initialDraft || request.questions.length === 0) {
    return <></>
  }

  const draft = draftState?.requestId === request.requestId ? draftState : initialDraft
  const activeQuestionIndex = Math.min(draft.activeQuestionIndex, request.questions.length - 1)
  const activeQuestion = request.questions[activeQuestionIndex]
  const isFirstQuestion = activeQuestionIndex === 0
  const isLastQuestion = activeQuestionIndex === request.questions.length - 1
  const customValue = draft.customByQuestion[activeQuestionIndex] ?? ''
  const hasCustomAnswer = customValue.trim().length > 0
  const previews = selectedPreviews(request, draft, activeQuestionIndex)

  const updateDraft = (updater: (draft: DraftState) => DraftState): void => {
    setDraftState((current) =>
      updater(current?.requestId === request.requestId ? current : defaultDraft(request))
    )
  }

  const setActiveQuestion = (questionIndex: number): void => {
    const clamped = Math.max(0, Math.min(questionIndex, request.questions.length - 1))
    updateDraft((current) => ({ ...current, activeQuestionIndex: clamped }))
  }
  const setSingleSelection = (questionIndex: number, label: string): void => {
    updateDraft((current) => ({
      ...current,
      selectedByQuestion: { ...current.selectedByQuestion, [questionIndex]: label },
      customByQuestion: { ...current.customByQuestion, [questionIndex]: '' }
    }))
  }
  const toggleMultiSelection = (questionIndex: number, label: string): void => {
    updateDraft((current) => {
      const hadCustom = Boolean(trimmedOrUndefined(current.customByQuestion[questionIndex]))
      const selected = hadCustom ? [] : (current.multiByQuestion[questionIndex] ?? [])
      const nextSelected = selected.includes(label)
        ? selected.filter((item) => item !== label)
        : [...selected, label]
      return {
        ...current,
        multiByQuestion: { ...current.multiByQuestion, [questionIndex]: nextSelected },
        customByQuestion: { ...current.customByQuestion, [questionIndex]: '' }
      }
    })
  }
  const setCustomAnswer = (questionIndex: number, value: string): void => {
    updateDraft((current) => ({
      ...current,
      customByQuestion: { ...current.customByQuestion, [questionIndex]: value }
    }))
  }

  const submit = (): void => {
    const response: AgentUserInteractionResponse = {
      requestId: request.requestId,
      answers: answersFromDraft(request, draft)
    }
    onRespond(request.requestId, response, false)
  }
  const cancel = (): void => {
    onRespond(
      request.requestId,
      { requestId: request.requestId, answers: [], cancelled: true },
      true
    )
  }

  return (
    <Paper
      variant="outlined"
      role="alert"
      aria-label={chatCopy.awaitingUserInput}
      sx={{
        width: '100%',
        mb: 1,
        borderRadius: 2,
        p: 1.25,
        borderColor: 'divider',
        bgcolor: 'background.paper',
        boxShadow: 'none',
        maxHeight: 'min(52vh, 460px)',
        overflowY: 'auto'
      }}
    >
      <Stack spacing={1.25}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          <Box sx={{ flex: 1, minWidth: 0 }}>
            <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
              {chatCopy.selectionNeeded}
            </Typography>
          </Box>
          <LabeledIconButton label={chatCopy.cancel} size="small" onClick={cancel}>
            <PhiIcons.action.close size={16} aria-hidden />
          </LabeledIconButton>
        </Box>

        <Stack spacing={0.75}>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, flexWrap: 'wrap' }}>
            <Typography variant="caption" color="primary" sx={{ fontWeight: 700, lineHeight: 1.4 }}>
              {activeQuestion.header}
            </Typography>
            {activeQuestion.multiSelect && <Chip size="small" label={chatCopy.selectMultiple} />}
          </Box>
          <Typography variant="body2" sx={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
            {activeQuestion.question}
          </Typography>
          <Stack spacing={0.5}>
            {activeQuestion.options.map((option) => {
              const selected =
                !hasCustomAnswer &&
                (activeQuestion.multiSelect
                  ? (draft.multiByQuestion[activeQuestionIndex] ?? []).includes(option.label)
                  : draft.selectedByQuestion[activeQuestionIndex] === option.label)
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
                      activeQuestion.multiSelect ? (
                        <Checkbox
                          size="small"
                          checked={selected}
                          onChange={() => toggleMultiSelection(activeQuestionIndex, option.label)}
                        />
                      ) : (
                        <Radio
                          size="small"
                          checked={selected}
                          onChange={() => setSingleSelection(activeQuestionIndex, option.label)}
                        />
                      )
                    }
                    label={
                      <Box
                        sx={{
                          minWidth: 0,
                          py: 0.35
                        }}
                      >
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
          {previews.map((preview) => (
            <InteractionPreviewCard key={preview} preview={preview} />
          ))}
          <TextField
            fullWidth
            placeholder={chatCopy.customAnswer}
            value={customValue}
            onChange={(event) => setCustomAnswer(activeQuestionIndex, event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return
              event.preventDefault()
              if (isLastQuestion) {
                submit()
              } else {
                setActiveQuestion(activeQuestionIndex + 1)
              }
            }}
            slotProps={{
              htmlInput: {
                'aria-label': chatCopy.customAnswer
              }
            }}
            sx={{
              '& .MuiOutlinedInput-root': {
                borderRadius: 1.25,
                minHeight: 48,
                ...(hasCustomAnswer
                  ? {
                      bgcolor: 'action.selected',
                      '& .MuiOutlinedInput-notchedOutline, &:hover .MuiOutlinedInput-notchedOutline':
                        {
                          borderColor: 'primary.main'
                        }
                    }
                  : null)
              },
              '& .MuiOutlinedInput-input': {
                py: 1.5,
                fontSize: '0.875rem'
              }
            }}
          />
        </Stack>

        <MobileStepper
          variant="text"
          steps={request.questions.length}
          position="static"
          activeStep={activeQuestionIndex}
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
              disabled={isFirstQuestion}
              onClick={() => setActiveQuestion(activeQuestionIndex - 1)}
              startIcon={
                <StepArrowIcon sx={{ fontSize: 18, transform: 'rotate(180deg)', flexShrink: 0 }} />
              }
            >
              {chatCopy.previous}
            </Button>
          }
          nextButton={
            isLastQuestion ? (
              <Button size="small" variant="contained" onClick={submit}>
                {chatCopy.submit}
              </Button>
            ) : (
              <Button
                size="small"
                variant="contained"
                onClick={() => setActiveQuestion(activeQuestionIndex + 1)}
                endIcon={<StepArrowIcon sx={{ fontSize: 18, flexShrink: 0 }} />}
              >
                {chatCopy.next}
              </Button>
            )
          }
        />
      </Stack>
    </Paper>
  )
}

export default UserInteractionPanel
