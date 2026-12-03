import { useMemo, useState } from 'react'

import type { PlanRunTimelineSnapshot } from '../../../../../shared/planRunTypes'
import type { SaveEmpiricalMemoryInput } from '../../../../../shared/projectMemoryTypes'
import {
  buildEmpiricalArchiveInputs,
  buildInitialSteeringDrafts,
  summarizeVerdictCounts,
  type HypothesisVerdictCount,
  type PlanSteeringHypothesisDraft
} from '../lib/planSteeringPrompt'

export type SteeringArchiveState = {
  runId: string
  status: 'idle' | 'saving' | 'saved' | 'error'
  count: number
}

export type HypothesisSteeringState = {
  drafts: PlanSteeringHypothesisDraft[]
  archiveInputs: SaveEmpiricalMemoryInput[]
  verdictCounts: HypothesisVerdictCount[]
  archiveState: SteeringArchiveState
  customStatement: string
  customFalsification: string
  setCustomStatement: (value: string) => void
  setCustomFalsification: (value: string) => void
  toggleDraft: (key: string) => void
  editDraftStatement: (key: string, statement: string) => void
  addCustomDraft: () => void
  archiveFindings: () => void
}

export function useHypothesisSteeringState(
  run: PlanRunTimelineSnapshot,
  onArchiveFindings?: (entries: readonly SaveEmpiricalMemoryInput[]) => Promise<number>
): HypothesisSteeringState {
  const [draftState, setDraftState] = useState(() => ({
    runId: run.id,
    drafts: buildInitialSteeringDrafts(run)
  }))
  const [customStatement, setCustomStatement] = useState('')
  const [customFalsification, setCustomFalsification] = useState('')
  const [customCounter, setCustomCounter] = useState(1)
  const [archiveState, setArchiveState] = useState<SteeringArchiveState>({
    runId: run.id,
    status: 'idle',
    count: 0
  })

  const archiveInputs = useMemo(() => buildEmpiricalArchiveInputs(run), [run])
  const verdictCounts = useMemo(() => summarizeVerdictCounts(run.hypotheses), [run.hypotheses])
  const drafts = draftState.runId === run.id ? draftState.drafts : buildInitialSteeringDrafts(run)
  const currentArchiveState: SteeringArchiveState =
    archiveState.runId === run.id ? archiveState : { runId: run.id, status: 'idle', count: 0 }

  const updateDrafts = (
    updater: (items: PlanSteeringHypothesisDraft[]) => PlanSteeringHypothesisDraft[]
  ): void => setDraftState({ runId: run.id, drafts: updater(drafts) })

  const toggleDraft = (key: string): void =>
    updateDrafts((items) =>
      items.map((item) => (item.key === key ? { ...item, selected: !item.selected } : item))
    )

  const editDraftStatement = (key: string, statement: string): void =>
    updateDrafts((items) => items.map((item) => (item.key === key ? { ...item, statement } : item)))

  const addCustomDraft = (): void => {
    const statement = customStatement.trim()
    if (!statement) return
    const falsificationCriteria = customFalsification.trim() || undefined
    updateDrafts((items) => [
      ...items,
      {
        key: `custom-${customCounter}`,
        statement,
        falsificationCriteria,
        origin: 'user_custom',
        selected: true
      }
    ])
    setCustomCounter((count) => count + 1)
    setCustomStatement('')
    setCustomFalsification('')
  }

  const archiveFindings = (): void => {
    if (!onArchiveFindings || archiveInputs.length === 0) return
    setArchiveState({ runId: run.id, status: 'saving', count: 0 })
    void onArchiveFindings(archiveInputs)
      .then((count) => setArchiveState({ runId: run.id, status: 'saved', count }))
      .catch(() => setArchiveState({ runId: run.id, status: 'error', count: 0 }))
  }

  return {
    drafts,
    archiveInputs,
    verdictCounts,
    archiveState: currentArchiveState,
    customStatement,
    customFalsification,
    setCustomStatement,
    setCustomFalsification,
    toggleDraft,
    editDraftStatement,
    addCustomDraft,
    archiveFindings
  }
}
