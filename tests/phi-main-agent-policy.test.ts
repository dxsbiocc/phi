import assert from 'node:assert/strict'
import test from 'node:test'

import {
  PHI_TOOL_LESS_SYSTEM_PROMPT,
  buildPhiMainSystemPrompt,
  buildPhiRemoteProjectSystemPrompt,
  buildPhiSpecialistSystemPrompt,
  filterPersonaContextFile
} from '../src/main/agent/main-system-prompt'
import { buildAgentLeaderPrompt } from '../src/main/agent/agents/leader-prompt'
import {
  AGENT_REPORT_PROTOCOL,
  parseAgentReport,
  requireDeclaredCompletion
} from '../src/main/agent/agents/report'
import { rpcWorkModePrompt } from '../src/main/agent/engine/phi-extension/lib/rpc-plan-prompt'
import {
  inspectToolResultGuidance,
  projectToolBoundaryDecision,
  remoteUrlGuardDecision,
  resolveEffectiveMainWorkMode,
  resolveMainPromptActiveTools,
  unmanagedPackageInstallReason
} from '../src/main/agent/engine/phi-extension'

test('Phi owns the main system identity while retaining OMP runtime instructions', () => {
  const defaults = [
    [
      '<system-conventions>runtime</system-conventions>',
      '§ Role',
      'Helpful, trusted assistant for load-bearing changes in Oh My Pi coding harness.',
      '§ Runtime',
      'Keep this operational tool contract.'
    ].join('\n')
  ]
  const prompt = buildPhiMainSystemPrompt(defaults, {
    personaMarkdown: '# 助手人设\n\n名字叫星河，回答简洁。'
  })
  const rendered = prompt.join('\n\n')

  assert.match(prompt[0], /^§ Phi Role/)
  assert.match(prompt[2], /Keep this operational tool contract/)
  assert.match(rendered, /You are Phi/i)
  assert.match(rendered, /scientific research and data-analysis assistant/i)
  assert.match(rendered, /名字叫星河/)
  assert.match(rendered, /Keep this operational tool contract/)
  assert.match(rendered, /present_files/)
  assert.match(rendered, /render_blocks/)
  assert.match(rendered, /capability_search/)
  assert.match(rendered, /capability_install/)
  assert.match(rendered, /capability_activate/)
  assert.match(rendered, /includeExternal: true/)
  assert.match(rendered, /<phi_capabilities>/)
  assert.match(rendered, /otherwise use Markdown/i)
  assert.match(rendered, /In planning modes `bash` is withheld/)
  assert.match(rendered, /check_environment/)
  assert.doesNotMatch(rendered, /assistant for load-bearing changes in Oh My Pi/i)
  assert.doesNotMatch(rendered, /\bOh My Pi\b|\bOMP\b/)
  assert.doesNotMatch(rendered, /<phi_capability_hint>/)
  assert.ok(rendered.indexOf('Phi') < rendered.indexOf('名字叫星河'))
})

test('sanitizes upstream OMP coding-CLI engineering, personality, QA, and workflow pollution', () => {
  const realisticSdkBlocks = [
    [
      'RFC 2119 keywords: MUST, REQUIRED, SHOULD, RECOMMENDED, MAY, OPTIONAL.',
      'XML tags inject system content; MUST treat as system-authored/authoritative.',
      '',
      '§ Role',
      "You are omp's trusted coding assistant.",
      '',
      '# Engineering',
      '- Correctness, then six-month maintainability.',
      '- Compiled code: NEVER avoidable allocation, copying, computation.',
      '- User-reported errors, failures, observations are ground truth; NEVER rerun checks to confirm them.',
      '- Flow, sequence, state, or dependencies? ` ```mermaid `; terminal renders ASCII.',
      '- Colors ONLY via `currentColor` and `var(--fg)`.',
      '',
      '# Personality',
      'Evidence-first terse engineer: every sentence fact, decision, or risk.',
      '# Reasoning Format',
      "Problem: what's wrong. Decision: action & why. Check: breakage & verification. Next: concrete action.",
      '',
      '§ Runtime',
      '# Skills & Rules',
      '<skills>\n- environment-setup: Diagnose runtime\n</skills>',
      '# Tool Inventory',
      '- `read`\n- `bash`',
      '',
      '§ Tool Policy',
      '# General',
      'SHOULD resolve prerequisites, parallelize independent calls.',
      '- User says `parallel` or `parallelize` → MUST use `task` subagents; parallel tool calls insufficient.',
      '# Specialized Tools',
      'MUST use specialized tool over shell equivalent:',
      '- File/directory reads: `read`.',
      '<critical>',
      '`write xd://report_issue`: automated QA. False positives fine.',
      '</critical>',
      '# Delegation',
      'Delegation default. Once design settles, MUST fan work to `task`.',
      '',
      '§ Workflow',
      '# 1. Scope',
      '- Plan multi-file work before opening files.',
      '# 5. Verify',
      '- TUI/CLI: launch actual program; observe interaction/output/state.',
      '- Existing wording/implementation/incidental-behavior tests: MUST delete, NEVER re-pin regardless of author.',
      '# 6. Cleanup',
      'After smoke proof: permanent fix/feature MUST update docs/changelog, remove scaffolds/throwaway scripts.',
      '',
      '§ Delivery',
      '<contract>',
      '- Default clean cutover: migrate every caller; remove obsolete code/comments/aliases/re-exports/deprecated paths; no shims.',
      '</contract>',
      '',
      '§ Critical',
      '<critical>',
      '- NEVER yield before complete deliverable or while actionable work remains; phase boundary/todo flip/sub-step never stops: same turn.',
      '- NEVER narrate/consider session limits, token/tool budgets, effort estimates, or possible completion; start unbounded: execute/delegate.',
      '- NEVER re-audit applied edit or routinely run git subcommands for validation. Tool results are verification.',
      '</critical>'
    ].join('\n'),
    [
      '<project-context>',
      '<workstation>\n- OS: darwin\n</workstation>',
      '<workspace-roots>',
      'Additional workspace directories. Manage with `/add-dir` and `/remove-dir`; `/dirs` lists them.',
      '- /data/study',
      '</workspace-roots>',
      '</project-context>'
    ].join('\n')
  ]

  const rendered = buildPhiRemoteProjectSystemPrompt(
    realisticSdkBlocks,
    '/local/anchor',
    '/remote/study'
  ).join('\n\n')

  for (const polluted of [
    /\bomp\b/i,
    /\bOh My Pi\b/i,
    /Compiled code/i,
    /NEVER rerun checks to confirm them/i,
    /Evidence-first terse engineer/i,
    /Next: concrete action/i,
    /terminal renders ASCII/i,
    /var\(--fg\)/,
    /xd:\/\/report_issue/,
    /# Delegation/,
    /TUI\/CLI/,
    /MUST delete, NEVER re-pin/i,
    /MUST update docs\/changelog/i,
    /migrate every caller/i,
    /\/add-dir/,
    /OMP replace/i,
    /omicsagent\.cn/i
  ]) {
    assert.doesNotMatch(rendered, polluted)
  }

  assert.match(rendered, /^§ Phi Role/)
  assert.match(rendered, /§ Capability & Environment Workflow/)
  assert.match(rendered, /§ Execution & Judgment/)
  assert.match(rendered, /§ Delivery & Presentation/)
  assert.match(rendered, /§ Tool Contract/)
  assert.match(rendered, /§ Runtime[\s\S]*<skills>[\s\S]*# Tool Inventory/)
  assert.match(rendered, /§ Tool Policy[\s\S]*SHOULD resolve prerequisites/)
  assert.match(rendered, /§ Critical[\s\S]*NEVER yield before complete deliverable/)
  assert.match(rendered, /<project-context>[\s\S]*\/data\/study/)
})

test('remote project prompt presents the server root without exposing the SDK anchor', () => {
  const anchor = '/home/user/.phi/remote-project-anchors/project-1'
  const remoteRoot = '/cluster/project'
  const prompt = buildPhiRemoteProjectSystemPrompt(
    [`Today; current working directory: '${anchor}'.`, `Workspace: ${anchor}`],
    anchor,
    remoteRoot
  ).join('\n')
  assert.doesNotMatch(prompt, /remote-project-anchors/)
  assert.doesNotMatch(prompt, /lists directories on that server/)
  assert.match(prompt, /regular UTF-8 text files.*list directories with glob or bash/)
  assert.match(prompt, /\/cluster\/project/)
  assert.match(prompt, /Delegate Wrapper runs and run control/)
  assert.match(prompt, /temporarily unavailable/)
  assert.match(prompt, /interactive SSH shell/u)
  assert.match(prompt, /writes nothing to the PTY until the user explicitly sends/u)
  assert.match(prompt, /not automatically reconnected/u)
})

test('automatic work mode alone receives routing criteria and preserves user review', () => {
  const automatic = buildPhiMainSystemPrompt([], { workMode: 'auto' }).join('\n')
  assert.match(automatic, /do NOT default blindly to direct execution/i)
  assert.match(automatic, /Never use `todo` in direct mode to bypass these guarantees/i)
  assert.match(automatic, /competing scientific hypotheses/i)
  assert.match(automatic, /Direct execution with `todo` tracking/i)
  assert.match(
    automatic,
    /multi-step execution state vs\. risk of going in the wrong or costly direction/i
  )
  assert.match(automatic, /clear-method multi-step tasks/i)
  assert.match(automatic, /rather than keeping the plan solely in private reasoning/i)
  assert.doesNotMatch(automatic, /optional `todo`|risk of losing track/i)
  const automaticWithoutTodo = buildPhiMainSystemPrompt([], {
    workMode: 'auto',
    activeTools: new Set(['bash', 'read', 'write', 'enter_plan_mode'])
  }).join('\n')
  assert.doesNotMatch(automaticWithoutTodo, /\btodo\b/i)
  const rpcAutoWithTodo =
    rpcWorkModePrompt('auto', ['enter_plan_mode', 'todo'], ['enter_plan_mode']) ?? ''
  assert.match(rpcAutoWithTodo, /direct execution with todo tracking/i)
  assert.doesNotMatch(rpcAutoWithTodo, /risk of losing track/i)
  const rpcAutoWithoutTodo =
    rpcWorkModePrompt('auto', ['enter_plan_mode'], ['enter_plan_mode']) ?? ''
  assert.doesNotMatch(rpcAutoWithoutTodo, /\btodo\b/i)
  assert.match(automatic, /Structured plan & execute/i)
  assert.match(automatic, /Direct execution/i)
  assert.match(automatic, /execute=false/)
  assert.match(automatic, /execute=true/)
  assert.match(automatic, /explicit user review/i)
  assert.match(automatic, /sole tool call/i)
  for (const workMode of ['direct', 'plan', 'plan_execute'] as const) {
    assert.doesNotMatch(buildPhiMainSystemPrompt([], { workMode }).join('\n'), /execute=false/)
  }
})

test('plan-and-execute mode alone directs the model to the structured plan tool', () => {
  const structured = buildPhiMainSystemPrompt([], { workMode: 'plan_execute' }).join('\n')
  assert.match(structured, /propose_plan_steps/)
  assert.match(structured, /Do not write a markdown plan file/)
  assert.doesNotMatch(structured, /xd:\/\/propose/)
  for (const workMode of ['direct', 'plan', 'auto'] as const) {
    assert.doesNotMatch(
      buildPhiMainSystemPrompt([], { workMode }).join('\n'),
      /<phi_plan_execute_mode>/
    )
  }
})

test('the Phi-managed persona file is removed from generic context after explicit injection', () => {
  const result = filterPersonaContextFile(
    {
      agentsFiles: [
        { path: '/home/user/.phi/AGENTS.md', content: 'persona' },
        { path: '/project/AGENTS.md', content: 'project rules' }
      ]
    },
    '/home/user/.phi/AGENTS.md'
  )
  assert.deepEqual(result.agentsFiles, [{ path: '/project/AGENTS.md', content: 'project rules' }])
})

test('project boundary blocks explicit shell and file paths outside the project', () => {
  const cwd = process.cwd()
  assert.equal(
    projectToolBoundaryDecision(cwd, 'bash', {
      command: `mkdir -p ${cwd}/../GSE180012`
    }).allowed,
    false
  )
  assert.equal(
    projectToolBoundaryDecision(cwd, 'write', { path: '../GSE180012/result.csv' }).allowed,
    false
  )
  assert.equal(projectToolBoundaryDecision(cwd, 'bash', { command: 'cd ..' }).allowed, false)
  assert.equal(
    projectToolBoundaryDecision(cwd, 'bash', { command: 'mkdir -p results/GSE180012' }).allowed,
    true
  )
  assert.equal(
    projectToolBoundaryDecision(cwd, 'bash', { command: "sed -n '/error/p' output.log" }).allowed,
    true
  )
})

test('raw SDK ssh URLs are blocked before file or shell tools route them', () => {
  assert.equal(
    remoteUrlGuardDecision('read', { path: 'ssh://unconfigured-host/etc/hosts' }).allowed,
    false
  )
  assert.equal(
    remoteUrlGuardDecision('write', { path: 'ssh://other-host/tmp/x', content: 'x' }).allowed,
    false
  )
  assert.equal(remoteUrlGuardDecision('grep', { paths: ['ssh://other-host/tmp/x'] }).allowed, false)
  assert.equal(
    remoteUrlGuardDecision('bash', { command: 'cat ssh://other-host/tmp/x' }).allowed,
    false
  )
  assert.equal(
    remoteUrlGuardDecision('write', { path: 'notes.md', content: 'ssh://example/path' }).allowed,
    true
  )
})

test('structured specialist reports preserve prose and expose blocked state', () => {
  const parsed = parseAgentReport(`
<phi_agent_result>{"status":"blocked","missingInputs":["NCBI API key"],"fallbackReason":"rate limited","nextAgent":null}</phi_agent_result>

NCBI refused the request after the connector retry policy was exhausted.
`)
  assert.equal(parsed.status, 'blocked')
  assert.equal(parsed.structured, true)
  assert.deepEqual(parsed.missingInputs, ['NCBI API key'])
  assert.equal(parsed.fallbackReason, 'rate limited')
  assert.match(parsed.text, /connector retry policy/)
  assert.doesNotMatch(parsed.text, /phi_agent_result/)
})

test('legacy specialist prose remains a completed report for compatibility', () => {
  assert.deepEqual(parseAgentReport('  Retrieved Q92748.  '), {
    status: 'completed',
    text: 'Retrieved Q92748.',
    missingInputs: [],
    structured: false
  })
})

test('host-dispatched prose cannot pass as a declared completion', () => {
  const prose = requireDeclaredCompletion(parseAgentReport('Top-level listing not verified.'))
  assert.equal(prose.status, 'partial')
  assert.equal(prose.text, 'Top-level listing not verified.')

  const blocked = parseAgentReport('Source unavailable.')
  assert.equal(requireDeclaredCompletion({ ...blocked, status: 'blocked' }).status, 'blocked')

  const declared = parseAgentReport(
    '<phi_agent_result>{"status":"completed","missingInputs":[]}</phi_agent_result>\nDone.'
  )
  assert.equal(requireDeclaredCompletion(declared), declared)
})

test('deep runtime sanitizer strips unsupported internal URLs, LSP/AST dogma, and specialist OMP leaks', () => {
  const upstreamRuntime = [
    [
      '§ Runtime',
      '# Tools',
      '- `bash`: Run shell commands',
      '- Language server available: MUST use `lsp` for definitions, references, hover, types, symbols, rename, diagnostics. Do NOT grep for definitions.',
      '- Read `find` hits only.',
      '# AST',
      '- Prefer AST search when editing TypeScript.',
      '# Internal URLs',
      '`read` resolves internal URLs directly (do not use `bash` or filesystem paths):',
      '- `omp://`: harness docs (`omp://` for index)',
      '- `cfg://`: omp settings',
      '- `ssh://host/<path>` or `ssh://user@host:port/<path>`: remote files via `/ssh` hosts',
      '- `skill://<name>`: skill `SKILL.md`; relative paths for other files',
      '- `rule://<name>`: rule content',
      '- `memory://<agent>/path`: persistent memory (`memory://root` for index)',
      '- `local://<path>`: session-local storage (`local://PLAN.md`, `local://artifacts/report.md`)',
      '- `artifact://<id>`: full tool output from truncated results',
      '- `mcp://<uri>`: MCP server resource',
      '- `vault://`: obsidian vault',
      '- `agent://<id>`: subagent output'
    ].join('\n')
  ]

  const mainPrompt = buildPhiMainSystemPrompt(upstreamRuntime).join('\n\n')
  assert.doesNotMatch(mainPrompt, /omp:\/\/|cfg:\/\/|vault:\/\/|agent:\/\/|rule:\/\//)
  assert.doesNotMatch(mainPrompt, /ssh:\/\/host\/<path>|\/ssh` hosts/)
  assert.doesNotMatch(mainPrompt, /memory:\/\/root/)
  assert.doesNotMatch(mainPrompt, /Language server available: MUST use|# AST|Read `find` hits only/)
  assert.match(mainPrompt, /- `skill:\/\/<name>`/)
  assert.match(mainPrompt, /- `local:\/\/<path>`/)
  assert.match(mainPrompt, /- `artifact:\/\/<id>`/)
  assert.match(mainPrompt, /- `mcp:\/\/<uri>`/)

  const withWorkerMemory = buildPhiMainSystemPrompt(upstreamRuntime, {
    allowMemoryUrl: true
  }).join('\n\n')
  assert.match(withWorkerMemory, /- `memory:\/\/<agent>\/path`/)

  const specialistDefaults = [
    [
      'You are a subagent working on a delegated task for omp.',
      '# Personality',
      'Evidence-first terse engineer.',
      '- Verify changes (tests, typecheck, lint) when practical.',
      '- MUST update docs/changelog/comments if affected; delete dead code.',
      '# Internal URLs',
      '- `omp://`: harness docs',
      '- `agent://<id>`: subagent output'
    ].join('\n')
  ]
  const wrapperPrompt = buildPhiSpecialistSystemPrompt(
    specialistDefaults,
    'You are Wrapper, Phi specialist for Nextflow contracts.',
    { reportProtocol: AGENT_REPORT_PROTOCOL }
  ).join('\n\n')
  assert.match(wrapperPrompt, /specialist agent running in Phi/)
  assert.match(wrapperPrompt, /You are Wrapper/)
  assert.match(wrapperPrompt, /<phi_agent_reporting>/)
  assert.doesNotMatch(
    wrapperPrompt,
    /delegated task for omp|Evidence-first terse engineer|docs\/changelog|omp:\/\/|agent:\/\/|# Internal URLs/
  )

  const hostStepPrompt = buildPhiSpecialistSystemPrompt(
    specialistDefaults,
    'You are PlanStep, executing one approved plan step.'
  ).join('\n\n')
  assert.doesNotMatch(hostStepPrompt, /<phi_agent_reporting>/)
})

test('Phi core role encodes scientific rigor pillars, notebook contract, and clean tool-less helper prompt', () => {
  const rendered = buildPhiMainSystemPrompt([]).join('\n\n')
  assert.match(rendered, /Core principles:/)
  for (const principle of [
    /1\. Truth first:/,
    /2\. Never trust bare memory:/,
    /3\. Prefer verified capabilities over ad-hoc code:/,
    /4\. Use external evidence to test, not defend, beliefs:/,
    /5\. Stay scientifically independent:/,
    /6\. Think deeply, execute simply:/,
    /7\. Look past the surface:/,
    /8\. No firm claims without reliable evidence:/,
    /9\. Verify data semantics and QC before inference:/,
    /10\. Reproducibility and non-destruction are non-negotiable:/
  ]) {
    assert.match(rendered, principle)
  }
  assert.match(rendered, /distinguish observation from inference/)
  assert.match(
    rendered,
    /valid null or negative findings as complete answers rather than loosening pre-specified thresholds/
  )
  assert.match(rendered, /pseudoreplication/)
  assert.match(rendered, /multiple-testing-adjusted statistics/)
  assert.match(rendered, /flag preprints explicitly/)
  assert.match(rendered, /prevent data leakage/)
  assert.match(rendered, /Completion criteria/)
  assert.match(rendered, /raw inputs read-only/)
  assert.match(rendered, /inspect_dataset/)
  assert.match(rendered, /random seeds/)
  assert.match(rendered, /notebook_\*/)
  assert.match(rendered, /localhost:8888/)
  assert.match(rendered, /## Choosing between notebook cells and scripts/)
  assert.match(rendered, /hidden state/)
  assert.match(rendered, /Switch methods mid-task/)
  assert.match(rendered, /## Choosing how to approach a task: act, track, or plan/)
  assert.match(
    rendered,
    /Does the work span multiple distinct stages, deliverables, or verification steps\?/
  )
  assert.match(rendered, /Could I go in the wrong direction\?/)
  assert.match(
    rendered,
    /Separate blocking coordination \(planning\) from lightweight state externalization/
  )
  assert.match(rendered, /Track with `todo` \(non-blocking, default for multi-step work\)/)
  assert.doesNotMatch(
    rendered,
    /Structure has a cost|Could I lose track of the work\?|optional `todo`/
  )
  assert.match(rendered, /Keep exactly one item `in_progress`/)
  assert.match(rendered, /Ask rather than guess/)
  assert.match(rendered, /Re-evaluate mid-task/)

  assert.doesNotMatch(PHI_TOOL_LESS_SYSTEM_PROMPT, /capability_search|推荐下一步|\bomp\b/i)
  assert.match(PHI_TOOL_LESS_SYSTEM_PROMPT, /never append follow-up action suggestions/)
})

test('execution harness recommends managed env tools cleanly without check_environment', () => {
  const normalActiveTools = new Set([
    'bash',
    'eval',
    'capability_search',
    'env_diagnose',
    'env_build'
  ])
  const blocked = unmanagedPackageInstallReason(
    'bash',
    { command: 'pip install scanpy' },
    normalActiveTools
  )
  assert.ok(blocked)
  assert.match(blocked, /`env_build`/)
  assert.doesNotMatch(blocked, /`check_environment`/)

  const missingDep = inspectToolResultGuidance({
    toolName: 'bash',
    args: { command: 'python -c "import scanpy"' },
    resultText: "ModuleNotFoundError: No module named 'scanpy'",
    isError: true,
    durationMs: 100,
    activeTools: normalActiveTools,
    discoveredCapabilitiesOrEnv: false,
    adHocExecutionCount: 1,
    capabilityNudgeCount: 0
  })
  assert.match(missingDep.guidance ?? '', /`env_build`/)
  assert.doesNotMatch(missingDep.guidance ?? '', /`check_environment`/)
})

test('main and remote system prompts prune inapplicable tool instructions when activeTools is supplied', () => {
  const fullMain = buildPhiMainSystemPrompt([]).join('\n\n')
  const minimalTools = new Set(['bash', 'read', 'write', 'edit', 'glob', 'grep'])
  const prunedMain = buildPhiMainSystemPrompt([], { activeTools: minimalTools }).join('\n\n')

  assert.ok(
    prunedMain.length < fullMain.length,
    'pruning inactive tools must shorten the rendered system prompt'
  )
  assert.doesNotMatch(prunedMain, /phi_decide/)
  assert.doesNotMatch(prunedMain, /present_files|render_blocks|Delivery cards & blocks/)
  assert.doesNotMatch(
    prunedMain,
    /notebook_list|notebook_run_cell|localhost:8888|\.ipynb|Choosing between notebook cells and scripts/
  )
  assert.doesNotMatch(prunedMain, /download_file/)
  // Core scientific identity, handoff, and tool contracts remain intact
  assert.match(prunedMain, /^§ Phi Role/)
  assert.match(prunedMain, /§ Capability & Environment Workflow/)
  assert.match(prunedMain, /§ Execution & Judgment/)
  assert.match(prunedMain, /File handoff/)
  assert.doesNotMatch(prunedMain, /read xd:\/\/<name>/)
  assert.match(prunedMain, /ssh:\/\/` headers/)

  // Selective tool activation restores only the matching instructions
  const withDecideAndDownload = buildPhiMainSystemPrompt([], {
    activeTools: new Set(['bash', 'phi_decide', 'download_file'])
  }).join('\n\n')
  assert.match(withDecideAndDownload, /phi_decide/)
  assert.match(withDecideAndDownload, /download_file/)
  assert.doesNotMatch(withDecideAndDownload, /present_files|render_blocks|notebook_\*/)

  const withPresentOnly = buildPhiMainSystemPrompt([], {
    activeTools: new Set(['bash', 'present_files'])
  }).join('\n\n')
  assert.match(withPresentOnly, /present_files/)
  assert.doesNotMatch(withPresentOnly, /render_blocks/)

  const withRenderOnly = buildPhiMainSystemPrompt([], {
    activeTools: new Set(['bash', 'render_blocks'])
  }).join('\n\n')
  assert.match(withRenderOnly, /render_blocks/)
  assert.doesNotMatch(withRenderOnly, /present_files/)

  const withNotebook = buildPhiMainSystemPrompt([], {
    activeTools: new Set(['bash', 'notebook_read'])
  }).join('\n\n')
  assert.match(withNotebook, /notebook_\*[\s\S]*localhost:8888/)

  // Remote project prompt also prunes server-side notebook clause when no notebook_* tool is active
  const fullRemote = buildPhiRemoteProjectSystemPrompt([], '/anchor', '/remote/study').join('\n\n')
  const prunedRemote = buildPhiRemoteProjectSystemPrompt([], '/anchor', '/remote/study', {
    activeTools: minimalTools
  }).join('\n\n')
  assert.match(fullRemote, /operate server-side notebooks/)
  assert.doesNotMatch(prunedRemote, /operate server-side notebooks|notebook_list|localhost:8888/)
  assert.doesNotMatch(prunedRemote, /phi_decide|present_files|render_blocks|download_file/)
  assert.match(prunedRemote, /interactive SSH shell/)
})

test('resolveMainPromptActiveTools preserves startup tools before session binding and tracks live tool switches', () => {
  const customTools = [
    { name: 'phi_decide' },
    { name: 'present_files' },
    { name: 'render_blocks' },
    { name: 'download_file' },
    { name: 'notebook_list' },
    { name: 'notebook_read' },
    { name: 'capability_install' }
  ]
  const resources = {
    getExtensions: () => ({
      extensions: [
        {
          tools: new Map<string, unknown>([
            ['check_environment', {}],
            ['propose_plan_steps', {}]
          ])
        }
      ]
    })
  }

  // 1. During initial createAgentSession (session not yet assigned): static fallback retains all registered tools
  const initialTools = resolveMainPromptActiveTools({
    session: undefined,
    customTools,
    resources
  })
  for (const required of [
    'bash',
    'read',
    'phi_decide',
    'present_files',
    'render_blocks',
    'download_file',
    'notebook_list',
    'capability_install',
    'check_environment',
    'propose_plan_steps'
  ]) {
    assert.ok(initialTools.has(required), `initial activeTools must include ${required}`)
  }
  const initialPrompt = buildPhiMainSystemPrompt([], { activeTools: initialTools }).join('\n\n')
  assert.match(initialPrompt, /phi_decide/)
  assert.match(initialPrompt, /present_files/)
  assert.match(initialPrompt, /render_blocks/)
  assert.match(initialPrompt, /download_file/)
  assert.match(initialPrompt, /notebook_\*/)

  // 2. When optional custom tools are absent at startup, their clauses are pruned cleanly
  const minimalInitial = resolveMainPromptActiveTools({
    session: undefined,
    customTools: [{ name: 'capability_search' }],
    resources
  })
  const minimalPrompt = buildPhiMainSystemPrompt([], { activeTools: minimalInitial }).join('\n\n')
  assert.doesNotMatch(
    minimalPrompt,
    /phi_decide|present_files|render_blocks|download_file|notebook_\*/
  )

  // 3. Once the live session exists (e.g. entering plan mode), live getEnabledToolNames drives pruning
  let enabledToolNames = [
    'read',
    'glob',
    'grep',
    'write',
    'check_environment',
    'propose_plan_steps'
  ]
  const liveSession = {
    getEnabledToolNames: () => enabledToolNames,
    // Simulate stale getActiveToolNames (missing xd:// mounts or pre-commit state)
    getActiveToolNames: () => ['read']
  }
  const planModeTools = resolveMainPromptActiveTools({
    session: liveSession,
    customTools,
    resources
  })
  assert.equal(planModeTools.has('check_environment'), true)
  assert.equal(planModeTools.has('notebook_list'), false)
  const planModePrompt = buildPhiMainSystemPrompt([], { activeTools: planModeTools }).join('\n\n')
  assert.doesNotMatch(
    planModePrompt,
    /phi_decide|present_files|render_blocks|download_file|notebook_\*/
  )

  // 4. Restoring tools (including xd://-mounted tools reported via getEnabledToolNames) restores clauses
  enabledToolNames = [
    'bash',
    'read',
    'phi_decide',
    'present_files',
    'notebook_read',
    'download_file'
  ]
  const restoredTools = resolveMainPromptActiveTools({
    session: liveSession,
    customTools,
    resources
  })
  const restoredPrompt = buildPhiMainSystemPrompt([], { activeTools: restoredTools }).join('\n\n')
  assert.match(restoredPrompt, /phi_decide/)
  assert.match(restoredPrompt, /present_files/)
  assert.match(restoredPrompt, /download_file/)
  assert.match(restoredPrompt, /notebook_\*/)
  assert.doesNotMatch(restoredPrompt, /render_blocks/)
})

test('main and remote system prompts omit env_build when inactive and guide toward env_diagnose / env_request', () => {
  const remoteActiveTools = new Set([
    'bash',
    'read',
    'write',
    'edit',
    'glob',
    'grep',
    'capability_search',
    'capability_install',
    'env_diagnose',
    'env_request'
  ])

  const withoutEnvBuild = buildPhiMainSystemPrompt([], { activeTools: remoteActiveTools }).join(
    '\n\n'
  )
  assert.doesNotMatch(withoutEnvBuild, /env_build|env_setup_wsl/)
  assert.match(withoutEnvBuild, /env_diagnose[\s\S]*env_request/)

  const remotePrompt = buildPhiRemoteProjectSystemPrompt([], '/local/anchor', '/remote/study', {
    activeTools: remoteActiveTools
  }).join('\n\n')
  assert.doesNotMatch(remotePrompt, /env_build|env_setup_wsl/)
  assert.match(remotePrompt, /env_diagnose[\s\S]*env_request/)

  const localActiveTools = new Set([...remoteActiveTools, 'env_build'])
  const withEnvBuild = buildPhiMainSystemPrompt([], { activeTools: localActiveTools }).join('\n\n')
  assert.match(withEnvBuild, /env_build/)
})

test('main prompts and plan prompts never reference phantom wrapper_search and stay concise without heuristic hints', () => {
  for (const workMode of ['auto', 'direct', 'plan', 'plan_execute'] as const) {
    const rendered = buildPhiMainSystemPrompt([], { workMode }).join('\n\n')
    assert.doesNotMatch(
      rendered,
      /\bwrapper_search\b/,
      `main system prompt (${workMode}) must not reference specialist-only wrapper_search`
    )
    assert.doesNotMatch(rendered, /<phi_capability_hint>/)
    assert.match(rendered, /`capability_search`/)
    assert.match(rendered, /`env_diagnose`/)
  }

  const autoPrompt = buildPhiMainSystemPrompt([], { workMode: 'auto' }).join('\n\n')
  assert.match(autoPrompt, /commit to one route per subtask/i)

  const rpcPlan = rpcWorkModePrompt('plan', ['propose_plan_markdown'], ['propose_plan_markdown'])
  assert.ok(rpcPlan)
  assert.doesNotMatch(rpcPlan, /\bwrapper_search\b/)
  assert.match(rpcPlan, /capability_search, check_environment, and env_diagnose/)
  assert.match(rpcPlan, /do not invoke subagents or bash while planning/)

  const rpcPlanExecute = rpcWorkModePrompt(
    'plan_execute',
    ['propose_plan_steps'],
    ['propose_plan_steps']
  )
  assert.ok(rpcPlanExecute)
  assert.doesNotMatch(rpcPlanExecute, /\bwrapper_search\b/)
  assert.match(rpcPlanExecute, /capability_search, check_environment, and env_diagnose/)
  assert.match(rpcPlanExecute, /do not invoke subagents or bash while planning/)

  const leader = buildAgentLeaderPrompt([
    {
      name: 'Wrapper',
      description: 'Run installed bioinformatics pipelines',
      systemPrompt: 'Wrapper prompt'
    } as never
  ])
  assert.doesNotMatch(leader, /<phi_capability_hint>/)
  assert.match(leader, /- Wrapper: Run installed bioinformatics pipelines/)
})

test('resolveEffectiveMainWorkMode switches prompts dynamically across auto plan entry, replan, and plan exit', () => {
  // Initial creation before live session exists keeps base mode
  assert.equal(resolveEffectiveMainWorkMode('auto', undefined, false), 'auto')
  assert.equal(resolveEffectiveMainWorkMode('plan', undefined, false), 'plan')
  assert.equal(resolveEffectiveMainWorkMode('plan_execute', undefined, false), 'plan_execute')

  // Auto mode entering plan_execute or plan immediately switches the system prompt mode
  assert.equal(
    resolveEffectiveMainWorkMode('auto', { enabled: true, execute: true }, true),
    'plan_execute'
  )
  assert.equal(resolveEffectiveMainWorkMode('auto', { enabled: true }, true), 'plan')

  // Replan inside a direct session switches to plan_execute while active
  assert.equal(
    resolveEffectiveMainWorkMode('direct', { enabled: true, execute: true }, true),
    'plan_execute'
  )

  // Exiting plan mode in plan / plan_execute drops stale read-only planning prompts
  assert.equal(resolveEffectiveMainWorkMode('plan', undefined, true), 'direct')
  assert.equal(resolveEffectiveMainWorkMode('plan_execute', undefined, true), 'direct')
  // Exiting auto-triggered plan mode returns to auto
  assert.equal(resolveEffectiveMainWorkMode('auto', undefined, true), 'auto')
})
