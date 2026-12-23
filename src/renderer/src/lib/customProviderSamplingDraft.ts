import {
  normalizeCustomModelSampling,
  type CustomModelSamplingParams
} from '../../../shared/customProviderTypes'

export interface SamplingDraft {
  temperature: string
  topP: string
  presencePenalty: string
  repetitionPenalty: string
}

export function createSamplingDraft(sampling?: CustomModelSamplingParams): SamplingDraft {
  return {
    temperature: sampling?.temperature !== undefined ? String(sampling.temperature) : '',
    topP: sampling?.topP !== undefined ? String(sampling.topP) : '',
    presencePenalty:
      sampling?.presencePenalty !== undefined ? String(sampling.presencePenalty) : '',
    repetitionPenalty:
      sampling?.repetitionPenalty !== undefined ? String(sampling.repetitionPenalty) : ''
  }
}

function parseOptionalFloat(raw: string): number | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const parsed = Number(trimmed)
  return Number.isFinite(parsed) ? parsed : undefined
}

export function samplingDraftToParams(draft: SamplingDraft): CustomModelSamplingParams | undefined {
  return normalizeCustomModelSampling({
    temperature: parseOptionalFloat(draft.temperature),
    topP: parseOptionalFloat(draft.topP),
    presencePenalty: parseOptionalFloat(draft.presencePenalty),
    repetitionPenalty: parseOptionalFloat(draft.repetitionPenalty)
  })
}

export function hasSamplingDraftValues(draft: SamplingDraft): boolean {
  return Boolean(
    draft.temperature.trim() ||
    draft.topP.trim() ||
    draft.presencePenalty.trim() ||
    draft.repetitionPenalty.trim()
  )
}
