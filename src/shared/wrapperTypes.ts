import type { EnvironmentIssueGuidance } from './environmentTypes'
import type { WrapperManifestInput, WrapperManifestStep } from './wrapperManifestTypes'
import type { ProjectLocation } from './projectLocation'
import type { WrapperRunSharedAssetsSummary } from './sharedReferenceTypes'
import type { WrapperResearchQc } from './wrapperResearchQcTypes'
import type { RemoteController, RemoteScheduler } from './wrapperRemoteTypes'

// Phi Wrapper core types.
//
// These types model the FULL target shape described in
// docs/design/phi-wrapper-technical-design.md (Phase 1/2/3), so later phases
// are additive rather than breaking changes. Phase 1 code only ever produces
// a subset of these values (see the per-field comments below) — the wider
// unions exist now so Phase 2/3 don't need a migration later.

/**
 * Phase 1 only produces `bundled` (shipped with the app) and `custom` (a
 * user-provided dev/local wrapper path). The remaining tiers are Phase 3
 * (signed registry) values.
 */
export type WrapperTrustTier =
  | 'bundled'
  | 'custom'
  | 'official_verified'
  | 'community_verified'
  | 'organization_verified'
  | 'compatible'
  | 'blocked'

/** Phase 1 only produces `local`. The rest arrive with Phase 2 remote execution. */
export type WrapperExecutor = 'local' | 'remote-background' | 'slurm' | 'slurm-controller'

export type WrapperResourceClass = 'light' | 'standard' | 'heavy' | 'hpc'

export type WrapperEngineType = 'nextflow' | 'snakemake' | 'cwl' | 'wdl'

export type WrapperPlanState =
  'draft' | 'validating' | 'valid' | 'invalid' | 'expired' | 'submitted' | 'cancelled'

export type WrapperRunState =
  | 'created'
  | 'validating'
  | 'provisioning'
  | 'queued'
  | 'running'
  | 'collecting'
  | 'completed'
  | 'failed'
  | 'cancelling'
  | 'cancelled'
  | 'lost'

/** Who initiated a plan or an audit event. */
export type WrapperActor = 'user' | 'agent'

export interface WrapperIdentity {
  /** e.g. "phi/ngs/fastq-qc" */
  canonicalId: string
  /** e.g. "phi/ngs" */
  namespace: string
  /** e.g. "fastq-qc" — a UX alias only, never used as a storage key */
  shortId: string
  /** SemVer, e.g. "1.0.0" */
  version: string
}

export interface WrapperOutputDeclaration {
  id: string
  label: string
  type: string
  /** Path relative to the run's work directory */
  path: string
  primary?: boolean
}

export interface WrapperResourceRequest {
  cpus?: number
  /** e.g. "8 GB" */
  memory?: string
  /** e.g. "2h" */
  time?: string
}

export type WrapperLocalCapacityVerdict = 'ok' | 'caution' | 'exceeds_capacity'

export interface WrapperLocalResourceCaps {
  maxCpus: number
  maxMemoryBytes: number
  /** Nextflow-compatible memory literal, e.g. "12 GB" or "1536 MB". */
  maxMemoryLabel: string
}

export interface WrapperLocalPreflight {
  verdict: WrapperLocalCapacityVerdict
  recommendRemote: boolean
  remoteConfigured: boolean
  availableRemoteHosts?: string[]
  host: {
    cpuCount: number
    totalMemoryBytes: number
    freeMemoryBytes: number
    effectiveMemoryBytes: number
    wslMemoryLimited?: boolean
    workspaceFreeBytes?: number
  }
  requested: {
    cpus?: number
    memoryBytes?: number
    resourceClass: WrapperResourceClass
  }
  localCaps?: WrapperLocalResourceCaps
  reasons: string[]
  suggestions: string[]
}

export interface WrapperInputResolution {
  /** Manifest input id */
  id: string
  kind: 'path' | 'glob' | 'samplesheet'
  userValue: string
  /** Explicit provenance; legacy strings on a remote run mean remote paths. */
  source?: 'local' | 'remote' | 'upload'
  localPaths: string[]
  /** Final server paths passed to Nextflow, never inferred from local existence. */
  remotePaths?: string[]
  /** Server-side root whose real path must still contain the input after symlinks resolve. */
  allowedRemoteRoot?: string
  /** Populated once a container profile needs it; empty when unused. */
  containerPaths?: string[]
}

export type WrapperInputReference =
  { source: 'local' | 'remote'; path: string } | { source: 'upload' }

export interface WrapperInputPathMapping {
  localRoot: string
  remoteRoot: string
}

export interface WrapperCommandPlanPreview {
  /** e.g. "nextflow run wrapper/main.nf -params-file params.json -profile local" */
  command: string
  profile: string
}

/**
 * A persisted, executable plan that has not yet been submitted.
 * Independent of chat/session lifetime — see docs/design/phi-wrapper-product-prd.md
 * "Run Plan".
 */
export interface WrapperRunPlan {
  planId: string
  revision: number
  state: WrapperPlanState
  actor: WrapperActor
  wrapper: WrapperIdentity
  /** Snapshotted from the manifest at plan-creation time — the plan card's structure diagram source. */
  wrapperName: string
  /** Snapshotted from the manifest at plan-creation time; see `wrapperFlow.ts` for how it's rendered. */
  steps?: WrapperManifestStep[]
  trustTier: WrapperTrustTier
  /** The selected local or remote execution mode. */
  executor: WrapperExecutor
  /** A Phi engine profile id (`manifest.engine.profiles[].id`) — see `nextflowProfile` for the actual Nextflow `-profile` value. */
  profile: string
  /** The literal value passed to Nextflow's `-profile` flag — see `WrapperManifestEngineProfile.nextflowProfile`'s doc comment. Optional only for backward compatibility with plans persisted before this field existed; falls back to `profile` wherever it's consumed. */
  nextflowProfile?: string
  resourceClass: WrapperResourceClass
  /** Immutable target identity selected when the plan was created; absent on older saved plans. */
  targetSelection?: {
    projectId: string
    projectLocation: ProjectLocation
    target: 'local' | 'remote'
    reason: string
    hostProfileId?: string
    hostAlias?: string
    connectionId?: string
    remoteRoot?: string
    scheduler?: RemoteScheduler
    controller?: RemoteController
    runtime?: 'singularity' | 'conda' | 'docker'
    environmentCheckPending?: boolean
  }
  /** Explicit local fallback from a remote target, recorded with the revised plan. */
  targetChangeConfirmation?: {
    from: 'remote'
    to: 'local'
    fromRevision: number
    confirmedAt: string
  }
  /** Set when a heavy/hpc plan selects local execution and needs explicit acknowledgement. */
  requiresHeavyWorkloadAcknowledgement?: boolean
  heavyWorkloadAcknowledged?: boolean
  localPreflight?: WrapperLocalPreflight
  params: Record<string, unknown>
  /** Snapshotted declarations keep the upload dialog independent of a mutable catalog. */
  inputDeclarations?: WrapperManifestInput[]
  inputs: WrapperInputResolution[]
  /** Local project directory or canonical SSH project root; never Phi's local remote-session anchor. */
  cwd: string
  outputDir: string
  resources: WrapperResourceRequest
  commandPlan: WrapperCommandPlanPreview
  validation: {
    valid: boolean
    errors: string[]
  }
  createdAt: string
  updatedAt: string
  /** Plan revisions become stale on a TTL or when upstream state changes. */
  expiresAt?: string
  submittedRunId?: string
}

export interface WrapperRetargetRequest {
  planId: string
  target: 'local' | 'remote'
  expectedRevision: number
  confirmedLocalFallback?: boolean
}

export interface WrapperUploadedInputRecord {
  planId: string
  inputId: string
  expectedRevision: number
  localPath: string
  remotePath: string
}

export interface WrapperSubmitConfirmation {
  expectedRevision: number
  target: 'local' | 'remote'
  projectId?: string
  hostProfileId?: string
  remoteRoot?: string
  /** Exact external output directory shown before this plan was submitted. */
  externalOutputRoot?: string
}

export interface WrapperOutputRecord {
  id: string
  path: string
  exists: boolean
  bytes?: number
  primary?: boolean
  location: 'local' | 'remote'
  connectionId?: string
}

/**
 * A durable, independent object created when a validated plan is submitted.
 * Survives chat context changes and app restarts.
 */
/**
 * Per-step run state, driven by Nextflow's `-with-weblog` events (Phase 1,
 * Milestone P1.7) and matched against the manifest's declared `steps[].id`.
 * See technical design's "Workflow Structure And Live Run State".
 */
export type WrapperStepState = 'pending' | 'running' | 'completed' | 'failed'

/** How far a running wrapper has got, estimated from Nextflow's console output. */
export interface WrapperRunProgress {
  /** Distinct processes that have started so far. */
  started: number
  /** Distinct processes in the wrapper's DAG, when known. */
  total?: number
  /** The most recently started process. */
  current?: string
}

/** Where a remote run lives; what is needed to find it again, never credentials. */
export interface WrapperRunRemote {
  host: string
  /** Absolute run directory on the remote host. */
  runDir: string
  /** Identity selected when the run was created; never supplied by the renderer on read. */
  hostProfileId?: string
  /** Run storage root, fixed at submission time. */
  workspaceRoot?: string
  /** Final output directory, fixed at submission time even when it lies outside workspaceRoot. */
  outputRoot?: string
  /** An external output root was shown in the submitted plan and explicitly scoped to this run. */
  externalOutputAuthorized?: boolean
  /** The saved connection and project that were used, so a restart can reconnect to the same host. */
  connectionId?: string
  projectId?: string
}

/** Compute resources requested for one run, overriding the wrapper's defaults for every process. */
export interface WrapperRunResources {
  cpus?: number
  /** Nextflow memory string, e.g. "40 GB". */
  memory?: string
  /** Nextflow duration string, e.g. "4h" or "1d 6h". */
  time?: string
}

/** Explicit identity for several independently submitted Wrappers in one user workflow. */
export interface WrapperWorkflow {
  id: string
  name: string
  step?: string
  totalSteps?: number
}

export interface WrapperRun {
  runId: string
  runName?: string
  workflow?: WrapperWorkflow
  planId: string
  revision: number
  state: WrapperRunState
  actor: WrapperActor
  wrapper: WrapperIdentity
  /** SHA-256 digest of the manifest frozen in `manifest.snapshot.json` when this run was created. */
  manifestSha256?: string
  trustTier: WrapperTrustTier
  executor: WrapperExecutor
  profile: string
  /** Snapshotted from the plan — see `WrapperRunPlan.nextflowProfile`. */
  nextflowProfile?: string
  /** Project directory this run executes against — `outDir` is relative to this. Snapshotted from the plan. */
  cwd: string
  outDir: string
  /** Snapshotted from the plan — the executor's weblog listener matches Nextflow process names against these. */
  steps?: WrapperManifestStep[]
  originSessionId?: string
  originAgentRunId?: string
  /** Derived over desktop IPC when `originSessionId` resolves to a Phi session. */
  sessionId?: string
  sessionPath?: string
  /** Why the composition run used this execution target. */
  targetReason?: string
  /** Input source and final server path, retained after the plan/tool call ends. */
  inputReferences?: WrapperInputResolution[]
  /** Warnings from bounded remote input checks, such as an unexpanded glob. */
  inputWarnings?: string[]
  /** Failed server-side input checks, shown with parameter names and remote paths. */
  inputErrors?: string[]
  /** Fresh submit-time checks that need user attention but did not block scheduling. */
  environmentWarnings?: string[]
  /** Blocking reason from the fresh remote environment check. */
  environmentError?: string
  /** Structured remediation options when a local run fails with a recognized blocker. */
  failureGuidance?: EnvironmentIssueGuidance
  /** The remote launch claim exists but Phi cannot yet prove whether it started. */
  launchUnknown?: boolean
  launchDiagnostic?: string
  /** Remote controller stopped after Phi's verified cancel signal; request alone is not proof. */
  cancelConfirmedAt?: string
  /**
   * Set on runs started by the agent-composition layer (`wrapper_run`), which has no plan:
   * `planId` is empty and there is no `plan.json`. Absent on runs created from a plan.
   */
  origin?: 'composition'
  /** Resources the run asked for, when it overrode the wrapper's defaults. */
  resources?: WrapperRunResources
  /** Set when the run executes on a remote host; `outDir` and output paths are then remote paths. */
  remote?: WrapperRunRemote
  /**
   * Whether Phi should wake the conversation that started this run once it ends. Only
   * `false` opts out; absent means yes (the default for runs the agent starts).
   */
  continueWhenDone?: boolean
  /** Latest known progress of a run in flight; the final value is kept once it ends. */
  progress?: WrapperRunProgress
  /** Bounded redacted console tail (`nextflow.log` / stdout+stderr), omitted on QC-gated runs. */
  logTail?: string
  /** Set at launch when the wrapper declares a `research_qc` output: this run is QC-gated. */
  researchQcExpected?: true
  /** Host-verified research QC verdict (local runs only); a small sanitized summary, never rows. */
  researchQc?: WrapperResearchQc
  /** Shared reference assets reused or published by this run. */
  sharedAssets?: WrapperRunSharedAssetsSummary
  createdAt: string
  updatedAt: string
  startedAt?: string
  completedAt?: string
  exitCode?: number
  outputs?: WrapperOutputRecord[]
  missingOutputs?: string[]
  /** Keyed by manifest `steps[].id`. Absent/empty when the wrapper declared no steps or nothing has run yet. */
  stepStates?: Record<string, WrapperStepState>
}

export const WRAPPER_RUN_LOG_TAIL_MAX_CHARS = 2_400

export interface WrapperContainerImageProvenance {
  /** Declared container image reference (Docker image or Singularity URL/path). */
  ref: string
  /** Verified immutable digest (e.g. `sha256:...` or RepoDigest), omitted when unavailable. */
  digest?: string
  status: 'verified' | 'unknown'
}

/**
 * Immutable run-time provenance captured when a Wrapper run executes, persisted
 * to `runs/<runId>/runtime.json` and included in reproducibility bundles.
 */
export interface WrapperRuntimeProvenance {
  capturedAt: string
  host: {
    platform: string
    arch: string
    release: string
  }
  nextflow: {
    source: 'managed' | 'host' | 'remote'
    version?: string
    ref?: string
    envId?: string
    lockSha256?: string
    resolvedCommand?: string
  }
  containerRuntime?: {
    engine: 'docker' | 'singularity' | 'conda' | 'unknown'
    version?: string
    images: WrapperContainerImageProvenance[]
  }
}

export type WrapperQcTool = 'fastqc' | 'fastp' | 'salmon' | 'featurecounts' | 'star'

export interface WrapperStepQcMetrics {
  tool: WrapperQcTool
  sourcePath: string
  sample?: string
  metrics: Record<string, number | string>
  flags?: Record<string, 'PASS' | 'WARN' | 'FAIL'>
}

export interface WrapperStepQcSummary {
  capturedAt: string
  entries: WrapperStepQcMetrics[]
}

export type WrapperEventType =
  | 'plan_requested'
  | 'plan_validated'
  | 'plan_invalid'
  | 'plan_submitted'
  | 'plan_cancelled'
  | 'run_created'
  | 'run_state_changed'
  | 'run_output_collected'
  | 'run_cancel_requested'

export interface WrapperEvent {
  type: WrapperEventType
  timestamp: string
  [key: string]: unknown
}

export type WrapperAuditActionType =
  | 'plan_requested'
  | 'plan_validated'
  | 'plan_confirmation_decision'
  | 'plan_submitted'
  | 'plan_cancelled'
  | 'run_state_changed'
  | 'run_cancel_requested'
  | 'run_output_collected'
  | 'run_download_action'

export interface WrapperAuditEvent {
  type: WrapperAuditActionType
  timestamp: string
  actor: WrapperActor
  planId?: string
  runId?: string
  wrapperId?: string
  wrapperVersion?: string
  /** Digest of the resolved command plan, for reproducibility — never a secret value. */
  commandDigest?: string
  detail?: Record<string, unknown>
}
