import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'

import {
  buildEnvBuildTool,
  handleEnvironmentBuildRequest,
  shouldRegisterEnvBuildTool
} from '../src/main/agent/content/env-build-tool'
import {
  buildEnvStorageConfigureTool,
  handleEnvironmentStorageConfigureRequest
} from '../src/main/agent/content/env-storage-tool'
import { buildSessionAgentDelegationTools } from '../src/main/agent/engine/in-process/session-agent-tools'
import { AgentRunRegistry } from '../src/main/agent/agents/registry'
import { RemoteEnvironmentService } from '../src/main/agent/remote-runtime/environment-service'
import { saveRemoteHostProfile } from '../src/main/agent/remote-hosts'
import {
  readHostRemoteEnvironmentPaths,
  saveHostRemoteEnvironmentPaths
} from '../src/main/agent/remote-environment-store'
import { KERNEL_HOST_CAPABILITY_REGISTRY } from '../src/shared/kernel-protocol/host-capabilities'
import {
  createRemoteRuntimeFixture,
  installFakeMicromamba,
  readFakeMicromambaInvocations
} from './helpers/remoteRuntimeFixture'
import { sessionResources } from '../src/main/agent/engine/kernel-session-support'
import {
  buildEnvSetupWslTool,
  handleWslSetupRequest,
  wslArgsForAction
} from '../src/main/agent/content/env-setup-wsl-tool'
import { validateSkill } from '../src/main/agent/content/skill'
import { CORE_TOOLS } from '../src/main/agent/core-tools'

test('CORE_TOOLS includes env_build and env_setup_wsl, and bundled environment-setup skill validates', () => {
  assert.equal(CORE_TOOLS.has('env_build'), true)
  assert.equal(CORE_TOOLS.has('env_setup_wsl'), true)
  const validated = validateSkill(resolve('resources/skills/environment-setup'))
  assert.equal(validated.ok, true, JSON.stringify(validated.errors))
  assert.deepEqual(validated.errors, [])
  assert.deepEqual(validated.warnings, [])
})

test('env_build rejects phi:nextflow@1 on win32-x64 without prompting when the platform lock is missing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-env-build-wsl-'))
  try {
    let confirmCalled = false
    const result = await handleEnvironmentBuildRequest(
      { runtimeSessionId: 'sess-1', ref: 'phi:nextflow@1' },
      {
        root,
        platform: 'win32-x64',
        confirmBuild: async () => {
          confirmCalled = true
          return true
        },
        probeWsl: async () => ({ status: 'missing' })
      }
    )
    assert.equal(confirmCalled, false)
    assert.equal(result.status, 'notReady')
    assert.equal(result.guidance, undefined)
    assert.match(result.message, /无法解析受管理环境 phi:nextflow@1/u)
    assert.match(result.message, /environment lock is missing/u)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('buildEnvBuildTool validates input and surfaces RPC results', async () => {
  let seenMethod = ''
  const tool = buildEnvBuildTool(
    async (method, params) => {
      seenMethod = method
      return {
        status: 'ready',
        ref: (params as { ref: string }).ref,
        envId: 'phi-r-1234567890ab',
        runtime: 'native',
        message: '环境 phi:r@1 已就绪。'
      }
    },
    { runtimeSessionId: 'sess-build' }
  )

  const bad = await tool.execute('c1', {}, undefined, { cwd: '/tmp' } as never, undefined)
  assert.equal(bad.isError, true)

  const ok = await tool.execute(
    'c2',
    { ref: 'phi:r@1', reason: '需要运行 R Notebook' },
    undefined,
    { cwd: '/tmp' } as never,
    undefined
  )
  assert.equal(ok.isError, undefined)
  assert.equal(seenMethod, 'environments.build')
  assert.match(ok.content[0]?.type === 'text' ? ok.content[0].text : '', /已就绪/u)
})

test('wslArgsForAction enforces strict allowlist and safe distro names', () => {
  assert.deepEqual(wslArgsForAction('install_wsl'), {
    args: ['--install'],
    display: 'wsl --install'
  })
  assert.deepEqual(wslArgsForAction('install_ubuntu'), {
    args: ['--install', '-d', 'Ubuntu'],
    display: 'wsl --install -d Ubuntu'
  })
  assert.deepEqual(wslArgsForAction('upgrade_to_wsl2', 'Ubuntu-24.04'), {
    args: ['--set-version', 'Ubuntu-24.04', '2'],
    display: 'wsl --set-version Ubuntu-24.04 2'
  })
  assert.throws(() => wslArgsForAction('upgrade_to_wsl2', 'Ubuntu; calc.exe'))
})

test('handleWslSetupRequest handles non-Windows, already-ready, declined, completed, and reboot-needed states', async () => {
  const mac = await handleWslSetupRequest(
    { runtimeSessionId: 's1', action: 'install_wsl' },
    { platform: 'darwin' }
  )
  assert.equal(mac.status, 'unsupported')

  const already = await handleWslSetupRequest(
    { runtimeSessionId: 's1', action: 'install_wsl' },
    {
      platform: 'win32',
      probeWsl: () => ({ status: 'ready', executable: 'wsl.exe', distro: 'Ubuntu' })
    }
  )
  assert.equal(already.status, 'already_ready')

  let elevatedCalled = false
  const declined = await handleWslSetupRequest(
    { runtimeSessionId: 's1', action: 'install_wsl' },
    {
      platform: 'win32',
      probeWsl: () => ({ status: 'missing' }),
      confirm: async () => false,
      runElevatedWsl: async () => {
        elevatedCalled = true
      }
    }
  )
  assert.equal(declined.status, 'declined')
  assert.equal(elevatedCalled, false)

  let probeCount = 0
  let capturedArgs: readonly string[] = []
  const completed = await handleWslSetupRequest(
    { runtimeSessionId: 's1', action: 'upgrade_to_wsl2' },
    {
      platform: 'win32',
      probeWsl: () => {
        probeCount += 1
        return probeCount === 1
          ? { status: 'not-version-2', executable: 'wsl.exe', distro: 'Ubuntu', version: 1 }
          : { status: 'ready', executable: 'wsl.exe', distro: 'Ubuntu' }
      },
      confirm: async () => true,
      runElevatedWsl: async (args) => {
        capturedArgs = args
      }
    }
  )
  assert.equal(completed.status, 'completed')
  assert.deepEqual(capturedArgs, ['--set-version', 'Ubuntu', '2'])

  const rebootNeeded = await handleWslSetupRequest(
    { runtimeSessionId: 's1', action: 'install_wsl' },
    {
      platform: 'win32',
      probeWsl: () => ({ status: 'missing' }),
      confirm: async () => true,
      runElevatedWsl: async () => undefined
    }
  )
  assert.equal(rebootNeeded.status, 'needs_reboot_or_init')
})

test('buildEnvSetupWslTool rejects invalid actions and unsafe distro names before calling host', async () => {
  let hostCalled = false
  const tool = buildEnvSetupWslTool(
    async () => {
      hostCalled = true
      return { status: 'completed', action: 'install_wsl', message: 'ok' }
    },
    { runtimeSessionId: 's1' }
  )

  const badAction = await tool.execute(
    'c1',
    { action: 'rm_rf' },
    undefined,
    { cwd: '/tmp' } as never,
    undefined
  )
  assert.equal(badAction.isError, true)
  assert.equal(hostCalled, false)

  const badDistro = await tool.execute(
    'c2',
    { action: 'upgrade_to_wsl2', distro: 'Ubuntu && whoami' },
    undefined,
    { cwd: '/tmp' } as never,
    undefined
  )
  assert.equal(badDistro.isError, true)
  assert.equal(hostCalled, false)

  const ok = await tool.execute(
    'c3',
    { action: 'install_wsl' },
    undefined,
    { cwd: '/tmp' } as never,
    undefined
  )
  assert.equal(ok.isError, undefined)
  assert.equal(hostCalled, true)
})

test('shouldRegisterEnvBuildTool and sessionResources enable env_build for both local and remote SSH sessions', () => {
  assert.equal(shouldRegisterEnvBuildTool('local'), true)
  assert.equal(shouldRegisterEnvBuildTool(undefined), true)
  assert.equal(shouldRegisterEnvBuildTool('ssh'), true)

  const localResources = sessionResources({
    sessionId: 'local-1',
    cwd: '/tmp/local-project',
    agentDir: '/tmp/agent',
    enableToolApproval: false,
    sessionManager: { kind: 'memory', cwd: '/tmp/local-project' }
  }) as Record<string, unknown>
  assert.equal(localResources.executionHost, undefined)

  const remoteResources = sessionResources({
    sessionId: 'remote-1',
    cwd: '/tmp/anchor',
    agentDir: '/tmp/agent',
    enableToolApproval: false,
    sessionManager: { kind: 'memory', cwd: '/tmp/anchor' },
    remoteProject: {
      phiSessionId: 'phi-remote-1',
      projectId: 'proj-remote-1',
      location: {
        kind: 'ssh',
        hostProfileId: 'gpu',
        remoteRoot: '/cluster/study',
        canonicalRoot: '/cluster/study'
      },
      contextFiles: []
    }
  }) as Record<string, unknown>
  assert.equal(remoteResources.executionHost, 'ssh')

  const registrySource = readFileSync(
    resolve('src/main/agent/engine/in-process/tool-registry.ts'),
    'utf8'
  )
  assert.match(registrySource, /export\s*\{\s*shouldRegisterEnvBuildTool\s*\}/)
  assert.match(
    registrySource,
    /shouldRegisterEnvBuildTool\(executionHost\)[\s\S]*buildEnvBuildTool\(/
  )
  const subagentsSource = readFileSync(
    resolve('src/main/agent/engine/in-process/subagents.ts'),
    'utf8'
  )
  assert.match(
    subagentsSource,
    /shouldRegisterEnvBuildTool\(deps\.executionHost\)[\s\S]*buildEnvBuildTool\(/
  )
})

test('env_storage_configure proxies through environments.storageConfigure and scopes remote SSH sessions to their hostProfileId', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'phi-env-storage-remote-'))
  try {
    const profile = saveRemoteHostProfile(
      {
        label: 'GPU Cluster',
        hostAlias: 'gpu-cluster'
      },
      dir
    )
    let seenMethod = ''
    let seenParams: Record<string, unknown> | undefined
    const tool = buildEnvStorageConfigureTool(
      async (method, params) => {
        seenMethod = method
        seenParams = params as Record<string, unknown>
        return handleEnvironmentStorageConfigureRequest(params, {
          agentDir: dir,
          remoteHostProfileId: profile.id
        })
      },
      { runtimeSessionId: 'rt-ssh-1' }
    )

    const saved = await tool.execute(
      'tc-save',
      {
        action: 'save',
        runtimeRoot: '/scratch/phi-runtime',
        sharedEnvRoots: ['/shared/conda/envs']
      },
      undefined,
      undefined
    )
    assert.equal(saved.isError, undefined)
    assert.equal(seenMethod, 'environments.storageConfigure')
    assert.equal(seenParams?.runtimeSessionId, 'rt-ssh-1')

    const probed = await tool.execute('tc-probe', { action: 'probe' }, undefined, undefined)
    assert.equal(probed.isError, undefined)
    const probeDetails = probed.details as {
      scope?: string
      hostProfileId?: string
      config?: { runtimeRoot?: string; sharedEnvRoots?: string[] }
    }
    assert.equal(probeDetails.scope, 'remote')
    assert.equal(probeDetails.hostProfileId, profile.id)
    assert.equal(probeDetails.config?.runtimeRoot, '/scratch/phi-runtime')
    assert.deepEqual(probeDetails.config?.sharedEnvRoots, ['/shared/conda/envs'])

    // Adversarial: saving sharedEnvRoots alone must preserve runtimeRoot AND toolPaths (micromamba/jupyter)
    saveHostRemoteEnvironmentPaths(
      profile.id,
      { micromamba: '/opt/bin/micromamba', jupyter: '/opt/bin/jupyter' },
      dir
    )
    const partialSave = await tool.execute(
      'tc-save-partial',
      { action: 'save', sharedEnvRoots: ['/shared/conda/envs', '/opt/conda/envs'] },
      undefined,
      undefined
    )
    assert.equal(partialSave.isError, undefined)
    const afterPartial = await tool.execute('tc-probe-2', { action: 'probe' }, undefined, undefined)
    const afterPartialDetails = afterPartial.details as {
      config?: { runtimeRoot?: string; sharedEnvRoots?: string[] }
    }
    assert.equal(afterPartialDetails.config?.runtimeRoot, '/scratch/phi-runtime')
    assert.deepEqual(afterPartialDetails.config?.sharedEnvRoots, [
      '/shared/conda/envs',
      '/opt/conda/envs'
    ])
    assert.deepEqual(readHostRemoteEnvironmentPaths(profile.id, dir), {
      micromamba: '/opt/bin/micromamba',
      jupyter: '/opt/bin/jupyter'
    })

    // Adversarial: runtimeRoot: null resets runtimeRoot to default while keeping toolPaths & sharedEnvRoots
    const resetRoot = await tool.execute(
      'tc-reset-root',
      { action: 'save', runtimeRoot: null },
      undefined,
      undefined
    )
    assert.equal(resetRoot.isError, undefined)
    const afterReset = await tool.execute('tc-probe-3', { action: 'probe' }, undefined, undefined)
    const afterResetDetails = afterReset.details as {
      config?: { runtimeRoot?: string; sharedEnvRoots?: string[] }
    }
    assert.equal(afterResetDetails.config?.runtimeRoot, undefined)
    assert.deepEqual(afterResetDetails.config?.sharedEnvRoots, [
      '/shared/conda/envs',
      '/opt/conda/envs'
    ])
    assert.deepEqual(readHostRemoteEnvironmentPaths(profile.id, dir), {
      micromamba: '/opt/bin/micromamba',
      jupyter: '/opt/bin/jupyter'
    })

    // Adversarial: remote session cannot access or overwrite a different SSH hostProfileId
    const crossHost = await tool.execute(
      'tc-cross-host',
      { action: 'save', hostProfileId: 'other-host-profile', runtimeRoot: '/evil' },
      undefined,
      undefined
    )
    assert.equal(crossHost.isError, true)
    assert.match(crossHost.content[0].text, /different SSH host profile/i)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('RemoteEnvironmentService.build confirms, prepares, and reuses managed base environments on remote SSH hosts', async () => {
  const f = createRemoteRuntimeFixture()
  try {
    installFakeMicromamba(f)
    let confirmCalls = 0
    const service = new RemoteEnvironmentService({
      openWorkspace: async () => f.workspace,
      micromambaVersion: 'test',
      confirm: async () => {
        confirmCalls += 1
        return true
      },
      resolveBaseEnvironment: async () => ({
        packages: ['python=3.11'],
        channels: ['conda-forge']
      })
    })

    const built = await service.build({
      runtimeSessionId: 'rt-ssh-build-1',
      ref: 'phi:python@1',
      reason: 'Run Python analysis'
    })
    assert.doesNotThrow(() =>
      KERNEL_HOST_CAPABILITY_REGISTRY['environments.build'].result.parse(built)
    )
    assert.equal(built.status, 'ready')
    assert.equal(built.ref, 'phi:python@1')
    assert.equal(built.runtime, 'native')
    assert.ok(built.envId)
    assert.equal(confirmCalls, 1)
    assert.ok(readFakeMicromambaInvocations(f).length >= 1)

    // Second build reuses the already-ready environment without re-confirming
    const reused = await service.build({
      runtimeSessionId: 'rt-ssh-build-1',
      ref: 'phi:python@1'
    })
    assert.equal(reused.status, 'ready')
    assert.equal(reused.envId, built.envId)
    assert.equal(confirmCalls, 1)

    // Declined build on a new ref returns aborted
    const declinedService = new RemoteEnvironmentService({
      openWorkspace: async () => f.workspace,
      micromambaVersion: 'test',
      confirm: async () => false,
      resolveBaseEnvironment: async () => ({
        packages: ['r-base=4.3'],
        channels: ['conda-forge']
      })
    })
    const declined = await declinedService.build({
      runtimeSessionId: 'rt-ssh-build-2',
      ref: 'phi:r@1'
    })
    assert.doesNotThrow(() =>
      KERNEL_HOST_CAPABILITY_REGISTRY['environments.build'].result.parse(declined)
    )
    assert.equal(declined.status, 'aborted')

    // Adversarial: concurrent env_request finishing during env_build approval must not be clobbered
    let releaseConfirm!: () => void
    const confirmGate = new Promise<void>((resolve) => {
      releaseConfirm = resolve
    })
    const racingService = new RemoteEnvironmentService({
      openWorkspace: async () => f.workspace,
      micromambaVersion: 'test',
      confirm: async (req) => {
        if (req.packages.length === 1 && req.packages[0] === 'r-base=4.3') {
          await confirmGate
        }
        return true
      },
      resolveBaseEnvironment: async () => ({
        packages: ['r-base=4.3'],
        channels: ['conda-forge']
      })
    })
    const buildPromise = racingService.build({
      runtimeSessionId: 'rt-ssh-race',
      ref: 'phi:r@1'
    })
    await new Promise((resolve) => setTimeout(resolve, 15))
    const requested = await racingService.request({
      runtimeSessionId: 'rt-ssh-race',
      requestId: 'req-r-ggplot',
      environment: 'phi:r@1',
      packages: ['r-ggplot2'],
      reason: 'Install ggplot2'
    })
    assert.ok('envId' in requested && requested.envId)
    releaseConfirm()
    const racedBuild = await buildPromise
    assert.equal(racedBuild.status, 'ready')
    assert.equal(racedBuild.envId, requested.envId)
  } finally {
    f.cleanup()
  }
})

test('buildSessionAgentDelegationTools omits local image parameters when toolOptions.remote is true', () => {
  const registry = new AgentRunRegistry()
  const def = {
    name: 'General',
    description: 'Generalist',
    systemPrompt: 'Generalist',
    tools: ['read'],
    source: 'bundled' as const,
    filePath: '/tmp/General.md'
  }
  const runner = async (): Promise<{ text: string; toolCalls: number }> => ({
    text: 'ok',
    toolCalls: 0
  })

  const localTools = buildSessionAgentDelegationTools({
    definitions: [def],
    runnerFor: () => runner,
    registry,
    toolOptions: { cwd: '/tmp' }
  })
  const localProps = (localTools[0].parameters as { properties?: Record<string, unknown> })
    .properties
  assert.ok(localProps && 'image_paths' in localProps)
  assert.ok(localProps && 'include_attached_images' in localProps)

  const remoteTools = buildSessionAgentDelegationTools({
    definitions: [def],
    runnerFor: () => runner,
    registry,
    toolOptions: { cwd: '/cluster/study', remote: true }
  })
  const remoteProps = (remoteTools[0].parameters as { properties?: Record<string, unknown> })
    .properties
  assert.equal(Boolean(remoteProps && 'image_paths' in remoteProps), false)
  assert.equal(Boolean(remoteProps && 'include_attached_images' in remoteProps), false)
})
