import type { PlanRunState } from '../../../shared/planRunTypes'
import type { StepEvidenceFingerprint } from '../scientific-context/staleness'
import { captureWorkspaceStepEvidenceFingerprints } from './execution/workspace-step-verifier'
import type { ResolvedPlanWorkspace } from './execution/workspace-step-verifier'
import type { PlanRunServiceStore } from './plan-run-service-contract'

interface RunEvidence {
  observed: Set<string>
  pending: Record<string, StepEvidenceFingerprint>
}

function doneStepIds(state: PlanRunState): Set<string> {
  return new Set(
    state.spec.steps
      .filter((step) => state.steps[step.id]?.status === 'done')
      .map((step) => step.id)
  )
}

/** The executor awaits events within its per-run queue. Capture each newly done
 * step once, and retry the exact captured bytes rather than re-reading inputs.
 * Never backfill a recovered done step from files that may have changed since.
 */
export function createPlanRunEvidenceRecorder(
  store: PlanRunServiceStore,
  resolveWorkspace: (sessionId: string) => ResolvedPlanWorkspace,
  reportError: (runId: string, error: unknown) => void
): {
  prime(state: PlanRunState): void
  record(state: PlanRunState): Promise<void>
  finish(state: PlanRunState): Promise<void>
} {
  const runs = new Map<string, RunEvidence>()

  async function flush(state: PlanRunState, run: RunEvidence): Promise<void> {
    if (!store.writeEvidenceFingerprints || Object.keys(run.pending).length === 0) return
    try {
      const existing = store.readEvidenceFingerprints?.(state.sessionId, state.id) ?? {}
      await store.writeEvidenceFingerprints(state.sessionId, state.id, {
        ...existing,
        ...run.pending
      })
      run.pending = {}
    } catch (error) {
      reportError(state.id, error)
    }
  }

  return {
    prime(state) {
      if (!store.writeEvidenceFingerprints) return
      runs.set(state.id, { observed: doneStepIds(state), pending: {} })
    },
    async record(state) {
      if (!store.writeEvidenceFingerprints) return
      const run = runs.get(state.id) ?? { observed: new Set<string>(), pending: {} }
      const newlyDone = state.spec.steps.filter(
        (step) => state.steps[step.id]?.status === 'done' && !run.observed.has(step.id)
      )
      if (newlyDone.length > 0) {
        runs.set(state.id, run)
        // Observation is not a persistence receipt: pending snapshots remain dirty
        // until their write settles successfully. Failed capture is an evidence gap.
        for (const step of newlyDone) run.observed.add(step.id)
        try {
          const captured = await captureWorkspaceStepEvidenceFingerprints(
            newlyDone,
            resolveWorkspace(state.sessionId)
          )
          if (captured) Object.assign(run.pending, captured)
          else if (newlyDone.some((step) => step.inputContracts?.length)) {
            reportError(state.id, new Error('Workspace unavailable at evidence capture time'))
          }
        } catch (error) {
          reportError(state.id, error)
        }
      }
      await flush(state, run)
    },
    async finish(state) {
      const run = runs.get(state.id)
      if (!run) return
      // Last bounded retry before releasing transient plan memory. On permanent
      // failure, staleness inspection identifies the missing required evidence.
      await flush(state, run)
      runs.delete(state.id)
    }
  }
}
