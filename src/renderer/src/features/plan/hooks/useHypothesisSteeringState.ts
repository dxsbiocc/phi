import { useCallback, useMemo, useState } from 'react'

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
  addCustomHypothesis: (statement: string, falsification?: string) => boolean
  addCustomDraft: () => void
  archiveFindings: () => void
}

export function useHypothesisSteeringState(
  run: PlanRunTimelineSnapshot,
  onArchiveFindings?: (entries: readonly SaveEmpiricalMemoryInput[]) => Promise<number>
): HypothesisSteeringState {
  const [draftState, setDraftState] = useState(() => ({
    runId: run.id,
    nextCustomIndex: 1,
    drafts: buildInitialSteeringDrafts(run)
  }))
  const [customStatement, setCustomStatement] = useState('')
  const [customFalsification, setCustomFalsification] = useState('')
  const [archiveState, setArchiveState] = useState<SteeringArchiveState>({
    runId: run.id,
    status: 'idle',
    count: 0
  })

  const archiveInputs = useMemo(() => buildEmpiricalArchiveInputs(run), [run])
  const verdictCounts = useMemo(() => summarizeVerdictCounts(run.hypotheses), [run.hypotheses])
  const drafts = useMemo(
    () => (draftState.runId === run.id ? draftState.drafts : buildInitialSteeringDrafts(run)),
    [draftState, run]
  )
  const currentArchiveState: SteeringArchiveState =
    archiveState.runId === run.id ? archiveState : { runId: run.id, status: 'idle', count: 0 }

  const toggleDraft = useCallback(
    (key: string): void => {
      setDraftState((current) => {
        const base = current.runId === run.id ? current.drafts : buildInitialSteeringDrafts(run)
        const nextIndex = current.runId === run.id ? current.nextCustomIndex : 1
        return {
          runId: run.id,
          nextCustomIndex: nextIndex,
          drafts: base.map((item) =>
            item.key === key ? { ...item, selected: !item.selected } : item
          )
        }
      })
    },
    [run]
  )

  const editDraftStatement = useCallback(
    (key: string, statement: string): void => {
      setDraftState((current) => {
        const base = current.runId === run.id ? current.drafts : buildInitialSteeringDrafts(run)
        const nextIndex = current.runId === run.id ? current.nextCustomIndex : 1
        return {
          runId: run.id,
          nextCustomIndex: nextIndex,
          drafts: base.map((item) => (item.key === key ? { ...item, statement } : item))
        }
      })
    },
    [run]
  )

  const addCustomHypothesis = useCallback(
    (rawStatement: string, rawFalsification = ''): boolean => {
      const statement = rawStatement.trim()
      if (!statement) return false
      const falsificationCriteria = rawFalsification.trim() || undefined
      setDraftState((current) => {
        const base = current.runId === run.id ? current.drafts : buildInitialSteeringDrafts(run)
        const nextCustomIndex = current.runId === run.id ? current.nextCustomIndex : 1
        return {
          runId: run.id,
          nextCustomIndex: nextCustomIndex + 1,
          drafts: [
            ...base,
            {
              key: `custom-${nextCustomIndex}`,
              statement,
              falsificationCriteria,
              origin: 'user_custom',
              selected: true
            }
          ]
        }
      })
      return true
    },
    [run]
  )

  const addCustomDraft = useCallback((): void => {
    if (addCustomHypothesis(customStatement, customFalsification)) {
      setCustomStatement('')
      setCustomFalsification('')
    }
  }, [addCustomHypothesis, customFalsification, customStatement])

  const archiveFindings = useCallback((): void => {
    if (!onArchiveFindings || archiveInputs.length === 0) return
    setArchiveState({ runId: run.id, status: 'saving', count: 0 })
    void onArchiveFindings(archiveInputs)
      .then((count) => setArchiveState({ runId: run.id, status: 'saved', count }))
      .catch(() => setArchiveState({ runId: run.id, status: 'error', count: 0 }))
  }, [archiveInputs, onArchiveFindings, run.id])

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
    addCustomHypothesis,
    addCustomDraft,
    archiveFindings
  }
}
