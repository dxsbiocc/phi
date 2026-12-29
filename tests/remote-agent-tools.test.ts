import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { discoverPhiAgents } from '../src/main/agent/agents/discovery'
import {
  remoteAgentSupportedToolNames,
  resolveRemoteAgentTools
} from '../src/main/agent/agents/remote-agent-tools'
import type { PhiAgentDefinition } from '../src/main/agent/agents/definition'
import { writeEnablementState } from '../src/main/agent/enablement'
import { NOTEBOOK_TOOL_NAMES } from '../src/main/agent/notebook/notebook-tools'
import { installPlugin } from '../src/main/agent/plugins/loader'
import { writeRuntimePluginFixture } from './helpers/runtimePluginFixture'

function agent(tools: string[]): PhiAgentDefinition {
  return {
    name: 'Researcher',
    description: 'Researches.',
    tools,
    skills: [],
    visibility: 'entry',
    warnings: [],
    systemPrompt: 'Research carefully.',
    source: 'phi',
    filePath: '/local/Researcher.md'
  }
}

function writeAgent(root: string, path: string, name: string): void {
  const filePath = join(root, path)
  mkdirSync(join(filePath, '..'), { recursive: true })
  writeFileSync(
    filePath,
    `---\nname: ${name}\ndescription: ${name} agent.\ntools: [read]\n---\nRun ${name}.\n`
  )
}

test('remote agent tools use the server-native inventory and diagnose rejected tools', () => {
  const result = resolveRemoteAgentTools(
    agent(['read', 'bash', 'office_read', 'lib_save', 'unknown_tool']),
    remoteAgentSupportedToolNames()
  )

  assert.equal(result.available, true)
  assert.deepEqual(result.agent.tools, ['read', 'bash'])
  assert.deepEqual(result.diagnostics, [
    '该 agent 在远程项目中缺少：office_read',
    '该 agent 在远程项目中缺少：lib_save',
    '该 agent 在远程项目中缺少：unknown_tool'
  ])
})

test('remote agent needs at least one of read or bash after intersection', () => {
  const browserOnly = resolveRemoteAgentTools(agent(['browser']), new Set(['browser']))
  assert.equal(browserOnly.available, false)
  assert.match(browserOnly.unavailableReason ?? '', /没有可用工具/)

  const readOnly = resolveRemoteAgentTools(agent(['read']), remoteAgentSupportedToolNames())
  assert.equal(readOnly.available, true)

  const empty = resolveRemoteAgentTools(agent(['office_read']), new Set())
  assert.equal(empty.available, false)
  assert.match(empty.unavailableReason ?? '', /没有可用工具/)
})

test('remote specialist inventory excludes parent management and agent-specific unavailable tools', () => {
  const available = remoteAgentSupportedToolNames()
  const researcher = resolveRemoteAgentTools(
    agent(['read', 'Wrapper', 'agent_status', 'wrapper_run', 'skill_run', 'env_request', 'env_build']),
    available
  )

  assert.deepEqual(researcher.agent.tools, ['read', 'env_request'])
  for (const name of ['Wrapper', 'agent_status', 'wrapper_run', 'skill_run', 'env_build']) {
    assert.ok(researcher.diagnostics.includes(`该 agent 在远程项目中缺少：${name}`))
  }

  const wrapper = resolveRemoteAgentTools(
    { ...agent(['read', 'wrapper_run', 'env_build']), name: 'Wrapper' },
    available
  )
  assert.deepEqual(wrapper.agent.tools, ['read', 'wrapper_run'])
  assert.ok(wrapper.diagnostics.includes('该 agent 在远程项目中缺少：env_build'))

  const untrustedPlanStep = resolveRemoteAgentTools(
    { ...agent(['read', 'env_build']), name: 'PlanStep', invocation: 'host' },
    available
  )
  assert.deepEqual(untrustedPlanStep.agent.tools, ['read'])

  const trustedPlanStep = resolveRemoteAgentTools(
    { ...agent(['read', 'env_build']), name: 'PlanStep', invocation: 'host' },
    available,
    { trustedBundledPlanStep: true }
  )
  assert.deepEqual(trustedPlanStep.agent.tools, ['read', 'env_build'])
})

test('remote-local discovery reads global, built-in General/Wrapper, and plugin agents in priority order', () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-remote-agent-discovery-'))
  try {
    const cwd = join(root, 'project')
    const agentDir = join(root, 'home', '.phi')
    writeAgent(root, 'project/.phi/agents/ProjectOnly.md', 'ProjectOnly')
    writeAgent(root, 'project/.claude/agents/CompatProject.md', 'CompatProject')
    writeAgent(root, 'home/.phi/agents/Global.md', 'Global')
    writeAgent(root, 'home/.claude/agents/CompatGlobal.md', 'CompatGlobal')
    writeAgent(root, 'bundled/Wrapper.md', 'Wrapper')
    writeAgent(root, 'bundled/General.md', 'General')
    writeAgent(root, 'plugin/PluginOnly.md', 'PluginOnly')
    writeAgent(root, 'plugin/Global.md', 'Global')

    const result = discoverPhiAgents({
      cwd,
      agentDir,
      bundledDir: join(root, 'bundled'),
      homeDir: join(root, 'home'),
      pluginAgentDirs: [join(root, 'plugin')],
      scope: 'remote-local'
    })

    assert.deepEqual(
      result.agents.map((item) => item.name),
      ['Global', 'Wrapper', 'General', 'PluginOnly']
    )
    const wrapper = result.agents.find((item) => item.name === 'Wrapper')
    assert.match(wrapper?.description ?? '', /Remote-project Wrapper/)
    assert.match(wrapper?.systemPrompt ?? '', /selected SSH host/)
    assert.deepEqual(result.diagnostics, [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the real bundled General agent is available to remote projects with the supported subset', () => {
  const result = discoverPhiAgents({
    cwd: '/nonexistent/cwd',
    agentDir: '/nonexistent/agentdir',
    bundledDir: join(process.cwd(), 'resources', 'agents'),
    homeDir: '/nonexistent/home',
    pluginAgentDirs: [],
    scope: 'remote-local'
  })
  const general = result.agents.find((item) => item.name === 'General')
  assert.ok(general)
  const resolved = resolveRemoteAgentTools(general, remoteAgentSupportedToolNames())
  assert.equal(resolved.available, true)
  assert.deepEqual(resolved.agent.tools, general.tools)
  assert.deepEqual(resolved.diagnostics, [])
})

test('only role-scoped inspection tools are admitted by the remote catalog', () => {
  const available = remoteAgentSupportedToolNames()
  assert.deepEqual(
    resolveRemoteAgentTools({ ...agent(['read', 'inspect_dataset']), name: 'PlanStep' }, available)
      .agent.tools,
    ['read', 'inspect_dataset']
  )
  assert.deepEqual(
    resolveRemoteAgentTools(
      {
        ...agent(['read', 'inspect_dataset', 'find', 'todo', 'write', 'env_request']),
        name: 'PlanInspect'
      },
      available
    ).agent.tools,
    ['read', 'inspect_dataset', 'find']
  )
  assert.deepEqual(
    resolveRemoteAgentTools(
      {
        ...agent(['read', 'inspect_dataset', 'find', 'todo', 'write', 'env_request']),
        name: 'ScientificAudit'
      },
      available
    ).agent.tools,
    ['read', 'inspect_dataset', 'find', 'write']
  )
  assert.deepEqual(
    resolveRemoteAgentTools(agent(['read', 'inspect_dataset']), available).agent.tools,
    ['read']
  )
})

test('remote agent static inventory comes from the RPC server/host roster and filters discovery', () => {
  const supported = remoteAgentSupportedToolNames()
  for (const name of [
    'read',
    'bash',
    'glob',
    'grep',
    'find',
    'todo',
    'write',
    'edit',
    'wrapper_run',
    'capability_search',
    'env_diagnose',
    'env_build',
    'skill_run',
    'env_request',
    'web_search'
  ]) {
    assert.equal(supported.has(name), true, name)
  }
  for (const name of [
    'office_read',
    'lib_save',
    'mcp__server_tool',
    'unknown_tool',
    'browser',
    'download_file',
    'present_files',
    ...NOTEBOOK_TOOL_NAMES
  ]) {
    assert.equal(supported.has(name), false, name)
  }

  const result = resolveRemoteAgentTools(
    agent(['read', 'browser', 'office_read', 'lib_save']),
    new Set([...supported, 'browser'])
  )
  assert.deepEqual(result.agent.tools, ['read'])
  assert.deepEqual(result.diagnostics, [
    '该 agent 在远程项目中缺少：browser',
    '该 agent 在远程项目中缺少：office_read',
    '该 agent 在远程项目中缺少：lib_save'
  ])
})

test('remote-local plugin discovery ignores enablement overrides from the local anchor', () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-remote-plugin-anchor-'))
  try {
    const cwd = join(root, 'anchor')
    const agentDir = join(root, 'agent')
    mkdirSync(cwd, { recursive: true })
    const installed = installPlugin(writeRuntimePluginFixture(root), {
      agentDir,
      runtimeRoot: join(root, 'runtime')
    })
    assert.equal(installed.ok, true, JSON.stringify(installed.errors))
    writeEnablementState(
      {
        version: 1,
        global: { 'plugin:visualization': true },
        projects: { [realpathSync(cwd)]: { 'plugin:visualization': false } }
      },
      { agentDir }
    )

    const local = discoverPhiAgents({ cwd, agentDir, scope: 'local' })
    const remote = discoverPhiAgents({ cwd, agentDir, scope: 'remote-local' })
    assert.equal(
      local.agents.some((item) => item.name === 'Visualization'),
      false
    )
    assert.equal(
      remote.agents.some((item) => item.name === 'Visualization'),
      true
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
