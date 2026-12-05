import type { HypothesisOrigin, HypothesisVerdictStatus } from '../../../../../shared/planRunTypes'

export const planEnglish = {
  sessionModeMenuLabel: 'Work mode',
  chooseSessionMode: (label: string) => `Choose work mode: ${label}`,
  sessionModeAuto: 'Auto',
  sessionModeAutoDescription: 'Let the agent decide whether to act directly or plan first.',
  sessionModeAsk: 'Ask',
  sessionModeAskDescription: 'Ask for your approval before running commands or changing files.',
  sessionModePlan: 'Plan',
  sessionModePlanDescription: 'Research read-only and submit a plan for approval before acting.',
  sessionModePlanExecute: 'Plan and execute',
  sessionModePlanExecuteDescription:
    'Plan independent steps for approval, then schedule their execution.',
  sessionModeFull: 'Full access',
  sessionModeFullDescription: 'Act directly without approval. Use with caution.',
  agentSelectedPlan: (execute: boolean, reason: string) =>
    `Agent selected: ${execute ? 'Plan and execute' : 'Plan'} — ${reason}`,
  goal: 'Goal',
  researchQuestion: 'Research question',
  finalDeliverables: 'Final deliverables',
  progress: (completed: number, total: number) => `${completed}/${total} completed`,
  runStatus: (status: 'running' | 'paused' | 'completed' | 'stopped') =>
    ({ running: 'Running', paused: 'Paused', completed: 'Completed', stopped: 'Stopped' })[status],
  stepStatus: (
    status:
      | 'pending'
      | 'launching'
      | 'running'
      | 'unknown'
      | 'done'
      | 'failed'
      | 'skipped'
      | 'cancelled'
      | 'interrupted'
  ) =>
    ({
      pending: 'Pending',
      launching: 'Launching agent',
      running: 'Running',
      unknown: 'Launch unconfirmed',
      done: 'Done',
      failed: 'Failed',
      skipped: 'Skipped',
      cancelled: 'Cancelled',
      interrupted: 'Interrupted'
    })[status],
  unknownStepExplanation:
    'The agent may still be running. Retry, skip, replan, and stop are unavailable until its launch is safely resolved.',
  missingInputs: (inputs: string) => `Needs: ${inputs}`,
  listSeparator: ', ',
  accessRead: 'Read',
  capabilityLabel: (
    cap: 'read' | 'compute' | 'write',
    enabled: boolean,
    editable: boolean,
    canWrite: boolean
  ) => {
    const detail =
      cap === 'read'
        ? 'Read permitted files (required)'
        : cap === 'compute'
          ? canWrite
            ? 'Compute: scripts and bounded inspection (subject to tool approvals)'
            : 'Compute: bounded inspection only'
          : 'Write or edit workspace files (subject to tool approvals; exclusive within this plan)'
    return `${detail} · ${enabled ? 'Enabled' : 'Disabled'}${editable ? (enabled ? ' · Click to disable' : ' · Click to enable') : ''}`
  },
  capabilityAuditNotice:
    'Phi revalidates capability edits. Changes to the audit or step graph require another review before execution.',
  accessWrite: 'Write',
  accessToggleToWrite:
    'Read-only · Click to allow running scripts/commands and writing workspace files (runs exclusively within this plan)',
  accessOverriddenToWrite:
    'Manually set to read & write (runs exclusively within this plan) · Click to restore read-only',
  accessToggleToRead: 'Read & write · Click to restrict to read-only inspection',
  accessOverriddenToRead: 'Manually restricted to read-only · Click to restore read & write',
  accessDowngradeBlockedAlert:
    'Step {step} ("{title}") declares output files. Locking it to read-only directly would cause validation or execution failure.',
  accessDowngradeFillNoteAction: 'Fill revision note',
  accessDowngradeRevisionTemplate:
    'Please revise Step {step} ({title}) into a read-only inspection step without generating output files.',
  attempts: (count: number) => `${count} attempts`,
  pause: 'Pause',
  resume: 'Resume',
  stopPlan: 'Stop plan',
  retry: 'Retry',
  skip: 'Skip',
  replanRemaining: 'Replan remaining steps',
  replanSendFailed: 'Could not send the replan request. Try again from this session.',
  replanCancelFailed:
    'The pending replan request could not be cleared. If it already appears in chat, continue there; otherwise retry cancellation before replanning.',
  planErrorWaitTurnBeforeReplan:
    'Wait for the current conversation turn or plan review to finish before replanning.',
  planErrorMustBePaused: 'The plan must be fully paused before replanning.',
  planErrorOperationInProgress:
    'A plan operation is already in progress. Wait for it to finish and try again.',
  planErrorReplanLimitReached: 'Plan replan limit has been reached.',
  planErrorUnknownLaunch: 'An unconfirmed remote step launch must be resolved before replanning.',
  planErrorInternalFallback:
    'This plan action could not be completed in the current state. Wait for active work to stop and try again.',
  retryCancellation: 'Retry cancellation',
  confirmStopTitle: 'Stop this plan?',
  confirmStopBody: 'Stopping the entire plan cannot be undone.',
  confirmSkipTitle: 'Skip this step?',
  confirmSkipBody:
    'Skipping this step cannot be undone. Dependent steps may continue without its result.',
  confirmRetryTitle: 'Retry this write step?',
  confirmRetryBody:
    'This step may have changed files already. Review the workspace before running it again.',
  confirm: 'Confirm',
  cancel: 'Cancel',
  report: 'Report',
  error: 'Error',
  loading: 'Loading…',
  loadFailed: 'Unable to load plan details.',
  planRunCompleted: (goal: string) => `Plan completed: ${goal}`,
  planRunStopped: (goal: string) => `Plan stopped: ${goal}`,
  expandStep: (title: string) => `Expand step ${title}`,
  collapseStep: (title: string) => `Collapse step ${title}`,
  openStepSession: 'Open step session',
  collapseSummary: 'Collapse plan summary',
  expandSummary: 'Expand plan summary',
  awaitingReview: 'Awaiting review',
  approvedToExecute: 'Approved to execute',
  approvalRequested: 'User consent recorded (execution not confirmed by this review record)',
  changesRequested: 'Changes requested',
  cancelled: 'Cancelled',
  planReviewHistory: 'Plan review history',
  viewPlanDetails: 'View plan details',
  plan: 'Plan ·',
  revisionNotes: 'Revision notes:',
  planAwaitingReview: 'Plan awaiting review',
  planAwaitingReviewTitle: 'Plan awaiting review ·',
  completedReplanStepsLocked:
    'Previously started historical steps are locked; only remaining steps can be edited.',
  replanImpactWarningTitle: 'Approving this revised plan will stop affected running parallel steps',
  replanImpactAffectedSteps: (steps: string) => `Will stop: ${steps}`,
  replanImpactPreservedSteps: (steps: string) => `Unaffected (will keep running): ${steps}`,
  replanImpactPreservedOnly: (steps: string) =>
    `Running parallel steps remain unaffected and will continue: ${steps}`,
  revisionPlaceholder: 'Enter revision notes if changes are needed',
  planRevisionNotes: 'Plan revision notes',
  revisePlan: 'Revise',
  approveAndStartExecution: 'Approve',
  read: 'Read',
  write: 'Write',
  dependencies: (stepNumbers: string) => `Depends on step ${stepNumbers}`,
  agent: (name: string) => `Agent: ${name}`,
  stepDetails: 'Instructions and acceptance criteria',
  expandStepDetails: (title: string) => `Expand instructions and acceptance criteria for ${title}`,
  instructions: 'Instructions',
  acceptanceCriteria: 'Acceptance criteria',
  objectiveChecks: 'Objective checks',
  inputContracts: 'Scientific input contracts',
  checkFileExists: (path: string) => `File exists: ${path}`,
  checkNonEmptyFile: (path: string) => `Non-empty file: ${path}`,
  checkJsonValid: (path: string) => `Valid JSON: ${path}`,
  checkTableSchema: (path: string, details: string) =>
    details ? `Table schema (${details}): ${path}` : `Table schema: ${path}`,
  contractExpectedReference: (assembly: string) => `reference = ${assembly}`,
  contractMatchReference: (peer: string) => `reference matches ${peer}`,
  contractMatrixSemantics: (semantics: string) => `matrix in [${semantics}]`,
  contractMatchSamples: (peer: string) => `samples match ${peer}`,
  contractDonorMapping: 'requires donor mapping',
  literatureReviewPerformed: 'Literature review (performed)',
  literatureReviewSkipped: 'Literature review (skipped)',
  literatureVerified: 'Citations verified',
  literatureUnverifiedOffline: 'Citations unverified (offline)',
  literatureSources: (sources: string) => `Sources: ${sources}`,
  literatureSynthesis: (synthesis: string) => `Synthesis: ${synthesis}`,
  hypotheses: 'Hypotheses',
  hypothesisSelected: 'Selected',
  hypothesisCandidate: 'Candidate',
  hypothesisStatisticalUnit: (unit: string) => `Statistical unit: ${unit}`,
  hypothesisMechanism: (mechanism: string) => `Mechanism: ${mechanism}`,
  hypothesisPrediction: (prediction: string) => `Prediction: ${prediction}`,
  hypothesisTestCriteria: (criteria: string) => `Test criteria: ${criteria}`,
  hypothesisFalsification: (criteria: string) => `Falsification: ${criteria}`,
  hypothesisConfounders: (confounders: string) => `Confounders/controls: ${confounders}`,
  testsHypotheses: (ids: string) => `Tests: ${ids}`,
  auditCleanLabel: 'Pre-audit clean',
  auditAttentionLabel: (count: number) =>
    count === 1 ? '1 pre-audit warning' : `${count} pre-audit warnings`,
  auditHighRiskLabel: (critical: number, warnings: number) =>
    warnings > 0
      ? `${critical} critical · ${warnings} ${warnings === 1 ? 'warning' : 'warnings'}`
      : `${critical} critical`,
  runIndependentAudit: 'Run independent audit',
  runIndependentAuditHint: 'Delegate read-only verification to ScientificAudit',
  roundBadge: (round: number) => `Round ${round}`,
  hypothesisSteeringTitle: 'Next-round hypothesis steering',
  hypothesisSteeringSubtitle:
    'Inspect verdicts, refine or add hypotheses, or propose competing branches',
  hypothesisVerdict: (verdict: HypothesisVerdictStatus | 'untested') =>
    ({
      supported: 'Supported',
      refuted: 'Refuted',
      inconclusive: 'Inconclusive',
      blocked_by_qc: 'Blocked by QC',
      untested: 'Untested'
    })[verdict],
  hypothesisOrigin: (origin: HypothesisOrigin) =>
    ({
      initial: 'Initial',
      agent_proposed: 'Proposed',
      user_edited: 'Edited',
      user_custom: 'Custom'
    })[origin],
  proposeNextRoundBranches: 'Propose next-round branches',
  startNextRound: (nextRound: number) => `Start Round ${nextRound}`,
  addCustomHypothesis: 'Add custom hypothesis',
  customHypothesisPlaceholder: 'Enter a new testable hypothesis…',
  falsificationPlaceholder: 'Optional falsification criteria…',
  addHypothesisAction: 'Add',
  archiveToEmpiricalMemory: 'Archive verified findings',
  archivedToEmpiricalMemory: (count: number) =>
    count === 1
      ? 'Archived 1 finding to project memory'
      : `Archived ${count} findings to project memory`,
  archiveMemoryFailed: 'Could not archive findings to project memory.'
}
