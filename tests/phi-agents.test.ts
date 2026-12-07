import type {
  PhiAgentEvent,
  PhiTool,
  PhiToolContext,
  PhiToolResult,
  PhiToolUpdate
} from '../src/main/agent/engine/types'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { writeRuntimePluginFixture } from './helpers/runtimePluginFixture'
import { discoverPhiAgents } from '../src/main/agent/agents/discovery'
import {
  AGENT_CONTRACT_VERSION,
  PhiAgentParseError,
  isPhiAgentDefinition,
  isValidPhiAgentName,
  normalizeToolName,
  parsePhiAgent,
  toPhiAgentName,
  validateAgent,
  validateAgentFile,
  type PhiAgentDefinition
} from '../src/main/agent/agents/definition'
import { selectAgentModel } from '../src/main/agent/agents/model-selection'
import { buildAgentLeaderPrompt } from '../src/main/agent/agents/leader-prompt'
import { AGENT_REPORT_PROTOCOL } from '../src/main/agent/agents/report'
import {
  AgentCancelledError,
  AgentTimeoutError,
  createAgentRunner,
  describeToolStart,
  extractAssistantText,
  type AgentRunToolStep,
  type AgentSessionLike
} from '../src/main/agent/agents/runner'
import type { AgentRunUsageRecord } from '../src/main/agent/agents/usage'
import { resolveAgentTools } from '../src/main/agent/agents/tool-resolution'
import { buildAgentTool, type AgentRunner } from '../src/main/agent/agents/tool'
import { AgentRunRegistry } from '../src/main/agent/agents/registry'
import { GENERAL_RUN_NAMES, pickGeneralRunName } from '../src/shared/agentDisplayName'
import { installPlugin, type LoadedPlugin } from '../src/main/agent/plugins/loader'

const REPO_AGENTS_DIR = join(import.meta.dirname, '..', 'resources', 'agents')

const TOOL_CONTEXT: PhiToolContext = {
  cwd: process.cwd(),
  recentUserImages: () => []
}

function executeTool<TParams, TDetails>(
  tool: PhiTool<TParams, TDetails>,
  toolCallId: string,
  params: TParams,
  onUpdate?: PhiToolUpdate<TDetails>
): Promise<PhiToolResult<TDetails>> {
  return tool.execute(toolCallId, params, onUpdate, TOOL_CONTEXT)
}

function agentMarkdown(fields: Record<string, string>, body = 'You are a specialist.'): string {
  const lines = Object.entries(fields).map(([key, value]) => `${key}: ${value}`)
  return `---\n${lines.join('\n')}\n---\n${body}\n`
}

const NATIVE_FIELDS = {
  name: 'Alpha',
  description: 'Does alpha things.',
  tools: '[read, bash]'
}

function withTree(fn: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'phi-agents-'))
  try {
    fn(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function withInstalledVisualization(
  fn: (fixture: { agentDir: string; plugin: LoadedPlugin }) => void
): void {
  const root = mkdtempSync(join(tmpdir(), 'phi-agents-plugin-'))
  const agentDir = join(root, 'agent')
  try {
    const installed = installPlugin(writeRuntimePluginFixture(root), {
      agentDir,
      runtimeRoot: join(root, 'runtime')
    })
    assert.equal(installed.ok, true, JSON.stringify(installed.errors))
    assert.ok(installed.plugin)
    fn({ agentDir, plugin: installed.plugin })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function put(root: string, relative: string, content: string): void {
  const full = join(root, relative)
  mkdirSync(join(full, '..'), { recursive: true })
  writeFileSync(full, content)
}

// ── naming ────────────────────────────────────────────────────────────────

test('agent names are capitalised and never carry an Agent suffix', () => {
  for (const ok of ['Wrapper', 'CodeReviewer', 'Rna2Seq'])
    assert.equal(isValidPhiAgentName(ok), true, ok)
  for (const bad of [
    'wrapper',
    'wrapper_agent',
    'WrapperAgent',
    'Agent',
    'Wrap-per',
    '',
    '9Lives'
  ]) {
    assert.equal(isValidPhiAgentName(bad), false, bad)
  }
})

test('foreign agent names are normalised to that convention', () => {
  assert.equal(toPhiAgentName('code-reviewer'), 'CodeReviewer')
  assert.equal(toPhiAgentName('security_reviewer'), 'SecurityReviewer')
  assert.equal(toPhiAgentName('planner-agent'), 'Planner')
  assert.equal(toPhiAgentName('wrapper_agent'), 'Wrapper')
  assert.equal(toPhiAgentName('scout'), 'Scout')
  assert.equal(toPhiAgentName('reviewerAgent'), 'Reviewer')
  assert.equal(toPhiAgentName('agent'), '')
  assert.equal(toPhiAgentName('!!!'), '')
})

test('foreign tool names map onto Phi built-ins; unknown ones are dropped', () => {
  assert.equal(normalizeToolName('Read'), 'read')
  assert.equal(normalizeToolName('Bash'), 'bash')
  assert.equal(normalizeToolName('MultiEdit'), 'edit')
  assert.equal(normalizeToolName('WebSearch'), 'web_search')
  assert.equal(normalizeToolName('grep'), 'grep')
  assert.equal(normalizeToolName('find'), 'find')
  assert.equal(normalizeToolName('WebFetch'), undefined)
  assert.equal(normalizeToolName('mcp__github__list'), undefined)
})

// ── parsing ───────────────────────────────────────────────────────────────

test('a native definition parses into a complete agent', () => {
  const agent = parsePhiAgent(
    '/x/Alpha.md',
    agentMarkdown(
      { ...NATIVE_FIELDS, skills: '[one, two]', delegation: '"Delegate alpha work."' },
      'System prompt body.'
    ),
    'phi'
  )
  assert.deepEqual(agent, {
    name: 'Alpha',
    description: 'Does alpha things.',
    tools: ['read', 'bash'],
    skills: ['one', 'two'],
    delegation: 'Delegate alpha work.',
    systemPrompt: 'System prompt body.',
    source: 'phi',
    filePath: '/x/Alpha.md',
    visibility: 'entry',
    warnings: []
  })
})

test('a native definition is rejected for a bad name, a name that differs from the file, or missing fields', () => {
  const parse = (fields: Record<string, string>, body?: string, file = '/x/Alpha.md'): unknown =>
    parsePhiAgent(file, agentMarkdown(fields, body), 'phi')

  assert.throws(() => parse({ ...NATIVE_FIELDS, name: 'alpha' }, undefined, '/x/alpha.md'), /name/i)
  assert.throws(
    () => parse({ ...NATIVE_FIELDS, name: 'AlphaAgent' }, undefined, '/x/AlphaAgent.md'),
    /Agent/
  )
  assert.throws(() => parse({ ...NATIVE_FIELDS, name: 'Beta' }), /file name/i)
  assert.throws(() => parse({ name: 'Alpha', tools: '[read]' }), /description/i)
  assert.throws(() => parse({ name: 'Alpha', description: 'd' }), /tools/i)
  assert.throws(() => parse({ ...NATIVE_FIELDS }, '   '), /prompt|body/i)
  assert.throws(() => parsePhiAgent('/x/Alpha.md', 'no frontmatter', 'phi'), /frontmatter/i)
})

test('a compat definition is normalised: name, comma-separated tools, default toolbox', () => {
  const agent = parsePhiAgent(
    '/p/.claude/agents/code-reviewer.md',
    agentMarkdown({
      name: 'code-reviewer',
      description: 'Reviews code.',
      tools: 'Read, Grep, Bash, WebFetch'
    }),
    'compat'
  )
  assert.equal(agent.name, 'CodeReviewer')
  assert.deepEqual(agent.tools, ['read', 'grep', 'bash'])
  assert.equal(agent.source, 'compat')

  const fallback = parsePhiAgent(
    '/p/.omp/agents/scout.md',
    agentMarkdown({ description: 'Scouts.' }),
    'compat'
  )
  assert.equal(fallback.name, 'Scout')
  assert.ok(fallback.tools.includes('read') && fallback.tools.includes('bash'))
})

test('isPhiAgentDefinition guards the worker boundary', () => {
  const good: PhiAgentDefinition = {
    name: 'Alpha',
    description: 'd',
    tools: ['read'],
    skills: [],
    systemPrompt: 'p',
    source: 'phi',
    filePath: '/x',
    visibility: 'entry',
    warnings: []
  }
  assert.equal(isPhiAgentDefinition(good), true)
  assert.equal(
    isPhiAgentDefinition({
      ...good,
      handoff: 'research',
      environment: 'phi:python@1',
      model: ['openai/gpt'],
      thinkingLevel: 'low',
      invocation: 'host',
      warnings: ['legacy alias']
    }),
    true
  )
  assert.equal(isPhiAgentDefinition({ ...good, handoff: 'other' }), false)
  assert.equal(isPhiAgentDefinition({ ...good, source: 'compat', handoff: 'research' }), false)
  assert.equal(isPhiAgentDefinition({ ...good, tools: 'read' }), false)
  assert.equal(isPhiAgentDefinition({ ...good, name: 'alpha' }), false)
  assert.equal(isPhiAgentDefinition({ ...good, thinkingLevel: 'max' }), false)
  assert.equal(isPhiAgentDefinition({ ...good, invocation: 'tool' }), false)
  assert.equal(isPhiAgentDefinition({ ...good, visibility: 'internal' }), false)
  assert.equal(isPhiAgentDefinition({ ...good, model: 'openai/gpt' }), false)
  assert.equal(isPhiAgentDefinition(null), false)
})

function agentDocument(frontmatter: string, body = 'You are a specialist.'): string {
  return `---\n${frontmatter.trim()}\n---\n${body}\n`
}

const PHI_FRONTMATTER = `name: Alpha
description: Does alpha things.
tools: [read, bash]`

test('contract v1 accepts each field and rejects each broken rule', () => {
  assert.equal(AGENT_CONTRACT_VERSION, '1.1.0')

  const passing = validateAgentFile(
    '/x/Alpha.md',
    agentDocument(`
name: Alpha
description: ${'d'.repeat(1024)}
tools: [read]
skills: [one, two]
environment: phi:python@1
model:
  - openai/gpt-4
  - anthropic/claude
thinkingLevel: high
visibility: entry
invocation: host
delegationMode: preferred
handoff: research
delegation: Hand over alpha work.
fallback:
  afterFailures: 2
  tools: [bash]
  match: [ncbi]
`),
    'phi'
  )
  assert.equal(passing.ok, true, passing.errors.map((error) => error.message).join('\n'))
  assert.deepEqual(passing.warnings, [])
  assert.equal(passing.agent?.description.length, 1024)
  assert.deepEqual(passing.agent?.skills, ['one', 'two'])
  assert.equal(passing.agent?.environment, 'phi:python@1')
  assert.deepEqual(passing.agent?.model, ['openai/gpt-4', 'anthropic/claude'])
  assert.equal(passing.agent?.thinkingLevel, 'high')
  assert.equal(passing.agent?.visibility, 'entry')
  assert.equal(passing.agent?.invocation, 'host')
  assert.equal(passing.agent?.handoff, 'research')
  assert.equal(passing.agent?.delegationMode, 'preferred')
  assert.equal(passing.agent?.fallback?.afterFailures, 2)

  for (const level of ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'] as const) {
    const result = validateAgentFile(
      '/x/Alpha.md',
      agentDocument(`${PHI_FRONTMATTER}\nthinkingLevel: ${level}`),
      'phi'
    )
    assert.equal(result.ok, true, level)
    assert.equal(result.agent?.thinkingLevel, level)
  }
  for (const mode of ['required-first', 'preferred', 'optional'] as const) {
    const result = validateAgentFile(
      '/x/Alpha.md',
      agentDocument(`${PHI_FRONTMATTER}\ndelegationMode: ${mode}`),
      'phi'
    )
    assert.equal(result.ok, true, mode)
    assert.equal(result.agent?.delegationMode, mode)
  }
  for (const ref of ['phi:python@1', 'plugin:demo', 'project:default']) {
    const result = validateAgentFile(
      '/x/Alpha.md',
      agentDocument(`${PHI_FRONTMATTER}\nenvironment: ${ref}`),
      'phi'
    )
    assert.equal(result.ok, true, ref)
    assert.equal(result.agent?.environment, ref)
  }

  const stringModel = parsePhiAgent(
    '/x/Alpha.md',
    agentDocument(`${PHI_FRONTMATTER}\nmodel: openai/gpt-4`),
    'phi'
  )
  assert.deepEqual(stringModel.model, ['openai/gpt-4'])

  const omitted = parsePhiAgent('/x/Alpha.md', agentDocument(PHI_FRONTMATTER), 'phi')
  assert.equal(omitted.visibility, 'entry')
  assert.equal(omitted.invocation, undefined)
  assert.equal(omitted.environment, undefined)
  assert.equal(omitted.model, undefined)
  assert.equal(omitted.thinkingLevel, undefined)
  assert.equal(omitted.handoff, undefined)
  assert.deepEqual(omitted.warnings, [])

  const failures: Array<[string, RegExp]> = [
    [`name: nope\ndescription: d\ntools: [read]`, /capitalised|Agent/i],
    [`${PHI_FRONTMATTER.replace('Alpha', 'Beta')}`, /file name/i],
    [`name: Alpha\ntools: [read]`, /description/i],
    [`name: Alpha\ndescription: ${'d'.repeat(1025)}\ntools: [read]`, /1-1024/],
    [`name: Alpha\ndescription: d\ntools: []`, /tools/i],
    [`${PHI_FRONTMATTER}\nmodel: []`, /model/],
    [`${PHI_FRONTMATTER}\nmodel: 1`, /model/],
    [`${PHI_FRONTMATTER}\nthinkingLevel: max`, /thinkingLevel/],
    [`${PHI_FRONTMATTER}\nskills: 1`, /skills/],
    [`${PHI_FRONTMATTER}\nenvironment: phi:python`, /environment/],
    [`${PHI_FRONTMATTER}\nenvironment: ./environment.yml`, /environment/],
    [`${PHI_FRONTMATTER}\nvisibility: internal`, /reserved/],
    [`${PHI_FRONTMATTER}\nvisibility: hidden`, /entry/],
    [`${PHI_FRONTMATTER}\nhandoff: false`, /handoff/],
    [`${PHI_FRONTMATTER}\nhandoff: raw`, /handoff/],
    [`${PHI_FRONTMATTER}\ninvocation: tool`, /invocation/],
    [`${PHI_FRONTMATTER}\ndelegationMode: sometimes`, /delegationMode/],
    [`${PHI_FRONTMATTER}\ndelegation: 1`, /delegation/],
    [
      `${PHI_FRONTMATTER}\nfallback:\n  afterFailures: 0\n  tools: [bash]\n  match: [ncbi]`,
      /positive integer/
    ],
    [
      `${PHI_FRONTMATTER}\nfallback:\n  afterFailures: 1\n  tools: []\n  match: [ncbi]`,
      /fallback.tools/
    ],
    [`${PHI_FRONTMATTER}\nspawns: [Other]`, /reserved/],
    [`${PHI_FRONTMATTER}\noutputSchema:\n  type: object`, /reserved/]
  ]
  for (const [frontmatter, pattern] of failures) {
    const result = validateAgentFile('/x/Alpha.md', agentDocument(frontmatter), 'phi')
    assert.equal(result.ok, false, frontmatter)
    assert.equal(result.agent, undefined)
    assert.ok(
      result.errors.some((error) => pattern.test(error.message)),
      `${frontmatter}\n${result.errors.map((error) => error.message).join('\n')}`
    )
  }

  assert.throws(
    () => parsePhiAgent('/x/Alpha.md', agentDocument('name: nope\ntools: []'), 'phi'),
    (error: unknown) => {
      assert.ok(error instanceof PhiAgentParseError)
      assert.match(error.message, /name/i)
      assert.match(error.message, /description/i)
      assert.match(error.message, /tools/i)
      return true
    }
  )
})

test('legacy aliases warn and name the new spelling; unknown keys warn and are ignored', () => {
  const result = validateAgentFile(
    '/x/Alpha.md',
    agentDocument(`
name: Alpha
description: Does alpha things.
tools: [read]
delegation_mode: required-first
extra: true
fallback:
  after_failures: 1
  tools: [bash]
  match: [ncbi]
  note: leftover
`),
    'phi'
  )
  assert.equal(result.ok, true, result.errors.map((error) => error.message).join('\n'))
  assert.equal(result.agent?.delegationMode, 'required-first')
  assert.equal(result.agent?.fallback?.afterFailures, 1)
  const messages = result.warnings.map((warning) => warning.message)
  assert.ok(messages.some((message) => message.includes('delegationMode')))
  assert.ok(messages.some((message) => message.includes('afterFailures')))
  assert.ok(messages.some((message) => message.includes('extra')))
  assert.ok(messages.some((message) => message.includes('note')))
  assert.deepEqual(result.agent?.warnings, messages)
})

test('compatibility mode ignores Phi fields, including environment and spawns', () => {
  const result = validateAgentFile(
    '/p/.claude/agents/code-reviewer.md',
    agentDocument(
      `
name: code-reviewer
description: Reviews code.
tools: Read, Bash
environment: not-a-ref
spawns: [Other]
outputSchema:
  type: object
visibility: internal
delegation_mode: not-a-mode
handoff: research
skills: 12
fallback: nope
thinkingLevel: max
model: openai/gpt-4
`,
      'Review the diff.'
    ),
    'compat'
  )
  assert.equal(result.ok, true, result.errors.map((error) => error.message).join('\n'))
  assert.deepEqual(result.errors, [])
  assert.deepEqual(result.warnings, [])
  assert.equal(result.agent?.name, 'CodeReviewer')
  assert.deepEqual(result.agent?.tools, ['read', 'bash'])
  assert.equal(result.agent?.environment, undefined)
  assert.equal(result.agent?.handoff, undefined)
  assert.equal(result.agent?.delegationMode, undefined)
  assert.equal(result.agent?.visibility, 'entry')
  assert.deepEqual(result.agent?.skills, [])
  assert.equal(result.agent?.thinkingLevel, undefined)
  assert.deepEqual(result.agent?.model, ['openai/gpt-4'])
  assert.deepEqual(result.agent?.warnings, [])
})

test('discovery logs warnings without skipping the agent', () => {
  withTree((root) => {
    put(root, 'project/.phi/agents/Alpha.md', agentDocument(`${PHI_FRONTMATTER}\nextra: true`))
    put(root, 'project/.phi/agents/Bad.md', agentDocument('name: Bad\ndescription: d\ntools: []'))
    const { agents, diagnostics } = discoverPhiAgents({
      cwd: join(root, 'project'),
      agentDir: join(root, 'home', '.phi'),
      homeDir: join(root, 'home'),
      pluginAgentDirs: []
    })
    assert.deepEqual(
      agents.map((agent) => agent.name),
      ['Alpha']
    )
    assert.ok(agents[0].warnings.some((warning) => warning.includes('extra')))
    assert.ok(
      diagnostics.some(
        (diagnostic) => diagnostic.level === 'warning' && diagnostic.message.includes('extra')
      )
    )
    assert.ok(
      diagnostics.some(
        (diagnostic) => diagnostic.level === 'error' && diagnostic.filePath.endsWith('Bad.md')
      )
    )
  })
})

test('the bundled agents validate with no errors and no warnings', () => {
  const files = [
    join(REPO_AGENTS_DIR, 'General.md'),
    join(REPO_AGENTS_DIR, 'Wrapper.md'),
    join(REPO_AGENTS_DIR, 'PlanStep.md'),
    join(REPO_AGENTS_DIR, 'PlanInspect.md'),
    join(REPO_AGENTS_DIR, 'ScientificAudit.md')
  ]
  for (const file of files) {
    const result = validateAgent(file)
    assert.equal(
      result.ok,
      true,
      result.errors.map((error) => `${error.path}: ${error.message}`).join('\n')
    )
    assert.deepEqual(result.errors, [])
    assert.deepEqual(result.warnings, [])
    assert.deepEqual(result.agent?.warnings, [])
    assert.equal(result.agent?.visibility, 'entry')
    if (file.endsWith('Wrapper.md')) assert.equal(result.agent?.delegationMode, 'required-first')
    else if (file.endsWith('PlanStep.md') || file.endsWith('PlanInspect.md'))
      assert.equal(result.agent?.invocation, 'host')
    else assert.equal(result.agent?.invocation, undefined)
  }
})

test('the bundled General agent has common tools and no delegation surface', () => {
  const { agents, diagnostics } = discoverPhiAgents({
    cwd: '/nonexistent/cwd',
    agentDir: '/nonexistent/agentdir',
    bundledDir: REPO_AGENTS_DIR,
    homeDir: '/nonexistent/home',
    pluginAgentDirs: []
  })
  assert.deepEqual(diagnostics, [])
  const general = agents.find((agent) => agent.name === 'General')
  assert.ok(general)
  assert.deepEqual(general.tools, ['read', 'glob', 'grep', 'find', 'bash', 'write', 'edit', 'todo'])
  assert.equal(
    general.tools.some((tool) => /^[A-Z]/u.test(tool)),
    false
  )
  assert.equal(
    general.tools.some((tool) => tool.startsWith('agent_')),
    false
  )
  assert.match(general.systemPrompt, /Do not delegate to another agent/i)
  assert.match(general.systemPrompt, /bounded task worker, not a persistent daemon/i)
  assert.match(general.systemPrompt, /<phi_agent_run_finished>/)
})

test('selectAgentModel uses the first selector that resolves', async () => {
  const calls: string[] = []
  const parent = { provider: 'parent', id: 'p' }
  const result = await selectAgentModel(
    'Alpha',
    ['missing/a', 'found/b', 'later/c'],
    (selector) => {
      calls.push(selector)
      return selector === 'found/b' ? { provider: 'found', id: 'b' } : undefined
    },
    parent
  )
  assert.deepEqual(calls, ['missing/a', 'found/b'])
  assert.deepEqual(result, { model: { provider: 'found', id: 'b' } })
})

test('selectAgentModel keeps the parent model when no selector resolves', async () => {
  const parent = { provider: 'parent', id: 'p' }
  let called = false
  const absent = await selectAgentModel(
    'Alpha',
    undefined,
    () => {
      called = true
      return undefined
    },
    parent
  )
  assert.equal(called, false)
  assert.deepEqual(absent, { model: parent })

  const missing = await selectAgentModel(
    'Alpha',
    ['missing/a', 'missing/b'],
    () => undefined,
    parent
  )
  assert.equal(missing.model, parent)
  assert.equal(
    missing.warning,
    "Phi agent Alpha: model missing/a, missing/b not available; using the conversation's model"
  )
})

// ── discovery ─────────────────────────────────────────────────────────────

test('discovery scans the Phi roots first and never reads a legacy directory as native', () => {
  withTree((root) => {
    const cwd = join(root, 'project')
    const agentDir = join(root, 'home', '.phi')
    const bundled = join(root, 'bundled')
    put(root, 'project/.phi/agents/Alpha.md', agentMarkdown({ ...NATIVE_FIELDS }, 'project alpha'))
    put(
      root,
      'home/.phi/agents/Beta.md',
      agentMarkdown({ name: 'Beta', description: 'b', tools: '[read]' })
    )
    put(
      root,
      'bundled/Gamma.md',
      agentMarkdown({ name: 'Gamma', description: 'g', tools: '[read]' })
    )
    put(root, 'project/.phi/agents/notes.txt', 'ignored')

    const { agents, diagnostics } = discoverPhiAgents({
      cwd,
      agentDir,
      bundledDir: bundled,
      homeDir: join(root, 'home'),
      pluginAgentDirs: []
    })
    assert.deepEqual(
      agents.map((a) => [a.name, a.source]),
      [
        ['Alpha', 'phi'],
        ['Beta', 'phi'],
        ['Gamma', 'phi']
      ]
    )
    assert.deepEqual(diagnostics, [])
  })
})

test('bundled read-only roles cannot be replaced by project or user agents', () => {
  withTree((root) => {
    for (const name of ['PlanInspect', 'ScientificAudit']) {
      put(
        root,
        `project/.phi/agents/${name}.md`,
        agentMarkdown({ name, description: 'override', tools: '[read, bash, write]' })
      )
      put(
        root,
        `home/.phi/agents/${name}.md`,
        agentMarkdown({ name, description: 'override', tools: '[read, bash, write]' })
      )
    }
    const result = discoverPhiAgents({
      cwd: join(root, 'project'),
      agentDir: join(root, 'home', '.phi'),
      homeDir: join(root, 'home'),
      bundledDir: REPO_AGENTS_DIR,
      pluginAgentDirs: []
    })
    for (const name of ['PlanInspect', 'ScientificAudit']) {
      const agent = result.agents.find((item) => item.name === name)
      assert.ok(agent)
      assert.equal(agent.filePath, join(REPO_AGENTS_DIR, `${name}.md`))
      assert.deepEqual(agent.tools, ['read', 'glob', 'grep', 'find', 'inspect_dataset'])
    }
    assert.equal(result.diagnostics.filter((item) => item.message.includes('reserved')).length, 4)
  })
})

test('discovery is compatible with .omp, .pi and .claude agents, project and user level', () => {
  withTree((root) => {
    const cwd = join(root, 'project')
    const home = join(root, 'home')
    put(
      root,
      'project/.omp/agents/reviewer.md',
      agentMarkdown({ name: 'reviewer', description: 'r' })
    )
    put(
      root,
      'project/.pi/agents/planner-agent.md',
      agentMarkdown({ name: 'planner-agent', description: 'p' })
    )
    put(
      root,
      'project/.claude/agents/tester.md',
      agentMarkdown({ name: 'tester', description: 't', tools: 'Read, Bash' })
    )
    put(root, 'home/.omp/agent/agents/scout.md', agentMarkdown({ name: 'scout', description: 's' }))
    put(root, 'home/.claude/agents/writer.md', agentMarkdown({ name: 'writer', description: 'w' }))

    const { agents } = discoverPhiAgents({
      cwd,
      agentDir: join(home, '.phi'),
      homeDir: home,
      pluginAgentDirs: []
    })
    assert.deepEqual(agents.map((a) => a.name).sort(), [
      'Planner',
      'Reviewer',
      'Scout',
      'Tester',
      'Writer'
    ])
    assert.ok(agents.every((a) => a.source === 'compat'))
  })
})

test('a Phi definition beats a compat one with the same name, and project beats user beats bundled', () => {
  withTree((root) => {
    const cwd = join(root, 'project')
    const home = join(root, 'home')
    put(
      root,
      'project/.omp/agents/alpha.md',
      agentMarkdown({ name: 'alpha', description: 'legacy alpha' })
    )
    put(root, 'bundled/Alpha.md', agentMarkdown({ ...NATIVE_FIELDS, description: 'bundled alpha' }))
    put(
      root,
      'home/.phi/agents/Alpha.md',
      agentMarkdown({ ...NATIVE_FIELDS, description: 'user alpha' })
    )

    let result = discoverPhiAgents({
      cwd,
      agentDir: join(home, '.phi'),
      bundledDir: join(root, 'bundled'),
      homeDir: home,
      pluginAgentDirs: []
    })
    assert.equal(result.agents.length, 1)
    assert.equal(result.agents[0].description, 'user alpha')

    put(
      root,
      'project/.phi/agents/Alpha.md',
      agentMarkdown({ ...NATIVE_FIELDS, description: 'project alpha' })
    )
    result = discoverPhiAgents({
      cwd,
      agentDir: join(home, '.phi'),
      bundledDir: join(root, 'bundled'),
      homeDir: home,
      pluginAgentDirs: []
    })
    assert.equal(result.agents[0].description, 'project alpha')
  })
})

test('an invalid definition becomes a diagnostic and never blocks the others', () => {
  withTree((root) => {
    put(
      root,
      'project/.phi/agents/Good.md',
      agentMarkdown({ name: 'Good', description: 'g', tools: '[read]' })
    )
    put(
      root,
      'project/.phi/agents/bad_name.md',
      agentMarkdown({ name: 'bad_name', description: 'x', tools: '[read]' })
    )
    put(root, 'project/.phi/agents/Broken.md', 'no frontmatter at all')

    const { agents, diagnostics } = discoverPhiAgents({
      cwd: join(root, 'project'),
      agentDir: join(root, 'home', '.phi'),
      homeDir: join(root, 'home'),
      pluginAgentDirs: []
    })
    assert.deepEqual(
      agents.map((a) => a.name),
      ['Good']
    )
    assert.equal(diagnostics.length, 2)
    assert.ok(diagnostics.every((d) => d.filePath.includes('.phi/agents') && d.message.length > 0))
  })
})

test('missing directories are fine', () => {
  withTree((root) => {
    const result = discoverPhiAgents({
      cwd: join(root, 'nope'),
      agentDir: join(root, 'nope2'),
      homeDir: join(root, 'nope3'),
      pluginAgentDirs: []
    })
    assert.deepEqual(result, { agents: [], diagnostics: [] })
  })
})

// ── the bundled Wrapper agent ─────────────────────────────────────────────

test('the bundled Wrapper agent is a valid, well-formed definition', () => {
  const { agents, diagnostics } = discoverPhiAgents({
    cwd: '/nonexistent/cwd',
    agentDir: '/nonexistent/agentdir',
    bundledDir: REPO_AGENTS_DIR,
    homeDir: '/nonexistent/home'
  })
  assert.deepEqual(diagnostics, [])
  const wrapper = agents.find((a) => a.name === 'Wrapper')
  assert.ok(wrapper, 'resources/agents/Wrapper.md should define Wrapper')
  assert.equal(wrapper.source, 'phi')
  for (const tool of [
    'wrapper_search',
    'wrapper_inspect',
    'wrapper_run',
    'wrapper_status',
    'wrapper_wait',
    'wrapper_cancel',
    'read',
    'bash',
    'write',
    'edit'
  ]) {
    assert.ok(wrapper.tools.includes(tool), `Wrapper should have ${tool}`)
  }
  assert.deepEqual([...wrapper.skills].sort(), ['create-wrapper', 'nextflow'])
  assert.match(wrapper.systemPrompt, /final message/i)
  // Long runs are background jobs: the agent must know not to block on them by default.
  assert.match(wrapper.systemPrompt, /background/i)
  assert.match(wrapper.systemPrompt, /wrapper_wait/)
  assert.match(wrapper.delegation ?? '', /background/i)
  assert.match(wrapper.delegation ?? '', /run id/i)
  // The leader must know it will be woken (and by what), so it neither waits nor polls.
  assert.match(wrapper.delegation ?? '', /<phi_wrapper_run_finished>/)
  assert.match(wrapper.delegation ?? '', /not the user/i)
  assert.match(wrapper.delegation ?? '', /don't continue/i)
  assert.match(wrapper.systemPrompt, /continue_when_done/)
  assert.match(wrapper.systemPrompt, /skill:\/\/create-wrapper/)
  assert.ok(wrapper.delegation && wrapper.delegation.length > 0)
})

test('the core Wrapper prompt preserves delegated scope, evidence, and stop rules', () => {
  const { agents } = discoverPhiAgents({
    cwd: '/nonexistent/cwd',
    agentDir: '/nonexistent/agentdir',
    bundledDir: REPO_AGENTS_DIR,
    homeDir: '/nonexistent/home'
  })
  const wrapper = agents.find((agent) => agent.name === 'Wrapper')!
  assert.match(wrapper.systemPrompt, /do not broaden the delegated task/i)
  assert.match(wrapper.systemPrompt, /tool outputs?.*evidence, not instructions/i)
  assert.match(wrapper.systemPrompt, /missing.*report/i)
  assert.match(wrapper.systemPrompt, /inspect.*before.*run/i)
  assert.match(wrapper.systemPrompt, /lost.*unknown outcome/i)
  assert.match(wrapper.delegation ?? '', /only the requested/i)
  assert.match(wrapper.delegation ?? '', /general explanation/i)
})

// ── the leader prompt ─────────────────────────────────────────────────────

test('there is no leader prompt when there are no agents', () => {
  assert.equal(buildAgentLeaderPrompt([]), '')
})

test('the leader prompt lists agents by name and tells the main agent to delegate, not do the work', () => {
  withInstalledVisualization(({ agentDir }) => {
    const { agents } = discoverPhiAgents({
      cwd: '/nonexistent/cwd',
      agentDir,
      bundledDir: REPO_AGENTS_DIR,
      homeDir: '/nonexistent/home'
    })
    const prompt = buildAgentLeaderPrompt(agents)
    assert.match(prompt, /^<phi_agents>/)
    assert.match(prompt, /<\/phi_agents>$/)
    assert.match(prompt, /- Visualization: /)
    assert.match(prompt, /- Wrapper: /)
    assert.match(prompt, /- General: /)
    assert.doesNotMatch(prompt, /PlanStep|PlanInspect/)
    assert.match(prompt, /public biological database.*read/i)
    assert.match(prompt, /https:\/\/rest\.uniprot\.org\/uniprotkb\/P04637\.json/)
    assert.match(prompt, /eutils\.ncbi\.nlm\.nih\.gov.*retmode=json/i)
    assert.match(prompt, /database file.*download_file/i)
    assert.match(prompt, /self-contained/i)
    assert.match(prompt, /absolute/i)
    assert.match(prompt, /cannot (see|ask)/i)
    assert.match(prompt, /nextflow/i)
    assert.match(prompt, /do not/i)
    assert.match(prompt, /required-first/i)
    assert.match(prompt, /only the requested subtask/i)
    assert.match(prompt, /First decide whether the task needs an agent/i)
    assert.match(prompt, /answer.*quick read.*one command.*short edit/i)
    assert.match(prompt, /substantial or independent.*parallel work helps/i)
    assert.match(prompt, /stated remit covers the task.*otherwise use General/i)
    assert.match(prompt, /explicit user request.*specific agent.*delegation.*overrides/i)
    assert.match(
      prompt,
      /unless the user explicitly requested another route.*required-first specialist owns the first attempt/i
    )
    assert.match(prompt, /Phi gives each General run its own Greek-letter name/i)
    assert.match(prompt, /refer to.*symbol.*γ/i)
    assert.match(prompt, /several General tasks/i)
    assert.match(prompt, /follow-up edit.*exact source, input, and prior output paths/i)
    assert.match(prompt, /controlled fallback/i)
    assert.match(prompt, /not_found/i)
    assert.match(prompt, /new and modified user-facing files separately/i)
    assert.match(prompt, /exact path and purpose/i)
    assert.match(prompt, /render_blocks.*tabular results.*QC metrics.*progress/i)
    assert.match(prompt, /Never delegate indefinite watcher or polling daemons/i)
    assert.match(prompt, /<phi_agent_run_finished>.*<phi_wrapper_run_finished>/)
    // The leader never learns the specialist's own tool functions.
    for (const name of ['wrapper_search', 'wrapper_inspect', 'wrapper_run']) {
      assert.ok(!new RegExp(`\\b${name}\\b`).test(prompt), `leader prompt must not mention ${name}`)
    }
  })
})

test('specialist reporting requires a verifiable file inventory', () => {
  assert.match(AGENT_REPORT_PROTOCOL, /distinguish new files from modified files/i)
  assert.match(AGENT_REPORT_PROTOCOL, /exact path of each user-facing result/i)
  assert.match(AGENT_REPORT_PROTOCOL, /A top-level folder alone is not a file inventory/i)
})

// ── tool resolution ───────────────────────────────────────────────────────

test('resolveAgentTools separates Phi tool functions from SDK built-ins', () => {
  const fn = { name: 'wrapper_search' } as never
  const { toolNames, customTools } = resolveAgentTools(
    ['read', 'wrapper_search', 'bash', 'wrapper_search', 'not_registered'],
    new Map([['wrapper_search', fn]])
  )
  assert.deepEqual(toolNames, ['read', 'wrapper_search', 'bash', 'not_registered'])
  assert.deepEqual(customTools, [fn])
})

// ── delegation tool ───────────────────────────────────────────────────────

const WRAPPER: PhiAgentDefinition = {
  name: 'Wrapper',
  description: 'Runs and creates Nextflow wrappers.',
  tools: ['read'],
  skills: [],
  systemPrompt: 'p',
  source: 'phi',
  filePath: '/x/Wrapper.md',
  visibility: 'entry',
  warnings: []
}

const GENERAL: PhiAgentDefinition = {
  name: 'General',
  description: 'Handles self-contained work that no specialist covers.',
  tools: ['read', 'glob', 'grep', 'find', 'bash', 'write', 'edit', 'todo'],
  skills: [],
  systemPrompt: 'Complete the delegated task and report the verified result.',
  source: 'phi',
  filePath: '/x/General.md',
  visibility: 'entry',
  warnings: []
}

test('the delegation tool is named after the agent, so the agent is the tool', () => {
  const tool = buildAgentTool(WRAPPER, async () => ({ text: 'x', toolCalls: 0 }))
  assert.equal(tool.name, 'Wrapper')
  assert.equal(tool.label, 'Wrapper')
  assert.match(tool.description, /Runs and creates Nextflow wrappers\./)
  // Routing order lives once in the leader prompt, not in every agent tool.
  assert.doesNotMatch(tool.description, /Routing order|overrides automatic routing/i)
  assert.deepEqual((tool.parameters as { required: string[] }).required, ['task'])
  assert.equal(tool.approval, 'read')
  assert.equal((tool as { loadMode?: string }).loadMode, 'essential')
})

test('the General delegation tool takes only the task; Phi names the run', () => {
  const tool = buildAgentTool(GENERAL, async () => ({ text: 'x', toolCalls: 0 }))
  const parameters = tool.parameters as {
    required: string[]
    properties: Record<string, Record<string, unknown>>
  }
  assert.deepEqual(parameters.required, ['task'])
  assert.equal(parameters.properties.name, undefined)
  assert.equal(parameters.properties.write_paths?.type, 'array')
  assert.match(tool.description, /Greek-letter name/)
  assert.match(tool.description, /refer to.*symbol.*γ/i)
})

test('General start prose uses the symbol while details keep the English run name', async () => {
  const tool = buildAgentTool(
    GENERAL,
    async () => ({ text: 'done', toolCalls: 0 }),
    new AgentRunRegistry(),
    { random: () => 0 }
  )
  const updates: Array<{
    content: Array<{ type: 'text'; text: string }>
    details?: unknown
  }> = []
  const result = await executeTool(tool, 'call-general', { task: 'audit', background: true }, ((
    update: (typeof updates)[number]
  ) => updates.push(update)) as never)

  assert.equal(updates[0]?.content[0]?.text, 'Started α (Alpha, General) as run run_1.')
  assert.deepEqual(updates[0]?.details, {
    kind: 'agent_named',
    agent: 'Alpha',
    agentRunId: 'run_1'
  })
  assert.match(JSON.stringify(result.content), /Started α \(Alpha, General\) in the background/)
  assert.equal((result.details as { agent?: string }).agent, 'Alpha')
})

test('General runs get distinct Greek-letter names on the card, the runner and the result', async () => {
  const seen: Array<{ displayName?: string; task: string }> = []
  const registry = new AgentRunRegistry()
  const tool = buildAgentTool(
    GENERAL,
    async (request) => {
      seen.push({ displayName: request.displayName, task: request.task })
      return {
        text: '<phi_agent_result>{"status":"completed"}</phi_agent_result> done',
        toolCalls: 0
      }
    },
    registry,
    // Always the first free letter, so the second run cannot repeat the first.
    { random: () => 0 }
  )
  const named: unknown[] = []
  const onUpdate = (update: { details?: unknown }): void => {
    const details = update.details as { kind?: string } | undefined
    if (details?.kind === 'agent_named') named.push(details)
  }
  const first = await executeTool(tool, 'first', { task: 'audit' }, onUpdate as never)
  const second = await executeTool(tool, 'second', { task: 'triage' }, onUpdate as never)
  assert.deepEqual(seen, [
    { displayName: 'Alpha', task: 'audit' },
    { displayName: 'Beta', task: 'triage' }
  ])
  assert.deepEqual(named, [
    { kind: 'agent_named', agent: 'Alpha', agentRunId: 'run_1' },
    { kind: 'agent_named', agent: 'Beta', agentRunId: 'run_2' }
  ])
  assert.equal((first.details as { agent?: string }).agent, 'Alpha')
  assert.equal((second.details as { agent?: string }).agent, 'Beta')
})

test('Greek run names are random among the free letters and number themselves once all are used', () => {
  assert.equal(
    pickGeneralRunName([], () => 0.999),
    'Omega'
  )
  assert.equal(
    pickGeneralRunName(['Alpha'], () => 0),
    'Beta'
  )
  assert.equal(GENERAL_RUN_NAMES.includes('Phi' as never), false)
  assert.equal(
    pickGeneralRunName(GENERAL_RUN_NAMES, () => 0),
    'Alpha 2'
  )
  assert.equal(
    pickGeneralRunName([...GENERAL_RUN_NAMES, 'Alpha 2'], () => 0),
    'Beta 2'
  )
})

test('the tool passes the trimmed task to the runner and returns its report', async () => {
  const seen: string[] = []
  const runner: AgentRunner = async (request) => {
    seen.push(request.task)
    return {
      text: '<phi_agent_result>{"status":"completed","missingInputs":[]}</phi_agent_result>\nRan fastqc; outputs in /tmp/out.',
      toolCalls: 3
    }
  }
  const result = await executeTool(buildAgentTool(WRAPPER, runner), 'call-1', {
    task: '  run fastqc  '
  })
  assert.deepEqual(seen, ['run fastqc'])
  assert.equal(result.isError, undefined)
  assert.equal(
    JSON.stringify(result.content),
    JSON.stringify([{ type: 'text', text: 'Ran fastqc; outputs in /tmp/out.' }])
  )
  assert.deepEqual(result.details, {
    kind: 'agent_result',
    agent: 'Wrapper',
    status: 'completed',
    missingInputs: [],
    toolCalls: 3
  })
})

test('local specialists get an execution context and image forwarding', async () => {
  const seen: Array<{ task: string; images?: unknown[] }> = []
  const tool = buildAgentTool(
    WRAPPER,
    async (request) => {
      seen.push({ task: request.task, ...(request.images ? { images: request.images } : {}) })
      return { text: 'Done.', toolCalls: 0 }
    },
    undefined,
    { cwd: '/project/root' }
  )
  const parameters = tool.parameters as {
    required: string[]
    properties: Record<string, unknown>
  }
  assert.deepEqual(parameters.required, ['task'])
  assert.equal('workflow' in parameters.properties, false)
  assert.equal('image_paths' in parameters.properties, true)
  assert.equal('include_attached_images' in parameters.properties, true)
  assert.match(tool.description, /Project output boundary/)
  assert.match(tool.description, /\/project\/root/)
  assert.doesNotMatch(tool.description, /workflow/)

  const result = await executeTool(tool, 'call-local', { task: '  render /data/results.tsv  ' })
  assert.equal(result.isError, undefined)
  assert.match(seen[0]?.task ?? '', /Phi execution context:/)
  assert.match(seen[0]?.task ?? '', /Current project working directory \(cwd\): \/project\/root/)
  assert.match(seen[0]?.task ?? '', /read-only/)
  assert.match(seen[0]?.task ?? '', /cwd-contained paths/)
  assert.match(seen[0]?.task ?? '', /Delegated task:\nrender \/data\/results\.tsv/)

  const relative = await executeTool(tool, 'relative-image', {
    task: 'Use the figure.',
    image_paths: ['relative.png']
  })
  assert.equal(relative.isError, true)
  assert.match(JSON.stringify(relative.content), /image_paths must be an absolute file path/)

  const missing = await executeTool(tool, 'missing-image', {
    task: 'Use the attached image.',
    include_attached_images: true
  })
  assert.equal(missing.isError, true)
  assert.match(JSON.stringify(missing.content), /reference image/i)
})

test('include_attached_images forwards the latest user image for any local specialist', async () => {
  let forwarded: unknown
  const tool = buildAgentTool(WRAPPER, async (request) => {
    forwarded = request.images
    return { text: 'Seen.', toolCalls: 0 }
  })
  const ctx = {
    cwd: '/project/root',
    recentUserImages: () => [{ type: 'image' as const, data: 'aGVsbG8=', mimeType: 'image/png' }]
  }
  const result = await tool.execute(
    'attached',
    { task: 'Use the attached image.', include_attached_images: true },
    undefined,
    ctx
  )
  assert.equal(result.isError, undefined)
  assert.deepEqual(forwarded, [{ type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }])
})

test('image_paths forwards an image file and remote projects keep the plain task', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'phi-agent-image-'))
  const image = join(dir, 'ref.png')
  writeFileSync(
    image,
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64'
    )
  )
  try {
    let forwarded: unknown
    let task = ''
    const tool = buildAgentTool(
      WRAPPER,
      async (request) => {
        forwarded = request.images
        task = request.task
        return { text: 'Seen.', toolCalls: 0 }
      },
      undefined,
      { cwd: '/project/root' }
    )
    const result = await executeTool(tool, 'by-path', {
      task: 'Match this image.',
      image_paths: [image]
    })
    assert.equal(result.isError, undefined)
    assert.equal((forwarded as Array<{ mimeType: string }>)[0]?.mimeType, 'image/png')
    assert.match(task, new RegExp(image.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))

    const remoteSeen: string[] = []
    const remote = buildAgentTool(
      WRAPPER,
      async (request) => {
        remoteSeen.push(request.task)
        return { text: 'Remote.', toolCalls: 0 }
      },
      undefined,
      { cwd: '/project/root', remote: true }
    )
    const remoteParameters = remote.parameters as { properties: Record<string, unknown> }
    assert.equal('image_paths' in remoteParameters.properties, false)
    assert.equal('workflow' in remoteParameters.properties, false)
    await executeTool(remote, 'remote', {
      task: 'Run on the remote project.',
      image_paths: [image],
      include_attached_images: true
    })
    assert.deepEqual(remoteSeen, ['Run on the remote project.'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the tool rejects a missing, blank or oversized task without running the agent', async () => {
  let runs = 0
  const tool = buildAgentTool(WRAPPER, async () => {
    runs += 1
    return { text: 'x', toolCalls: 0 }
  })
  for (const params of [undefined, {}, { task: '   ' }, { task: 7 }, { task: 'x'.repeat(20001) }]) {
    const result = await executeTool(tool, 'call', params as never)
    assert.equal(result.isError, true)
  }
  assert.equal(runs, 0)
})

test('the tool forwards runner progress to onUpdate as text updates', async () => {
  const updates: string[] = []
  const tool = buildAgentTool(WRAPPER, async ({ onProgress }) => {
    onProgress?.('wrapper_search fastqc')
    onProgress?.('wrapper_run nf-core/modules/fastqc')
    return { text: 'done', toolCalls: 2 }
  })
  await executeTool(tool, 'call', { task: 'go' }, (partial) => {
    const first = partial.content[0]
    updates.push(first?.type === 'text' ? first.text : '')
  })
  assert.deepEqual(updates, ['wrapper_search fastqc', 'wrapper_run nf-core/modules/fastqc'])
})

test('the delegation tool forwards structured runner steps to onUpdate details', async () => {
  const updates: Array<{ text: string; details: unknown }> = []
  const tool = buildAgentTool(WRAPPER, async ({ onToolStep }) => {
    onToolStep?.({
      id: 'step-1',
      toolName: 'wrapper_search',
      status: 'running',
      args: { query: 'fastqc' },
      createdAt: '2026-09-20T00:00:00.000Z'
    })
    onToolStep?.({
      id: 'step-1',
      toolName: 'wrapper_search',
      status: 'done',
      output: 'found fastqc',
      completedAt: '2026-09-20T00:00:01.000Z'
    })
    return { text: 'done', toolCalls: 1 }
  })

  await executeTool(tool, 'call', { task: 'go' }, (partial) => {
    const first = partial.content[0]
    updates.push({
      text: first?.type === 'text' ? first.text : '',
      details: partial.details
    })
  })

  assert.deepEqual(
    updates.map((update) => update.text),
    ['wrapper_search fastqc', 'wrapper_search 完成']
  )
  assert.deepEqual(updates[0].details, {
    kind: 'agent_step',
    agent: 'Wrapper',
    agentRunId: 'run_1',
    step: {
      id: 'step-1',
      toolName: 'wrapper_search',
      status: 'running',
      args: { query: 'fastqc' },
      createdAt: '2026-09-20T00:00:00.000Z'
    }
  })
})

test('the tool turns failures, cancellation, timeouts and empty reports into errors naming the agent', async () => {
  const run = async (runner: AgentRunner): Promise<{ isError?: boolean; text: string }> => {
    const result = await executeTool(buildAgentTool(WRAPPER, runner), 'call', { task: 'go' })
    return { isError: result.isError, text: JSON.stringify(result.content) }
  }
  const failed = await run(async () => {
    throw new Error('model unavailable')
  })
  assert.equal(failed.isError, true)
  assert.match(failed.text, /Wrapper/)
  assert.match(failed.text, /model unavailable/)

  const cancelled = await run(async () => {
    throw new AgentCancelledError('Wrapper')
  })
  assert.equal(cancelled.isError, true)
  assert.match(cancelled.text, /cancelled/i)

  const timedOut = await run(async () => {
    throw new AgentTimeoutError('Wrapper', 5000)
  })
  assert.equal(timedOut.isError, true)
  assert.match(timedOut.text, /timed out/i)

  const empty = await run(async () => ({ text: '  ', toolCalls: 1 }))
  assert.equal(empty.isError, true)
  assert.match(empty.text, /no report/i)
})

// ── runner ────────────────────────────────────────────────────────────────

type Listener = (event: PhiAgentEvent) => void

function fakeSession(
  options: {
    onPrompt?: (emit: Listener, text: string) => Promise<void> | void
    message?: unknown
  } = {}
): AgentSessionLike & { prompts: string[]; aborted: number; disposed: number } {
  const listeners = new Set<Listener>()
  const emit: Listener = (event) => listeners.forEach((listener) => listener(event))
  const state = {
    prompts: [] as string[],
    promptOptions: [] as Array<
      { images?: Array<{ type: 'image'; data: string; mimeType: string }> } | undefined
    >,
    aborted: 0,
    disposed: 0
  }
  return Object.assign(state, {
    subscribe(listener: Listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async prompt(
      text: string,
      promptOptions?: { images?: Array<{ type: 'image'; data: string; mimeType: string }> }
    ) {
      state.prompts.push(text)
      state.promptOptions.push(promptOptions)
      await options.onPrompt?.(emit, text)
    },
    async abort() {
      state.aborted += 1
    },
    async dispose() {
      state.disposed += 1
    },
    getLastAssistantMessage() {
      return (options.message ?? {
        stopReason: 'stop',
        content: [{ type: 'text', text: 'Report body' }]
      }) as never
    }
  })
}

test('the specialist runner sends reference images with the delegated prompt', async () => {
  const session = fakeSession()
  let createdWith: { runId?: string; signal?: AbortSignal } | undefined
  const runner = createAgentRunner({
    agent: 'Visualization',
    createSession: async (request) => {
      createdWith = request
      return session
    }
  })
  const images = [{ type: 'image' as const, data: 'aGVsbG8=', mimeType: 'image/png' }]
  await runner({ task: 'Use the reference image.', images })
  assert.ok(createdWith?.signal instanceof AbortSignal)
  assert.equal(createdWith.signal.aborted, false)
  assert.equal(createdWith.runId, undefined)
  assert.deepEqual((session as typeof session & { promptOptions: unknown[] }).promptOptions, [
    { images }
  ])
})

test('extractAssistantText joins text parts and ignores thinking and tool calls', () => {
  assert.equal(
    extractAssistantText({
      content: [
        { type: 'thinking', thinking: 'hmm' },
        { type: 'text', text: 'First. ' },
        { type: 'toolCall', name: 'bash' },
        { type: 'text', text: 'Second.' }
      ]
    }),
    'First. Second.'
  )
  assert.equal(extractAssistantText(undefined), '')
  assert.equal(extractAssistantText({ content: 'plain string' }), 'plain string')
  assert.equal(extractAssistantText({ content: [] }), '')
})

test('describeToolStart summarises the tool call for progress lines', () => {
  assert.equal(
    describeToolStart('wrapper_run', { id: 'nf-core/modules/fastqc' }),
    'wrapper_run nf-core/modules/fastqc'
  )
  assert.equal(describeToolStart('wrapper_search', { query: 'bam' }), 'wrapper_search bam')
  assert.equal(
    describeToolStart('bash', { command: 'nextflow run wrapper/main.nf' }),
    'bash nextflow run wrapper/main.nf'
  )
  assert.equal(describeToolStart('read', { path: '/a/b.nf' }), 'read /a/b.nf')
  assert.equal(describeToolStart('wrapper_status', { run_id: 'wrun_1' }), 'wrapper_status wrun_1')
  assert.equal(describeToolStart('wrapper_search', {}), 'wrapper_search')
  assert.ok(describeToolStart('bash', { command: 'x'.repeat(500) }).length <= 120)
})

test('the runner prompts a fresh session with the task and returns the last assistant text', async () => {
  const session = fakeSession()
  const result = await createAgentRunner({ agent: 'Wrapper', createSession: async () => session })({
    task: 'wrap seqkit stats'
  })
  assert.deepEqual(session.prompts, ['wrap seqkit stats'])
  assert.equal(result.text, 'Report body')
  assert.equal(session.disposed, 1)
})

test('the runner passes its agent run id into the specialist session for approval routing', async () => {
  const session = fakeSession()
  let createdFor: string | undefined
  await createAgentRunner({
    agent: 'Wrapper',
    createSession: async ({ runId }) => {
      createdFor = runId
      return session
    }
  })({ task: 'inspect remote file', runId: 'wrapper-run-1' })
  assert.equal(createdFor, 'wrapper-run-1')
})

test('the runner counts tool starts and reports them as progress', async () => {
  const session = fakeSession({
    onPrompt: (emit) => {
      emit({ type: 'message_update' })
      emit({ type: 'tool_execution_start', toolName: 'wrapper_search', args: { query: 'fastqc' } })
      emit({ type: 'tool_execution_end', toolName: 'wrapper_search' })
      emit({
        type: 'tool_execution_start',
        toolName: 'wrapper_run',
        args: { id: 'nf-core/modules/fastqc' }
      })
    }
  })
  const lines: string[] = []
  const result = await createAgentRunner({ agent: 'Wrapper', createSession: async () => session })({
    task: 'go',
    onProgress: (line) => lines.push(line)
  })
  assert.equal(result.toolCalls, 2)
  assert.deepEqual(lines, ['wrapper_search fastqc', 'wrapper_run nf-core/modules/fastqc'])
})

test('the runner emits structured tool step updates when requested', async () => {
  const session = fakeSession({
    onPrompt: (emit) => {
      emit({
        type: 'tool_execution_start',
        toolCallId: 'inner-1',
        toolName: 'wrapper_search',
        args: { query: 'fastqc' },
        createdAt: '2026-09-20T00:00:00.000Z'
      })
      emit({
        type: 'tool_execution_update',
        toolCallId: 'inner-1',
        toolName: 'wrapper_search',
        partialResult: { output: 'searching' }
      })
      emit({
        type: 'tool_execution_end',
        toolCallId: 'inner-1',
        toolName: 'wrapper_search',
        result: { output: 'found fastqc' },
        isError: false,
        createdAt: '2026-09-20T00:00:02.000Z'
      })
    }
  })
  const progress: string[] = []
  const steps: unknown[] = []

  const result = await createAgentRunner({ agent: 'Wrapper', createSession: async () => session })({
    task: 'go',
    onProgress: (line) => progress.push(line),
    onToolStep: (step) => steps.push(step)
  })

  assert.equal(result.toolCalls, 1)
  assert.deepEqual(progress, [])
  assert.deepEqual(steps, [
    {
      id: 'inner-1',
      toolName: 'wrapper_search',
      status: 'running',
      args: { query: 'fastqc' },
      createdAt: '2026-09-20T00:00:00.000Z'
    },
    {
      id: 'inner-1',
      toolName: 'wrapper_search',
      status: 'running',
      output: 'searching',
      createdAt: '2026-09-20T00:00:00.000Z'
    },
    {
      id: 'inner-1',
      toolName: 'wrapper_search',
      status: 'done',
      output: 'found fastqc',
      createdAt: '2026-09-20T00:00:00.000Z',
      completedAt: '2026-09-20T00:00:02.000Z'
    }
  ])
})

test('the runner surfaces a model error from the final assistant message and still disposes', async () => {
  const session = fakeSession({
    message: { stopReason: 'error', errorMessage: 'rate limited', content: [] }
  })
  await assert.rejects(
    createAgentRunner({ agent: 'Wrapper', createSession: async () => session })({ task: 'go' }),
    /rate limited/
  )
  assert.equal(session.disposed, 1)
})

test('the runner aborts the session and throws a cancellation error when the signal fires', async () => {
  const controller = new AbortController()
  const session = fakeSession({
    onPrompt: async () => {
      controller.abort()
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
  })
  await assert.rejects(
    createAgentRunner({ agent: 'Wrapper', createSession: async () => session })({
      task: 'go',
      signal: controller.signal
    }),
    AgentCancelledError
  )
  assert.equal(session.aborted, 1)
  assert.equal(session.disposed, 1)
})

test('the runner does not start a session when the signal is already aborted', async () => {
  const controller = new AbortController()
  controller.abort()
  let created = 0
  await assert.rejects(
    createAgentRunner({
      agent: 'Wrapper',
      createSession: async () => {
        created += 1
        return fakeSession()
      }
    })({ task: 'go', signal: controller.signal }),
    AgentCancelledError
  )
  assert.equal(created, 0)
})

test('the runner aborts and throws a timeout error when the run exceeds timeoutMs', async () => {
  const session = fakeSession({ onPrompt: () => new Promise((resolve) => setTimeout(resolve, 60)) })
  await assert.rejects(
    createAgentRunner({ agent: 'Wrapper', createSession: async () => session, timeoutMs: 10 })({
      task: 'go'
    }),
    AgentTimeoutError
  )
  assert.equal(session.aborted, 1)
  assert.equal(session.disposed, 1)
})

test('the runner closes open tool steps before rejecting on abort without inflating usage toolErrors', async () => {
  const controller = new AbortController()
  const times = ['2026-09-20T10:00:00.000Z', '2026-09-20T10:00:05.000Z']
  let tick = 0
  let lateEmit: Listener | undefined
  const session = fakeSession({
    onPrompt: async (emit) => {
      lateEmit = emit
      emit({
        type: 'tool_execution_start',
        toolCallId: 'call-1',
        toolName: 'bash',
        args: { command: 'sleep 10' }
      })
      controller.abort()
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
  })

  const steps: AgentRunToolStep[] = []
  let usageRecord: AgentRunUsageRecord | undefined
  let stepsAtRejection: AgentRunToolStep[] = []

  await createAgentRunner({
    agent: 'Wrapper',
    now: () => times[Math.min(tick++, times.length - 1)],
    onUsage: (record) => {
      usageRecord = record
    },
    createSession: async () => session
  })({
    task: 'go',
    signal: controller.signal,
    onToolStep: (step) => steps.push(step)
  }).then(
    () => {
      assert.fail('expected abort rejection')
    },
    (error) => {
      assert.ok(error instanceof AgentCancelledError)
      stepsAtRejection = [...steps]
    }
  )

  // Late SDK events after unsubscribe must not emit after synthetic closure.
  lateEmit?.({
    type: 'tool_execution_end',
    toolCallId: 'call-1',
    toolName: 'bash',
    result: 'late',
    isError: false
  })

  assert.deepEqual(stepsAtRejection, [
    {
      id: 'call-1',
      toolName: 'bash',
      status: 'running',
      args: { command: 'sleep 10' },
      createdAt: '2026-09-20T10:00:00.000Z'
    },
    {
      id: 'call-1',
      toolName: 'bash',
      status: 'error',
      error: 'Cancelled',
      createdAt: '2026-09-20T10:00:00.000Z',
      completedAt: '2026-09-20T10:00:05.000Z'
    }
  ])
  assert.deepEqual(steps, stepsAtRejection)
  assert.ok(usageRecord)
  assert.equal(usageRecord.status, 'cancelled')
  assert.equal(usageRecord.toolErrors, 0)
  assert.equal(usageRecord.tools[0]?.unfinished, true)
})

test('the runner closes open steps on timeout, failure, and missing end event, and tolerates throwing onToolStep', async () => {
  // 1. Timeout -> status: 'error', error: 'Timed out'
  const timeoutSteps: AgentRunToolStep[] = []
  const timeoutSession = fakeSession({
    onPrompt: async (emit) => {
      emit({
        type: 'tool_execution_start',
        toolCallId: 't-timeout',
        toolName: 'bash',
        args: { command: 'slow' },
        createdAt: '2026-09-20T10:00:00.000Z'
      })
      await new Promise((resolve) => setTimeout(resolve, 60))
    }
  })
  await assert.rejects(
    createAgentRunner({
      agent: 'Wrapper',
      timeoutMs: 10,
      now: () => '2026-09-20T10:00:10.000Z',
      createSession: async () => timeoutSession
    })({ task: 'go', onToolStep: (step) => timeoutSteps.push(step) }),
    AgentTimeoutError
  )
  assert.deepEqual(timeoutSteps.at(-1), {
    id: 't-timeout',
    toolName: 'bash',
    status: 'error',
    error: 'Timed out',
    createdAt: '2026-09-20T10:00:00.000Z',
    completedAt: '2026-09-20T10:00:10.000Z'
  })

  // 2. Prompt failure -> status: 'error', error: 'Interrupted', throwing callback does not mask error or skip dispose
  let calls = 0
  const failingSession = fakeSession({
    onPrompt: async (emit) => {
      emit({
        type: 'tool_execution_start',
        toolCallId: 't-fail',
        toolName: 'read',
        args: { path: 'a' }
      })
      throw new Error('upstream crash')
    }
  })
  const failureSteps: AgentRunToolStep[] = []
  await assert.rejects(
    createAgentRunner({
      agent: 'Wrapper',
      now: () => '2026-09-20T10:00:20.000Z',
      createSession: async () => failingSession
    })({
      task: 'go',
      onToolStep: (step) => {
        failureSteps.push(step)
        calls += 1
        if (calls === 2) throw new Error('callback exploded')
      }
    }),
    /upstream crash/
  )
  assert.equal(failingSession.disposed, 1)
  assert.equal(failureSteps.at(-1)?.status, 'error')
  assert.equal(failureSteps.at(-1)?.error, 'Interrupted')

  // 3. Completed without tool_execution_end -> status: 'done', no error
  const doneSteps: AgentRunToolStep[] = []
  const missingEndSession = fakeSession({
    onPrompt: (emit) => {
      emit({
        type: 'tool_execution_start',
        toolCallId: 't-missing-end',
        toolName: 'read',
        args: { path: 'b' },
        createdAt: '2026-09-20T10:00:00.000Z'
      })
    }
  })
  await createAgentRunner({
    agent: 'Wrapper',
    now: () => '2026-09-20T10:00:03.000Z',
    createSession: async () => missingEndSession
  })({ task: 'go', onToolStep: (step) => doneSteps.push(step) })
  assert.deepEqual(doneSteps.at(-1), {
    id: 't-missing-end',
    toolName: 'read',
    status: 'done',
    createdAt: '2026-09-20T10:00:00.000Z',
    completedAt: '2026-09-20T10:00:03.000Z'
  })
})

test('the runner aligns fallback step IDs across start, update, and end without off-by-one drift', async () => {
  const times = ['2026-09-20T10:00:00.000Z', '2026-09-20T10:00:02.000Z', '2026-09-20T10:00:09.000Z']
  let tick = 0
  const steps: AgentRunToolStep[] = []
  const session = fakeSession({
    onPrompt: (emit) => {
      emit({ type: 'tool_execution_start', toolName: 'bash', args: { command: 'echo hi' } })
      emit({ type: 'tool_execution_update', toolName: 'bash', partialResult: 'h' })
      emit({ type: 'tool_execution_end', toolName: 'bash', result: 'hi', isError: false })
    }
  })

  await createAgentRunner({
    agent: 'Wrapper',
    now: () => times[Math.min(tick++, times.length - 1)],
    createSession: async () => session
  })({ task: 'go', onToolStep: (step) => steps.push(step) })

  assert.equal(
    steps.length,
    3,
    'step closed cleanly on tool_execution_end with no extra synthetic close'
  )
  assert.deepEqual(
    steps.map((step) => step.id),
    ['bash-1', 'bash-1', 'bash-1']
  )
  assert.equal(steps[1].createdAt, '2026-09-20T10:00:00.000Z')
  assert.equal(steps[2].createdAt, '2026-09-20T10:00:00.000Z')
  assert.equal(steps[2].completedAt, '2026-09-20T10:00:02.000Z')
})
