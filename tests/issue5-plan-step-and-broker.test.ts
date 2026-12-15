import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'

import type { ProtocolError } from '../src/shared/kernel-protocol'
import { KernelProtocolCore, type FrameTransport } from '../src/kernel/protocol'
import { parsePhiAgent } from '../src/main/agent/agents/definition'
import {
  buildScopedPhiToolMap,
  filterAgentDeclaredToolsForRole,
  resolveAgentTools
} from '../src/main/agent/agents/tool-resolution'
import {
  buildEnvRequestTool,
  type EnvRequestBinding
} from '../src/main/agent/content/env-request-tool'
import { HostServiceRegistry } from '../src/main/agent/engine/host-service-registry'
import {
  DESKTOP_SERVICE_HOST_CAPABILITIES,
  registerKernelDesktopServicesBroker,
  type KernelDesktopServiceBinding
} from '../src/main/agent/engine/kernel-host/desktop-services-broker'
import {
  KernelProtocolClient,
  type KernelClientTransport
} from '../src/main/agent/engine/kernel-client'
import type { PhiTool } from '../src/main/agent/engine/types'

class PairedTransport implements FrameTransport, KernelClientTransport {
  peer?: PairedTransport
  private readonly lines = new Set<(line: string) => void>()
  private readonly closes = new Set<() => void>()

  send(line: string): void {
    queueMicrotask(() => {
      for (const listener of this.peer?.lines ?? []) listener(line)
    })
  }

  onLine(callback: (line: string) => void): void {
    this.lines.add(callback)
  }

  onClose(callback: () => void): void {
    this.closes.add(callback)
  }

  close(): void {
    for (const listener of this.closes) listener()
    for (const listener of this.peer?.closes ?? []) listener()
  }
}

function pair(): [PairedTransport, PairedTransport] {
  const client = new PairedTransport()
  const server = new PairedTransport()
  client.peer = server
  server.peer = client
  return [client, server]
}

function remoteBinding(kernelSessionId: string): KernelDesktopServiceBinding {
  return {
    kernelSessionId,
    runtimeSessionId: 'runtime-a',
    cwd: '/server/project-a',
    executionHost: 'ssh',
    remoteProject: { sessionId: 'phi-a', projectId: 'project-a' }
  }
}

function protocolError(error: unknown): ProtocolError {
  assert.ok(error && typeof error === 'object' && 'code' in error)
  return error as ProtocolError
}

function stubTool(name: string): PhiTool {
  return {
    name,
    label: name,
    description: name,
    site: 'host',
    parameters: { type: 'object', properties: {} },
    execute: async () => ({ content: [{ type: 'text', text: name }] })
  }
}

test('desktop-capability-env-broker bridges capabilities, environments, and skills and rejects forged remote identities', async () => {
  const [clientTransport, serverTransport] = pair()
  const core = new KernelProtocolCore({ kernelVersion: 'test', ompVersion: 'test' })
  core.attachTransport(serverTransport, { trusted: true, connectionId: 'desktop' })
  const client = new KernelProtocolClient(clientTransport)
  const services = new HostServiceRegistry()
  const observed: Array<{
    method: string
    params: Record<string, unknown>
    origin?: string
    agentRunId?: string
  }> = []
  let installedCallbackCount = 0

  services.register('capabilities.search', (params, context) => {
    observed.push({
      method: 'capabilities.search',
      params: params as Record<string, unknown>,
      origin: context.originSessionId,
      agentRunId: context.agentRunId
    })
    return {
      query: 'sra',
      candidates: [],
      sources: [],
      canFindExternal: false
    }
  })
  services.register('capabilities.install', (params, context) => {
    observed.push({
      method: 'capabilities.install',
      params: params as Record<string, unknown>,
      origin: context.originSessionId,
      agentRunId: context.agentRunId
    })
    return { ok: true, installed: true }
  })
  services.register('environments.bindSession', (params, context) => {
    observed.push({
      method: 'environments.bindSession',
      params: params as Record<string, unknown>,
      origin: context.originSessionId
    })
    return { ref: 'project:sra', envId: 'env-1', variables: { PATH: '/opt/sra/bin' } }
  })
  services.register('environments.request', (params, context) => {
    observed.push({
      method: 'environments.request',
      params: params as Record<string, unknown>,
      origin: context.originSessionId
    })
    return { ref: 'project:sra', envId: 'env-1', name: 'sra', added: ['sra-tools'] }
  })
  services.register('skills.scriptTools', (params, context) => {
    observed.push({
      method: 'skills.scriptTools',
      params: params as Record<string, unknown>,
      origin: context.originSessionId
    })
    return { tools: [], problems: [] }
  })

  const broker = registerKernelDesktopServicesBroker(client, {
    services,
    resolveSession: (sessionId) => remoteBinding(sessionId),
    evaluateDecision: async (_binding, model) => ({
      choice: 'uncertain',
      source: 'model',
      model,
      fallbackReason: 'not_configured'
    }),
    memory: {
      read: () => ({ snapshot: { summary: '', summaryUpdatedAt: null, lessons: [] } }),
      learn: async () => ({ stored: 1 }),
      ingest: async () => ({ accepted: true }),
      deleteLesson: async () => ({
        snapshot: { summary: '', summaryUpdatedAt: null, lessons: [] }
      }),
      clear: async () => undefined
    },
    onCapabilitiesInstalled: () => {
      installedCallbackCount += 1
    }
  })

  await client.hello({ hostCapabilities: [...DESKTOP_SERVICE_HOST_CAPABILITIES] })

  try {
    await core.requestHost(
      'capabilities.search',
      {
        runtimeSessionId: 'kernel-a',
        toolCallId: 'tc-1',
        requestId: 'req-1',
        query: 'sra'
      },
      { sessionId: 'kernel-a', runId: 'run-a', agentRunId: 'plan-step-1' }
    )
    assert.equal(observed[0].method, 'capabilities.search')
    assert.equal(observed[0].origin, 'runtime-a')
    assert.equal(observed[0].agentRunId, 'plan-step-1')
    assert.equal(observed[0].params.runtimeSessionId, 'runtime-a')

    await core.requestHost(
      'capabilities.install',
      {
        runtimeSessionId: 'kernel-a',
        toolCallId: 'tc-2',
        requestId: 'req-2',
        candidateId: 'official:skill:demo',
        reason: 'needed for step'
      },
      { sessionId: 'kernel-a', runId: 'run-a', agentRunId: 'plan-step-1' }
    )
    assert.equal(installedCallbackCount, 1)

    await core.requestHost(
      'environments.bindSession',
      {
        runtimeSessionId: 'kernel-a',
        ref: 'phi:python@1',
        agent: 'PlanStep',
        cwd: '/server/project-a'
      },
      { sessionId: 'kernel-a', runId: 'run-a' }
    )
    assert.equal(observed[2].method, 'environments.bindSession')
    assert.equal(observed[2].params.remoteSessionId, 'phi-a')
    assert.equal(observed[2].params.projectId, 'project-a')

    await core.requestHost(
      'skills.scriptTools',
      { runtimeSessionId: 'kernel-a', cwd: '/server/project-a' },
      { sessionId: 'kernel-a', runId: 'run-a' }
    )
    assert.equal(observed[3].method, 'skills.scriptTools')
    assert.equal(observed[3].params.remoteSessionId, 'phi-a')
    assert.equal(observed[3].params.projectId, 'project-a')

    // Reject forged remote identity on environments.* and skills.*
    await assert.rejects(
      () =>
        core.requestHost(
          'environments.diagnose',
          {
            runtimeSessionId: 'kernel-a',
            cwd: '/server/project-a',
            remoteSessionId: 'forged-session',
            projectId: 'forged-project'
          },
          { sessionId: 'kernel-a', runId: 'run-a' }
        ),
      (err) => {
        const pe = protocolError(err)
        assert.equal(pe.code, 'CAPABILITY_UNAVAILABLE')
        return true
      }
    )

    await assert.rejects(
      () =>
        core.requestHost(
          'skills.run',
          {
            runtimeSessionId: 'kernel-a',
            cwd: '/server/project-a',
            skill: 'demo',
            script: 'run.py',
            requestId: 'req-skill',
            projectId: 'forged-project'
          },
          { sessionId: 'kernel-a', runId: 'run-a' }
        ),
      (err) => {
        const pe = protocolError(err)
        assert.equal(pe.code, 'CAPABILITY_UNAVAILABLE')
        return true
      }
    )

    // Reject mismatched session binding
    await assert.rejects(
      () =>
        core.requestHost(
          'capabilities.search',
          {
            runtimeSessionId: 'other-kernel-session',
            toolCallId: 'tc-3',
            requestId: 'req-3',
            query: 'sra'
          },
          { sessionId: 'kernel-a', runId: 'run-a' }
        ),
      (err) => {
        const pe = protocolError(err)
        assert.equal(pe.code, 'CAPABILITY_UNAVAILABLE')
        return true
      }
    )
  } finally {
    await broker.close()
    clientTransport.close()
  }
})

test('PlanStep gets managed tools and read-only roles cannot attach mutating tools', () => {
  const planStepPath = resolve(process.cwd(), 'resources/agents/PlanStep.md')
  const definition = parsePhiAgent(planStepPath, readFileSync(planStepPath, 'utf8'), 'phi')

  const wrapperTools = [
    stubTool('wrapper_search'),
    stubTool('wrapper_inspect'),
    stubTool('wrapper_run'),
    stubTool('wrapper_status'),
    stubTool('wrapper_wait'),
    stubTool('wrapper_cancel')
  ]
  const capabilityTools = [
    stubTool('capability_search'),
    stubTool('capability_install'),
    stubTool('find_skills')
  ]
  const environmentTools = [
    stubTool('env_diagnose'),
    stubTool('env_build'),
    stubTool('env_request')
  ]
  const scoped = buildScopedPhiToolMap('PlanStep', {
    wrapper: wrapperTools,
    capability: capabilityTools,
    environment: environmentTools
  })
  scoped.set('skill_run', stubTool('skill_run'))

  const writeDeclared = filterAgentDeclaredToolsForRole('PlanStep', definition.tools)
  const writeResolved = resolveAgentTools(writeDeclared, scoped)
  const writeNames = new Set([
    ...writeResolved.toolNames,
    ...writeResolved.customTools.map((tool) => tool.name)
  ])
  for (const expected of [
    'read',
    'bash',
    'write',
    'edit',
    'capability_search',
    'capability_install',
    'env_diagnose',
    'env_build',
    'env_request',
    'skill_run',
    'wrapper_inspect',
    'wrapper_run',
    'wrapper_status',
    'wrapper_wait',
    'wrapper_cancel'
  ]) {
    assert.ok(writeNames.has(expected), `expected write PlanStep to include ${expected}`)
  }
  assert.equal(
    writeNames.has('find_skills'),
    false,
    'PlanStep should consolidate discovery onto capability_search instead of find_skills'
  )
  assert.equal(
    writeNames.has('wrapper_search'),
    false,
    'PlanStep should consolidate discovery onto capability_search instead of wrapper_search'
  )

  const readDeclared = filterAgentDeclaredToolsForRole('PlanInspect', definition.tools)
  const readResolved = resolveAgentTools(readDeclared, scoped)
  const readNames = new Set([
    ...readResolved.toolNames,
    ...readResolved.customTools.map((tool) => tool.name)
  ])
  for (const allowed of ['read', 'glob', 'grep', 'find', 'inspect_dataset']) {
    assert.ok(readNames.has(allowed), `expected PlanInspect to include ${allowed}`)
  }
  for (const forbidden of [
    'bash',
    'write',
    'edit',
    'multi_edit',
    'eval',
    'capability_install',
    'find_skills',
    'env_build',
    'env_setup_wsl',
    'env_request',
    'skill_run',
    'wrapper_run',
    'wrapper_status',
    'wrapper_wait',
    'wrapper_cancel'
  ]) {
    assert.equal(readNames.has(forbidden), false, `PlanInspect must not include ${forbidden}`)
  }
})

test('env_request with onEnvironmentReady binds an initially unbound PlanStep session', async () => {
  let liveBinding: EnvRequestBinding | undefined
  const calls: Array<{ method: string; params: Record<string, unknown> }> = []
  const tool = buildEnvRequestTool(
    async (method, params) => {
      calls.push({ method, params: params as Record<string, unknown> })
      if (method === 'environments.request') {
        return { ref: 'project:sra-tools', envId: 'env-1', name: 'sra-tools', added: ['sra-tools'] }
      }
      if (method === 'environments.bindSession') {
        return { ref: 'project:sra-tools', variables: { PATH: '/opt/sra/bin:/usr/bin' } }
      }
      throw new Error(`unexpected ${method}`)
    },
    {
      runtimeSessionId: 'runtime-1',
      agentRunId: 'plan-step-1',
      requireEnvironment: true,
      agent: 'PlanStep',
      onEnvironmentReady: (next) => {
        liveBinding = next
      }
    }
  )

  const result = await tool.execute(
    'tc-env-1',
    {
      packages: ['sra-tools'],
      reason: 'Download NCBI SRA datasets via prefetch and fasterq-dump',
      environment: 'phi:python@1'
    },
    undefined,
    { cwd: '/tmp/project', recentUserImages: () => [] }
  )
  assert.equal(result.isError, undefined)
  assert.deepEqual(
    calls.map((c) => c.method),
    ['environments.request', 'environments.bindSession']
  )
  assert.deepEqual(liveBinding, {
    ref: 'project:sra-tools',
    variables: { PATH: '/opt/sra/bin:/usr/bin' }
  })
})
