import type { ExtensionFactory } from '@oh-my-pi/pi-coding-agent'

import { createEnvironmentBindingExtension } from './extensions/environment-binding'
import {
  createExecutionHarnessExtension,
  type ExecutionHarnessOptions
} from './extensions/execution-harness'
import { createNextActionInstructionExtension } from './extensions/next-action'
import { createPlanReviewToolGuardExtension } from './extensions/plan-review'
import { createProjectToolBoundaryExtension } from './extensions/project-boundary'
import { createReadOffsetCompatExtension } from './extensions/read-offset-compat'
import { createTodoCompatExtension, type TodoCompatOptions } from './extensions/todo-compat'
import { createRemoteUrlGuardExtension } from './extensions/remote-url-guard'
import {
  createSpecialistExecutionGuardExtension,
  type SpecialistExecutionGuardOptions
} from './extensions/specialist-execution-guard'
import {
  createBridgeToolApprovalExtension,
  formatToolPolicyDenyReason,
  notifyToolPolicyDenied
} from './extensions/tool-approval'
import { createAutoWorkModeExtension } from './extensions/auto-work-mode'
import { createContextImagePruningExtension } from './extensions/context-image-pruning'
import type { PhiExtensionConfig as BasePhiExtensionConfig, PhiExtensionHost } from './host'

export interface PhiExtensionConfig extends BasePhiExtensionConfig {
  /** Extra directories outside `cwd` where tools and shell commands may read/write without outside-project gates. */
  extraAllowedWriteRoots?: readonly string[]
}

export type {
  PhiExtensionAgentConfig,
  PhiExtensionEnvironmentBinding,
  PhiExtensionFallbackReadiness,
  PhiExtensionHost,
  PhiWorkMode,
  PhiPlanStepsToolResult,
  PhiExtensionToolApprovalRequest,
  PhiExtensionToolPolicyDeniedReport
} from './host'
export {
  createCheckEnvironmentExtension,
  CHECK_ENVIRONMENT_TOOL_NAME
} from './extensions/check-environment'
export type {
  CheckEnvironmentDetails,
  CheckEnvironmentRequest,
  CommandProbeResult,
  EnvironmentSelection,
  EnvironmentSource,
  ModuleProbeResult,
  ProbeResult,
  ProbeRunOptions,
  ProbeRunner,
  PythonProbeResult,
  RPackageProbeResult,
  RProbeResult,
  ShellEnvironment
} from './lib/check-environment'
export { parseShellEnvironment } from './lib/check-environment'
export {
  buildInspectDatasetTool,
  createInspectDatasetExtension,
  INSPECT_DATASET_TOOL_NAME
} from './extensions/inspect-dataset'
export {
  resolveSafeDatasetPath,
  runInspectDataset,
  type CompareIdsOptions,
  type InspectDatasetDetails,
  type InspectDatasetMode,
  type InspectDatasetOptions,
  type InspectDatasetResult
} from './lib/inspect-dataset'
export { createEnvironmentBindingExtension } from './extensions/environment-binding'
export {
  createReadOffsetCompatExtension,
  rewriteReadOffsetInput
} from './extensions/read-offset-compat'
export {
  createTodoCompatExtension,
  reconcileTodoPhases,
  rewriteTodoInput,
  type TodoCompatOptions,
  type TodoCompatPhase,
  type TodoCompatStatus,
  type TodoCompatTask
} from './extensions/todo-compat'
export {
  createOsSandboxRuntime,
  createPendingSandboxOverrideStore,
  deriveSandboxOverrideFromApproval,
  probeOsSandbox,
  type ApprovedToolSandboxOverrideInput,
  type OsSandboxBackendKind,
  type OsSandboxPolicy,
  type OsSandboxProbeResult,
  type OsSandboxRuntime,
  type OsSandboxWrapOptions,
  type PendingSandboxOverrideStore
} from './lib/os-sandbox'
export {
  PHI_OWNER_AGENT_RUN_ENV,
  PHI_OWNER_SESSION_ENV,
  createProcessOwnershipExtension,
  installOsSandboxToolWrapper,
  installProcessOwnershipToolWrapper,
  rewriteBashWithOwnership,
  rewriteEvalWithOwnership,
  rewritePowershellWithOwnership,
  type OsSandboxToolWrapperOptions,
  type ProcessOwnershipExtensionOptions,
  type ProcessOwnershipOwner,
  type ProcessOwnershipToolSession
} from './extensions/process-ownership'
export {
  FileVersionStore,
  extractLocalMutatingCanonicalPaths,
  installAtomicWriteToolWrapper,
  type AtomicWriteConflictEvent,
  type AtomicWriteToolSession,
  type AtomicWriteToolWrapperOptions
} from './extensions/atomic-write-guard'
export {
  AtomicCommitConflictError,
  CanonicalPathLockManager,
  DEFAULT_CAS_MAX_RETRIES,
  DEFAULT_LOCK_TIMEOUT_MS,
  DEFAULT_MAX_LOCK_QUEUE,
  PHI_RESOURCE_SERIALIZATION_ENV,
  ResourceLockTimeoutError,
  atomicBatchEdit,
  atomicReadModifyWrite,
  atomicWriteFile,
  captureFileVersion,
  captureFileVersionSync,
  getResourceSerializationDiagnostics,
  isResourceSerializationEnabled,
  normalizeCanonicalPathKey,
  resolveCanonicalFilePath,
  sharedFileCommitLocks,
  versionsMatch,
  type AtomicBatchEditOptions,
  type AtomicBatchEditResult,
  type AtomicCommitConflictDetails,
  type AtomicReadModifyWriteOptions,
  type AtomicReadModifyWriteResult,
  type AtomicWriteOptions,
  type BatchFileEdit,
  type FileVersionStamp,
  type LockAcquireOptions,
  type ResourceLockTimeoutDetails,
  type ResourceSerializationDiagnostics
} from './lib/atomic-file-commit'
export {
  createExecutionHarnessExtension,
  type ExecutionHarnessOptions
} from './extensions/execution-harness'
export {
  createSpecialistExecutionGuardExtension,
  type SpecialistExecutionGuardOptions
} from './extensions/specialist-execution-guard'
export {
  MAX_HARD_TARGETS_PER_RUN,
  WriteLeaseStore,
  type ActiveWriteLease,
  type DispatchConflict,
  type DispatchConflictInput,
  type MainOverlapConflict,
  type MainOverlapConflictInput,
  type RegisterRunLeaseInput,
  type SiblingOverlapConflict,
  type SiblingOverlapConflictInput
} from '../../agents/write-leases'
export { inspectOrphanBackgroundRunsOnStop } from './lib/active-wrapper-guard'
export {
  activeWrapperOverlapBlockReason,
  extractActiveWrapperTargets,
  extractBashCommandTerms,
  extractEnvRequestPackageNames,
  inspectOrphanWrapperOnStop,
  inspectPrematureStop,
  inspectToolPreflight,
  inspectToolResultGuidance,
  toolPreflightReason,
  unmanagedPackageInstallReason,
  MAX_CONSECUTIVE_HARNESS_CONTINUATIONS,
  MAX_PROMPT_HARNESS_CONTINUATIONS,
  type ActiveWrapperOverlapInput,
  type ActiveWrapperRunInfo,
  type ActiveWrapperTargets,
  type OrphanWrapperStopInput,
  type PrematureStopDecision,
  type PrematureStopKind,
  type ToolPreflightKind,
  type ToolPreflightResult
} from './lib/execution-harness'
export { createNextActionInstructionExtension } from './extensions/next-action'
export { createPlanReviewToolGuardExtension } from './extensions/plan-review'
export { createPlanStepRetryExtension, createPlanStepsExtension } from './extensions/plan-steps'
export { createProjectToolBoundaryExtension } from './extensions/project-boundary'
export { createRemoteUrlGuardExtension } from './extensions/remote-url-guard'
export { createSpecialistFallbackExtension } from './extensions/specialist-fallback'
export { createBridgeToolApprovalExtension } from './extensions/tool-approval'
export { createAutoWorkModeExtension, ENTER_PLAN_MODE_TOOL_NAME } from './extensions/auto-work-mode'
export {
  createContextImagePruningExtension,
  type ContextImagePruningOptions
} from './extensions/context-image-pruning'
export {
  DEFAULT_MAX_RETAINED_TOOL_IMAGES,
  OMITTED_TOOL_IMAGE_PLACEHOLDER,
  pruneOldToolResultImages
} from './lib/context-image-pruning'
export {
  VISUAL_POLISH_BLOCK_CYCLES,
  VISUAL_POLISH_BLOCK_IMAGE_READS,
  VISUAL_POLISH_WARN_CYCLES,
  VISUAL_POLISH_WARN_IMAGE_READS,
  VisualPolishLoopGuard,
  type VisualPolishGuardOptions,
  type VisualPolishToolCallInput,
  type VisualPolishToolResultInput
} from './lib/visual-polish-guard'
export {
  isReservedExecutionName,
  reduceToolCallResults,
  rewriteBoundBashInput
} from './lib/environment'
export type { EnvironmentBinding, ToolCallRewrite } from './lib/environment'
export { evaluateSpecialistFallback } from './lib/fallback'
export type { SpecialistFallbackDecision, SpecialistToolCall } from './lib/fallback'
export {
  resolveEffectiveMainWorkMode,
  resolveMainPromptActiveTools,
  type MainPromptExtensionResources,
  type MainPromptToolSession
} from './lib/phi-main-system-prompt'
export {
  planModeToolDecision,
  sanitizePlanReviewPromptContext,
  suppressPlanExecutePromptContext
} from './lib/plan-mode'
export {
  PHI_OWNER_TOOL_CALL_ENV,
  extractBashOwnerToolCallId,
  stripLeadingBashOwnershipHeaders,
  stripLeadingPowershellOwnershipHeaders,
  unwrapBoundBashCommand,
  unwrapOsSandboxBashCommand
} from './lib/process-ownership-headers'
export {
  CONTAINER_SHIM_BINARIES,
  PHI_CONTAINER_AGENT_RUN_LABEL,
  PHI_CONTAINER_SESSION_LABEL,
  PHI_CONTAINER_TOOL_CALL_LABEL,
  buildContainerOwnershipShimScript,
  ensureContainerOwnershipShimDir,
  type ContainerShimBinary
} from './lib/container-ownership-shims'
export {
  CLUSTER_SHIM_BINARIES,
  PHI_CLUSTER_LEDGER_DIR_ENV,
  buildClusterOwnershipShimScript,
  clusterJobLedgerDirPath,
  ensureClusterJobLedgerDir,
  type ClusterSchedulerKind,
  type ClusterShimBinary
} from './lib/cluster-ownership-shims'
export {
  ManagedEnvShimController,
  activeShimDirRefCount,
  buildPosixShimScript,
  buildWindowsShimScript,
  formatManagedRuntimeEnvironmentsBlock,
  resolveManagedEcosystems,
  type EcosystemConstraintScope,
  type EcosystemLockConstraint,
  type EcosystemResolutionConflict,
  type ManagedEcosystemId,
  type ManagedEcosystemOverride,
  type ManagedEcosystemResolution,
  type ManagedEcosystemSource,
  type ManagedEnvShimLease,
  type ManagedEnvShimOptions,
  type ManagedEnvShimSnapshot,
  type ResolveManagedEcosystemsOptions
} from './lib/managed-env-shims'
export {
  classifyBindingEcosystem,
  createEvalEnvGuardPool,
  createEvalEnvIdentityResolver,
  deriveManagedEnvExtensionFromBinding,
  managedResolutionToEnvRef,
  resolveBindingPrefix,
  resolveBoundPythonInterpreter,
  type EvalEnvIdentityResolverSource
} from './lib/eval-env-guard'
export {
  PersistentProcessEnvGuard,
  areEnvironmentIdentitiesEquivalent,
  compareEnvironmentIdentities,
  type CellExecutionEnvironmentRecord,
  type IdentityComparisonResult,
  type PersistentProcessCheckResult,
  type PersistentProcessSwitchBlock,
  type RuntimeEnvironmentIdentity
} from './lib/managed-env-identity'
export {
  buildDiscoveryContextKey,
  canonicalCapabilityKey,
  discoverTaskCapabilities,
  expandQueryTokens,
  isPureDiscussionPrompt,
  resolveCapabilityAvailability,
  sanitizeCapabilityMetadataText,
  validatePreCallExecutionBinding,
  type CandidateNextAction,
  type CanonicalCapabilityRef,
  type CapabilityAvailability,
  type CapabilityKind,
  type CapabilitySource,
  type CatalogCapabilityEntry,
  type DiscoveryContext,
  type DiscoveryDeliveryRecord,
  type DiscoveryRole,
  type ExecutionLocality,
  type PreCallBindingCheckInput,
  type PreCallBindingCheckResult,
  type TaskCapabilityCandidate
} from './lib/capability-discovery'
export { scanWorkspaceFileExtensions } from './lib/workspace-data-signals'
export {
  ExecutionEvidenceStore,
  SubtaskRecoveryBudget,
  planExecutionReconciliation,
  planPartialRedo,
  verifyExecutionEvidence,
  type ArtifactEvidenceRecord,
  type EvidenceLevel,
  type EvidenceVerificationInput,
  type EvidenceVerificationResult,
  type ExecutionEvidenceRecord,
  type ExecutionInputRef,
  type ExecutionStatus,
  type FailureCategory,
  type PartialRedoNode,
  type ReconcileAction,
  type RecoveryAttemptRequest,
  type RecoveryDecision,
  type ToolExecutionReceipt
} from './lib/execution-evidence'
export {
  buildDirectVerificationSummary,
  extractDirectMethodIntents,
  type DirectIntentExtractionResult,
  type DirectVerificationSummary,
  type KnownDirectCapability
} from './lib/direct-method-intents'

export {
  METHOD_CONSTRAINTS_PROTOCOL_CAPABILITY,
  capabilityRefsMatch,
  evaluateMethodFallbackEligibility,
  negotiateMethodConstraintProtocol,
  reviewPlanAgainstMethodIntents,
  verifyMethodConstraintsForCompletion,
  type AuthorizedConstraintChange,
  type CompletionConstraintCheckInput,
  type CompletionConstraintCheckResult,
  type ConstraintConflictRecord,
  type PlanConstraintReviewResult
} from './lib/method-constraints'
export {
  buildApprovedPreInstallBatch,
  computePreInstallFingerprint,
  preInstallDedupeKey,
  verifyPreInstallExecutionBatch,
  type ApprovedPreInstallBatch,
  type PreInstallExecutionPlan,
  type PreInstallItem,
  type PreInstallProgressState
} from './lib/preinstall-approval'
export {
  assessToolCallRisk,
  classifyPathTrustZone,
  decideToolPolicyWithRealPath,
  isEnvPathExecutable,
  isEphemeralTrustPath,
  isSystemExecutablePath,
  matchesOutsideProjectGrantsRealPath,
  projectToolBoundaryDecision
} from './lib/project-boundary'
export { resolveInsideProject } from './lib/project-path'
export {
  REMOTE_MCP_PROJECT_DEPENDENCY_REASON,
  REMOTE_MCP_UNVERIFIED_REASON,
  remoteMcpInputUsesLocalProject,
  remoteMcpToolCallReason
} from './lib/remote-mcp'
export { remoteUrlGuardDecision } from './lib/remote-url'

function resolveApprovalOutsidePath(
  evaluated: ReturnType<NonNullable<PhiExtensionHost['evaluateToolPolicy']>> | undefined,
  fallbackOutsidePath: string
): string {
  const highRiskTarget =
    evaluated?.decision.action === 'ask' &&
    evaluated.decision.kind === 'high_risk' &&
    (evaluated.decision.reason === 'external_user_write' ||
      evaluated.decision.reason === 'protected_read')
      ? evaluated.call.risk?.targetPath
      : undefined
  return highRiskTarget || fallbackOutsidePath
}

/** Reads outside the project go through the user; one approval covers the whole call. */
function createOutsideProjectBoundary(
  config: PhiExtensionConfig,
  host: PhiExtensionHost,
  approvedCalls?: Set<string>
): ExtensionFactory {
  const isOutsidePathGranted = host.evaluateToolPolicy
    ? (toolName: string, outsidePath: string): boolean =>
        host.evaluateToolPolicy?.({
          sessionId: config.sessionId,
          ...(config.agentRunId ? { agentRunId: config.agentRunId } : {}),
          toolCallId: '',
          toolName,
          input: {},
          outsideProject: outsidePath
        })?.decision.action === 'allow'
    : undefined
  return createProjectToolBoundaryExtension(
    config.cwd,
    async (event, outsidePath) => {
      const evaluated = host.evaluateToolPolicy?.({
        sessionId: config.sessionId,
        ...(config.agentRunId ? { agentRunId: config.agentRunId } : {}),
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        input: event.input,
        outsideProject: outsidePath
      })
      if (evaluated?.decision.action === 'allow') {
        approvedCalls?.add(event.toolCallId)
        return undefined
      }
      if (evaluated?.decision.action === 'deny') {
        const denyReason = formatToolPolicyDenyReason(evaluated)
        notifyToolPolicyDenied({
          config,
          host,
          event,
          policyVersion: evaluated.policyVersion,
          reason: denyReason,
          outsideProject: outsidePath
        })
        return { block: true, reason: denyReason, policyDenied: true }
      }
      const result = await host.requestToolApproval({
        sessionId: config.sessionId,
        ...(config.agentRunId ? { agentRunId: config.agentRunId } : {}),
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        input: event.input,
        outsideProject: resolveApprovalOutsidePath(evaluated, outsidePath),
        ...(evaluated?.policyVersion !== undefined
          ? { policyVersion: evaluated.policyVersion, policyReason: evaluated.decision.reason }
          : {}),
        ...(evaluated ? { policyCall: evaluated.call } : {})
      })
      if (result === null || result === undefined) approvedCalls?.add(event.toolCallId)
      return result
    },
    config.agentDir,
    config.extraAllowedWriteRoots,
    {
      ...(isOutsidePathGranted ? { isOutsidePathGranted } : {}),
      onHardDeny: (event, decision) => {
        notifyToolPolicyDenied({
          config,
          host,
          event,
          reason: decision.reason,
          outsideProject: decision.outsidePath
        })
      }
    }
  )
}

export function createMainSessionExtensions(
  config: PhiExtensionConfig,
  host: PhiExtensionHost,
  options?: { executionHarness?: ExecutionHarnessOptions; todoCompat?: TodoCompatOptions }
): ExtensionFactory[] {
  const approvedOutsideProject = config.enableToolApproval ? new Set<string>() : undefined
  const onProtectedHomeHardDeny = (
    event: { toolCallId: string; toolName: string; input: unknown },
    decision: { readonly reason: string; readonly outsidePath: string }
  ): void => {
    notifyToolPolicyDenied({
      config,
      host,
      event,
      reason: decision.reason,
      outsideProject: decision.outsidePath
    })
  }
  return [
    ...(config.workMode === 'auto' ? [createAutoWorkModeExtension(host)] : []),
    createNextActionInstructionExtension(host),
    createPlanReviewToolGuardExtension(host),
    createContextImagePruningExtension(),
    createReadOffsetCompatExtension(),
    createRemoteUrlGuardExtension({
      cwd: config.cwd,
      agentDir: config.agentDir,
      onHardDeny: onProtectedHomeHardDeny
    }),
    createExecutionHarnessExtension(options?.executionHarness),
    ...(config.projectBound
      ? [createOutsideProjectBoundary(config, host, approvedOutsideProject)]
      : []),
    ...(config.enableToolApproval
      ? [createBridgeToolApprovalExtension(config, host, approvedOutsideProject)]
      : []),
    createTodoCompatExtension(options?.todoCompat),
    ...(config.environmentBinding ? [createEnvironmentBindingExtension(host)] : [])
  ]
}

export function createSpecialistExtensions(
  config: PhiExtensionConfig,
  host: PhiExtensionHost,
  guardOptions?: SpecialistExecutionGuardOptions
): ExtensionFactory[] {
  // A specialist is a child of its project-bound conversation, so it gets the
  // same boundary; the child run id routes approvals back to that conversation.
  const approvedOutsideProject = config.enableToolApproval ? new Set<string>() : undefined
  const onProtectedHomeHardDeny = (
    event: { toolCallId: string; toolName: string; input: unknown },
    decision: { readonly reason: string; readonly outsidePath: string }
  ): void => {
    notifyToolPolicyDenied({
      config,
      host,
      event,
      reason: decision.reason,
      outsideProject: decision.outsidePath
    })
  }
  return [
    createReadOffsetCompatExtension(),
    createRemoteUrlGuardExtension({
      cwd: config.cwd,
      agentDir: config.agentDir,
      onHardDeny: onProtectedHomeHardDeny
    }),
    createPlanReviewToolGuardExtension(host),
    createContextImagePruningExtension(),
    createSpecialistExecutionGuardExtension({
      cwd: config.cwd,
      ...(config.agentRunId ? { agentRunId: config.agentRunId } : {}),
      ...guardOptions
    }),
    ...(config.projectBound
      ? [createOutsideProjectBoundary(config, host, approvedOutsideProject)]
      : []),
    ...(config.enableToolApproval
      ? [createBridgeToolApprovalExtension(config, host, approvedOutsideProject)]
      : []),
    ...(config.environmentBinding ? [createEnvironmentBindingExtension(host)] : [])
  ]
}
