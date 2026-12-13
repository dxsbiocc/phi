import type { HypothesisOrigin, HypothesisVerdictStatus } from '../../../../../shared/planRunTypes'

export const planEnglish = {
  sessionModeMenuLabel: 'Work mode',
  chooseSessionMode: (label: string) => `Choose work mode: ${label}`,
  sessionModeAuto: 'Auto',
  sessionModeAutoDescription: 'Act directly or plan as needed.',
  sessionModeAsk: 'Ask',
  sessionModeAskDescription: 'Ask before commands or file edits.',
  sessionModePlan: 'Plan',
  sessionModePlanDescription: 'Read-only plan; act on approval.',
  sessionModePlanExecute: 'Plan and execute',
  sessionModePlanExecuteDescription: 'Approve steps; run automatically.',
  sessionModeFull: 'Full',
  sessionModeFullDescription: 'Act without approval. Use care.',
  permissionModeMenuLabel: 'Permission mode',
  choosePermissionMode: (label: string) => `Choose permission mode: ${label}`,
  permissionModeAsk: 'Ask',
  permissionModeAskDescription: 'Ask before commands or file edits.',
  permissionModeAuto: 'Auto',
  permissionModeAutoDescription: 'Approve routine tools automatically.',
  permissionModeFull: 'Full',
  permissionModeFullDescription: 'Act without approval. Use care.',
  workModeMenuLabel: 'Task mode',
  chooseWorkMode: (label: string) => `Choose task mode: ${label}`,
  workModeAuto: 'Auto',
  workModeAutoDescription: 'Act directly or plan as needed.',
  workModeDirect: 'Direct',
  workModeDirectDescription: 'Act directly without planning.',
  workModePlan: 'Plan',
  workModePlanDescription: 'Read-only plan; act on approval.',
  workModePlanExecute: 'Plan and execute',
  workModePlanExecuteDescription: 'Approve steps; run automatically.',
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
  legacyPlanArchive:
    'Legacy V1 plan. History is read-only; stop any unfinished run after reconciliation and start a new task to continue.',
  legacyStepCapabilities: (capabilities: string) => `Archived permissions: ${capabilities}`,
  legacyStepCapabilityLabels: { read: 'Read', compute: 'Compute', write: 'Write' },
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
  confirmRetryTitle: 'Retry this execution step?',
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
  methodConstraints: 'Method constraints',
  methodConstraintMode: (mode: 'required' | 'preferred' | 'forbidden') =>
    ({ required: 'Required', preferred: 'Preferred', forbidden: 'Forbidden' })[mode],
  methodConstraintScopeSteps: (steps: string) => `steps: ${steps}`,
  methodConstraintScopeInputs: (inputs: string) => `inputs: ${inputs}`,
  methodConstraintScopeDeliverables: (deliverables: string) => `deliverables: ${deliverables}`,
  methodConstraintChanges: 'Method constraint changes',
  methodConstraintDiffAdded: 'Added',
  methodConstraintDiffChanged: 'Changed',
  methodConstraintDiffRemoved: 'Removed',
  stepRoute: (label: string) => `Route: ${label}`,
  stepRouteSelection: (selection: 'required' | 'preferred') =>
    ({ required: 'required', preferred: 'preferred' })[selection],
  stepGuidanceSkills: (skills: string) => `Guidance skills: ${skills}`,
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
