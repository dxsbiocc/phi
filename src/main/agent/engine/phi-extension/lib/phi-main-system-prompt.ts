import { resolve } from 'node:path'
import type { PhiWorkMode } from '../host'
import {
  resolveExecutionProfile,
  selectEnvironmentPromptModuleKey,
  type ExecutionProfile
} from './execution-profile'
import { MAIN_PROMPT_MODULES, type MainPromptModuleKey } from './generated-main-prompts'

const OMP_ROLE_AND_PERSONA_SECTION = /(?:^|\n)§ Role\s*\n[\s\S]*?(?=\n§ Runtime\b|$)/g
const OMP_SUBAGENT_HEADER = /^You are a subagent working on a delegated task for omp\.\s*\n?/g
const OMP_STANDALONE_ENGINEERING_OR_PERSONALITY =
  /(?:^|\n)# (?:Engineering|Personality)\n[\s\S]*?(?=\n§ |\n# (?!Tone\b|Reasoning Format\b|Succinct Patterns\b|Escalation\b)|$)/g
const OMP_LSP_BULLET =
  /\n?- Language server available: MUST use `[^`]+` for definitions, references, hover, types, symbols, rename, diagnostics\.[^\n]*/g
const OMP_FIND_HITS_BULLET = /\n?- Read `find` hits only\./g
const OMP_SUBAGENT_CODING_BULLETS =
  /\n?- (?:Verify changes \(tests, typecheck, lint\) when practical|MUST update docs\/changelog\/comments if affected; delete dead code)\./g
const OMP_AST_SECTION = /\n# AST\n[\s\S]*?(?=\n§ |\n# (?!#)|$)/g
const OMP_NATIVE_TASK_BULLET =
  /\n?- User says `parallel` or `parallelize` → MUST use `[^`]+` subagents; parallel tool calls insufficient\./g
const OMP_DELEGATION_SECTION = /\n# Delegation\n[\s\S]*?(?=\n§ |\n# (?!#)|$)/g
const OMP_AUTO_QA_BLOCK = /<critical>\s*`[^`\n]*xd:\/\/report_issue`?[\s\S]*?<\/critical>\s*/g
const OMP_CODING_WORKFLOW_AND_DELIVERY = /\n§ Workflow\n[\s\S]*?(?=\n§ Critical\b|$)/g
const OMP_GIT_REAUDIT_BULLET =
  /\n?- NEVER re-audit applied edit or routinely run git subcommands for validation\. Tool results are verification\./g
const OMP_WORKSPACE_CLI_HINTS =
  /\s*Manage with `\/add-dir` and `\/remove-dir`; `\/dirs` lists them\./g
const OMP_INTERNAL_URLS_SECTION =
  /(?:^|\n)# Internal URLs\n(`read` resolves internal URLs directly[^\n]*:\n)?((?:- [^\n]+\n?)+)/g

const ALLOWED_INTERNAL_URL_PREFIXES = [
  '- `skill://',
  '- `local://',
  '- `artifact://',
  '- `mcp://',
  '- `proc://'
] as const

function renderPromptModule(key: MainPromptModuleKey, vars: Record<string, string> = {}): string {
  return MAIN_PROMPT_MODULES[key].replace(/\{\{([A-Z0-9_]+)\}\}/g, (_m, name: string) =>
    Object.hasOwn(vars, name) ? vars[name]! : ''
  )
}

function isToolActive(activeTools: ReadonlySet<string> | undefined, toolName: string): boolean {
  return activeTools === undefined || activeTools.has(toolName)
}

function hasActiveNotebookTool(activeTools: ReadonlySet<string> | undefined): boolean {
  if (activeTools === undefined) return true
  for (const name of activeTools) {
    if (name.startsWith('notebook_')) return true
  }
  return false
}

function hasActiveNotebookExecutionTool(activeTools: ReadonlySet<string> | undefined): boolean {
  if (activeTools === undefined) return true
  return activeTools.has('notebook_exec')
}

function buildCapabilityWorkflowSection(
  activeTools?: ReadonlySet<string>,
  wrapperSupported = true
): string {
  const mcpActivateClause = isToolActive(activeTools, 'capability_activate')
    ? 'Call `[MCP · available]` tools directly; call `capability_activate` first for `[MCP · activate via capability_activate]` or `[MCP · unavailable]` MCP servers (it connects and exposes their tools on demand). '
    : 'Call `[MCP · available]` tools directly. '
  const downloadFileBullet = isToolActive(activeTools, 'download_file')
    ? '\n   - Use `download_file` for direct file downloads instead of `curl`/`wget`.'
    : ''
  let sharedReferenceBullet = ''
  if (isToolActive(activeTools, 'resource_search')) {
    const remoteConfigClause = isToolActive(activeTools, 'resource_store_configure')
      ? ' If a remote host has no configured shared reference store yet, present probed candidates via `ask_user_question` and save via `resource_store_configure`.'
      : ''
    sharedReferenceBullet =
      '\n   - Before downloading reference genomes/annotations or building aligner indexes, check `resource_search` for existing shared assets.' +
      remoteConfigClause
  }
  const envTools = [
    ...(isToolActive(activeTools, 'env_build') ? ['`env_build`'] : []),
    ...(isToolActive(activeTools, 'env_setup_wsl') ? ['`env_setup_wsl`'] : []),
    ...(isToolActive(activeTools, 'env_request') ? ['`env_request`'] : [])
  ]
  const envRequestNote = isToolActive(activeTools, 'env_request')
    ? ' (bundle needed packages into one `env_request` call)'
    : ''
  const envToolsClause =
    envTools.length > 0
      ? `Use \`check_environment\` / \`env_diagnose\` and ${envTools.join(' / ')}${envRequestNote}`
      : 'Use `check_environment` / `env_diagnose`'

  const wrapperRoutingClause = wrapperSupported
    ? ' When an installed Wrapper or Workflow matches the needed tool/pipeline, delegate via `Wrapper` instead of hand-writing shell/container scripts (Phi provisions and runs Nextflow/containers inside `Wrapper` automatically even when `nextflow` is not on the interactive `bash` `PATH`).'
    : ''

  return renderPromptModule('02-capability-routing', {
    WRAPPER_ROUTING_CLAUSE: wrapperRoutingClause,
    MCP_ACTIVATE_CLAUSE: mcpActivateClause,
    DOWNLOAD_FILE_BULLET: downloadFileBullet,
    SHARED_REFERENCE_BULLET: sharedReferenceBullet,
    ENV_TOOLS_CLAUSE: envToolsClause
  })
}

export function renderDelegationProtocolModule(
  options: { wrapperSupported?: boolean } = {}
): string {
  const wrapperSupported = options.wrapperSupported !== false
  return renderPromptModule('03-delegation-protocol', {
    WRAPPER_LIST_ITEM: wrapperSupported ? 'Wrapper, ' : '',
    WRAPPER_BG_HINT: wrapperSupported ? ' and `Wrapper`' : '',
    WRAPPER_OWNER_LINE: wrapperSupported
      ? '\n- Retain `Wrapper` as the specialist owner for wrapper/workflow contract verification, input mapping, execution, and troubleshooting.'
      : ''
  })
}

function buildExecutionSection(activeTools?: ReadonlySet<string>): string {
  const hasDownloadFile = isToolActive(activeTools, 'download_file')
  const hasTodo = isToolActive(activeTools, 'todo')
  const hasAskUserForm = isToolActive(activeTools, 'ask_user_form')
  return renderPromptModule('05-execution-and-judgment', {
    DOWNLOAD_TOOL_HINT: hasDownloadFile ? ' (`download_file`)' : '',
    ASK_GATE_TOOLS: hasAskUserForm
      ? '`ask_user_question` / `ask_user_form`'
      : '`ask_user_question`',
    TODO_COMPLETION_HINT: hasTodo ? ' or leaving `todo` items `pending` / `in_progress`' : '',
    PHI_DECIDE_LINE: isToolActive(activeTools, 'phi_decide')
      ? `\n${MAIN_PROMPT_MODULES['fragments/phi-decide']}`
      : '',
    TRACK_TARGET: hasTodo ? 'externalize progress in a `todo` list' : 'track progress explicitly',
    NO_TRACK_SUFFIX: hasTodo ? 'a `todo` list or plan' : 'a plan',
    TODO_TRACKING_BLOCK: hasTodo ? `${MAIN_PROMPT_MODULES['fragments/todo-tracking']}\n` : '',
    ASK_FORM_ROUTING_CLAUSE: hasAskUserForm
      ? ' for 1–4 simple choices, or `ask_user_form` when >=3 heterogeneous parameters, a `SelectableTable` of candidates, conditional `visibleWhen` fields, or a pre-execution checklist need joint confirmation'
      : '',
    TRACK_ESCALATION: hasTodo
      ? 'externalize it in `todo` immediately'
      : 'track the steps explicitly'
  })
}

function buildDeliveryAndToolSection(activeTools?: ReadonlySet<string>): string {
  const deliveryParts: string[] = []
  if (isToolActive(activeTools, 'present_files')) {
    deliveryParts.push(MAIN_PROMPT_MODULES['fragments/delivery-present-files'])
  }
  if (isToolActive(activeTools, 'render_blocks')) {
    deliveryParts.push(
      'Use `render_blocks` (max 6) only for dense tables/QC metrics; otherwise use Markdown.'
    )
  }
  const hasNotebook = hasActiveNotebookTool(activeTools)
  const hasNotebookExec = hasActiveNotebookExecutionTool(activeTools)
  return renderPromptModule('06-delivery-and-tool-contract', {
    DELIVERY_CARDS_LINE:
      deliveryParts.length > 0 ? `\n- Delivery cards & blocks: ${deliveryParts.join(' ')}` : '',
    NOTEBOOK_TOOL_SENTENCE: hasNotebook ? ` ${MAIN_PROMPT_MODULES['fragments/notebook-tool']}` : '',
    NOTEBOOK_VS_SCRIPT_BLOCK: hasNotebookExec
      ? `\n\n${MAIN_PROMPT_MODULES['fragments/notebook-vs-script']}`
      : ''
  })
}

function buildPhiCoreRole(activeTools?: ReadonlySet<string>, wrapperSupported = true): string {
  return [
    MAIN_PROMPT_MODULES['01-role-and-principles'],
    MAIN_PROMPT_MODULES['04-scientific-workflow'],
    buildCapabilityWorkflowSection(activeTools, wrapperSupported),
    buildExecutionSection(activeTools),
    buildDeliveryAndToolSection(activeTools)
  ].join('\n\n')
}

export const PHI_TOOL_LESS_SYSTEM_PROMPT = MAIN_PROMPT_MODULES['role/tool-less']

function buildPlanInspectionVars(activeTools?: ReadonlySet<string>): Record<string, string> {
  const hasResourceSearch = isToolActive(activeTools, 'resource_search')
  return {
    INSPECTION_TOOLS: hasResourceSearch
      ? '`inspect_dataset`, `resource_search`, `capability_search`, `check_environment`, and `env_diagnose`'
      : '`inspect_dataset`, `capability_search`, `check_environment`, and `env_diagnose`',
    SHARED_REFERENCE_HINT: hasResourceSearch
      ? ' When planning bioinformatics workflows that need reference genomes or indexes, check `resource_search` first so approved steps skip redundant download/index stages.'
      : ''
  }
}

function workModePromptBlocks(
  workMode: PhiWorkMode | undefined,
  activeTools?: ReadonlySet<string>
): string[] {
  if (workMode === 'auto') {
    const hasTodo = isToolActive(activeTools, 'todo')
    return [
      renderPromptModule('mode/direct-auto', {
        BYPASS_CLAUSE: hasTodo
          ? ' Never use `todo` in direct mode to bypass these guarantees.'
          : '',
        ROUTE3_HEADING: hasTodo
          ? '3. Direct execution with `todo` tracking (no `enter_plan_mode`):'
          : '3. Direct execution (no `enter_plan_mode`):',
        ROUTE3A_NO_TODO: hasTodo ? 'no `todo` needed; ' : '',
        ROUTE3B_TRACKING: hasTodo
          ? 'where you externalize the steps via `todo` (`op: "init"` batched with the first substantive execution call once read-only grounding clarifies the scope) rather than keeping the plan solely in private reasoning.'
          : 'tracking stages explicitly rather than keeping the plan solely in private reasoning.',
        MID_TASK_TRACKING: hasTodo
          ? 'externalize steps in `todo` as soon as grounding or execution reveals multi-step scope'
          : 'track stages explicitly as soon as grounding or execution reveals multi-step scope'
      })
    ]
  }
  if (workMode === 'plan') {
    return [renderPromptModule('mode/plan-review', buildPlanInspectionVars(activeTools))]
  }
  if (workMode === 'plan_execute') {
    return [renderPromptModule('mode/plan-execute', buildPlanInspectionVars(activeTools))]
  }
  return []
}

export type RemoteRuntimePromptContext = {
  rootLabel: '~/.phi/runtime' | '$PHI_REMOTE_RUNTIME_ROOT' | `~/${string}`
  source: 'default' | 'host' | 'project'
  micromambaStatus: 'installed' | 'not-installed' | 'outdated' | 'unusable' | 'unchecked'
  ripgrepStatus: 'system' | 'managed' | 'not-installed'
  micromambaPathLabel?: string
  clusterExecutionEnvBlock?: string
}

type PersonaContextFiles = {
  agentsFiles: Array<{ path: string; content: string }>
}

function sanitizeInternalUrlsSection(block: string, allowMemoryUrl: boolean): string {
  return block.replace(
    OMP_INTERNAL_URLS_SECTION,
    (_full, intro: string | undefined, list: string) => {
      const kept = list
        .split('\n')
        .map((line) => line.trimEnd())
        .filter((line) => {
          if (!line) return false
          if (allowMemoryUrl && line.startsWith('- `memory://')) return true
          return ALLOWED_INTERNAL_URL_PREFIXES.some((prefix) => line.startsWith(prefix))
        })
      if (kept.length === 0) return '\n'
      return `\n# Internal URLs\n${intro ?? ''}${kept.join('\n')}\n`
    }
  )
}

/**
 * Strips upstream coding-CLI role, terse-engineer personality, QA telemetry,
 * unsupported internal URL schemes, and software-repo workflow dogma while
 * preserving Phi-compatible runtime tool/resource mechanics.
 */
export function sanitizeRuntimePromptBlock(
  block: string,
  options: { allowMemoryUrl?: boolean } = {}
): string {
  const withoutOmpSections = block
    .replace(OMP_ROLE_AND_PERSONA_SECTION, '\n')
    .replace(OMP_SUBAGENT_HEADER, '')
    .replace(OMP_STANDALONE_ENGINEERING_OR_PERSONALITY, '\n')
    .replace(OMP_LSP_BULLET, '')
    .replace(OMP_FIND_HITS_BULLET, '')
    .replace(OMP_SUBAGENT_CODING_BULLETS, '')
    .replace(OMP_AST_SECTION, '')
    .replace(OMP_NATIVE_TASK_BULLET, '')
    .replace(OMP_DELEGATION_SECTION, '')
    .replace(OMP_AUTO_QA_BLOCK, '')
    .replace(OMP_CODING_WORKFLOW_AND_DELIVERY, '')
    .replace(OMP_GIT_REAUDIT_BULLET, '')
    .replace(OMP_WORKSPACE_CLI_HINTS, '')
  return sanitizeInternalUrlsSection(withoutOmpSections, options.allowMemoryUrl === true)
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * Removes the Phi-owned persona file from generic AGENTS.md context after Phi
 * has injected it explicitly. Project AGENTS.md files remain untouched.
 */
export function filterPersonaContextFile<T extends PersonaContextFiles>(
  base: T,
  personaPath: string
): T {
  const target = resolve(personaPath)
  return {
    ...base,
    agentsFiles: base.agentsFiles.filter((file) => resolve(file.path) !== target)
  }
}

export function resolveEffectiveMainWorkMode(
  baseWorkMode: PhiWorkMode,
  planModeState: { enabled?: boolean; execute?: boolean } | undefined,
  hasLiveSession: boolean
): PhiWorkMode {
  if (planModeState?.enabled === true) {
    return planModeState.execute === true ? 'plan_execute' : 'plan'
  }
  if (hasLiveSession && (baseWorkMode === 'plan' || baseWorkMode === 'plan_execute')) {
    return 'direct'
  }
  return baseWorkMode
}

export interface MainPromptToolSession {
  getEnabledToolNames?: () => string[]
  getActiveToolNames?: () => string[]
}

export interface MainPromptExtensionResources {
  getExtensions(): {
    extensions: ReadonlyArray<{ tools: ReadonlyMap<string, unknown> }>
  }
}

const DEFAULT_BUILTIN_MAIN_TOOL_NAMES = [
  'bash',
  'read',
  'write',
  'edit',
  'multi_edit',
  'glob',
  'grep',
  'find',
  'ls',
  'eval',
  'todo',
  'wait',
  'ask',
  'web_search'
] as const

export function resolveMainPromptActiveTools(input: {
  session?: MainPromptToolSession
  customTools: ReadonlyArray<{ name: string }>
  resources?: MainPromptExtensionResources
  extraToolNames?: Iterable<string>
}): ReadonlySet<string> {
  const liveNames = input.session?.getEnabledToolNames?.() ?? input.session?.getActiveToolNames?.()
  if (liveNames !== undefined) return new Set(liveNames)
  const names = new Set<string>(DEFAULT_BUILTIN_MAIN_TOOL_NAMES)
  for (const tool of input.customTools) if (tool.name) names.add(tool.name)
  if (input.resources) {
    for (const ext of input.resources.getExtensions().extensions) {
      for (const name of ext.tools.keys()) names.add(name)
    }
  }
  if (input.extraToolNames) {
    for (const name of input.extraToolNames) if (name) names.add(name)
  }
  return names
}

/** Owns the provider-facing Phi scientific identity while retaining runtime tool mechanics. */
export function buildPhiMainSystemPrompt(
  defaultPrompt: string[],
  options: {
    personaMarkdown?: string
    recoverySummary?: string
    workMode?: PhiWorkMode
    allowMemoryUrl?: boolean
    activeTools?: ReadonlySet<string>
    runtimeEnvironmentsBlock?: string
    clusterExecutionEnvBlock?: string
    executionProfile?: Pick<ExecutionProfile, 'platform' | 'hostKind' | 'wrapperSupported'>
  } = {}
): string[] {
  const runtimePrompt = defaultPrompt
    .map((block) => sanitizeRuntimePromptBlock(block, { allowMemoryUrl: options.allowMemoryUrl }))
    .filter(Boolean)
  const persona = options.personaMarkdown?.trim()
  const envBlock = options.runtimeEnvironmentsBlock?.trim()
  const clusterBlock = options.clusterExecutionEnvBlock?.trim()
  const envPolicyBlock = options.executionProfile
    ? MAIN_PROMPT_MODULES[selectEnvironmentPromptModuleKey(options.executionProfile)]
    : undefined

  const wrapperSupported = options.executionProfile?.wrapperSupported !== false
  return [
    buildPhiCoreRole(options.activeTools, wrapperSupported),
    ...workModePromptBlocks(options.workMode, options.activeTools),
    ...(envPolicyBlock ? [envPolicyBlock] : []),
    ...(clusterBlock ? [clusterBlock] : []),
    ...(envBlock ? [envBlock] : []),
    ...(persona ? [renderPromptModule('role/user-persona', { PERSONA_MARKDOWN: persona })] : []),
    ...runtimePrompt,
    ...(options.recoverySummary === undefined
      ? []
      : [recoveryContextPrompt(options.recoverySummary)])
  ]
}

/** Builds a clean Phi specialist system prompt free of upstream coding-CLI role/URL pollution. */
export function buildPhiSpecialistSystemPrompt(
  defaultPrompt: string[],
  specialistPrompt: string,
  options: { reportProtocol?: string; clusterExecutionEnvBlock?: string } = {}
): string[] {
  const runtimePrompt = defaultPrompt
    .map((block) => sanitizeRuntimePromptBlock(block))
    .filter(Boolean)
  const clusterBlock = options.clusterExecutionEnvBlock?.trim()
  return [
    `${MAIN_PROMPT_MODULES['role/specialist-preamble']}\n\n${specialistPrompt.trim()}`,
    ...(clusterBlock ? [clusterBlock] : []),
    ...(options.reportProtocol ? [options.reportProtocol] : []),
    ...runtimePrompt
  ]
}

/** Present the SSH workspace, never the local SDK history anchor, to the model. */
export function buildPhiRemoteProjectSystemPrompt(
  defaultPrompt: string[],
  anchorCwd: string,
  remoteRoot: string,
  options: {
    personaMarkdown?: string
    workMode?: PhiWorkMode
    runtime?: RemoteRuntimePromptContext
    memoryBlock?: string
    recoverySummary?: string
    activeTools?: ReadonlySet<string>
  } = {}
): string[] {
  const remoteNotebookClause = hasActiveNotebookTool(options.activeTools)
    ? `${MAIN_PROMPT_MODULES['fragments/remote-notebook']} `
    : ''
  const remoteProfile = resolveExecutionProfile({ platform: 'linux', hostKind: 'ssh' })
  return [
    ...buildPhiMainSystemPrompt(
      defaultPrompt.map((block) => block.replaceAll(anchorCwd, remoteRoot)),
      {
        ...options,
        executionProfile: remoteProfile,
        ...(options.runtime?.clusterExecutionEnvBlock
          ? { clusterExecutionEnvBlock: options.runtime.clusterExecutionEnvBlock }
          : {})
      }
    ),
    renderPromptModule('env/remote-ssh-workspace', {
      REMOTE_ROOT_JSON: JSON.stringify(remoteRoot),
      REMOTE_NOTEBOOK_CLAUSE: remoteNotebookClause
    }),
    ...(options.runtime ? [remoteRuntimePrompt(options.runtime)] : []),
    ...(options.memoryBlock ? [options.memoryBlock] : [])
  ]
}

function recoveryContextPrompt(summary: string): string {
  if (
    typeof summary !== 'string' ||
    summary.includes('\0') ||
    Buffer.byteLength(summary) > 16 * 1024
  ) {
    throw new Error('Invalid Phi recovery context')
  }
  const quoted = JSON.stringify(summary).replaceAll('<', '\\u003c')
  return renderPromptModule('role/recovery-context', { QUOTED_SUMMARY: quoted })
}

const MICROMAMBA_STATUS_TEXT: Record<RemoteRuntimePromptContext['micromambaStatus'], string> = {
  installed: 'micromamba is installed and runnable.',
  'not-installed':
    'micromamba is not yet installed; Phi can bootstrap a Phi-managed micromamba on demand when a remote conda environment is requested via env_request (or the user can configure a custom path in remote host settings).',
  outdated:
    'micromamba is outdated; Phi can update its managed micromamba when preparing a remote conda environment, or the user can configure a custom path in remote host settings.',
  unusable:
    'micromamba is not usable by micromamba run, including legacy file layouts; Phi can repair or reinstall its managed micromamba when preparing a remote conda environment, or the user can configure a custom path in remote host settings.',
  unchecked:
    'micromamba has not been verified yet; Phi will verify or bootstrap it on demand when a remote conda environment is requested via env_request.'
}

const RIPGREP_STATUS_TEXT: Record<RemoteRuntimePromptContext['ripgrepStatus'], string> = {
  system: 'ripgrep is available from the server PATH.',
  managed: 'Phi-managed ripgrep is installed and available to remote search.',
  'not-installed':
    'ripgrep is not installed on the server PATH; never install it automatically—use standard remote search tools or ask the user to install rg on the server if needed.'
}

function remoteRuntimePrompt(runtime: RemoteRuntimePromptContext): string {
  return renderPromptModule('env/remote-ssh-runtime', {
    SOURCE: runtime.source,
    ROOT_LABEL: runtime.rootLabel,
    EXECUTABLE: runtime.micromambaPathLabel
      ? ` micromamba executable: ${runtime.micromambaPathLabel};`
      : '',
    MICROMAMBA_STATUS: MICROMAMBA_STATUS_TEXT[runtime.micromambaStatus],
    RIPGREP_STATUS: RIPGREP_STATUS_TEXT[runtime.ripgrepStatus]
  })
}
