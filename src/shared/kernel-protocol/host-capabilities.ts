import { z } from 'zod'

import { a2uiInteractionResultSchema, a2uiSurfacePayloadSchema } from './a2ui-schemas'
import { jsonValueSchema, type JsonValue } from './json'
import { planReplanParallelImpactSchema, planSpecSchema } from './plan-schemas'
import { MAX_DELIVERABLE_CANDIDATES } from './deliverable-limits'

const nonEmptyStringSchema = z.string().min(1)
const boundedIdSchema = nonEmptyStringSchema.max(512)
const jsonObjectSchema: z.ZodType<{ [key: string]: JsonValue }> = z
  .record(z.string(), jsonValueSchema)
  .refine((value) => Object.keys(value).length <= 256, 'JSON object has too many fields')
const emptyObjectSchema = z.object({}).strict()
const nullResultSchema = z.null()
const desktopMcpSkipReasonSchema = z.enum([
  'unavailable',
  'stdio_not_allowed',
  'env_not_ready',
  'profile_changed',
  'api_key_missing',
  'api_key_unavailable',
  'prepare_failed',
  'connect_failed',
  'startup_failed',
  'startup_pending',
  'not_connected',
  'backoff'
])

const desktopMcpToolResultSchema = z
  .object({
    content: z
      .array(
        z.union([
          z.object({ type: z.literal('text'), text: z.string() }).strict(),
          z
            .object({
              type: z.literal('image'),
              data: z.string(),
              mimeType: z.string().min(1)
            })
            .strict()
        ])
      )
      .max(4096),
    details: jsonValueSchema.optional(),
    isError: z.boolean().optional()
  })
  .strict()

const desktopMcpToolMetadataSchema = z
  .object({
    name: z
      .string()
      .min(1)
      .max(512)
      .regex(/^mcp__/),
    label: z.string(),
    description: z.string(),
    parameters: jsonObjectSchema,
    signature: z.string().regex(/^[a-f0-9]{64}$/),
    executionLocality: z
      .enum([
        'desktop_host_bound',
        'desktop_remote_safe',
        'remote_worker_supported',
        'worker_local',
        'target_bound'
      ])
      .optional()
  })
  .strict()

const recentUserImagesSchema = z
  .array(
    z
      .object({
        type: z.literal('image'),
        data: nonEmptyStringSchema,
        mimeType: z.enum(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
      })
      .strict()
  )
  .max(5)
  .refine(
    (images) =>
      images.reduce((bytes, image) => bytes + new TextEncoder().encode(image.data).byteLength, 0) <=
      768 * 1024,
    'Recent user images exceed the bounded host-call payload'
  )

const nativeTaskNoticeParamsSchema = z
  .object({
    originSessionId: boundedIdSchema,
    nativeTaskId: boundedIdSchema,
    agent: nonEmptyStringSchema.max(512),
    createdAt: z.string().max(64).optional()
  })
  .strict()

const nativeTaskStepSchema = z
  .object({
    id: boundedIdSchema,
    toolName: nonEmptyStringSchema.max(512),
    status: z.enum(['running', 'done', 'error']),
    args: jsonValueSchema.optional(),
    output: z
      .string()
      .max(512 * 1024)
      .optional(),
    error: z
      .string()
      .max(64 * 1024)
      .optional(),
    createdAt: z.string().max(64).optional(),
    completedAt: z.string().max(64).optional(),
    durationMs: z.number().finite().nonnegative().optional()
  })
  .strict()

const service = (
  timeoutMs: number,
  runScoped: boolean | 'optional'
): { interaction: 'service'; timeoutMs: number; runScoped: boolean | 'optional' } => ({
  interaction: 'service' as const,
  timeoutMs,
  runScoped
})

const user = (
  runScoped: boolean | 'optional' = true
): { interaction: 'user'; runScoped: boolean | 'optional' } => ({
  interaction: 'user' as const,
  runScoped
})

const DEFAULT_SERVICE_TIMEOUT_MS = 30_000
const NETWORK_SERVICE_TIMEOUT_MS = 60_000

const interactionOptionSchema = z
  .object({
    label: nonEmptyStringSchema.max(60),
    description: nonEmptyStringSchema,
    preview: z.string().optional()
  })
  .strict()

const interactionQuestionSchema = z
  .object({
    question: nonEmptyStringSchema,
    header: nonEmptyStringSchema.max(16),
    options: z.array(interactionOptionSchema).min(2).max(4),
    multiSelect: z.boolean().optional()
  })
  .strict()

const interactionAnswerSchema = z
  .object({
    questionIndex: z.number().int().nonnegative(),
    question: nonEmptyStringSchema,
    kind: z.enum(['option', 'custom', 'multi']),
    answer: z.string().nullable(),
    selected: z.array(z.string()).optional(),
    notes: z.string().optional(),
    preview: z.string().optional()
  })
  .strict()

const interactionResponseSchema = z
  .object({
    requestId: nonEmptyStringSchema,
    answers: z.array(interactionAnswerSchema),
    a2uiResult: a2uiInteractionResultSchema.optional(),
    cancelled: z.boolean().optional(),
    globalNote: z.string().optional(),
    error: z.string().optional()
  })
  .strict()

const browserRequestIdentitySchema = z
  .object({
    originSessionId: boundedIdSchema,
    requestId: boundedIdSchema,
    toolCallId: boundedIdSchema
  })
  .strict()

const presentedFileSchema = z
  .object({
    path: z.string(),
    displayPath: z.string(),
    bytes: z.number().int().nonnegative(),
    description: z.string().optional(),
    artifact: z
      .object({
        kind: nonEmptyStringSchema,
        title: nonEmptyStringSchema,
        envId: nonEmptyStringSchema.optional()
      })
      .strict()
      .optional()
  })
  .strict()

const remoteProjectIdentitySchema = z
  .object({
    runtimeSessionId: boundedIdSchema,
    sessionId: boundedIdSchema,
    projectId: boundedIdSchema
  })
  .strict()

const environmentBindingParamsSchema = z
  .object({
    runtimeSessionId: boundedIdSchema,
    ref: nonEmptyStringSchema,
    agent: nonEmptyStringSchema,
    cwd: nonEmptyStringSchema,
    remoteSessionId: boundedIdSchema.optional(),
    projectId: boundedIdSchema.optional(),
    pluginId: nonEmptyStringSchema.optional()
  })
  .strict()

const environmentBindingResultSchema = z.union([
  z
    .object({
      ref: nonEmptyStringSchema,
      envId: nonEmptyStringSchema,
      variables: z.record(z.string(), z.string()),
      warnings: z.array(z.string()).optional(),
      name: nonEmptyStringSchema.optional(),
      prefix: nonEmptyStringSchema.optional(),
      packages: z.array(z.string()).optional(),
      channels: z.array(z.string()).optional()
    })
    .strict(),
  z
    .object({
      notReady: z
        .object({
          ref: nonEmptyStringSchema,
          envId: z.string(),
          message: nonEmptyStringSchema
        })
        .strict()
    })
    .strict()
])

const environmentRequestIdentitySchema = z
  .object({
    requestId: boundedIdSchema,
    runtimeSessionId: boundedIdSchema.optional(),
    remoteSessionId: boundedIdSchema.optional(),
    projectId: boundedIdSchema.optional()
  })
  .strict()

const wslProbeStatusSchema = z.enum([
  'unsupported',
  'missing',
  'no-distro',
  'distro-unavailable',
  'not-version-2',
  'ready'
])

const environmentIssueGuidanceSchema = z
  .object({
    code: nonEmptyStringSchema,
    ref: z.string().optional(),
    summary: z.string(),
    detail: z.string(),
    options: z.array(
      z
        .object({
          id: nonEmptyStringSchema,
          title: z.string(),
          recommended: z.boolean().optional(),
          summary: z.string(),
          steps: z.array(z.string()),
          commands: z.array(z.string()).optional(),
          settingsTarget: z.enum(['environment', 'remote-hosts']).optional()
        })
        .strict()
    )
  })
  .strict()

const environmentRequestResultSchema = z.union([
  z
    .object({
      ref: nonEmptyStringSchema,
      envId: nonEmptyStringSchema,
      name: nonEmptyStringSchema,
      added: z.array(z.string()),
      notice: z.string().optional()
    })
    .strict(),
  z.object({ declined: z.literal(true) }).strict(),
  z
    .object({
      error: nonEmptyStringSchema,
      guidance: environmentIssueGuidanceSchema.optional()
    })
    .strict()
])

const hostDiskSpaceSchema = z
  .object({
    path: z.string(),
    freeBytes: z.number(),
    totalBytes: z.number()
  })
  .strict()

const remoteHostRuntimeToolStatusSchema = z
  .object({
    id: z.enum(['nextflow', 'docker', 'singularity', 'apptainer', 'micromamba', 'conda', 'mamba']),
    label: z.string(),
    status: z.enum(['ready', 'missing']),
    version: z.string().optional(),
    path: z.string().optional()
  })
  .strict()

const remoteHostManagedEnvironmentSchema = z
  .object({
    dirName: nonEmptyStringSchema,
    name: nonEmptyStringSchema,
    ref: nonEmptyStringSchema.optional(),
    baseRef: nonEmptyStringSchema.optional(),
    addedPackages: z.array(nonEmptyStringSchema).optional(),
    packages: z.array(nonEmptyStringSchema).optional(),
    path: nonEmptyStringSchema,
    interpreters: z.array(nonEmptyStringSchema)
  })
  .strict()

const clusterSchedulerKindSchema = z.enum(['slurm', 'pbspro', 'pbs', 'lsf', 'sge'])

const remoteHostCapabilitySchema = z
  .object({
    state: z.enum(['available', 'degraded', 'unavailable']),
    reason: z.string().optional(),
    version: z.string().optional()
  })
  .strict()

const remoteHostClusterQueueSummarySchema = z
  .object({
    name: z.string(),
    isDefault: z.boolean().optional(),
    maxCpus: z.number().optional(),
    maxMemoryMiB: z.number().optional(),
    timeLimit: z.string().optional()
  })
  .strict()

const remoteHostClusterCapabilitiesSchema = z
  .object({
    environmentRole: z.enum(['hpc-login', 'hpc-compute', 'workstation', 'unknown']),
    insideJob: z
      .object({
        scheduler: clusterSchedulerKindSchema,
        jobId: z.string()
      })
      .strict()
      .optional(),
    primaryScheduler: clusterSchedulerKindSchema.optional(),
    schedulers: z.partialRecord(clusterSchedulerKindSchema, remoteHostCapabilitySchema),
    queues: z.array(remoteHostClusterQueueSummarySchema).optional(),
    defaultQueue: z.string().optional(),
    loginMemoryLimitMiB: z.number().optional(),
    recommendedRuntime: z.enum(['apptainer', 'singularity', 'conda', 'docker']).optional(),
    recommendedScheduler: z.enum(['local', 'slurm', 'pbspro', 'pbs', 'lsf', 'sge']).optional(),
    recommendedController: z.enum(['login', 'batch']).optional(),
    recommendedControllerReason: z.string().optional()
  })
  .strict()

const environmentDiagnosticRemoteHostProbeSchema = z
  .object({
    hostProfileId: nonEmptyStringSchema,
    hostAlias: nonEmptyStringSchema,
    hostLabel: z.string().optional(),
    workspacePath: z.string().optional(),
    configuredRuntimeRoot: z.string().optional(),
    resolvedRuntimeRoot: z.string().optional(),
    os: z.string().optional(),
    arch: z.string().optional(),
    cpuCount: z.number().optional(),
    totalMemoryBytes: z.number().optional(),
    availableMemoryBytes: z.number().optional(),
    workspaceDisk: hostDiskSpaceSchema.optional(),
    tools: z.array(remoteHostRuntimeToolStatusSchema),
    preferredWrapperRuntime: z.enum(['singularity', 'docker', 'conda']).optional(),
    managedEnvironments: z.array(remoteHostManagedEnvironmentSchema),
    cluster: remoteHostClusterCapabilitiesSchema.optional(),
    probeError: z.string().optional(),
    probedAt: nonEmptyStringSchema,
    cached: z.boolean().optional()
  })
  .strict()

const environmentDiagnosticReportSchema = z
  .object({
    platform: z
      .object({
        os: nonEmptyStringSchema,
        arch: nonEmptyStringSchema,
        phiPlatform: nonEmptyStringSchema.optional()
      })
      .strict(),
    wsl: z
      .object({
        status: wslProbeStatusSchema,
        distro: z.string().optional(),
        version: z.number().optional(),
        message: z.string().optional()
      })
      .strict()
      .optional(),
    hostDependencies: z.array(
      z
        .object({
          id: z.enum(['docker', 'singularity', 'wsl']),
          label: z.string(),
          status: z.enum(['ready', 'missing', 'unavailable']),
          version: z.string().optional(),
          detail: z.string().optional(),
          messages: z.array(z.string()).optional()
        })
        .strict()
    ),
    managedEnvironments: z.array(
      z
        .object({
          ref: nonEmptyStringSchema,
          name: z.string(),
          source: z.enum(['official', 'plugin', 'skill', 'mcp', 'project', 'orphaned']),
          state: z.enum(['absent', 'building', 'ready', 'failed', 'drifted', 'unavailable']),
          runtime: z.enum(['native', 'wsl2']).optional(),
          unavailableReason: z.enum(['missing-lock']).optional(),
          packages: z.array(z.string()).optional(),
          overrideFrom: z.array(nonEmptyStringSchema).optional()
        })
        .strict()
    ),
    remoteHosts: z.array(
      z
        .object({
          id: nonEmptyStringSchema,
          label: z.string(),
          hostAlias: z.string(),
          source: z.enum(['ssh-config']).optional()
        })
        .strict()
    ),
    runtimeRoot: z.string().optional(),
    hostResources: z
      .object({
        cpuCount: z.number(),
        totalMemoryBytes: z.number(),
        freeMemoryBytes: z.number(),
        runtimeDisk: hostDiskSpaceSchema.optional(),
        workspaceDisk: hostDiskSpaceSchema.optional(),
        wslMemoryLimitBytes: z.number().optional(),
        wslMemoryLimitSource: z.enum(['wslconfig', 'default-half-ram']).optional()
      })
      .strict()
      .optional(),
    healthIssues: z
      .array(
        z
          .object({
            code: nonEmptyStringSchema,
            severity: z.enum(['warning', 'blocking']),
            title: z.string(),
            summary: z.string(),
            detail: z.string(),
            suggestedPath: z.string().optional(),
            steps: z.array(z.string())
          })
          .strict()
      )
      .optional(),
    guidance: environmentIssueGuidanceSchema.optional(),
    remoteSession: z
      .object({
        projectId: boundedIdSchema,
        hostLabel: z.string().optional(),
        configuredRuntimeRoot: z.string().optional(),
        micromambaPath: z.string().optional()
      })
      .strict()
      .optional(),
    remoteHost: environmentDiagnosticRemoteHostProbeSchema.optional(),
    packageQuery: nonEmptyStringSchema.max(256).optional()
  })
  .strict()

const environmentBuildResultSchema = z
  .object({
    status: z.enum(['ready', 'notReady', 'aborted']),
    ref: z.string(),
    envId: z.string().optional(),
    runtime: z.enum(['native', 'wsl2']).optional(),
    backend: z.enum(['conda', 'uv', 'r-yaml']).optional(),
    pythonPath: nonEmptyStringSchema.max(4096).optional(),
    message: nonEmptyStringSchema,
    guidance: environmentIssueGuidanceSchema.optional()
  })
  .strict()

const environmentSetupWslResultSchema = z
  .object({
    status: z.enum([
      'already_ready',
      'completed',
      'needs_reboot_or_init',
      'declined',
      'unsupported',
      'failed'
    ]),
    action: z.enum(['install_wsl', 'install_ubuntu', 'upgrade_to_wsl2']),
    command: z.string().optional(),
    wslStatus: wslProbeStatusSchema.optional(),
    distro: z.string().optional(),
    message: nonEmptyStringSchema
  })
  .strict()

const scriptToolDescriptorSchema = z
  .object({
    name: nonEmptyStringSchema,
    description: z.string(),
    parameters: jsonObjectSchema,
    attachTo: z.array(nonEmptyStringSchema),
    skill: nonEmptyStringSchema,
    approval: z.enum(['read', 'write']),
    script: nonEmptyStringSchema.optional()
  })
  .strict()

const skillRequestIdentitySchema = z
  .object({
    requestId: boundedIdSchema,
    runtimeSessionId: boundedIdSchema.optional(),
    remoteSessionId: boundedIdSchema.optional(),
    projectId: boundedIdSchema.optional()
  })
  .strict()

const skillNotReadySchema = z
  .object({
    notReady: z
      .object({
        ref: nonEmptyStringSchema,
        envId: z.string(),
        message: nonEmptyStringSchema
      })
      .strict()
  })
  .strict()

const skillRunResultSchema = z
  .object({
    envId: z.string(),
    resolvedCommand: z.string(),
    exitCode: z.number().int().nullable(),
    terminated: z.enum(['timeout', 'aborted']).optional(),
    stdout: z.string(),
    stderr: z.string(),
    truncated: z.object({ stdout: z.boolean(), stderr: z.boolean() }).strict(),
    durationMs: z.number().nonnegative(),
    warnings: z.array(z.string())
  })
  .strict()

const scriptToolResultSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      output: jsonObjectSchema,
      envId: nonEmptyStringSchema,
      warnings: z.array(z.string()),
      presented: z.array(z.string()).optional(),
      presentedArtifacts: z
        .array(z.object({ title: z.string(), path: z.string() }).strict())
        .optional()
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      error: nonEmptyStringSchema,
      envId: nonEmptyStringSchema.optional(),
      warnings: z.array(z.string())
    })
    .strict()
])

const capabilityIdentitySchema = z
  .object({
    runtimeSessionId: boundedIdSchema,
    toolCallId: boundedIdSchema,
    requestId: boundedIdSchema
  })
  .strict()

const wrapperRunIdSchema = nonEmptyStringSchema.max(256).regex(/^[A-Za-z0-9_-]+$/)
const wrapperStatusSchema = jsonObjectSchema
const desktopServiceSessionSchema = z
  .object({
    runtimeSessionId: boundedIdSchema,
    cwd: nonEmptyStringSchema.max(8192)
  })
  .strict()
const decisionModelSchema = z
  .object({ providerId: nonEmptyStringSchema, modelId: nonEmptyStringSchema })
  .strict()
const decisionRequestSchema = z
  .object({
    purpose: z.enum(['evidence_review', 'recovery']),
    context: z.string().max(32 * 1024),
    question: nonEmptyStringSchema.max(4096),
    options: z
      .array(
        z
          .object({
            id: z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/),
            description: nonEmptyStringSchema.max(2048)
          })
          .strict()
      )
      .min(2)
      .max(12)
  })
  .strict()
const decisionResultSchema = z
  .object({
    choice: nonEmptyStringSchema,
    source: z.enum(['native', 'model']),
    model: decisionModelSchema,
    confidence: z.number().min(0).max(1).optional(),
    fallbackReason: z.enum(['not_configured', 'unavailable']).optional()
  })
  .strict()
const memoryRunSourceSchema = z
  .object({
    kind: z.enum(['journal', 'session']),
    sessionId: boundedIdSchema,
    journalPath: z.string().max(8192).optional()
  })
  .strict()
const empiricalMemoryEntrySchema = z
  .object({
    id: nonEmptyStringSchema.max(256),
    kind: z.enum(['finding', 'dataset_fact', 'hypothesis_verdict']),
    statement: z.string().max(4000),
    evidencePaths: z.array(nonEmptyStringSchema.max(2048)).max(64),
    artifactSha256: z.record(z.string(), z.string()).optional(),
    stalePaths: z.array(z.string()).optional(),
    planRunId: z.string().max(256).optional(),
    status: z.enum(['exploratory', 'verified', 'refuted']),
    updatedAt: z.string()
  })
  .strict()

const projectMemorySnapshotSchema = z
  .object({
    summary: z.string(),
    summaryUpdatedAt: z.string().nullable(),
    lessons: z.array(
      z.object({ index: z.number().int().nonnegative(), text: z.string() }).strict()
    ),
    empirical: z.array(empiricalMemoryEntrySchema).optional()
  })
  .strict()

const modelAccessOAuthCredentialSchema = z
  .object({
    type: z.literal('oauth'),
    refresh: z.literal('__remote__'),
    access: z.string(),
    expires: z.number(),
    enterpriseUrl: z.string().optional(),
    projectId: z.string().optional(),
    email: z.string().optional(),
    accountId: z.string().optional(),
    apiEndpoint: z.string().optional(),
    orgId: z.string().optional(),
    orgName: z.string().optional(),
    region: z.string().optional(),
    inferenceRegion: z.enum(['global', 'eu', 'us']).optional(),
    activeOrganizationId: z.string().optional(),
    authorizedAt: z.number().optional(),
    refreshExpires: z.number().optional()
  })
  .strict()

export const modelAccessCredentialEntrySchema = z
  .object({
    id: z.number().int().positive(),
    provider: nonEmptyStringSchema,
    credential: z.union([
      z
        .object({
          type: z.literal('api_key'),
          key: nonEmptyStringSchema,
          source: z.literal('login').optional()
        })
        .strict(),
      modelAccessOAuthCredentialSchema
    ]),
    identityKey: z.string().nullable()
  })
  .strict()

export const KERNEL_HOST_CAPABILITIES = [
  'agentInteraction.request',
  'planReview.request',
  'browser.execute',
  'browser.cancel',
  'deliverables.present',
  'notebookTool.execute',
  'decisions.evaluate',
  'libraryTool.execute',
  'palette.suggest',
  'memory.read',
  'memory.learn',
  'memory.ingest',
  'memory.deleteLesson',
  'memory.clear',
  'environments.bindSession',
  'environments.diagnose',
  'environments.storageConfigure',
  'environments.build',
  'environments.setupWsl',
  'environments.request',
  'environments.cancel',
  'workMode.selected',
  'settings.nextActionSuggestionsEnabled',
  'skills.scriptTools',
  'skills.run',
  'skills.scriptTool',
  'skills.cancel',
  'mcp.featuredApiKey',
  'mcp.openAuthUrl',
  'mcp.openCustomAuthUrl',
  'mcp.desktop.list',
  'mcp.desktop.call',
  'mcp.desktop.cancel',
  'mcp.desktop.close',
  'modelAccess.credentials',
  'modelAccess.refresh',
  'cursorBridge.ensure',
  'capabilities.search',
  'capabilities.install',
  'capabilities.findSkills',
  'capabilities.cancel',
  'resources.search',
  'resources.configure',
  'wrapperCatalog.search',
  'wrapperCatalog.inspect',
  'wrapperJob.start',
  'wrapperJob.status',
  'wrapperJob.list',
  'wrapperJob.cancel',
  'wrapperJob.wait',
  'agentRun.finished',
  'agentRun.step',
  'agentRun.reported',
  'agentRun.steered',
  'agentRun.transcriptStart',
  'agentRun.transcriptEvent',
  'agentRun.transcriptFinish',
  'agentRun.nativeTaskStarted',
  'agentRun.nativeTaskBackground',
  'agentRun.nativeTaskStep',
  'agentRun.nativeTaskFinished'
] as const

export type KernelHostCapabilityName = (typeof KERNEL_HOST_CAPABILITIES)[number]

/**
 * Controls whether an in-flight host request may be re-sent to a reconnected controller after
 * transport disconnect or takeover.
 * - `'resume'`: safe to re-send across any reconnect (user prompts, read-only queries, globally
 *   idempotent calls).
 * - `'resume-same-host'`: side-effecting or notification calls backed by an in-memory desktop
 *   idempotency ledger / dedup table; safe to re-send ONLY when the reconnected controller proves
 *   it is the same host instance (`hostInstanceId` matches). Fails closed with
 *   `CAPABILITY_UNAVAILABLE` if the host restarted or omitted `hostInstanceId`.
 * - `'fail-if-dispatched'`: side-effecting calls without cross-connection anti-replay; once
 *   dispatched to a controller, a disconnect fails with `CAPABILITY_UNAVAILABLE` instead of
 *   re-executing on reconnect. Requests queued while offline (`dispatched === false`) still send.
 */
export type KernelHostReconnectPolicy = 'resume' | 'resume-same-host' | 'fail-if-dispatched'

export const HOST_REQUEST_UNCONFIRMED_AFTER_DISCONNECT_REASON =
  'host_request_unconfirmed_after_disconnect'

type KernelHostCapabilityDefinition = {
  readonly params: z.ZodType
  readonly result: z.ZodType
  readonly interaction: 'user' | 'service'
  readonly timeoutMs?: number
  readonly runScoped: boolean | 'optional'
  readonly reconnectPolicy?: KernelHostReconnectPolicy
  readonly sensitiveResult?: boolean
  readonly progress?: boolean
}

export const KERNEL_HOST_CAPABILITY_REGISTRY = {
  'agentInteraction.request': {
    params: z
      .object({
        runtimeSessionId: boundedIdSchema,
        questions: z.array(interactionQuestionSchema).max(4).optional(),
        a2ui: a2uiSurfacePayloadSchema.optional()
      })
      .strict()
      .refine(
        (val) =>
          (val.questions !== undefined && val.questions.length > 0) !== (val.a2ui !== undefined),
        {
          message:
            'agentInteraction.request requires either non-empty questions or an a2ui payload, not both'
        }
      ),
    result: interactionResponseSchema,
    ...user()
  },
  'planReview.request': {
    params: z
      .object({
        runtimeSessionId: boundedIdSchema,
        title: nonEmptyStringSchema.max(120),
        planContent: nonEmptyStringSchema.max(64 * 1024),
        planFilePath: z.string().regex(/^local:\/\/[A-Za-z0-9_-]+\.md$/),
        steps: planSpecSchema.optional(),
        replanRequestId: nonEmptyStringSchema.max(200).optional(),
        replanImpact: planReplanParallelImpactSchema.optional()
      })
      .strict(),
    result: z
      .object({
        decision: z.enum(['approve', 'revise', 'cancel']),
        note: z.string().max(2_000).optional(),
        planRunId: boundedIdSchema.optional()
      })
      .strict(),
    ...user()
  },
  'browser.execute': {
    params: browserRequestIdentitySchema.extend({ command: jsonObjectSchema }).strict(),
    result: jsonObjectSchema,
    ...user(),
    reconnectPolicy: 'fail-if-dispatched'
  },
  'browser.cancel': {
    params: browserRequestIdentitySchema,
    result: nullResultSchema,
    ...service(DEFAULT_SERVICE_TIMEOUT_MS, true)
  },
  'deliverables.present': {
    params: z
      .object({
        runtimeSessionId: boundedIdSchema,
        toolCallId: boundedIdSchema,
        files: jsonValueSchema
      })
      .strict(),
    result: z
      .object({
        files: z.array(presentedFileSchema).max(MAX_DELIVERABLE_CANDIDATES),
        rejected: z
          .array(z.object({ path: z.string(), reason: z.string() }).strict())
          .max(MAX_DELIVERABLE_CANDIDATES)
          .optional()
      })
      .strict(),
    ...service(DEFAULT_SERVICE_TIMEOUT_MS, true),
    reconnectPolicy: 'fail-if-dispatched'
  },
  'notebookTool.execute': {
    params: z
      .object({
        action: z.enum([
          'list',
          'create',
          'read',
          'insert_cell',
          'update_cell',
          'delete_cell',
          'run_cell',
          'exec',
          'run_all',
          'save'
        ]),
        cwd: nonEmptyStringSchema,
        params: jsonObjectSchema,
        requestId: boundedIdSchema.optional(),
        remoteProject: remoteProjectIdentitySchema.optional()
      })
      .strict(),
    result: jsonValueSchema,
    ...user(),
    reconnectPolicy: 'resume-same-host'
  },
  'decisions.evaluate': {
    params: z
      .object({
        runtimeSessionId: boundedIdSchema,
        model: decisionModelSchema,
        request: decisionRequestSchema
      })
      .strict(),
    result: decisionResultSchema,
    ...service(NETWORK_SERVICE_TIMEOUT_MS, true)
  },
  'libraryTool.execute': {
    params: desktopServiceSessionSchema
      .extend({
        action: z.enum(['save', 'update', 'remove', 'list', 'find', 'audit']),
        params: jsonObjectSchema
      })
      .strict(),
    result: z.object({ summary: z.string(), details: jsonObjectSchema }).strict(),
    ...service(DEFAULT_SERVICE_TIMEOUT_MS, true),
    reconnectPolicy: 'fail-if-dispatched'
  },
  'palette.suggest': {
    params: z
      .object({
        runtimeSessionId: boundedIdSchema,
        use: z
          .enum(['categorical', 'heatmap', 'diverging', 'sequential_warm', 'product'])
          .optional(),
        id: nonEmptyStringSchema.max(256).optional(),
        limit: z.number().int().min(1).max(4).optional()
      })
      .strict(),
    result: z.object({ palettes: z.array(jsonObjectSchema).max(4) }).strict(),
    ...service(DEFAULT_SERVICE_TIMEOUT_MS, true)
  },
  'memory.read': {
    params: desktopServiceSessionSchema,
    result: z
      .object({
        memoryBlock: z
          .string()
          .max(64 * 1024)
          .optional(),
        snapshot: projectMemorySnapshotSchema.optional()
      })
      .strict(),
    ...service(DEFAULT_SERVICE_TIMEOUT_MS, false)
  },
  'memory.learn': {
    params: desktopServiceSessionSchema
      .extend({
        input: z.union([
          z
            .object({
              content: nonEmptyStringSchema.max(2000),
              context: z.string().max(400).optional()
            })
            .strict(),
          z
            .object({
              category: z.literal('empirical'),
              kind: z.enum(['finding', 'dataset_fact', 'hypothesis_verdict']),
              statement: nonEmptyStringSchema.max(2000),
              evidencePaths: z.array(nonEmptyStringSchema.max(2048)).min(1).max(32),
              planRunId: nonEmptyStringSchema.max(256).optional(),
              status: z.enum(['exploratory', 'verified', 'refuted']).optional()
            })
            .strict()
        ])
      })
      .strict(),
    result: z.object({ stored: z.number().int().nonnegative() }).strict(),
    ...service(DEFAULT_SERVICE_TIMEOUT_MS, true),
    reconnectPolicy: 'fail-if-dispatched'
  },
  'memory.ingest': {
    params: desktopServiceSessionSchema
      .extend({
        runId: boundedIdSchema,
        status: z.literal('completed'),
        source: memoryRunSourceSchema
      })
      .strict(),
    result: z.object({ accepted: z.boolean(), duplicate: z.boolean().optional() }).strict(),
    ...service(2 * NETWORK_SERVICE_TIMEOUT_MS, false)
  },
  'memory.deleteLesson': {
    params: desktopServiceSessionSchema
      .extend({ index: z.number().int().nonnegative(), text: z.string().max(2000) })
      .strict(),
    result: z.object({ snapshot: projectMemorySnapshotSchema }).strict(),
    ...service(DEFAULT_SERVICE_TIMEOUT_MS, false),
    reconnectPolicy: 'fail-if-dispatched'
  },
  'memory.clear': {
    params: desktopServiceSessionSchema,
    result: nullResultSchema,
    ...service(DEFAULT_SERVICE_TIMEOUT_MS, false),
    reconnectPolicy: 'fail-if-dispatched'
  },
  'environments.bindSession': {
    params: environmentBindingParamsSchema,
    result: environmentBindingResultSchema,
    ...user('optional'),
    reconnectPolicy: 'fail-if-dispatched'
  },
  'environments.diagnose': {
    params: z
      .object({
        runtimeSessionId: boundedIdSchema,
        cwd: nonEmptyStringSchema.max(8192),
        topic: z.enum(['all', 'nextflow', 'wsl', 'managed', 'remote', 'scheduler']).optional(),
        ref: nonEmptyStringSchema.optional(),
        profile: nonEmptyStringSchema.optional(),
        package: nonEmptyStringSchema.max(256).optional(),
        remoteSessionId: boundedIdSchema.optional(),
        projectId: boundedIdSchema.optional()
      })
      .strict(),
    result: environmentDiagnosticReportSchema,
    ...service(DEFAULT_SERVICE_TIMEOUT_MS, 'optional')
  },
  'environments.storageConfigure': {
    params: z
      .object({
        runtimeSessionId: boundedIdSchema.optional(),
        action: z.enum(['probe', 'save']),
        hostProfileId: boundedIdSchema.optional(),
        runtimeRoot: nonEmptyStringSchema.max(4096).nullable().optional(),
        sharedEnvRoots: z.array(nonEmptyStringSchema.max(4096)).max(32).optional(),
        remoteSessionId: boundedIdSchema.optional(),
        projectId: boundedIdSchema.optional()
      })
      .strict(),
    result: jsonObjectSchema,
    ...service(DEFAULT_SERVICE_TIMEOUT_MS, false),
    reconnectPolicy: 'fail-if-dispatched'
  },
  'environments.build': {
    params: z
      .object({
        runtimeSessionId: boundedIdSchema,
        cwd: nonEmptyStringSchema.max(8192),
        ref: nonEmptyStringSchema,
        pluginId: nonEmptyStringSchema.optional(),
        reason: nonEmptyStringSchema.max(1000).optional(),
        remoteSessionId: boundedIdSchema.optional(),
        projectId: boundedIdSchema.optional()
      })
      .strict(),
    result: environmentBuildResultSchema,
    ...user(),
    reconnectPolicy: 'fail-if-dispatched'
  },
  'environments.setupWsl': {
    params: z
      .object({
        runtimeSessionId: boundedIdSchema,
        action: z.enum(['install_wsl', 'install_ubuntu', 'upgrade_to_wsl2']),
        distro: nonEmptyStringSchema.max(64).optional(),
        reason: nonEmptyStringSchema.max(1000).optional(),
        remoteSessionId: boundedIdSchema.optional(),
        projectId: boundedIdSchema.optional()
      })
      .strict(),
    result: environmentSetupWslResultSchema,
    ...user(),
    reconnectPolicy: 'fail-if-dispatched'
  },
  'environments.request': {
    params: z
      .object({
        runtimeSessionId: boundedIdSchema,
        cwd: nonEmptyStringSchema,
        packages: z.array(nonEmptyStringSchema).min(1).max(20),
        reason: nonEmptyStringSchema.max(500),
        environment: nonEmptyStringSchema,
        boundSession: z.literal(true).optional(),
        requestId: boundedIdSchema.optional(),
        remoteSessionId: boundedIdSchema.optional(),
        projectId: boundedIdSchema.optional(),
        pluginId: nonEmptyStringSchema.optional()
      })
      .strict(),
    result: environmentRequestResultSchema,
    ...user(),
    reconnectPolicy: 'fail-if-dispatched'
  },
  'environments.cancel': {
    params: environmentRequestIdentitySchema,
    result: nullResultSchema,
    ...service(DEFAULT_SERVICE_TIMEOUT_MS, true)
  },
  'workMode.selected': {
    params: z.object({ execute: z.boolean(), reason: nonEmptyStringSchema.max(200) }).strict(),
    result: z
      .object({
        ok: z.literal(true),
        mode: z.enum(['plan', 'plan_execute']),
        reason: nonEmptyStringSchema.max(200)
      })
      .strict(),
    ...service(DEFAULT_SERVICE_TIMEOUT_MS, true)
  },
  'settings.nextActionSuggestionsEnabled': {
    params: emptyObjectSchema,
    result: z.boolean(),
    ...service(DEFAULT_SERVICE_TIMEOUT_MS, false)
  },
  'skills.scriptTools': {
    params: z
      .object({
        cwd: nonEmptyStringSchema,
        runtimeSessionId: boundedIdSchema.optional(),
        remoteSessionId: boundedIdSchema.optional(),
        projectId: boundedIdSchema.optional()
      })
      .strict(),
    result: z
      .object({
        tools: z.array(scriptToolDescriptorSchema),
        problems: z.array(z.string()).optional()
      })
      .strict(),
    ...service(NETWORK_SERVICE_TIMEOUT_MS, false)
  },
  'skills.run': {
    params: z
      .object({
        requestId: boundedIdSchema,
        cwd: nonEmptyStringSchema,
        skill: nonEmptyStringSchema,
        script: nonEmptyStringSchema,
        args: z.array(z.string()).optional(),
        runCwd: z.string().optional(),
        runtimeSessionId: boundedIdSchema.optional(),
        allowedSkills: z.array(nonEmptyStringSchema).optional(),
        sessionEnvironment: nonEmptyStringSchema.optional(),
        pluginId: nonEmptyStringSchema.optional(),
        remoteSessionId: boundedIdSchema.optional(),
        projectId: boundedIdSchema.optional()
      })
      .strict(),
    result: z.union([skillRunResultSchema, skillNotReadySchema]),
    ...user(),
    reconnectPolicy: 'resume-same-host'
  },
  'skills.scriptTool': {
    params: z
      .object({
        requestId: boundedIdSchema,
        cwd: nonEmptyStringSchema,
        tool: nonEmptyStringSchema,
        args: jsonValueSchema,
        runtimeSessionId: boundedIdSchema.optional(),
        sessionEnvironment: nonEmptyStringSchema.optional(),
        pluginId: nonEmptyStringSchema.optional(),
        remoteSessionId: boundedIdSchema.optional(),
        projectId: boundedIdSchema.optional(),
        toolCallId: boundedIdSchema.optional()
      })
      .strict(),
    result: scriptToolResultSchema,
    ...user(),
    reconnectPolicy: 'resume-same-host'
  },
  'skills.cancel': {
    params: skillRequestIdentitySchema,
    result: nullResultSchema,
    ...service(DEFAULT_SERVICE_TIMEOUT_MS, true)
  },
  'mcp.featuredApiKey': {
    params: z.object({ id: nonEmptyStringSchema }).strict(),
    result: nonEmptyStringSchema.nullable(),
    ...service(DEFAULT_SERVICE_TIMEOUT_MS, false),
    sensitiveResult: true
  },
  'mcp.openAuthUrl': {
    params: z.object({ id: nonEmptyStringSchema, url: z.string().url() }).strict(),
    result: nullResultSchema,
    ...service(DEFAULT_SERVICE_TIMEOUT_MS, false),
    reconnectPolicy: 'fail-if-dispatched'
  },
  'mcp.openCustomAuthUrl': {
    params: z
      .object({
        name: nonEmptyStringSchema,
        attemptId: boundedIdSchema,
        url: z.string().url()
      })
      .strict(),
    result: nullResultSchema,
    ...service(DEFAULT_SERVICE_TIMEOUT_MS, false),
    reconnectPolicy: 'fail-if-dispatched'
  },
  'mcp.desktop.list': {
    params: z
      .object({
        bindingId: boundedIdSchema,
        cwd: nonEmptyStringSchema,
        registeredToolNames: z.array(nonEmptyStringSchema.max(512)).max(8192)
      })
      .strict(),
    result: z
      .object({
        tools: z.array(desktopMcpToolMetadataSchema).max(4096),
        skipped: z
          .array(
            z
              .object({
                name: nonEmptyStringSchema.max(512),
                reason: desktopMcpSkipReasonSchema
              })
              .strict()
          )
          .max(256)
      })
      .strict(),
    ...service(NETWORK_SERVICE_TIMEOUT_MS, 'optional')
  },
  'mcp.desktop.call': {
    params: z
      .object({
        bindingId: boundedIdSchema,
        toolCallId: boundedIdSchema,
        name: nonEmptyStringSchema.max(512),
        signature: z.string().regex(/^[a-f0-9]{64}$/),
        input: jsonObjectSchema,
        recentUserImages: recentUserImagesSchema.optional()
      })
      .strict(),
    result: desktopMcpToolResultSchema,
    ...service(2 * NETWORK_SERVICE_TIMEOUT_MS, true),
    progress: true
  },
  'mcp.desktop.cancel': {
    params: z.object({ bindingId: boundedIdSchema, toolCallId: boundedIdSchema }).strict(),
    result: nullResultSchema,
    ...service(DEFAULT_SERVICE_TIMEOUT_MS, 'optional')
  },
  'mcp.desktop.close': {
    params: z.object({ bindingId: boundedIdSchema }).strict(),
    result: nullResultSchema,
    ...service(DEFAULT_SERVICE_TIMEOUT_MS, 'optional')
  },
  'modelAccess.credentials': {
    params: z.object({ provider: nonEmptyStringSchema.optional() }).strict(),
    result: z
      .object({
        credentials: z.array(modelAccessCredentialEntrySchema).max(1024),
        disabledProviders: z
          .array(
            z
              .object({
                provider: nonEmptyStringSchema,
                cause: nonEmptyStringSchema.max(512)
              })
              .strict()
          )
          .max(256)
          .optional()
      })
      .strict(),
    ...service(DEFAULT_SERVICE_TIMEOUT_MS, false),
    sensitiveResult: true
  },
  'modelAccess.refresh': {
    params: z
      .object({
        credentialId: z.number().int().positive(),
        reason: z.literal('auth-recovery').optional()
      })
      .strict(),
    result: modelAccessCredentialEntrySchema,
    ...service(DEFAULT_SERVICE_TIMEOUT_MS, false),
    sensitiveResult: true
  },
  'cursorBridge.ensure': {
    params: emptyObjectSchema,
    result: z.object({ baseUrl: z.string().url() }).strict(),
    ...service(DEFAULT_SERVICE_TIMEOUT_MS, false)
  },
  'capabilities.search': {
    params: capabilityIdentitySchema
      .extend({
        query: nonEmptyStringSchema.max(500).optional(),
        limit: z.number().int().min(1).max(20).optional(),
        type: z.enum(['wrapper', 'mcp', 'skill', 'plugin']).optional(),
        wrapperKind: z.enum(['module', 'subworkflow', 'workflow']).optional(),
        familyId: nonEmptyStringSchema.max(80).optional(),
        inputs: z.array(nonEmptyStringSchema.max(120)).max(10).optional(),
        outputs: z.array(nonEmptyStringSchema.max(120)).max(10).optional(),
        detail: nonEmptyStringSchema.max(200).optional(),
        cursor: nonEmptyStringSchema.max(200).optional(),
        canInstall: z.boolean().optional()
      })
      .strict()
      .refine(
        (value) =>
          value.query !== undefined ||
          value.detail !== undefined ||
          value.cursor !== undefined ||
          value.familyId !== undefined,
        {
          message: 'capabilities.search requires at least one of query, detail, cursor, or familyId'
        }
      ),
    result: jsonObjectSchema,
    ...service(NETWORK_SERVICE_TIMEOUT_MS, true)
  },
  'capabilities.install': {
    params: capabilityIdentitySchema
      .extend({
        candidateId: nonEmptyStringSchema.max(200),
        reason: nonEmptyStringSchema.max(500)
      })
      .strict(),
    result: jsonObjectSchema,
    ...user(),
    reconnectPolicy: 'fail-if-dispatched'
  },
  'capabilities.findSkills': {
    params: capabilityIdentitySchema
      .extend({
        query: nonEmptyStringSchema.max(500),
        limit: z.number().int().min(1).max(20).optional(),
        canInstall: z.boolean().optional()
      })
      .strict(),
    result: jsonObjectSchema,
    ...user()
  },
  'capabilities.cancel': {
    params: capabilityIdentitySchema,
    result: z.object({ cancelled: z.boolean() }).strict(),
    ...service(DEFAULT_SERVICE_TIMEOUT_MS, true)
  },
  'resources.search': {
    params: z
      .object({
        runtimeSessionId: boundedIdSchema,
        kind: nonEmptyStringSchema.max(128).optional(),
        query: nonEmptyStringSchema.max(500).optional(),
        refresh: z.boolean().optional()
      })
      .strict(),
    result: jsonObjectSchema,
    ...service(NETWORK_SERVICE_TIMEOUT_MS, true)
  },
  'resources.configure': {
    params: z
      .object({
        runtimeSessionId: boundedIdSchema,
        hostProfileId: nonEmptyStringSchema.max(256).optional(),
        sharingMode: z.enum(['user', 'group', 'disabled']),
        writableRoot: nonEmptyStringSchema.max(4096).optional(),
        readOnlyRoots: z.array(nonEmptyStringSchema.max(4096)).max(64).optional()
      })
      .strict(),
    result: jsonObjectSchema,
    ...service(DEFAULT_SERVICE_TIMEOUT_MS, true),
    reconnectPolicy: 'fail-if-dispatched'
  },
  'wrapperCatalog.search': {
    params: z.object({ query: z.string().max(500) }).strict(),
    result: desktopMcpToolResultSchema,
    ...service(DEFAULT_SERVICE_TIMEOUT_MS, false)
  },
  'wrapperCatalog.inspect': {
    params: z.object({ id: nonEmptyStringSchema.max(512) }).strict(),
    result: desktopMcpToolResultSchema,
    ...service(DEFAULT_SERVICE_TIMEOUT_MS, false)
  },
  'wrapperJob.start': {
    params: z
      .object({
        id: nonEmptyStringSchema,
        overrides: jsonObjectSchema,
        profile: nonEmptyStringSchema.optional(),
        target: z.enum(['local', 'remote']).optional(),
        originSessionId: boundedIdSchema.optional(),
        requestId: boundedIdSchema.optional(),
        workflow: jsonObjectSchema.optional(),
        continueWhenDone: z.boolean().optional(),
        resources: jsonValueSchema.optional()
      })
      .strict(),
    result: z.union([
      z.object({ ok: z.literal(true), status: wrapperStatusSchema }).strict(),
      z.object({ ok: z.literal(false), error: nonEmptyStringSchema }).strict()
    ]),
    ...user(),
    reconnectPolicy: 'resume-same-host'
  },
  'wrapperJob.status': {
    params: z.object({ runId: wrapperRunIdSchema }).strict(),
    result: wrapperStatusSchema.nullable(),
    ...service(DEFAULT_SERVICE_TIMEOUT_MS, false)
  },
  'wrapperJob.list': {
    params: z.object({ limit: z.number().int().positive().optional() }).strict(),
    result: z.array(jsonObjectSchema),
    ...service(DEFAULT_SERVICE_TIMEOUT_MS, false)
  },
  'wrapperJob.cancel': {
    params: z.object({ runId: wrapperRunIdSchema }).strict(),
    result: z.union([
      z.object({ ok: z.literal(true), status: wrapperStatusSchema }).strict(),
      z.object({ ok: z.literal(false), error: nonEmptyStringSchema }).strict()
    ]),
    ...service(DEFAULT_SERVICE_TIMEOUT_MS, false)
  },
  'wrapperJob.wait': {
    params: z
      .object({
        runId: wrapperRunIdSchema,
        timeoutMs: z
          .number()
          .int()
          .min(0)
          .max(10 * 60_000)
      })
      .strict(),
    result: wrapperStatusSchema.nullable(),
    ...service(11 * 60_000, false)
  },
  'agentRun.finished': {
    params: z.object({ originSessionId: boundedIdSchema, run: jsonObjectSchema }).strict(),
    result: z.object({ ok: z.literal(true) }).strict(),
    ...service(DEFAULT_SERVICE_TIMEOUT_MS, false),
    reconnectPolicy: 'resume-same-host'
  },
  'agentRun.step': {
    params: z
      .object({
        originSessionId: boundedIdSchema,
        run: z
          .object({
            id: boundedIdSchema,
            agent: nonEmptyStringSchema,
            displayName: nonEmptyStringSchema.max(512).optional(),
            toolCallId: boundedIdSchema.optional()
          })
          .strict(),
        step: jsonObjectSchema
      })
      .strict(),
    result: z.object({ ok: z.literal(true) }).strict(),
    ...service(DEFAULT_SERVICE_TIMEOUT_MS, false),
    reconnectPolicy: 'resume-same-host'
  },
  'agentRun.reported': {
    params: z.object({ originSessionId: boundedIdSchema, runId: boundedIdSchema }).strict(),
    result: z.object({ ok: z.literal(true) }).strict(),
    ...service(DEFAULT_SERVICE_TIMEOUT_MS, false),
    reconnectPolicy: 'resume-same-host'
  },
  'agentRun.steered': {
    params: z
      .object({
        originSessionId: boundedIdSchema,
        childRunKey: boundedIdSchema,
        runId: boundedIdSchema,
        toolCallId: boundedIdSchema.optional(),
        source: z.enum(['user', 'main_agent']),
        text: nonEmptyStringSchema.max(16 * 1024),
        createdAt: nonEmptyStringSchema.max(64).optional()
      })
      .strict(),
    result: z.object({ ok: z.literal(true) }).strict(),
    ...service(DEFAULT_SERVICE_TIMEOUT_MS, false),
    reconnectPolicy: 'resume-same-host'
  },
  'agentRun.transcriptStart': {
    params: z
      .object({
        originSessionId: boundedIdSchema,
        childRunKey: boundedIdSchema,
        runId: boundedIdSchema.optional(),
        task: z.string().max(64 * 1024),
        createdAt: nonEmptyStringSchema.max(64).optional()
      })
      .strict(),
    result: z.object({ ok: z.literal(true) }).strict(),
    ...service(DEFAULT_SERVICE_TIMEOUT_MS, false),
    reconnectPolicy: 'resume-same-host'
  },
  'agentRun.transcriptEvent': {
    params: z
      .object({
        originSessionId: boundedIdSchema,
        childRunKey: boundedIdSchema,
        runId: boundedIdSchema.optional(),
        event: jsonObjectSchema.optional(),
        events: z.array(jsonObjectSchema).min(1).max(128).optional()
      })
      .strict()
      .refine((value) => (value.event !== undefined) !== (value.events !== undefined), {
        message: 'Exactly one of event or events must be provided'
      }),
    result: z.object({ ok: z.literal(true) }).strict(),
    ...service(DEFAULT_SERVICE_TIMEOUT_MS, false),
    reconnectPolicy: 'resume-same-host'
  },
  'agentRun.transcriptFinish': {
    params: z
      .object({
        originSessionId: boundedIdSchema,
        childRunKey: boundedIdSchema,
        runId: boundedIdSchema.optional(),
        state: z.enum(['done', 'error', 'cancelled']),
        error: z
          .string()
          .max(64 * 1024)
          .optional(),
        durationMs: z.number().finite().min(0).optional(),
        createdAt: nonEmptyStringSchema.max(64).optional()
      })
      .strict(),
    result: z.object({ ok: z.literal(true) }).strict(),
    ...service(DEFAULT_SERVICE_TIMEOUT_MS, false),
    reconnectPolicy: 'resume-same-host'
  },
  'agentRun.nativeTaskStarted': {
    params: nativeTaskNoticeParamsSchema
      .extend({
        task: nonEmptyStringSchema.max(64 * 1024),
        parentToolCallId: boundedIdSchema
      })
      .strict(),
    result: z.object({ ok: z.literal(true) }).strict(),
    ...service(DEFAULT_SERVICE_TIMEOUT_MS, false),
    reconnectPolicy: 'resume-same-host'
  },
  'agentRun.nativeTaskBackground': {
    params: nativeTaskNoticeParamsSchema,
    result: z.object({ ok: z.literal(true) }).strict(),
    ...service(DEFAULT_SERVICE_TIMEOUT_MS, false),
    reconnectPolicy: 'resume-same-host'
  },
  'agentRun.nativeTaskStep': {
    params: nativeTaskNoticeParamsSchema.extend({ step: nativeTaskStepSchema }).strict(),
    result: z.object({ ok: z.literal(true) }).strict(),
    ...service(DEFAULT_SERVICE_TIMEOUT_MS, false),
    reconnectPolicy: 'resume-same-host'
  },
  'agentRun.nativeTaskFinished': {
    params: nativeTaskNoticeParamsSchema
      .extend({
        state: z.enum(['done', 'error', 'cancelled']),
        report: z
          .string()
          .max(256 * 1024)
          .optional(),
        error: z
          .string()
          .max(64 * 1024)
          .optional(),
        durationMs: z.number().finite().nonnegative().optional(),
        toolCalls: z.number().int().nonnegative().optional()
      })
      .strict(),
    result: z.object({ ok: z.literal(true) }).strict(),
    ...service(DEFAULT_SERVICE_TIMEOUT_MS, false),
    reconnectPolicy: 'resume-same-host'
  }
} as const satisfies Record<KernelHostCapabilityName, KernelHostCapabilityDefinition>

export type KernelHostCapabilityParams<Name extends KernelHostCapabilityName> = z.input<
  (typeof KERNEL_HOST_CAPABILITY_REGISTRY)[Name]['params']
>

export type KernelHostCapabilityResult<Name extends KernelHostCapabilityName> = z.output<
  (typeof KERNEL_HOST_CAPABILITY_REGISTRY)[Name]['result']
>

const kernelHostCapabilityNames = new Set<string>(KERNEL_HOST_CAPABILITIES)

export function isKernelHostCapabilityName(value: string): value is KernelHostCapabilityName {
  return kernelHostCapabilityNames.has(value)
}

export function hostCapabilityReconnectPolicy(
  capability: KernelHostCapabilityName
): KernelHostReconnectPolicy {
  const definition: KernelHostCapabilityDefinition = KERNEL_HOST_CAPABILITY_REGISTRY[capability]
  return definition.reconnectPolicy ?? 'resume'
}
