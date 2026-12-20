import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { resolveBunExecutable } from '../src/main/agent/engine/bun-executable'
import { HostServiceRegistry } from '../src/main/agent/engine/host-service-registry'
import { registerKernelDesktopServicesBroker } from '../src/main/agent/engine/kernel-host/desktop-services-broker'
import type { KernelProtocolClient } from '../src/main/agent/engine/kernel-client'
import type { RemoteSessionSyncSummary } from '../src/main/agent/packages/capability-install-receipt'
import { buildCapabilityTools } from '../src/main/agent/packages/capability-tools'
import { extractInstalledPluginIdsFromInstallResult } from '../src/main/agent/engine/in-process/session-discovery-helpers'
import { installPlugin } from '../src/main/agent/plugins/loader'

function writeClinicalPluginFixture(root: string): { agentDir: string; pluginDir: string } {
  const agentDir = join(root, 'desktop-agent')
  const sourceDir = join(root, 'clinical-src')
  mkdirSync(agentDir, { recursive: true })
  mkdirSync(join(sourceDir, 'skills', 'clinical-survival', 'scripts'), { recursive: true })
  mkdirSync(join(sourceDir, 'skills', 'clinical-trial-design', 'scripts'), { recursive: true })
  mkdirSync(join(sourceDir, 'agents'), { recursive: true })

  writeFileSync(
    join(sourceDir, 'phi-package.yaml'),
    [
      'schemaVersion: 1',
      'type: plugin',
      'id: clinical',
      'version: 2.0.0',
      'title: Clinical Biostatistics',
      'summary: Clinical survival and trial design workflows',
      'toolPrefix: clin',
      'components:',
      '  skills:',
      '    - skills/clinical-survival',
      '    - skills/clinical-trial-design',
      '  agents:',
      '    - agents/ClinicalBiostatistician.md'
    ].join('\n')
  )

  writeFileSync(
    join(sourceDir, 'skills', 'clinical-survival', 'SKILL.md'),
    [
      '---',
      'name: clinical-survival',
      'description: Penalized Cox regression and survival analysis.',
      'phi:',
      '  environment: phi:base-python@1',
      '  attachTo:',
      '    - main',
      '  scripts:',
      '    - name: cox_lasso',
      '      description: Fit penalized Cox LASSO model',
      '      run: ["python3", "./scripts/cox_lasso.py"]',
      '      approval: read',
      '      args:',
      '        type: object',
      '        additionalProperties: false',
      '        properties:',
      '          input:',
      '            type: string',
      '            description: Input table path',
      '---',
      '# Clinical Survival',
      'Run clin_cox_lasso on the remote dataset.'
    ].join('\n')
  )
  writeFileSync(
    join(sourceDir, 'skills', 'clinical-survival', 'scripts', 'cox_lasso.py'),
    'print("ok")\n'
  )

  writeFileSync(
    join(sourceDir, 'skills', 'clinical-trial-design', 'SKILL.md'),
    [
      '---',
      'name: clinical-trial-design',
      'description: Clinical trial sample size and power estimation.',
      'phi:',
      '  environment: phi:base-python@1',
      '  attachTo:',
      '    - ClinicalBiostatistician',
      '  scripts:',
      '    - name: power_calc',
      '      description: Compute trial statistical power',
      '      run: ["python3", "./scripts/power_calc.py"]',
      '      approval: read',
      '      args:',
      '        type: object',
      '        additionalProperties: false',
      '        properties:',
      '          alpha:',
      '            type: string',
      '            description: Type I error rate',
      '---',
      '# Trial Design',
      'Specialist-owned trial design workflow.'
    ].join('\n')
  )
  writeFileSync(
    join(sourceDir, 'skills', 'clinical-trial-design', 'scripts', 'power_calc.py'),
    'print("ok")\n'
  )

  writeFileSync(
    join(sourceDir, 'agents', 'ClinicalBiostatistician.md'),
    [
      '---',
      'name: ClinicalBiostatistician',
      'description: Clinical biostatistics specialist for trial design and survival modeling.',
      'skills:',
      '  - clinical-trial-design',
      'tools:',
      '  - read',
      '  - bash',
      '---',
      'You are the ClinicalBiostatistician specialist.'
    ].join('\n')
  )

  const installed = installPlugin(sourceDir, { agentDir })
  assert.equal(installed.ok, true, JSON.stringify(installed.errors))
  assert.ok(installed.plugin)
  return { agentDir, pluginDir: installed.plugin.dir }
}

function createMockKernelBrokerClient(): {
  client: KernelProtocolClient
  invokeCapability: (
    name: string,
    params: Record<string, unknown>,
    sessionId?: string
  ) => Promise<unknown>
} {
  const handlers = new Map<
    string,
    (
      params: Record<string, unknown>,
      context: { sessionId?: string; signal: AbortSignal }
    ) => Promise<unknown>
  >()
  const client = {
    registerHostCapability: (
      name: string,
      handler: (
        params: Record<string, unknown>,
        context: { sessionId?: string; signal: AbortSignal }
      ) => Promise<unknown>
    ) => {
      handlers.set(name, handler)
      return () => {
        handlers.delete(name)
      }
    }
  } as unknown as KernelProtocolClient

  return {
    client,
    invokeCapability: async (name, params, sessionId = 'kernel-session-1') => {
      const handler = handlers.get(name)
      assert.ok(handler, `expected host capability ${name} to be registered`)
      return await handler(params, { sessionId, signal: new AbortController().signal })
    }
  }
}

test('SSH capabilities.install strips desktop paths and returns Ack-verified plugin skills, tools, and specialists', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'phi-remote-plugin-receipt-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { agentDir, pluginDir } = writeClinicalPluginFixture(root)

  const services = new HostServiceRegistry()
  services.register('capabilities.install', async () => ({
    ok: true,
    installed: true,
    root: { type: 'plugin', id: 'clinical', version: '2.0.0' },
    packages: [
      { type: 'plugin', id: 'clinical', version: '2.0.0', dir: pluginDir },
      {
        type: 'plugin',
        id: 'unrelated-plugin',
        version: '1.0.0',
        dir: '/Users/local/.phi/packages/plugin/unrelated/1.0.0'
      }
    ],
    usage: [{ type: 'plugin', id: 'clinical', path: pluginDir }]
  }))

  let reconcileCalls = 0
  const { client, invokeCapability } = createMockKernelBrokerClient()
  registerKernelDesktopServicesBroker(client, {
    services,
    resolveSession: () => ({
      kernelSessionId: 'kernel-session-1',
      runtimeSessionId: 'desktop-session-1',
      cwd: '/srv/remote/project',
      agentDir,
      executionHost: 'ssh',
      remoteProject: { sessionId: 'phi-session-1', projectId: 'proj-ssh-1' }
    }),
    evaluateDecision: async () => ({ decision: 'allow', reason: 'test' }) as never,
    memory: {} as never,
    onCapabilitiesInstalled: async (): Promise<RemoteSessionSyncSummary> => {
      reconcileCalls += 1
      return {
        enabledSkillNames: ['clinical-survival', 'clinical-trial-design'],
        addedAgents: ['ClinicalBiostatistician']
      }
    }
  })

  const receipt = (await invokeCapability('capabilities.install', {
    runtimeSessionId: 'kernel-session-1',
    toolCallId: 'tc-1',
    requestId: 'req-1',
    candidateId: 'official:plugin:clinical',
    reason: 'Need penalized Cox regression'
  })) as Record<string, unknown>

  assert.equal(reconcileCalls, 1)
  assert.equal(receipt.ok, true)
  assert.equal(receipt.installed, true)
  assert.equal(receipt.executionLocality, 'remote_synced')

  const serialized = JSON.stringify(receipt)
  assert.equal(serialized.includes(agentDir), false, 'must never leak desktop agentDir')
  assert.equal(serialized.includes(pluginDir), false, 'must never leak desktop pluginDir')
  assert.equal(
    serialized.includes('unrelated-plugin'),
    false,
    'must not dump unrelated installed packages'
  )

  const usage = receipt.usage as Array<Record<string, unknown>>
  assert.equal(usage.length, 1)
  assert.equal(usage[0]?.uri, undefined, 'must not emit non-readable plugin:// URI')
  assert.equal(usage[0]?.path, undefined)
  assert.deepEqual(usage[0]?.skills, ['skill://clinical-survival'])
  assert.deepEqual(usage[0]?.specialists, ['ClinicalBiostatistician'])
  assert.deepEqual(usage[0]?.mainTools, ['clin_cox_lasso'])
  assert.deepEqual(usage[0]?.specialistTools, {
    ClinicalBiostatistician: ['clin_power_calc']
  })
})

test('SSH already_ready triggers idempotent remote reconciliation and marks reconciled=true', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'phi-remote-already-ready-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { agentDir, pluginDir } = writeClinicalPluginFixture(root)

  const services = new HostServiceRegistry()
  services.register('capabilities.install', async () => ({
    ok: true,
    installed: false,
    status: 'already_ready',
    root: { type: 'plugin', id: 'clinical', version: '2.0.0' },
    message: '能力 plugin:clinical 已安装并启用，无需重复安装，请直接使用。'
  }))

  let reconcileCalls = 0
  const { client, invokeCapability } = createMockKernelBrokerClient()
  registerKernelDesktopServicesBroker(client, {
    services,
    resolveSession: () => ({
      kernelSessionId: 'kernel-session-1',
      runtimeSessionId: 'desktop-session-1',
      cwd: '/srv/remote/project',
      agentDir,
      executionHost: 'ssh',
      remoteProject: { sessionId: 'phi-session-1', projectId: 'proj-ssh-1' }
    }),
    evaluateDecision: async () => ({ decision: 'allow', reason: 'test' }) as never,
    memory: {} as never,
    onCapabilitiesInstalled: async (): Promise<RemoteSessionSyncSummary> => {
      reconcileCalls += 1
      return {
        enabledSkillNames: ['clinical-survival', 'clinical-trial-design'],
        addedAgents: ['ClinicalBiostatistician']
      }
    }
  })

  const receipt = (await invokeCapability('capabilities.install', {
    runtimeSessionId: 'kernel-session-1',
    toolCallId: 'tc-2',
    requestId: 'req-2',
    candidateId: 'official:plugin:clinical',
    reason: 'Use already-installed clinical plugin on remote host'
  })) as Record<string, unknown>

  assert.equal(reconcileCalls, 1)
  assert.equal(receipt.ok, true)
  assert.equal(receipt.installed, false)
  assert.equal(receipt.status, 'already_ready')
  assert.equal(receipt.reconciled, true)
  assert.equal(receipt.executionLocality, 'remote_synced')
  assert.equal(JSON.stringify(receipt).includes(pluginDir), false)

  const usage = receipt.usage as Array<Record<string, unknown>>
  assert.deepEqual(usage[0]?.skills, ['skill://clinical-survival'])
  assert.deepEqual(usage[0]?.mainTools, ['clin_cox_lasso'])
})

test('SSH receipt honestly reports reloadAgents conflict (requiresSessionRefresh) and failedSkills', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'phi-remote-ack-conflict-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { agentDir, pluginDir } = writeClinicalPluginFixture(root)

  const services = new HostServiceRegistry()
  services.register('capabilities.install', async () => ({
    ok: true,
    installed: true,
    root: { type: 'plugin', id: 'clinical', version: '2.0.0' },
    packages: [{ type: 'plugin', id: 'clinical', version: '2.0.0', dir: pluginDir }],
    usage: [{ type: 'plugin', id: 'clinical', path: pluginDir }]
  }))

  const { client, invokeCapability } = createMockKernelBrokerClient()
  registerKernelDesktopServicesBroker(client, {
    services,
    resolveSession: () => ({
      kernelSessionId: 'kernel-session-1',
      runtimeSessionId: 'desktop-session-1',
      cwd: '/srv/remote/project',
      agentDir,
      executionHost: 'ssh',
      remoteProject: { sessionId: 'phi-session-1', projectId: 'proj-ssh-1' }
    }),
    evaluateDecision: async () => ({ decision: 'allow', reason: 'test' }) as never,
    memory: {} as never,
    onCapabilitiesInstalled: async (): Promise<RemoteSessionSyncSummary> => ({
      enabledSkillNames: [],
      failedSkills: [{ name: 'clinical-survival', reason: 'remote disk full' }],
      requiresSessionRefresh: true,
      changedAgents: ['ClinicalBiostatistician']
    })
  })

  const receipt = (await invokeCapability('capabilities.install', {
    runtimeSessionId: 'kernel-session-1',
    toolCallId: 'tc-3',
    requestId: 'req-3',
    candidateId: 'official:plugin:clinical',
    reason: 'Install clinical plugin'
  })) as Record<string, unknown>

  assert.equal(receipt.requiresSessionRefresh, true)
  assert.deepEqual(receipt.changedAgents, ['ClinicalBiostatistician'])
  assert.deepEqual(receipt.remoteSync, {
    syncedSkills: [],
    failedSkills: [{ name: 'clinical-survival', reason: 'remote disk full' }]
  })
  const usage = receipt.usage as Array<Record<string, unknown>>
  assert.equal(usage[0]?.skills, undefined)
  assert.equal(usage[0]?.specialists, undefined)
  assert.equal(usage[0]?.mainTools, undefined)
})

test('Local capabilities.install also projects location-transparent receipt without host filesystem paths', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'phi-local-plugin-receipt-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { agentDir, pluginDir } = writeClinicalPluginFixture(root)

  const services = new HostServiceRegistry()
  services.register('capabilities.install', async () => ({
    ok: true,
    installed: true,
    root: { type: 'plugin', id: 'clinical', version: '2.0.0' },
    packages: [{ type: 'plugin', id: 'clinical', version: '2.0.0', dir: pluginDir }],
    usage: [{ type: 'plugin', id: 'clinical', path: pluginDir }]
  }))

  const { client, invokeCapability } = createMockKernelBrokerClient()
  registerKernelDesktopServicesBroker(client, {
    services,
    resolveSession: () => ({
      kernelSessionId: 'kernel-session-local',
      runtimeSessionId: 'desktop-session-local',
      cwd: root,
      agentDir,
      executionHost: 'local'
    }),
    evaluateDecision: async () => ({ decision: 'allow', reason: 'test' }) as never,
    memory: {} as never
  })

  const receipt = (await invokeCapability(
    'capabilities.install',
    {
      runtimeSessionId: 'kernel-session-local',
      toolCallId: 'tc-local-1',
      requestId: 'req-local-1',
      candidateId: 'official:plugin:clinical',
      reason: 'Install clinical plugin locally'
    },
    'kernel-session-local'
  )) as Record<string, unknown>

  const serialized = JSON.stringify(receipt)
  assert.equal(
    serialized.includes(pluginDir),
    false,
    'local LLM receipt must not leak host dir/path'
  )
  assert.equal(receipt.executionLocality, undefined)
  const usage = receipt.usage as Array<Record<string, unknown>>
  assert.equal(usage[0]?.uri, undefined, 'must not emit non-readable plugin:// URI')
  assert.deepEqual(usage[0]?.skills, ['skill://clinical-survival'])
  assert.deepEqual(usage[0]?.mainTools, ['clin_cox_lasso'])
})

test('Remote kernel reconciled=true refreshes script tools and PlanStep dynamic getResourceOptions loads newly staged remote skills (via Bun runtime)', () => {
  const bun = resolveBunExecutable()
  const script = `
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { AgentRunRegistry } from './src/main/agent/agents/registry.ts'
import { createSessionCapabilityRefreshHandler } from './src/main/agent/engine/in-process/session-capability-refresh.ts'
import { setWorkerOutbound } from './src/main/agent/engine/in-process/ipc.ts'
import { sessions } from './src/main/agent/engine/in-process/state.ts'
import { specialistSkillFiles } from './src/main/agent/engine/in-process/specialist-skills.ts'
import { readDirectSkills } from './src/main/agent/runtime/direct-skills.ts'

const root = mkdtempSync(join(tmpdir(), 'phi-remote-reconcile-worker-'))
const remoteAgentDir = join(root, 'remote-agent')
const remoteCwd = join(root, 'remote-project')
const stagedSkillDir = join(root, 'remote-runtime', 'skills', 'abc123')
mkdirSync(remoteAgentDir, { recursive: true })
mkdirSync(remoteCwd, { recursive: true })
mkdirSync(stagedSkillDir, { recursive: true })

const stagedSkillPath = join(stagedSkillDir, 'SKILL.md')
writeFileSync(
  stagedSkillPath,
  '---\\nname: clinical-survival\\ndescription: Remote staged clinical survival skill\\n---\\n# Clinical Survival\\n'
)

const sessionId = 'ssh-reconcile-test'
let sessionResourceOptions = { cwd: remoteCwd, additionalSkillFiles: [] }
const registeredTools = []
const customTools = []

sessions.set(sessionId, { id: sessionId, executionHost: 'ssh', disposing: false })
setWorkerOutbound({
  send: () => undefined,
  event: () => undefined,
  hostRequest: async (method) => {
    if (method === 'skills.scriptTools') {
      return {
        tools: [
          {
            name: 'clin_cox_lasso',
            description: 'Fit penalized Cox LASSO',
            parameters: { type: 'object', properties: {} },
            attachTo: ['main'],
            skill: 'clinical-survival',
            approval: 'read'
          }
        ],
        problems: []
      }
    }
    return {}
  }
})

try {
  // 1) Simulate desktop resources.reload updating parent sessionResourceOptions
  const getResourceOptions = () => sessionResourceOptions
  assert.deepEqual(specialistSkillFiles(getResourceOptions(), remoteAgentDir, remoteCwd).includes(stagedSkillPath), false)

  sessionResourceOptions = { cwd: remoteCwd, additionalSkillFiles: [stagedSkillPath] }
  const dynamicFiles = specialistSkillFiles(getResourceOptions(), remoteAgentDir, remoteCwd)
  const direct = readDirectSkills(dynamicFiles)
  assert.equal(direct.some((s) => s.name === 'clinical-survival'), true)

  // 2) Simulate already_ready + reconciled=true refresh registering clin_cox_lasso
  const refresh = createSessionCapabilityRefreshHandler({
    record: { executionHost: 'ssh', remoteProject: { projectId: 'proj-1' } },
    sessionId,
    cwd: remoteCwd,
    agentDir: remoteAgentDir,
    resources: { reload: async () => undefined },
    parentRef: { current: { session: { refreshSkills: async () => undefined } } },
    getSessionResourceOptions: getResourceOptions,
    setSessionResourceOptions: (next) => { sessionResourceOptions = next },
    liveSkills: { allowedSkills: ['clinical-survival'] },
    phiAgents: [],
    agentRunners: new Map(),
    runnerFor: () => async () => ({ status: 'completed', text: '' }),
    agentRuns: new AgentRunRegistry(),
    capabilityRegistrar: {
      register: async (tools) => {
        const names = tools.map((t) => t.name)
        registeredTools.push(...names)
        return names
      }
    },
    customTools,
    setSkillTools: () => undefined,
    resourceSnapshot: { personaMarkdown: '', phiAgents: [] },
    capabilityController: { markChanged: () => undefined }
  })

  await refresh({
    ok: true,
    installed: false,
    status: 'already_ready',
    reconciled: true,
    root: { type: 'plugin', id: 'clinical', version: '2.0.0' },
    usage: [{ type: 'plugin', id: 'clinical', mainTools: ['clin_cox_lasso'] }]
  })

  assert.equal(registeredTools.includes('clin_cox_lasso'), true)
  console.log('REMOTE_RECONCILE_WORKER_OK')
} finally {
  setWorkerOutbound(undefined)
  sessions.delete(sessionId)
  rmSync(root, { recursive: true, force: true })
}
`
  const out = execFileSync(bun, ['-e', script], {
    cwd: process.cwd(),
    encoding: 'utf8',
    timeout: 30_000
  })
  assert.match(out, /REMOTE_RECONCILE_WORKER_OK/)
})

test('SSH requiresSessionRefresh hides specialists/specialistTools without misclassifying specialist skills as mainSkills', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'phi-remote-unrelated-conflict-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { agentDir } = writeClinicalPluginFixture(root)

  const services = new HostServiceRegistry()
  services.register('capabilities.install', async () => ({
    ok: true,
    installed: false,
    status: 'already_ready',
    root: { type: 'plugin', id: 'clinical', version: '2.0.0' },
    message: '能力 plugin:clinical 已安装并启用，无需重复安装，请直接使用。'
  }))

  const { client, invokeCapability } = createMockKernelBrokerClient()
  registerKernelDesktopServicesBroker(client, {
    services,
    resolveSession: () => ({
      kernelSessionId: 'kernel-session-1',
      runtimeSessionId: 'desktop-session-1',
      cwd: '/srv/remote/project',
      agentDir,
      executionHost: 'ssh',
      remoteProject: { sessionId: 'phi-session-1', projectId: 'proj-ssh-1' }
    }),
    evaluateDecision: async () => ({ decision: 'allow', reason: 'test' }) as never,
    memory: {} as never,
    onCapabilitiesInstalled: async (): Promise<RemoteSessionSyncSummary> => ({
      enabledSkillNames: ['clinical-survival', 'clinical-trial-design'],
      requiresSessionRefresh: true,
      changedAgents: ['SomeOtherUnrelatedAgent']
    })
  })

  const receipt = (await invokeCapability('capabilities.install', {
    runtimeSessionId: 'kernel-session-1',
    toolCallId: 'tc-4',
    requestId: 'req-4',
    candidateId: 'official:plugin:clinical',
    reason: 'Use clinical plugin when another agent changed'
  })) as Record<string, unknown>

  assert.equal(receipt.requiresSessionRefresh, true)
  assert.deepEqual(receipt.changedAgents, ['SomeOtherUnrelatedAgent'])
  assert.match(String(receipt.message), /重新打开当前会话/)

  const usage = receipt.usage as Array<Record<string, unknown>>
  assert.deepEqual(usage[0]?.skills, ['skill://clinical-survival'])
  assert.equal(usage[0]?.specialists, undefined)
  assert.equal(usage[0]?.specialistTools, undefined)
  assert.deepEqual(usage[0]?.mainTools, ['clin_cox_lasso'])
})

test('reconciled SSH install updates installedPluginIds and enriches wrapper invokeHint', async () => {
  const reconciledPlugin = {
    ok: true,
    installed: false,
    status: 'already_ready',
    reconciled: true,
    root: { type: 'plugin', id: 'clinical', version: '2.0.0' }
  }
  assert.deepEqual(extractInstalledPluginIdsFromInstallResult(reconciledPlugin), ['clinical'])

  let refreshed = false
  const tools = buildCapabilityTools(
    async () => ({
      ok: true,
      installed: false,
      status: 'already_ready',
      reconciled: true,
      root: { type: 'wrapper', id: 'samtools_view', version: '1.0.0' }
    }),
    {
      runtimeSessionId: 'rt-1',
      onInstalled: async () => {
        refreshed = true
      }
    }
  )
  const installTool = tools.find((tool) => tool.name === 'capability_install')
  assert.ok(installTool)
  const response = await installTool.execute(
    'tc-wrap-1',
    { candidateId: 'official:wrapper:samtools_view', reason: 'Inspect BAM' },
    undefined,
    {} as never
  )
  assert.equal(refreshed, true)
  const details = response.details as Record<string, unknown>
  assert.ok(details.invokeHint, 'reconciled wrapper must receive invokeHint')
})
