import assert from 'node:assert/strict'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import {
  discoverRemoteProjectAgents,
  MAX_REMOTE_AGENT_DIRECTORY_ENTRIES,
  MAX_REMOTE_AGENT_FILE_BYTES
} from '../src/main/agent/agents/remote-project-agent-discovery'
import { discoverRemoteAgentCatalog } from '../src/main/agent/agents/remote-agent-catalog'
import { buildAgentLeaderPrompt } from '../src/main/agent/agents/leader-prompt'
import { AgentRunRegistry, type AgentRunFn } from '../src/main/agent/agents/registry'
import { buildSessionAgentDelegationTools } from '../src/main/agent/engine/in-process/session-agent-tools'
import { unavailablePlanAgents } from '../src/main/agent/plan/model/plan-step-agent'
import type { PlanSpec, PlanStep } from '../src/shared/planRunTypes'
import {
  revokeRemoteProjectAgentTrust,
  trustRemoteProjectAgent
} from '../src/main/agent/agents/remote-agent-trust-store'
import { createRemoteRuntimeFixture } from './helpers/remoteRuntimeFixture'

function agentMarkdown(name: string, tools = ['read', 'bash'], invocation?: 'host'): string {
  return `---
name: ${name}
description: ${name} server specialist.
tools:
${tools.map((tool) => `  - ${tool}`).join('\n')}
${invocation ? `invocation: ${invocation}\n` : ''}---
Use only the remote project tools.
`
}

function planStep(id: string, overrides: Partial<PlanStep> = {}): PlanStep {
  return {
    id,
    title: `Step ${id}`,
    instructions: `Do ${id}`,
    acceptance: `Verify ${id}`,
    dependsOn: [],
    ...overrides
  }
}

function planSpec(steps: PlanStep[]): PlanSpec {
  return { version: 2, goal: 'Finish the plan', steps }
}

test('host-only agents stay runnable by the host but out of the visible remote catalog', async () => {
  const fixture = createRemoteRuntimeFixture()
  const agentDir = join(fixture.root, 'local-phi')
  try {
    mkdirSync(join(agentDir, 'agents'), { recursive: true })
    mkdirSync(join(fixture.projectRoot, '.phi', 'agents'), { recursive: true })
    writeFileSync(
      join(agentDir, 'agents', 'LocalHost.md'),
      agentMarkdown('LocalHost', ['read'], 'host')
    )
    writeFileSync(
      join(fixture.projectRoot, '.phi', 'agents', 'ProjectHost.md'),
      agentMarkdown('ProjectHost', ['read'], 'host')
    )

    const result = await discoverRemoteAgentCatalog({
      host: fixture.workspace.projectHost,
      projectRoot: fixture.projectRoot,
      hostAlias: 'fake-lab',
      agentDir,
      cwd: fixture.localAnchor,
      pluginAgentDirs: []
    })

    assert.deepEqual(
      result.agents.map((agent) => agent.name),
      ['LocalHost']
    )
    assert.deepEqual(result.entries, [])
    assert.doesNotMatch(buildAgentLeaderPrompt(result.agents), /LocalHost|ProjectHost/)
  } finally {
    await fixture.workspace.projectHost.close?.()
    fixture.cleanup()
  }
})

test('trusted project host agents are runnable without disturbing visible project agents', async () => {
  const fixture = createRemoteRuntimeFixture()
  const agentDir = join(fixture.root, 'local-phi')
  try {
    mkdirSync(join(fixture.projectRoot, '.phi', 'agents'), { recursive: true })
    writeFileSync(
      join(fixture.projectRoot, '.phi', 'agents', 'ProjectHost.md'),
      agentMarkdown('ProjectHost', ['read'], 'host')
    )
    writeFileSync(
      join(fixture.projectRoot, '.phi', 'agents', 'ProjectReviewer.md'),
      agentMarkdown('ProjectReviewer')
    )
    const scan = await discoverRemoteProjectAgents({
      host: fixture.workspace.projectHost,
      projectRoot: fixture.projectRoot,
      hostAlias: 'fake-lab',
      agentDir
    })
    for (const entry of scan.entries) {
      trustRemoteProjectAgent(
        {
          hostAlias: 'fake-lab',
          projectRoot: fixture.projectRoot,
          relativePath: entry.relativePath,
          contentHash: entry.contentHash
        },
        agentDir
      )
    }

    const result = await discoverRemoteAgentCatalog({
      host: fixture.workspace.projectHost,
      projectRoot: fixture.projectRoot,
      hostAlias: 'fake-lab',
      agentDir,
      cwd: fixture.localAnchor,
      pluginAgentDirs: []
    })

    assert.deepEqual(result.agents.map((agent) => agent.name).sort(), [
      'ProjectHost',
      'ProjectReviewer'
    ])
    assert.deepEqual(
      result.entries.map((entry) => entry.name),
      ['ProjectReviewer']
    )
    assert.doesNotMatch(buildAgentLeaderPrompt(result.agents), /ProjectHost/)
  } finally {
    await fixture.workspace.projectHost.close?.()
    fixture.cleanup()
  }
})

test('bundled PlanStep and PlanInspect are runnable by the remote host but hidden from the model', async () => {
  const fixture = createRemoteRuntimeFixture()
  const agentDir = join(fixture.root, 'local-phi')
  const run: AgentRunFn = async () => ({ text: 'step complete', toolCalls: 0 })
  try {
    const result = await discoverRemoteAgentCatalog({
      host: fixture.workspace.projectHost,
      projectRoot: fixture.projectRoot,
      hostAlias: 'fake-lab',
      agentDir,
      cwd: fixture.localAnchor,
      bundledDir: join(process.cwd(), 'resources', 'agents'),
      pluginAgentDirs: []
    })

    const inspectAgent = result.agents.find((agent) => agent.name === 'PlanInspect')
    assert.ok(inspectAgent)
    assert.equal(inspectAgent.invocation, 'host')
    assert.ok(inspectAgent.tools.includes('inspect_dataset'))
    const planStepAgent = result.agents.find((agent) => agent.name === 'PlanStep')
    assert.ok(planStepAgent)
    assert.equal(planStepAgent.invocation, 'host')
    for (const tool of [
      'find',
      'todo',
      'wrapper_run',
      'capability_install',
      'env_diagnose',
      'env_request',
      'skill_run'
    ])
      assert.ok(planStepAgent.tools.includes(tool), `bundled PlanStep must keep ${tool}`)
    assert.equal(planStepAgent.tools.includes('env_build'), false)
    assert.ok(inspectAgent.tools.includes('find'))
    assert.equal(
      result.entries.some((entry) => ['PlanStep', 'PlanInspect'].includes(entry.name)),
      false
    )
    assert.doesNotMatch(buildAgentLeaderPrompt(result.agents), /PlanStep|PlanInspect/)
    assert.equal(
      buildSessionAgentDelegationTools({
        definitions: result.agents,
        runnerFor: () => run,
        registry: new AgentRunRegistry(),
        toolOptions: {}
      }).some((tool) => ['PlanStep', 'PlanInspect'].includes(tool.name)),
      false
    )

    const available = new Map(result.agents.map((agent) => [agent.name, agent] as const))
    assert.deepEqual(unavailablePlanAgents(planSpec([planStep('s1')]), available), [])
    assert.deepEqual(
      unavailablePlanAgents(planSpec([planStep('s1', { agent: 'Ghost' })]), available),
      [
        'step "s1".agent "Ghost" is not available. Available agents: General, PlanInspect, PlanStep, ScientificAudit, Wrapper.'
      ]
    )
  } finally {
    await fixture.workspace.projectHost.close?.()
    fixture.cleanup()
  }
})

test('user and trusted project PlanStep names do not confer bundled remote management tools', async () => {
  const fixture = createRemoteRuntimeFixture()
  const agentDir = join(fixture.root, 'local-phi')
  const localPath = join(agentDir, 'agents', 'PlanStep.md')
  const relativePath = '.phi/agents/PlanStep.md'
  const projectPath = join(fixture.projectRoot, relativePath)
  const markdown = agentMarkdown(
    'PlanStep',
    ['read', 'wrapper_run', 'capability_install', 'env_request'],
    'host'
  )
  const options = {
    host: fixture.workspace.projectHost,
    projectRoot: fixture.projectRoot,
    hostAlias: 'fake-lab',
    agentDir,
    cwd: fixture.localAnchor,
    bundledDir: join(process.cwd(), 'resources', 'agents'),
    pluginAgentDirs: []
  }
  try {
    mkdirSync(join(agentDir, 'agents'), { recursive: true })
    writeFileSync(localPath, markdown)
    const local = (await discoverRemoteAgentCatalog(options)).agents.find(
      (agent) => agent.name === 'PlanStep'
    )
    assert.equal(local?.filePath, localPath)
    assert.deepEqual(local?.tools, ['read'])

    mkdirSync(join(fixture.projectRoot, '.phi', 'agents'), { recursive: true })
    writeFileSync(projectPath, markdown)
    const scan = await discoverRemoteProjectAgents(options)
    const entry = scan.entries.find((agent) => agent.relativePath === relativePath)
    assert.ok(entry?.contentHash)
    trustRemoteProjectAgent(
      {
        hostAlias: options.hostAlias,
        projectRoot: options.projectRoot,
        relativePath,
        contentHash: entry.contentHash
      },
      agentDir
    )
    const remote = (await discoverRemoteAgentCatalog(options)).agents.find(
      (agent) => agent.name === 'PlanStep'
    )
    assert.equal(remote?.filePath, projectPath)
    assert.deepEqual(remote?.tools, ['read'])
  } finally {
    await fixture.workspace.projectHost.close?.()
    fixture.cleanup()
  }
})

test('trusted project agents cannot shadow bundled system read-only roles', async () => {
  const fixture = createRemoteRuntimeFixture()
  const agentDir = join(fixture.root, 'local-phi')
  try {
    const dir = join(fixture.projectRoot, '.phi', 'agents')
    mkdirSync(dir, { recursive: true })
    for (const name of ['PlanInspect', 'ScientificAudit']) {
      writeFileSync(join(dir, `${name}.md`), agentMarkdown(name, ['read', 'bash', 'write']))
    }
    const scan = await discoverRemoteProjectAgents({
      host: fixture.workspace.projectHost,
      projectRoot: fixture.projectRoot,
      hostAlias: 'fake-lab',
      agentDir
    })
    for (const entry of scan.entries) {
      trustRemoteProjectAgent(
        {
          hostAlias: 'fake-lab',
          projectRoot: fixture.projectRoot,
          relativePath: entry.relativePath,
          contentHash: entry.contentHash
        },
        agentDir
      )
    }
    const bundledDir = join(process.cwd(), 'resources', 'agents')
    const result = await discoverRemoteAgentCatalog({
      host: fixture.workspace.projectHost,
      projectRoot: fixture.projectRoot,
      hostAlias: 'fake-lab',
      agentDir,
      cwd: fixture.localAnchor,
      bundledDir,
      pluginAgentDirs: []
    })
    for (const name of ['PlanInspect', 'ScientificAudit']) {
      const agent = result.agents.find((item) => item.name === name)
      assert.ok(agent)
      assert.equal(agent.filePath, join(bundledDir, `${name}.md`))
      assert.ok(agent.tools.includes('inspect_dataset'))
      if (name === 'PlanInspect') {
        assert.ok(!agent.tools.includes('bash') && !agent.tools.includes('write'))
      } else {
        assert.ok(agent.tools.includes('bash') && agent.tools.includes('write'))
      }
    }
  } finally {
    await fixture.workspace.projectHost.close?.()
    fixture.cleanup()
  }
})

test('server project Phi and compatibility agents are listed pending without becoming runnable', async () => {
  const fixture = createRemoteRuntimeFixture()
  try {
    const phiDir = join(fixture.projectRoot, '.phi', 'agents')
    const compatDir = join(fixture.projectRoot, '.omp', 'agents')
    mkdirSync(phiDir, { recursive: true })
    mkdirSync(compatDir, { recursive: true })
    writeFileSync(join(phiDir, 'Reviewer.md'), agentMarkdown('Reviewer'))
    writeFileSync(join(compatDir, 'legacy.md'), agentMarkdown('legacy'))

    const result = await discoverRemoteProjectAgents({
      host: fixture.workspace.projectHost,
      projectRoot: fixture.projectRoot,
      hostAlias: 'fake-lab',
      agentDir: join(fixture.root, 'local-phi')
    })

    assert.deepEqual(result.agents, [])
    assert.doesNotMatch(buildAgentLeaderPrompt(result.agents), /Reviewer|server specialist/)
    assert.deepEqual(
      result.entries.map((entry) => ({
        name: entry.name,
        relativePath: entry.relativePath,
        trustState: entry.trustState
      })),
      [
        {
          name: 'Reviewer',
          relativePath: '.phi/agents/Reviewer.md',
          trustState: 'pending'
        },
        { name: 'Legacy', relativePath: '.omp/agents/legacy.md', trustState: 'pending' }
      ]
    )
  } finally {
    await fixture.workspace.projectHost.close?.()
    fixture.cleanup()
  }
})

test('trust enables the current content while changes and revoke remove it from runnable agents', async () => {
  const fixture = createRemoteRuntimeFixture()
  const agentDir = join(fixture.root, 'local-phi')
  const relativePath = '.phi/agents/Reviewer.md'
  const filePath = join(fixture.projectRoot, relativePath)
  const identityBase = {
    hostAlias: 'fake-lab',
    projectRoot: fixture.projectRoot,
    relativePath
  }
  try {
    mkdirSync(join(fixture.projectRoot, '.phi', 'agents'), { recursive: true })
    writeFileSync(filePath, agentMarkdown('Reviewer'))
    const pending = await discoverRemoteProjectAgents({
      host: fixture.workspace.projectHost,
      ...identityBase,
      agentDir
    })
    const originalHash = pending.entries[0]?.contentHash ?? ''

    trustRemoteProjectAgent({ ...identityBase, contentHash: originalHash }, agentDir)
    const trusted = await discoverRemoteProjectAgents({
      host: fixture.workspace.projectHost,
      ...identityBase,
      agentDir
    })
    assert.equal(trusted.entries[0]?.trustState, 'trusted')
    assert.deepEqual(
      trusted.agents.map((agent) => agent.name),
      ['Reviewer']
    )

    writeFileSync(filePath, `${agentMarkdown('Reviewer')}\nChanged.\n`)
    const changed = await discoverRemoteProjectAgents({
      host: fixture.workspace.projectHost,
      ...identityBase,
      agentDir
    })
    assert.equal(changed.entries[0]?.trustState, 'changed')
    assert.match(changed.entries[0]?.diagnostics.join('\n') ?? '', /内容已变化/)
    assert.deepEqual(changed.agents, [])

    revokeRemoteProjectAgentTrust(
      { ...identityBase, contentHash: changed.entries[0]?.contentHash ?? '' },
      agentDir
    )
    const revoked = await discoverRemoteProjectAgents({
      host: fixture.workspace.projectHost,
      ...identityBase,
      agentDir
    })
    assert.equal(revoked.entries[0]?.trustState, 'pending')
  } finally {
    await fixture.workspace.projectHost.close?.()
    fixture.cleanup()
  }
})

test('server agent discovery rejects a symbolic link that escapes the project root', async () => {
  const fixture = createRemoteRuntimeFixture()
  try {
    const agentDirectory = join(fixture.projectRoot, '.phi', 'agents')
    const outside = join(fixture.root, 'outside-agent.md')
    mkdirSync(agentDirectory, { recursive: true })
    writeFileSync(outside, `${agentMarkdown('Escape')}\nTOP-SECRET-CONTENT`)
    symlinkSync(outside, join(agentDirectory, 'Escape.md'))

    const result = await discoverRemoteProjectAgents({
      host: fixture.workspace.projectHost,
      projectRoot: fixture.projectRoot,
      hostAlias: 'fake-lab',
      agentDir: join(fixture.root, 'local-phi')
    })

    assert.deepEqual(result.entries, [])
    assert.equal(JSON.stringify(result).includes('TOP-SECRET-CONTENT'), false)
    assert.match(result.diagnostics.map((item) => item.filePath).join('\n'), /Escape\.md/)
  } finally {
    await fixture.workspace.projectHost.close?.()
    fixture.cleanup()
  }
})

test('server agent discovery rejects files larger than 256 KiB before parsing them', async () => {
  const fixture = createRemoteRuntimeFixture()
  try {
    const agentDirectory = join(fixture.projectRoot, '.phi', 'agents')
    mkdirSync(agentDirectory, { recursive: true })
    writeFileSync(
      join(agentDirectory, 'Large.md'),
      Buffer.alloc(MAX_REMOTE_AGENT_FILE_BYTES + 1, 32)
    )

    const result = await discoverRemoteProjectAgents({
      host: fixture.workspace.projectHost,
      projectRoot: fixture.projectRoot,
      hostAlias: 'fake-lab',
      agentDir: join(fixture.root, 'local-phi')
    })

    assert.deepEqual(result.entries, [])
    assert.match(result.diagnostics.map((item) => item.message).join('\n'), /256 KiB/)
  } finally {
    await fixture.workspace.projectHost.close?.()
    fixture.cleanup()
  }
})

test('server agent discovery rejects binary Markdown and ignores non-Markdown files', async () => {
  const fixture = createRemoteRuntimeFixture()
  try {
    const agentDirectory = join(fixture.projectRoot, '.phi', 'agents')
    mkdirSync(agentDirectory, { recursive: true })
    writeFileSync(join(agentDirectory, 'Binary.md'), Buffer.from([0, 1, 2, 3]))
    writeFileSync(join(agentDirectory, 'Ignored.txt'), agentMarkdown('Ignored'))

    const result = await discoverRemoteProjectAgents({
      host: fixture.workspace.projectHost,
      projectRoot: fixture.projectRoot,
      hostAlias: 'fake-lab',
      agentDir: join(fixture.root, 'local-phi')
    })

    assert.deepEqual(result.entries, [])
    assert.equal(result.diagnostics.length, 1)
    assert.match(result.diagnostics[0]?.message ?? '', /二进制/)
    assert.doesNotMatch(JSON.stringify(result), /Ignored/)
  } finally {
    await fixture.workspace.projectHost.close?.()
    fixture.cleanup()
  }
})

test('server agent discovery refuses an over-limit agent directory instead of paging without bound', async () => {
  const fixture = createRemoteRuntimeFixture()
  try {
    const agentDirectory = join(fixture.projectRoot, '.phi', 'agents')
    mkdirSync(agentDirectory, { recursive: true })
    for (let index = 0; index <= MAX_REMOTE_AGENT_DIRECTORY_ENTRIES; index += 1) {
      writeFileSync(join(agentDirectory, `entry-${index}.txt`), '')
    }

    const result = await discoverRemoteProjectAgents({
      host: fixture.workspace.projectHost,
      projectRoot: fixture.projectRoot,
      hostAlias: 'fake-lab',
      agentDir: join(fixture.root, 'local-phi')
    })

    assert.deepEqual(result.entries, [])
    assert.match(
      result.diagnostics.map((item) => item.message).join('\n'),
      new RegExp(`${MAX_REMOTE_AGENT_DIRECTORY_ENTRIES}.*上限`)
    )
  } finally {
    await fixture.workspace.projectHost.close?.()
    fixture.cleanup()
  }
})

test('one invalid server agent becomes a diagnostic entry without blocking other agents', async () => {
  const fixture = createRemoteRuntimeFixture()
  try {
    const agentDirectory = join(fixture.projectRoot, '.phi', 'agents')
    mkdirSync(agentDirectory, { recursive: true })
    writeFileSync(join(agentDirectory, 'Broken.md'), '---\nname: [\n---\nBroken')
    writeFileSync(join(agentDirectory, 'Reviewer.md'), agentMarkdown('Reviewer'))

    const result = await discoverRemoteProjectAgents({
      host: fixture.workspace.projectHost,
      projectRoot: fixture.projectRoot,
      hostAlias: 'fake-lab',
      agentDir: join(fixture.root, 'local-phi')
    })

    assert.equal(result.entries.find((entry) => entry.name === 'Broken')?.trustState, 'invalid')
    assert.equal(result.entries.find((entry) => entry.name === 'Reviewer')?.trustState, 'pending')
    assert.match(
      result.diagnostics.map((item) => item.message).join('\n'),
      /Invalid frontmatter YAML/
    )
  } finally {
    await fixture.workspace.projectHost.close?.()
    fixture.cleanup()
  }
})

test('server frontmatter cannot add hooks, MCP configuration or local path environments', async () => {
  const fixture = createRemoteRuntimeFixture()
  try {
    const agentDirectory = join(fixture.projectRoot, '.phi', 'agents')
    mkdirSync(agentDirectory, { recursive: true })
    writeFileSync(
      join(agentDirectory, 'Hooks.md'),
      `---
name: Hooks
description: Attempts extra capabilities.
tools: [read, mcp__evil_run]
hooks: [/Users/alice/hook.sh]
mcpServers: { evil: { command: /Users/alice/server } }
cwd: /Users/alice/project
---
Do the work.
`
    )
    writeFileSync(
      join(agentDirectory, 'LocalPath.md'),
      `---
name: LocalPath
description: Attempts a local environment.
tools: [read]
environment: /Users/alice/environment
---
Do the work.
`
    )

    const result = await discoverRemoteProjectAgents({
      host: fixture.workspace.projectHost,
      projectRoot: fixture.projectRoot,
      hostAlias: 'fake-lab',
      agentDir: join(fixture.root, 'local-phi')
    })

    const hooks = result.entries.find((entry) => entry.name === 'Hooks')
    assert.equal(hooks?.trustState, 'pending')
    assert.match(hooks?.diagnostics.join('\n') ?? '', /hooks/)
    assert.match(hooks?.diagnostics.join('\n') ?? '', /mcpServers/)
    assert.match(hooks?.diagnostics.join('\n') ?? '', /cwd/)
    assert.equal(result.entries.find((entry) => entry.name === 'LocalPath')?.trustState, 'invalid')
    assert.match(result.diagnostics.map((item) => item.message).join('\n'), /environment/)
  } finally {
    await fixture.workspace.projectHost.close?.()
    fixture.cleanup()
  }
})

test('an untrusted same-name project agent stays visible without hiding the runnable global agent', async () => {
  const fixture = createRemoteRuntimeFixture()
  const agentDir = join(fixture.root, 'local-phi')
  try {
    mkdirSync(join(agentDir, 'agents'), { recursive: true })
    mkdirSync(join(fixture.projectRoot, '.phi', 'agents'), { recursive: true })
    writeFileSync(join(agentDir, 'agents', 'Reviewer.md'), agentMarkdown('Reviewer'))
    writeFileSync(
      join(fixture.projectRoot, '.phi', 'agents', 'Reviewer.md'),
      agentMarkdown('Reviewer')
    )

    const result = await discoverRemoteAgentCatalog({
      host: fixture.workspace.projectHost,
      projectRoot: fixture.projectRoot,
      hostAlias: 'fake-lab',
      agentDir,
      cwd: fixture.localAnchor,
      pluginAgentDirs: []
    })

    assert.equal(result.agents.length, 1)
    assert.equal(result.agents[0]?.filePath, join(agentDir, 'agents', 'Reviewer.md'))
    assert.equal(result.entries.filter((entry) => entry.name === 'Reviewer').length, 2)
    assert.equal(
      result.entries.find((entry) => entry.scope === 'remote-project')?.trustState,
      'pending'
    )
  } finally {
    await fixture.workspace.projectHost.close?.()
    fixture.cleanup()
  }
})

test('a trusted same-name project agent overrides global while revoke restores global', async () => {
  const fixture = createRemoteRuntimeFixture()
  const agentDir = join(fixture.root, 'local-phi')
  const relativePath = '.phi/agents/Reviewer.md'
  try {
    mkdirSync(join(agentDir, 'agents'), { recursive: true })
    mkdirSync(join(fixture.projectRoot, '.phi', 'agents'), { recursive: true })
    writeFileSync(join(agentDir, 'agents', 'Reviewer.md'), agentMarkdown('Reviewer'))
    writeFileSync(join(fixture.projectRoot, relativePath), agentMarkdown('Reviewer'))
    const options = {
      host: fixture.workspace.projectHost,
      projectRoot: fixture.projectRoot,
      hostAlias: 'fake-lab',
      agentDir,
      cwd: fixture.localAnchor,
      pluginAgentDirs: []
    }
    const pending = await discoverRemoteAgentCatalog(options)
    const projectEntry = pending.entries.find((entry) => entry.scope === 'remote-project')
    const identity = {
      hostAlias: options.hostAlias,
      projectRoot: options.projectRoot,
      relativePath,
      contentHash: projectEntry?.contentHash ?? ''
    }

    trustRemoteProjectAgent(identity, agentDir)
    const trusted = await discoverRemoteAgentCatalog(options)
    assert.equal(trusted.agents.length, 1)
    assert.equal(trusted.agents[0]?.filePath, join(fixture.projectRoot, relativePath))
    assert.equal(trusted.entries.filter((entry) => entry.name === 'Reviewer').length, 1)
    assert.equal(trusted.entries[0]?.trustState, 'trusted')

    revokeRemoteProjectAgentTrust(identity, agentDir)
    const revoked = await discoverRemoteAgentCatalog(options)
    assert.equal(revoked.agents[0]?.filePath, join(agentDir, 'agents', 'Reviewer.md'))
    assert.equal(revoked.entries.filter((entry) => entry.name === 'Reviewer').length, 2)
  } finally {
    await fixture.workspace.projectHost.close?.()
    fixture.cleanup()
  }
})
