import type { AgentUserInteractionAnswer, AgentUserInteractionRequest } from '../../../types'
import {
  getCachedQuestionStepperAnswerState,
  getCachedQuestionStepperViewState,
  type QuestionStepperAnswerState,
  type QuestionStepperViewState
} from './a2uiDraftCache'

export type { QuestionStepperAnswerState, QuestionStepperViewState }

export function createQuestionStepperAnswerState(
  request: AgentUserInteractionRequest
): QuestionStepperAnswerState {
  const selectedByQuestion: Record<number, string> = {}
  request.questions.forEach((question, index) => {
    if (!question.multiSelect) {
      selectedByQuestion[index] = question.options[0]?.label ?? ''
    }
  })
  return {
    requestId: request.requestId,
    selectedByQuestion,
    multiByQuestion: {},
    customByQuestion: {}
  }
}

export function createQuestionStepperViewState(requestId: string): QuestionStepperViewState {
  return {
    requestId,
    activeQuestionIndex: 0
  }
}

export function resolveInitialQuestionStepperStates(request: AgentUserInteractionRequest): {
  seedAnswers: QuestionStepperAnswerState
  seedView: QuestionStepperViewState
} {
  const cachedAnswers = getCachedQuestionStepperAnswerState(request.requestId)
  const cachedView = getCachedQuestionStepperViewState(request.requestId)
  return {
    seedAnswers:
      cachedAnswers?.requestId === request.requestId
        ? cachedAnswers
        : createQuestionStepperAnswerState(request),
    seedView:
      cachedView?.requestId === request.requestId
        ? cachedView
        : createQuestionStepperViewState(request.requestId)
  }
}

export function trimmedStepperTextOrUndefined(value: string | undefined): string | undefined {
  const trimmed = value?.trim() ?? ''
  return trimmed.length > 0 ? trimmed : undefined
}

export function selectedQuestionStepperPreviews(
  request: AgentUserInteractionRequest,
  answers: QuestionStepperAnswerState,
  questionIndex: number
): string[] {
  const question = request.questions[questionIndex]
  if (!question || trimmedStepperTextOrUndefined(answers.customByQuestion[questionIndex])) return []
  const selectedLabels = question.multiSelect
    ? (answers.multiByQuestion[questionIndex] ?? [])
    : [answers.selectedByQuestion[questionIndex]].filter((label): label is string => Boolean(label))
  return selectedLabels.flatMap((label) => {
    const preview = question.options.find((option) => option.label === label)?.preview
    return preview ? [preview] : []
  })
}

export function buildQuestionStepperAnswers(
  request: AgentUserInteractionRequest,
  answers: QuestionStepperAnswerState
): AgentUserInteractionAnswer[] {
  return request.questions.map((question, questionIndex) => {
    const custom = trimmedStepperTextOrUndefined(answers.customByQuestion[questionIndex])
    if (custom) {
      return { questionIndex, question: question.question, kind: 'custom', answer: custom }
    }
    if (question.multiSelect) {
      return {
        questionIndex,
        question: question.question,
        kind: 'multi',
        answer: null,
        selected: answers.multiByQuestion[questionIndex] ?? []
      }
    }
    const selected = answers.selectedByQuestion[questionIndex] ?? question.options[0]?.label ?? null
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

export function reduceQuestionStepperSingleSelect(
  curr: QuestionStepperAnswerState,
  idx: number,
  label: string
): QuestionStepperAnswerState {
  if (curr.selectedByQuestion[idx] === label && !curr.customByQuestion[idx]) return curr
  return {
    ...curr,
    selectedByQuestion: { ...curr.selectedByQuestion, [idx]: label },
    customByQuestion: curr.customByQuestion[idx]
      ? { ...curr.customByQuestion, [idx]: '' }
      : curr.customByQuestion
  }
}

export function reduceQuestionStepperMultiToggle(
  curr: QuestionStepperAnswerState,
  idx: number,
  label: string
): QuestionStepperAnswerState {
  const hadCustom = Boolean(trimmedStepperTextOrUndefined(curr.customByQuestion[idx]))
  const selected = hadCustom ? [] : (curr.multiByQuestion[idx] ?? [])
  const next = selected.includes(label)
    ? selected.filter((item) => item !== label)
    : [...selected, label]
  return {
    ...curr,
    multiByQuestion: { ...curr.multiByQuestion, [idx]: next },
    customByQuestion: curr.customByQuestion[idx]
      ? { ...curr.customByQuestion, [idx]: '' }
      : curr.customByQuestion
  }
}

export function reduceQuestionStepperCustomAnswer(
  curr: QuestionStepperAnswerState,
  idx: number,
  val: string
): QuestionStepperAnswerState {
  if ((curr.customByQuestion[idx] ?? '') === val) return curr
  return {
    ...curr,
    customByQuestion: { ...curr.customByQuestion, [idx]: val }
  }
}

export function reduceQuestionStepperActiveStep(
  curr: QuestionStepperViewState,
  nextIndex: number,
  questionCount: number
): QuestionStepperViewState {
  const clamped = Math.max(0, Math.min(nextIndex, Math.max(0, questionCount - 1)))
  if (curr.activeQuestionIndex === clamped) return curr
  return { ...curr, activeQuestionIndex: clamped }
}
