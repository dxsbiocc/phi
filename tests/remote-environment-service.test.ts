import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

import { setEnvSetupBroadcaster } from '../src/main/agent/envs/env-setup-events'
import { resolveRemoteBaseEnvironment } from '../src/main/agent/remote-runtime/base-environment'
import { RemoteEnvironmentService } from '../src/main/agent/remote-runtime/environment-service'
import type { EnvSetupState } from '../src/shared/envSetupTypes'
import { countWorkspaceHostOperations } from './helpers/countingWorkspaceHost'
import {
  createRemoteRuntimeFixture,
  installFakeMicromamba,
  readFakeMicromambaInvocations
} from './helpers/remoteRuntimeFixture'

const ENVIRONMENT_HOST_OPERATION_BASELINE = { create: 9, reuse: 9 } as const
const ENVIRONMENT_HOST_OPERATION_LIMIT = 8

function request(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    requestId: 'environment-request-1',
    runtimeSessionId: 'runtime-1',
    cwd: '/local/anchor-that-must-not-be-used',
    packages: ['six'],
    reason: '远程脚本需要 six',
    environment: 'phi:python@1',
    ...overrides
  }
}

test('remote env_request paths report WorkspaceHost operation baselines', async (t) => {
  const fixture = createRemoteRuntimeFixture()
  try {
    installFakeMicromamba(fixture)
    const options = {
      micromambaVersion: 'test',
      openWorkspace: async () => fixture.workspace,
      confirm: async () => true,
      resolveBasePackages: async () => ['python=3.12']
    }
    const counter = countWorkspaceHostOperations(fixture.workspace)
    const first = await new RemoteEnvironmentService(options).request(request())
    assert.ok('envId' in first)
    const create = counter.snapshot()
    counter.reset()

    const second = await new RemoteEnvironmentService(options).request(
      request({ requestId: 'environment-count-reuse' })
    )
    assert.deepEqual(second, first)
    const reuse = counter.snapshot()

    t.diagnostic(`environment create host operations: ${JSON.stringify(create)}`)
    t.diagnostic(`environment reuse host operations: ${JSON.stringify(reuse)}`)
    assertEnvironmentHostOperationLimit(
      'environment create',
      create.total,
      ENVIRONMENT_HOST_OPERATION_BASELINE.create
    )
    assertEnvironmentHostOperationLimit(
      'environment reuse',
      reuse.total,
      ENVIRONMENT_HOST_OPERATION_BASELINE.reuse
    )
  } finally {
    fixture.cleanup()
  }
})

function assertEnvironmentHostOperationLimit(
  label: string,
  actual: number,
  baseline: number
): void {
  assert.ok(
    actual <= ENVIRONMENT_HOST_OPERATION_LIMIT,
    `${label}: ${actual} host operations exceeds ${ENVIRONMENT_HOST_OPERATION_LIMIT} (baseline ${baseline})`
  )
}

test('remote env_request creates and then reuses a content-addressed environment', async () => {
  const fixture = createRemoteRuntimeFixture()
  try {
    installFakeMicromamba(fixture)
    let confirmations = 0
    const options = {
      micromambaVersion: 'test',
      openWorkspace: async () => fixture.workspace,
      confirm: async () => {
        confirmations += 1
        return true
      },
      resolveBaseEnvironment: async () => ({
        packages: ['python=3.12'],
        channels: ['conda-forge', 'bioconda']
      })
    }
    const service = new RemoteEnvironmentService(options)
    const first = await service.request(
      request({ channels: ['https://untrusted.invalid/channel'] })
    )
    const second = await new RemoteEnvironmentService(options).request(
      request({ requestId: 'environment-request-2' })
    )
    assert.ok('ref' in first)
    const chained = await service.request(
      request({ requestId: 'environment-request-3', environment: first.ref })
    )

    assert.ok('envId' in first)
    assert.ok('envId' in chained)
    assert.deepEqual(second, first)
    assert.equal(chained.envId, first.envId)
    // Only the first request builds; binding the existing environment is not asked again.
    assert.equal(confirmations, 1)
    const prefix = join(fixture.runtimeRoot, 'envs', first.envId)
    assert.equal(existsSync(join(prefix, 'conda-meta', 'history')), true)
    const calls = readFileSync(join(fixture.runtimeRoot, 'micromamba-calls.log'), 'utf8')
      .trim()
      .split('\n')
    assert.equal(calls.length, 1)
    assert.match(
      calls[0] ?? '',
      /^create --no-rc -p .*\/envs\/[a-f0-9]{64} --override-channels -c conda-forge -c bioconda --yes/u
    )
    assert.doesNotMatch(calls[0] ?? '', /untrusted\.invalid/u)
    assert.match(calls[0] ?? '', new RegExp(`root=${escapeRegExp(fixture.runtimeRoot)}$`))
    const [invocation] = readFakeMicromambaInvocations(fixture)
    assert.equal(invocation?.env.MAMBA_ROOT_PREFIX, fixture.runtimeRoot)
    assert.equal(invocation?.env.MAMBA_PKGS_DIRS, join(fixture.runtimeRoot, 'pkgs'))
    assert.equal(invocation?.env.XDG_CACHE_HOME, join(fixture.runtimeRoot, 'cache'))
    assert.notEqual(invocation?.env.XDG_CACHE_HOME, join(fixture.remoteHome, '.cache'))
    assert.ok(invocation?.env.HOME)
    assert.equal(invocation?.env.PATH, '/usr/bin:/bin')
    assert.equal(
      Object.keys(invocation?.env ?? {}).some((key) => key.startsWith('CONDA_')),
      false
    )
    assert.deepEqual(invocation?.argv.slice(0, 2), ['create', '--no-rc'])
    assert.equal(existsSync(join(fixture.localAnchor, '.phi')), false)
  } finally {
    fixture.cleanup()
  }
})

test('remote env_request honors a server-level micromamba path override', async () => {
  const fixture = createRemoteRuntimeFixture()
  try {
    const managed = installFakeMicromamba(fixture)
    const custom = join(fixture.root, 'custom-bin', 'micromamba')
    mkdirSync(join(fixture.root, 'custom-bin'))
    copyFileSync(managed, custom)
    chmodSync(custom, 0o755)
    const service = new RemoteEnvironmentService({
      micromambaVersion: 'test',
      openWorkspace: async () => ({ ...fixture.workspace, micromambaPath: custom }),
      confirm: async () => true,
      resolveBasePackages: async () => ['python=3.12']
    })

    const result = await service.request(request({ requestId: 'custom-micromamba' }))

    assert.ok('envId' in result)
    assert.equal(service.micromambaPath({ ...fixture.workspace, micromambaPath: custom }), custom)
  } finally {
    fixture.cleanup()
  }
})

test('fake micromamba rejects a resolved executable basename from the legacy layout', () => {
  const fixture = createRemoteRuntimeFixture()
  try {
    const binary = installFakeMicromamba(fixture)
    const legacyPath = join(fixture.runtimeRoot, 'bin', 'micromamba-legacy-test')
    copyFileSync(binary, legacyPath)
    chmodSync(legacyPath, 0o755)

    const result = spawnSync(legacyPath, ['run'], {
      encoding: 'utf8',
      env: { ...process.env, MAMBA_ROOT_PREFIX: fixture.runtimeRoot }
    })

    assert.equal(result.status, 1)
    assert.equal(
      result.stderr,
      `Error unknown MAMBA_EXE: "${legacyPath}", filename must be mamba or micromamba\n`
    )
  } finally {
    fixture.cleanup()
  }
})

test('remote env_request serializes one shared environment across projects', async () => {
  const fixture = createRemoteRuntimeFixture()
  try {
    installFakeMicromamba(fixture)
    const firstRoot = join(fixture.projectRoot, 'first')
    const secondRoot = join(fixture.projectRoot, 'second')
    for (const root of [firstRoot, secondRoot]) await fixture.workspace.projectHost.fs.mkdirp(root)
    const service = new RemoteEnvironmentService({
      micromambaVersion: 'test',
      openWorkspace: async (runtimeSessionId) => ({
        ...fixture.workspace,
        projectRoot: runtimeSessionId === 'runtime-1' ? firstRoot : secondRoot
      }),
      confirm: async () => true,
      resolveBasePackages: async () => ['python=3.12']
    })

    const [first, second] = await Promise.all([
      service.request(request()),
      service.request(
        request({ requestId: 'environment-request-2', runtimeSessionId: 'runtime-2' })
      )
    ])

    assert.ok('envId' in first)
    assert.ok('envId' in second)
    assert.equal(first.envId, second.envId)
    const calls = readFileSync(join(fixture.runtimeRoot, 'micromamba-calls.log'), 'utf8')
      .trim()
      .split('\n')
    assert.equal(calls.length, 1)
  } finally {
    fixture.cleanup()
  }
})

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

test('remote env_request rejects package arguments that could become micromamba options', async () => {
  const fixture = createRemoteRuntimeFixture()
  try {
    installFakeMicromamba(fixture)
    const service = new RemoteEnvironmentService({
      micromambaVersion: 'test',
      openWorkspace: async () => fixture.workspace,
      confirm: async () => true
    })

    const result = await service.request(request({ packages: ['--help'] }))

    assert.ok('error' in result)
    assert.match(result.error, /invalid conda match spec/u)
    assert.equal(existsSync(join(fixture.runtimeRoot, 'micromamba-calls.log')), false)
  } finally {
    fixture.cleanup()
  }
})

test('remote env_request resolves the target base before approval and mutates only after approval', async () => {
  const fixture = createRemoteRuntimeFixture()
  try {
    installFakeMicromamba(fixture)
    const order: string[] = []
    const service = new RemoteEnvironmentService({
      micromambaVersion: 'test',
      openWorkspace: async () => fixture.workspace,
      resolveBaseEnvironment: async (_ref, _pluginId, platform) => {
        order.push(`base:${platform}`)
        return { packages: ['python=3.12'], channels: ['conda-forge'] }
      },
      confirm: async () => {
        order.push('confirm')
        assert.equal(existsSync(join(fixture.runtimeRoot, 'micromamba-invocations.log')), false)
        return true
      }
    })
    const result = await service.request(request())
    assert.ok('envId' in result)
    assert.deepEqual(order, ['base:linux-x64', 'confirm'])
    assert.equal(readFakeMicromambaInvocations(fixture).length, 1)
  } finally {
    fixture.cleanup()
  }
})

test('remote env_request rejects unsupported bases and unbound plugins before approval', async () => {
  const fixture = createRemoteRuntimeFixture()
  try {
    installFakeMicromamba(fixture)
    const environmentsDir = join(fixture.root, 'environments')
    const rYamlOnly = join(environmentsDir, 'phi-r')
    mkdirSync(rYamlOnly, { recursive: true })
    writeFileSync(join(rYamlOnly, 'r.yaml'), 'backend: phi-r\nid: phi-r-only\n')
    const unlockedPy = join(environmentsDir, 'phi-jupyter')
    mkdirSync(unlockedPy, { recursive: true })
    writeFileSync(
      join(unlockedPy, 'pyproject.toml'),
      '[project]\nname = "phi-env-unlocked"\nversion = "0.1.0"\ndependencies = ["scanpy"]\n'
    )
    const pip = join(environmentsDir, 'phi-python')
    mkdirSync(join(pip, 'locks'), { recursive: true })
    writeFileSync(
      join(pip, 'environment.yml'),
      'name: phi-python\nchannels: [conda-forge]\ndependencies:\n  - python=3.12\n  - pip: [sample==1.0]\n'
    )
    copyFileSync(
      join('resources', 'runtime', 'environments', 'phi-python', 'locks', 'linux-x64.txt'),
      join(pip, 'locks', 'linux-x64.txt')
    )
    let confirmations = 0
    const service = new RemoteEnvironmentService({
      micromambaVersion: 'test',
      openWorkspace: async () => fixture.workspace,
      resolveBaseEnvironment: (ref, pluginId, platform) =>
        resolveRemoteBaseEnvironment(ref, pluginId, fixture.localAnchor, {
          platform,
          environmentsDir
        }),
      confirm: async () => {
        confirmations += 1
        return true
      }
    })

    const project = await service.request(request({ environment: 'project:analysis' }))
    assert.ok('error' in project)
    assert.match(project.error, /cannot safely read local project environment declarations/u)

    const unownedPlugin = await service.request(request({ environment: 'plugin:python' }))
    assert.ok('error' in unownedPlugin)
    assert.match(unownedPlugin.error, /corresponding plugin specialist session/u)

    const undeclaredPlugin = await service.request(
      request({ environment: 'plugin:python', pluginId: 'unknown-plugin' })
    )
    assert.ok('error' in undeclaredPlugin)
    assert.match(undeclaredPlugin.error, /environment plugin:python is not available/u)

    const rYamlInvalidBase = await service.request(request({ environment: 'phi:r@1' }))
    assert.ok('error' in rYamlInvalidBase)
    assert.match(rYamlInvalidBase.error, /invalid r\.yaml: missing "r" version/u)

    const unlockedPyBase = await service.request(request({ environment: 'phi:jupyter@1' }))
    assert.ok('error' in unlockedPyBase)
    assert.match(unlockedPyBase.error, /declares pyproject\.toml without uv\.lock/u)

    const pipBase = await service.request(request())
    assert.ok('error' in pipBase)
    assert.match(pipBase.error, /pip dependencies/u)

    assert.equal(confirmations, 0)
    assert.equal(existsSync(join(fixture.runtimeRoot, 'micromamba-invocations.log')), false)
  } finally {
    fixture.cleanup()
  }
})

test('remote env_request fails closed on an unsupported workspace platform', async () => {
  const fixture = createRemoteRuntimeFixture()
  try {
    const runtimeHost = {
      ...fixture.workspace.runtimeHost,
      capabilities: () => ({
        ...fixture.workspace.runtimeHost.capabilities(),
        platform: { os: 'linux', arch: 'riscv64' }
      })
    }
    const service = new RemoteEnvironmentService({
      micromambaVersion: 'test',
      openWorkspace: async () => ({ ...fixture.workspace, runtimeHost }),
      resolveBaseEnvironment: async () => {
        assert.fail('An unsupported target must not load a local or Linux x64 lock')
      },
      confirm: async () => assert.fail('An unsupported target must not request approval')
    })
    const result = await service.request(request())
    assert.deepEqual(result, {
      error:
        'Remote base environments require a supported Linux x64 or arm64 target; detected linux/riscv64. No local fallback was used.'
    })
  } finally {
    fixture.cleanup()
  }
})

test('remote env_request reports a missing micromamba without installing or falling back locally', async () => {
  const fixture = createRemoteRuntimeFixture()
  try {
    writeFileSync(join(fixture.localAnchor, 'sentinel.txt'), 'untouched')
    const service = new RemoteEnvironmentService({
      micromambaVersion: 'test',
      openWorkspace: async () => fixture.workspace,
      confirm: async () => true
    })

    const result = await service.request(request())

    assert.ok('error' in result)
    assert.match(result.error, /Settings.+Install micromamba/u)
    assert.match(result.error, /did not fall back.+locally/u)
    assert.equal(readFileSync(join(fixture.localAnchor, 'sentinel.txt'), 'utf8'), 'untouched')
    assert.equal(
      existsSync(join(fixture.runtimeRoot, 'bin', 'micromamba-test', 'micromamba')),
      false
    )
  } finally {
    fixture.cleanup()
  }
})

test('remote env_request decline keeps the read-only preflight from writing anything', async () => {
  const fixture = createRemoteRuntimeFixture()
  try {
    installFakeMicromamba(fixture)
    const before = readdirSync(fixture.runtimeRoot, { recursive: true }).sort()
    const service = new RemoteEnvironmentService({
      micromambaVersion: 'test',
      openWorkspace: async () => fixture.workspace,
      confirm: async () => false
    })

    assert.deepEqual(await service.request(request()), { declined: true })
    assert.deepEqual(readdirSync(fixture.runtimeRoot, { recursive: true }).sort(), before)
  } finally {
    fixture.cleanup()
  }
})

test(
  'remote env_request cancellation while awaiting approval leaves the runtime untouched',
  {
    timeout: 15_000
  },
  async () => {
    const fixture = createRemoteRuntimeFixture()
    const prompted = Promise.withResolvers<void>()
    const confirmation = Promise.withResolvers<boolean>()
    try {
      installFakeMicromamba(fixture)
      const before = readdirSync(fixture.runtimeRoot, { recursive: true }).sort()
      const service = new RemoteEnvironmentService({
        micromambaVersion: 'test',
        openWorkspace: async () => fixture.workspace,
        confirm: () => {
          prompted.resolve()
          return confirmation.promise
        }
      })

      const pending = service.request(request())
      await prompted.promise
      service.cancel({ requestId: 'environment-request-1' })
      assert.deepEqual(await pending, { error: 'Remote environment creation cancelled' })
      confirmation.resolve(true)
      assert.deepEqual(readdirSync(fixture.runtimeRoot, { recursive: true }).sort(), before)
    } finally {
      confirmation.resolve(false)
      fixture.cleanup()
    }
  }
)

test(
  'remote env_request rechecks cumulative packages after waiting for approval',
  {
    timeout: 15_000
  },
  async () => {
    const fixture = createRemoteRuntimeFixture()
    const prompted = Promise.withResolvers<void>()
    const confirmation = Promise.withResolvers<boolean>()
    try {
      installFakeMicromamba(fixture)
      const service = new RemoteEnvironmentService({
        micromambaVersion: 'test',
        openWorkspace: async () => fixture.workspace,
        confirm: ({ packages }) => {
          if (!packages.includes('six')) return Promise.resolve(true)
          prompted.resolve()
          return confirmation.promise
        },
        resolveBasePackages: async () => ['python=3.12']
      })

      const pending = service.request(request())
      await prompted.promise
      const other = await service.request(
        request({ requestId: 'concurrent', packages: ['pandas'] })
      )
      assert.ok('envId' in other)
      confirmation.resolve(true)
      const approved = await pending
      assert.ok('ref' in approved)
      const rebound = await service.bindSession({
        runtimeSessionId: 'runtime-1',
        ref: approved.ref
      })
      assert.deepEqual(rebound.packages, ['python=3.12', 'pandas', 'six'])
    } finally {
      confirmation.resolve(false)
      fixture.cleanup()
    }
  }
)

test('remote environment binding returns only the server prefix', async () => {
  const fixture = createRemoteRuntimeFixture()
  try {
    installFakeMicromamba(fixture)
    const service = new RemoteEnvironmentService({
      micromambaVersion: 'test',
      openWorkspace: async () => fixture.workspace,
      confirm: async () => true
    })
    const created = await service.request(request())
    assert.ok('ref' in created)

    const bound = await service.bindSession({
      runtimeSessionId: 'runtime-1',
      ref: created.ref,
      agent: 'RemoteAgent',
      cwd: fixture.localAnchor
    })

    assert.equal(bound.ref, created.ref)
    assert.equal(
      (bound.variables as Record<string, string>).CONDA_PREFIX,
      join(fixture.runtimeRoot, 'envs', created.envId)
    )
    assert.doesNotMatch(JSON.stringify(bound), new RegExp(escapeRegExp(fixture.localAnchor)))
    await fixture.workspace.runtimeHost.fs.remove(
      join('envs', created.envId, '.phi-remote-env.json')
    )
    const incomplete = await service.bindSession({
      runtimeSessionId: 'runtime-1',
      ref: created.ref,
      agent: 'RemoteAgent',
      cwd: fixture.localAnchor
    })
    assert.ok('notReady' in incomplete)
  } finally {
    fixture.cleanup()
  }
})

test('remote env_request enforces its server timeout', async () => {
  const fixture = createRemoteRuntimeFixture()
  try {
    const binary = installFakeMicromamba(fixture)
    writeFileSync(binary, '#!/bin/sh\nsleep 30\n')
    const service = new RemoteEnvironmentService({
      micromambaVersion: 'test',
      openWorkspace: async () => fixture.workspace,
      confirm: async () => true,
      timeoutMs: 100
    })

    const result = await service.request(request())

    assert.ok('error' in result)
    assert.match(result.error, /timed out/u)
  } finally {
    fixture.cleanup()
  }
})

test('remote env_request preserves the slow-server runtime-root retry guidance', async () => {
  const service = new RemoteEnvironmentService({
    micromambaVersion: 'test',
    openWorkspace: async () => {
      throw new Error('服务器响应慢，运行时根目录检查超时，请稍后重试。')
    },
    confirm: async () => true
  })

  const result = await service.request(request())

  assert.ok('error' in result)
  assert.match(result.error, /服务器响应慢.*稍后重试/u)
})

test('remote env_request turns conda connectivity failures into an actionable English error', async () => {
  const fixture = createRemoteRuntimeFixture()
  try {
    installFakeMicromamba(fixture, 'test', 'offline')
    const service = new RemoteEnvironmentService({
      micromambaVersion: 'test',
      openWorkspace: async () => fixture.workspace,
      confirm: async () => true
    })

    const result = await service.request(request())

    assert.ok('error' in result)
    assert.match(result.error, /cannot reach the conda/u)
    assert.match(result.error, /local cache cannot satisfy/u)
    assert.match(result.error, /mirror/u)
    assert.match(result.error, /machine with network access/u)
    const calls = readFakeMicromambaInvocations(fixture)
    assert.equal(calls.length, 2)
    assert.equal(calls[0]?.argv.includes('--offline'), false)
    assert.equal(calls[1]?.argv.includes('--offline'), true)
    assert.equal(existsSync(join(fixture.localAnchor, '.phi')), false)
  } finally {
    fixture.cleanup()
  }
})

test('remote env_request retries once offline and reports a sufficient Phi cache', async () => {
  const fixture = createRemoteRuntimeFixture()
  try {
    installFakeMicromamba(fixture, 'test', 'cached-offline')
    const service = new RemoteEnvironmentService({
      micromambaVersion: 'test',
      openWorkspace: async () => fixture.workspace,
      confirm: async () => true
    })

    const result = await service.request(request({ requestId: 'cached-offline' }))

    assert.ok('envId' in result)
    assert.equal(result.notice, 'Used the local cache')
    const calls = readFakeMicromambaInvocations(fixture)
    assert.equal(calls.length, 2)
    assert.equal(calls[0]?.argv.includes('--offline'), false)
    assert.equal(calls[1]?.argv.filter((arg) => arg === '--offline').length, 1)
    assert.ok((calls[1]?.argv.indexOf('--offline') ?? -1) < (calls[1]?.argv.indexOf('six') ?? -1))
  } finally {
    fixture.cleanup()
  }
})

test('remote env_request diagnoses a silent quota failure during its offline retry', async () => {
  const fixture = createRemoteRuntimeFixture()
  try {
    const binary = installFakeMicromamba(fixture)
    writeFileSync(
      binary,
      `#!/bin/sh
set -eu
printf '%s\\n' "$*" >> "\${MAMBA_ROOT_PREFIX:?}/offline-retry-calls.log"
case " $* " in
  *" --offline "*) exit 1 ;;
esac
printf 'Could not resolve host: conda.anaconda.org\\n' >&2
exit 7
`
    )
    chmodSync(binary, 0o755)
    const service = new RemoteEnvironmentService({
      micromambaVersion: 'test',
      openWorkspace: async () => fixture.workspace,
      confirm: async () => true,
      writeProbeFailure: 'quota-exceeded'
    })

    const result = await service.request(request({ requestId: 'offline-silent-quota' }))

    assert.ok('error' in result)
    assert.match(result.error, /Disk space or the file count quota is exhausted/u)
    assert.doesNotMatch(result.error, /local cache cannot satisfy/u)
    const calls = readFileSync(join(fixture.runtimeRoot, 'offline-retry-calls.log'), 'utf8')
      .trim()
      .split('\n')
    assert.equal(calls.length, 2)
    assert.match(calls[1] ?? '', /--offline.*six/u)
  } finally {
    fixture.cleanup()
  }
})

test('remote env_request diagnoses a silent quota failure and cleans its write probe', async () => {
  const fixture = createRemoteRuntimeFixture()
  try {
    installFakeMicromamba(fixture, 'test', 'silent')
    const run = fixture.workspace.projectHost.exec.run
    const probeLimits: Array<{ timeoutMs?: number; maxOutputBytes?: number }> = []
    fixture.workspace.projectHost.exec.run = (command, options) => {
      if (command[0] === 'sh' && command[2]?.includes('.phi-write-probe')) {
        probeLimits.push({
          timeoutMs: options.timeoutMs,
          maxOutputBytes: options.maxOutputBytes
        })
      }
      return run(command, options)
    }
    const service = new RemoteEnvironmentService({
      micromambaVersion: 'test',
      openWorkspace: async () => fixture.workspace,
      confirm: async () => true,
      writeProbeFailure: 'quota-exceeded'
    })

    const result = await service.request(request({ requestId: 'silent-quota' }))

    assert.ok('error' in result)
    assert.match(result.error, /Disk space or the file count quota is exhausted/u)
    assert.match(result.error, /Settings → Remote Hosts/u)
    assert.deepEqual(probeLimits, [{ timeoutMs: 10_000, maxOutputBytes: 32 * 1024 }])
    assert.equal(
      readdirSync(fixture.runtimeRoot).some((name) => name.startsWith('.phi-write-probe-')),
      false
    )
  } finally {
    fixture.cleanup()
  }
})

test('remote env_request cancellation terminates the server command', async () => {
  const fixture = createRemoteRuntimeFixture()
  try {
    const binary = installFakeMicromamba(fixture)
    writeFileSync(binary, '#!/bin/sh\nsleep 30\n')
    const service = new RemoteEnvironmentService({
      micromambaVersion: 'test',
      openWorkspace: async () => fixture.workspace,
      confirm: async () => true,
      timeoutMs: 60_000
    })
    const pending = service.request(request())
    setTimeout(() => service.cancel({ requestId: 'environment-request-1' }), 80)

    const result = await pending

    assert.ok('error' in result)
    assert.match(result.error, /cancelled/u)
  } finally {
    fixture.cleanup()
  }
})

test('remote env_request normalizes allowlisted channel prefixes and rejects disallowed prefixes or pip', async () => {
  const fixture = createRemoteRuntimeFixture()
  try {
    installFakeMicromamba(fixture)
    let seenConfirmPackages: readonly string[] = []
    const service = new RemoteEnvironmentService({
      micromambaVersion: 'test',
      openWorkspace: async () => fixture.workspace,
      confirm: async (req) => {
        seenConfirmPackages = req.packages
        return true
      },
      resolveBasePackages: async () => ['python=3.12', 'six']
    })

    for (const [bad, pattern] of [
      [['defaults::numpy'], /channel prefixes/u],
      [['anaconda::numpy'], /channel prefixes/u],
      [['https://example.com::pkg'], /channel prefixes/u],
      [['::numpy'], /channel prefixes/u],
      [['conda-forge::bioconda::pkg'], /invalid conda match spec/u],
      [['conda-forge::'], /invalid conda match spec/u],
      [['conda-forge::pip'], /pip/u],
      [['bioconda::pip'], /pip/u],
      [['conda-forge::pip>=24'], /pip/u],
      [['PIP'], /pip/u],
      [[''], /invalid conda match spec/u],
      [['   '], /invalid conda match spec/u]
    ] as const) {
      const rejected = await service.request(request({ requestId: `bad-${bad[0]}`, packages: bad }))
      assert.ok('error' in rejected, JSON.stringify({ bad, rejected }))
      assert.match(rejected.error, pattern)
    }
    assert.equal(existsSync(join(fixture.runtimeRoot, 'micromamba-invocations.log')), false)

    const ok = await service.request(
      request({
        requestId: 'normalized-ok',
        packages: [
          '  conda-forge::openpyxl  ',
          'bioconda::bioconductor-deseq2',
          'CONDA-FORGE::numpy>=1.26',
          'six'
        ]
      })
    )
    assert.ok('envId' in ok, JSON.stringify(ok))
    assert.deepEqual(seenConfirmPackages, ['openpyxl', 'bioconductor-deseq2', 'numpy>=1.26', 'six'])
    assert.deepEqual(ok.added, ['openpyxl', 'bioconductor-deseq2', 'numpy>=1.26', 'six'])
    const [invocation] = readFakeMicromambaInvocations(fixture)
    assert.ok(invocation)
    assert.equal(
      invocation.argv.some((arg) => arg.includes('::')),
      false
    )
    assert.deepEqual(
      invocation.argv.slice(-4),
      ['python=3.12', 'six', 'openpyxl', 'bioconductor-deseq2', 'numpy>=1.26'].slice(-4)
    )
  } finally {
    fixture.cleanup()
  }
})

test('remote bindSession auto-builds a missing plugin: environment when pluginId is provided', async () => {
  const fixture = createRemoteRuntimeFixture()
  try {
    installFakeMicromamba(fixture)
    const confirmCalls: Array<{ environment: string; packages: readonly string[] }> = []
    let allowConfirm = true
    let openCount = 0
    let pluginPackages = ['r-base=4.4', 'bioconductor-deseq2']
    const service = new RemoteEnvironmentService({
      micromambaVersion: 'test',
      openWorkspace: async () => {
        openCount += 1
        return fixture.workspace
      },
      confirm: async (req) => {
        confirmCalls.push({ environment: req.environment, packages: req.packages })
        return allowConfirm
      },
      resolveBaseEnvironment: async (ref, pluginId) => {
        assert.equal(ref, 'plugin:bulk-rna-seq')
        assert.equal(pluginId, 'plugin:bulk-rna-seq')
        return {
          packages: pluginPackages,
          channels: ['conda-forge', 'bioconda']
        }
      }
    })

    // Declining confirmation returns notReady with a diagnostic message instead of crashing.
    allowConfirm = false
    const declined = await service.bindSession({
      runtimeSessionId: 'runtime-1',
      ref: 'plugin:bulk-rna-seq',
      pluginId: 'plugin:bulk-rna-seq',
      agent: 'BulkRnaSeq',
      cwd: fixture.localAnchor
    })
    assert.ok('notReady' in declined)
    assert.equal(openCount, 1)
    assert.match(
      (declined.notReady as { message: string }).message,
      /用户取消了远程环境 plugin:bulk-rna-seq 的构建/
    )

    // Approving confirmation builds and binds the plugin environment within one workspace open.
    allowConfirm = true
    const bound = await service.bindSession({
      runtimeSessionId: 'runtime-1',
      ref: 'plugin:bulk-rna-seq',
      pluginId: 'plugin:bulk-rna-seq',
      agent: 'BulkRnaSeq',
      cwd: fixture.localAnchor
    })
    assert.equal(openCount, 2)
    assert.equal(bound.ref, 'plugin:bulk-rna-seq')
    assert.ok(typeof bound.envId === 'string' && bound.envId.length === 64)
    assert.equal(
      (bound.variables as Record<string, string>).CONDA_PREFIX,
      join(fixture.runtimeRoot, 'envs', bound.envId as string)
    )
    assert.equal(confirmCalls.length, 2)

    // Subsequent bindSession reuses the ready remote plugin environment without re-prompting.
    const reused = await service.bindSession({
      runtimeSessionId: 'runtime-1',
      ref: 'plugin:bulk-rna-seq',
      pluginId: 'plugin:bulk-rna-seq',
      agent: 'BulkRnaSeq',
      cwd: fixture.localAnchor
    })
    assert.equal(openCount, 3)
    assert.equal(reused.envId, bound.envId)
    assert.equal(confirmCalls.length, 2)

    // Upgrading the plugin's package spec rebuilds and binds the updated environment instead of returning stale env.
    pluginPackages = ['r-base=4.4', 'bioconductor-deseq2', 'bioconductor-edger']
    const upgraded = await service.bindSession({
      runtimeSessionId: 'runtime-1',
      ref: 'plugin:bulk-rna-seq',
      pluginId: 'plugin:bulk-rna-seq',
      agent: 'BulkRnaSeq',
      cwd: fixture.localAnchor
    })
    assert.equal(openCount, 4)
    assert.equal(confirmCalls.length, 3)
    assert.ok(typeof upgraded.envId === 'string' && upgraded.envId !== bound.envId)
    assert.deepEqual(upgraded.packages, pluginPackages)
  } finally {
    fixture.cleanup()
  }
})

test('remote bindSession auto-builds missing phi: base environments and uses confirmBuild when provided', async () => {
  const fixture = createRemoteRuntimeFixture()
  try {
    installFakeMicromamba(fixture)
    const buildConfirms: Array<{ ref: string; agent?: string; packages: readonly string[] }> = []
    let requestConfirmCount = 0
    const service = new RemoteEnvironmentService({
      micromambaVersion: 'test',
      openWorkspace: async () => fixture.workspace,
      confirm: async () => {
        requestConfirmCount += 1
        return true
      },
      confirmBuild: async (req) => {
        buildConfirms.push({ ref: req.ref, agent: req.agent, packages: req.packages })
        return true
      },
      resolveBaseEnvironment: async (ref, pluginId) => {
        assert.equal(ref, 'phi:r@1')
        assert.equal(pluginId, undefined)
        return {
          packages: ['r-base=4.4'],
          channels: ['conda-forge']
        }
      }
    })

    const bound = await service.bindSession({
      runtimeSessionId: 'runtime-1',
      ref: 'phi:r@1',
      agent: 'Statistics',
      cwd: fixture.localAnchor
    })
    assert.equal(bound.ref, 'phi:r@1')
    assert.ok(typeof bound.envId === 'string' && bound.envId.length === 64)
    assert.equal(requestConfirmCount, 0)
    assert.deepEqual(buildConfirms, [
      { ref: 'phi:r@1', agent: 'Statistics', packages: ['r-base=4.4'] }
    ])

    // Subsequent bindSession reuses the ready phi: environment without re-prompting.
    const reused = await service.bindSession({
      runtimeSessionId: 'runtime-1',
      ref: 'phi:r@1',
      agent: 'Statistics',
      cwd: fixture.localAnchor
    })
    assert.equal(reused.envId, bound.envId)
    assert.equal(buildConfirms.length, 1)
    assert.equal(requestConfirmCount, 0)
  } finally {
    fixture.cleanup()
  }
})

test('remote bindSession installs CRAN sourcePackages after micromamba create, reuses, and rebuilds on spec change', async () => {
  const fixture = createRemoteRuntimeFixture()
  try {
    const createTarball = (pkgName: string, version: string): { sha256: string } => {
      const stageDir = join(fixture.root, `src-stage-${pkgName}-${version}`)
      const pkgDir = join(stageDir, pkgName)
      mkdirSync(pkgDir, { recursive: true })
      writeFileSync(
        join(pkgDir, 'DESCRIPTION'),
        `Package: ${pkgName}\nVersion: ${version}\nTitle: Test package\n`
      )
      const sourcesDir = join(fixture.runtimeRoot, 'sources')
      mkdirSync(sourcesDir, { recursive: true })
      const tmpArchive = join(stageDir, `${pkgName}_${version}.tar.gz`)
      const tar = spawnSync('tar', ['-czf', tmpArchive, '-C', stageDir, pkgName], {
        encoding: 'utf8'
      })
      assert.equal(tar.status, 0, tar.stderr)
      const sha256 = createHash('sha256').update(readFileSync(tmpArchive)).digest('hex')
      copyFileSync(tmpArchive, join(sourcesDir, sha256))
      return { sha256 }
    }

    const v1 = createTarball('tidyestimate', '1.1.1')
    const v2 = createTarball('tidyestimate', '1.1.2')

    const rLogPath = join(fixture.root, 'fake-r-install.log')
    const mmPath = installFakeMicromamba(fixture)
    const originalMm = readFileSync(mmPath, 'utf8')
    const customRunHandler = `if [ "$command_name" = run ]; then
  [ "$1" = -p ]
  prefix="$2"
  shift 2
  if [ "$1" = "R" ] && [ "$2" = "CMD" ] && [ "$3" = "INSTALL" ]; then
    pkg_dir=""
    for arg in "$@"; do pkg_dir="$arg"; done
    ver=$(sed -n 's/^Version:[[:space:]]*//p' "$pkg_dir/DESCRIPTION" | head -n 1)
    pkg=$(sed -n 's/^Package:[[:space:]]*//p' "$pkg_dir/DESCRIPTION" | head -n 1)
    mkdir -p "$prefix/.fake-r-lib"
    printf '%s' "$ver" > "$prefix/.fake-r-lib/$pkg"
    printf 'INSTALL %s %s\\n' "$pkg" "$ver" >> "${rLogPath}"
    exit 0
  fi
  if [ "$1" = "Rscript" ]; then
    shift
    while [ "$#" -gt 0 ] && [ "$1" != "-e" ]; do shift; done
    [ "$1" = "-e" ]
    pkg=$(printf '%s' "$2" | sed -n 's/.*packageVersion("\\([^"]*\\)").*/\\1/p')
    cat "$prefix/.fake-r-lib/$pkg"
    exit 0
  fi
  exec "$@"
fi`
    writeFileSync(
      mmPath,
      originalMm.replace(
        'if [ "$command_name" = run ]; then\n  [ "$1" = -p ]\n  shift 2\n  exec "$@"\nfi',
        customRunHandler
      )
    )
    chmodSync(mmPath, 0o755)

    let activeVersion: 'v1' | 'v2' = 'v1'
    const service = new RemoteEnvironmentService({
      openWorkspace: async () => fixture.workspace,
      micromambaVersion: 'test',
      confirm: async () => true,
      confirmBuild: async () => true,
      resolveBaseEnvironment: async () => ({
        packages: ['r-base=4.5'],
        channels: ['conda-forge', 'bioconda'],
        sourcePackages: [
          {
            language: 'r',
            name: 'tidyestimate',
            source: 'cran',
            ref: activeVersion === 'v1' ? '1.1.1' : '1.1.2',
            sha256: activeVersion === 'v1' ? v1.sha256 : v2.sha256
          }
        ]
      })
    })

    const progressEvents: EnvSetupState[] = []
    setEnvSetupBroadcaster((state) => progressEvents.push(state))
    let bound1: Record<string, unknown>
    try {
      bound1 = await service.bindSession({
        runtimeSessionId: 'runtime-1',
        ref: 'plugin:bulk-rna-seq',
        pluginId: 'bulk-rna-seq',
        agent: 'BulkRnaSeq',
        cwd: fixture.localAnchor
      })
    } finally {
      setEnvSetupBroadcaster(undefined)
    }
    assert.equal(bound1.ref, 'plugin:bulk-rna-seq')
    assert.ok(typeof bound1.envId === 'string' && bound1.envId.length === 64)
    assert.equal(readFileSync(rLogPath, 'utf8').trim(), 'INSTALL tidyestimate 1.1.1')
    assert.ok(
      progressEvents.some(
        (ev) =>
          ev.stage === 'preparing' &&
          ev.runtime === 'r' &&
          ev.envName === 'plugin:bulk-rna-seq' &&
          ev.message.includes('conda packages')
      )
    )
    assert.ok(
      progressEvents.some(
        (ev) =>
          ev.stage === 'preparing' &&
          ev.runtime === 'r' &&
          ev.message.includes('tidyestimate (1/1)')
      )
    )
    assert.ok(
      progressEvents.some(
        (ev) => ev.stage === 'done' && ev.percent === 100 && ev.envName === 'plugin:bulk-rna-seq'
      )
    )

    // Marker persists sourcePackages and describeReadyInWorkspace accepts the digest.
    const markerPath = join(
      fixture.runtimeRoot,
      'envs',
      String(bound1.envId),
      '.phi-remote-env.json'
    )
    const marker = JSON.parse(readFileSync(markerPath, 'utf8')) as {
      sourcePackages?: Array<{ name: string; ref: string; sha256: string }>
    }
    assert.equal(marker.sourcePackages?.[0]?.name, 'tidyestimate')
    assert.equal(marker.sourcePackages?.[0]?.ref, '1.1.1')

    const described = await service.describeReadyInWorkspace(
      'plugin:bulk-rna-seq',
      fixture.workspace
    )
    assert.equal(described?.environmentId, bound1.envId)

    // Second bindSession with identical sourcePackages reuses without re-installing.
    const boundReuse = await service.bindSession({
      runtimeSessionId: 'runtime-1',
      ref: 'plugin:bulk-rna-seq',
      pluginId: 'bulk-rna-seq',
      agent: 'BulkRnaSeq',
      cwd: fixture.localAnchor
    })
    assert.equal(boundReuse.envId, bound1.envId)
    assert.equal(readFileSync(rLogPath, 'utf8').trim(), 'INSTALL tidyestimate 1.1.1')

    // Upgrading sourcePackages triggers a rebuild with a new envId.
    activeVersion = 'v2'
    const bound2 = await service.bindSession({
      runtimeSessionId: 'runtime-1',
      ref: 'plugin:bulk-rna-seq',
      pluginId: 'bulk-rna-seq',
      agent: 'BulkRnaSeq',
      cwd: fixture.localAnchor
    })
    assert.ok(typeof bound2.envId === 'string' && bound2.envId.length === 64)
    assert.notEqual(bound2.envId, bound1.envId)
    assert.equal(
      readFileSync(rLogPath, 'utf8').trim(),
      'INSTALL tidyestimate 1.1.1\nINSTALL tidyestimate 1.1.2'
    )
  } finally {
    fixture.cleanup()
  }
})

test('remote bindSession does not write ready marker when a sourcePackage fails R CMD INSTALL', async () => {
  const fixture = createRemoteRuntimeFixture()
  try {
    const stageDir = join(fixture.root, 'src-stage-fail')
    const pkgDir = join(stageDir, 'gelnet')
    mkdirSync(pkgDir, { recursive: true })
    writeFileSync(join(pkgDir, 'DESCRIPTION'), 'Package: gelnet\nVersion: 1.2.1\n')
    const sourcesDir = join(fixture.runtimeRoot, 'sources')
    mkdirSync(sourcesDir, { recursive: true })
    const tmpArchive = join(stageDir, 'gelnet_1.2.1.tar.gz')
    const tar = spawnSync('tar', ['-czf', tmpArchive, '-C', stageDir, 'gelnet'], {
      encoding: 'utf8'
    })
    assert.equal(tar.status, 0, tar.stderr)
    const sha256 = createHash('sha256').update(readFileSync(tmpArchive)).digest('hex')
    copyFileSync(tmpArchive, join(sourcesDir, sha256))

    const mmPath = installFakeMicromamba(fixture)
    const originalMm = readFileSync(mmPath, 'utf8')
    writeFileSync(
      mmPath,
      originalMm.replace(
        'if [ "$command_name" = run ]; then\n  [ "$1" = -p ]\n  shift 2\n  exec "$@"\nfi',
        'if [ "$command_name" = run ]; then\n  echo "ERROR: dependency \'Matrix\' is not available for package \'gelnet\'" >&2\n  exit 1\nfi'
      )
    )
    chmodSync(mmPath, 0o755)

    const service = new RemoteEnvironmentService({
      openWorkspace: async () => fixture.workspace,
      micromambaVersion: 'test',
      confirm: async () => true,
      confirmBuild: async () => true,
      resolveBaseEnvironment: async () => ({
        packages: ['r-base=4.5'],
        channels: ['conda-forge'],
        sourcePackages: [
          {
            language: 'r',
            name: 'gelnet',
            source: 'cran',
            ref: '1.2.1',
            sha256
          }
        ]
      })
    })

    const bound = await service.bindSession({
      runtimeSessionId: 'runtime-1',
      ref: 'plugin:bulk-rna-seq',
      pluginId: 'bulk-rna-seq',
      agent: 'BulkRnaSeq',
      cwd: fixture.localAnchor
    })
    assert.ok(bound.notReady && typeof bound.notReady === 'object')
    const message = (bound.notReady as { message: string }).message
    assert.match(message, /source package gelnet: missing dependency Matrix/u)

    // Ensure no ready marker was published and the partial prefix was cleaned up.
    const envsDir = join(fixture.runtimeRoot, 'envs')
    if (existsSync(envsDir)) {
      for (const entry of readdirSync(envsDir)) {
        if (entry === 'aliases') continue
        assert.equal(
          existsSync(join(envsDir, entry)),
          false,
          `failed build must clean up partial prefix for ${entry}`
        )
      }
    }
  } finally {
    fixture.cleanup()
  }
})

test('remote bindSession reuses an existing host-level envId across projects without re-confirming and deduplicates parallel confirmations', async () => {
  const fixture = createRemoteRuntimeFixture()
  try {
    installFakeMicromamba(fixture)
    let confirmCount = 0
    let releaseConfirm: (() => void) | undefined
    const confirmReady = new Promise<void>((resolve) => {
      releaseConfirm = resolve
    })
    const service = new RemoteEnvironmentService({
      openWorkspace: async (runtimeSessionId) => ({
        ...fixture.workspace,
        projectRoot:
          runtimeSessionId === 'runtime-project-b'
            ? `${fixture.workspace.projectRoot}-b`
            : fixture.workspace.projectRoot
      }),
      micromambaVersion: 'test',
      confirm: async () => true,
      confirmBuild: async () => {
        confirmCount += 1
        await confirmReady
        return true
      },
      resolveBaseEnvironment: async () => ({
        packages: ['r-base=4.5'],
        channels: ['conda-forge']
      })
    })

    // Two parallel bindSession calls in the same session should only prompt once and build once.
    const firstPromise = service.bindSession({
      runtimeSessionId: 'runtime-project-a',
      ref: 'plugin:bulk-rna-seq',
      pluginId: 'bulk-rna-seq',
      agent: 'BulkRnaSeq',
      cwd: fixture.localAnchor
    })
    const secondPromise = service.bindSession({
      runtimeSessionId: 'runtime-project-a',
      ref: 'plugin:bulk-rna-seq',
      pluginId: 'bulk-rna-seq',
      agent: 'BulkRnaSeq',
      cwd: fixture.localAnchor
    })
    await new Promise((resolve) => setTimeout(resolve, 25))
    releaseConfirm?.()
    const [first, second] = await Promise.all([firstPromise, secondPromise])
    assert.equal(first.ref, 'plugin:bulk-rna-seq')
    assert.equal(second.envId, first.envId)
    assert.equal(confirmCount, 1)

    // A second project on the same remote host shares the built envId without prompting again.
    const projectB = await service.bindSession({
      runtimeSessionId: 'runtime-project-b',
      ref: 'plugin:bulk-rna-seq',
      pluginId: 'bulk-rna-seq',
      agent: 'BulkRnaSeq',
      cwd: fixture.localAnchor
    })
    assert.equal(projectB.ref, 'plugin:bulk-rna-seq')
    assert.equal(projectB.envId, first.envId)
    assert.equal(confirmCount, 1)
  } finally {
    fixture.cleanup()
  }
})

test('remote sourcePackages handles CRLF DESCRIPTION, unsets R_LIBS_USER, and passes --library when prefix R lib exists', async () => {
  const fixture = createRemoteRuntimeFixture()
  try {
    const stageDir = join(fixture.root, 'src-stage-crlf')
    const pkgDir = join(stageDir, 'gelnet')
    mkdirSync(pkgDir, { recursive: true })
    writeFileSync(
      join(pkgDir, 'DESCRIPTION'),
      'Package: gelnet\r\nVersion: 1.2.2\r\nTitle: CRLF package\r\n'
    )
    const sourcesDir = join(fixture.runtimeRoot, 'sources')
    mkdirSync(sourcesDir, { recursive: true })
    const tmpArchive = join(stageDir, 'gelnet_1.2.2.tar.gz')
    const tar = spawnSync('tar', ['-czf', tmpArchive, '-C', stageDir, 'gelnet'], {
      encoding: 'utf8'
    })
    assert.equal(tar.status, 0, tar.stderr)
    const sha256 = createHash('sha256').update(readFileSync(tmpArchive)).digest('hex')
    copyFileSync(tmpArchive, join(sourcesDir, sha256))

    const installArgsLog = join(fixture.root, 'install-args.log')
    const mmPath = installFakeMicromamba(fixture)
    const originalMm = readFileSync(mmPath, 'utf8')
    const customRunHandler = `if [ "$command_name" = run ]; then
  [ "$1" = -p ]
  prefix="$2"
  shift 2
  if [ "$1" = "R" ] && [ "$2" = "CMD" ] && [ "$3" = "INSTALL" ]; then
    printf 'R_LIBS_USER=%s R_ENVIRON_USER=%s R_MAKEVARS_USER=%s ARGS=%s\\n' "\${R_LIBS_USER:-}" "\${R_ENVIRON_USER:-}" "\${R_MAKEVARS_USER:-}" "$*" >> "${installArgsLog}"
    mkdir -p "$prefix/.fake-r-lib"
    printf '1.2.2' > "$prefix/.fake-r-lib/gelnet"
    exit 0
  fi
  if [ "$1" = "Rscript" ] && [ "$2" = "--vanilla" ] && [ "$3" = "-e" ]; then
    printf 'VERIFY_LIB=%s\\n' "\${5:-}" >> "${installArgsLog}"
    cat "$prefix/.fake-r-lib/gelnet"
    exit 0
  fi
  exit 92
fi`
    writeFileSync(
      mmPath,
      originalMm
        .replace(
          'mkdir -p "$prefix/conda-meta" "$prefix/bin"',
          'mkdir -p "$prefix/conda-meta" "$prefix/bin" "$prefix/lib/R/library"'
        )
        .replace(
          'if [ "$command_name" = run ]; then\n  [ "$1" = -p ]\n  shift 2\n  exec "$@"\nfi',
          customRunHandler
        )
    )
    chmodSync(mmPath, 0o755)

    const prevRLibsUser = process.env.R_LIBS_USER
    process.env.R_LIBS_USER = '/host/polluted/R/library'
    try {
      const service = new RemoteEnvironmentService({
        openWorkspace: async () => fixture.workspace,
        micromambaVersion: 'test',
        confirm: async () => true,
        confirmBuild: async () => true,
        resolveBaseEnvironment: async () => ({
          packages: ['r-base=4.5'],
          channels: ['conda-forge'],
          sourcePackages: [
            {
              language: 'r',
              name: 'gelnet',
              source: 'cran',
              ref: '1.2.2',
              sha256
            }
          ]
        })
      })
      const bound = await service.bindSession({
        runtimeSessionId: 'runtime-1',
        ref: 'plugin:bulk-rna-seq',
        pluginId: 'bulk-rna-seq',
        agent: 'BulkRnaSeq',
        cwd: fixture.localAnchor
      })
      assert.equal(bound.ref, 'plugin:bulk-rna-seq')
      const log = readFileSync(installArgsLog, 'utf8')
      assert.match(log, /^R_LIBS_USER= R_ENVIRON_USER=\/dev\/null R_MAKEVARS_USER=\/dev\/null /u)
      assert.ok(log.includes(`--library=${bound.prefix}/lib/R/library`))
      assert.ok(log.includes(`VERIFY_LIB=${bound.prefix}/lib/R/library`))
    } finally {
      if (prevRLibsUser === undefined) delete process.env.R_LIBS_USER
      else process.env.R_LIBS_USER = prevRLibsUser
    }
  } finally {
    fixture.cleanup()
  }
})

test('remote bindSession self-heals when an existing marker has malformed sourcePackages metadata', async () => {
  const fixture = createRemoteRuntimeFixture()
  try {
    installFakeMicromamba(fixture)
    const service = new RemoteEnvironmentService({
      openWorkspace: async () => fixture.workspace,
      micromambaVersion: 'test',
      confirm: async () => true,
      confirmBuild: async () => true,
      resolveBaseEnvironment: async () => ({
        packages: ['r-base=4.5'],
        channels: ['conda-forge']
      })
    })
    const initial = await service.bindSession({
      runtimeSessionId: 'runtime-1',
      ref: 'plugin:bulk-rna-seq',
      pluginId: 'bulk-rna-seq',
      agent: 'BulkRnaSeq',
      cwd: fixture.localAnchor
    })
    assert.ok(typeof initial.envId === 'string' && initial.envId.length === 64)

    // Corrupt marker with non-array sourcePackages; must not throw TypeError and must rebuild.
    const markerPath = join(
      fixture.runtimeRoot,
      'envs',
      String(initial.envId),
      '.phi-remote-env.json'
    )
    const marker = JSON.parse(readFileSync(markerPath, 'utf8')) as Record<string, unknown>
    marker.sourcePackages = [{ name: 'gelnet' }]
    writeFileSync(markerPath, `${JSON.stringify(marker)}\n`)

    const healed = await service.bindSession({
      runtimeSessionId: 'runtime-1',
      ref: 'plugin:bulk-rna-seq',
      pluginId: 'bulk-rna-seq',
      agent: 'BulkRnaSeq',
      cwd: fixture.localAnchor
    })
    assert.equal(healed.ref, 'plugin:bulk-rna-seq')
    assert.equal(healed.envId, initial.envId)
    const repaired = JSON.parse(readFileSync(markerPath, 'utf8')) as Record<string, unknown>
    assert.equal(repaired.sourcePackages, undefined)
  } finally {
    fixture.cleanup()
  }
})

test('remote bindSession joins an already in-flight build for the same envId without prompting again', async () => {
  const fixture = createRemoteRuntimeFixture()
  try {
    const mmPath = installFakeMicromamba(fixture)
    const originalMm = readFileSync(mmPath, 'utf8')
    writeFileSync(
      mmPath,
      originalMm.replace(
        'mkdir -p "$prefix/conda-meta" "$prefix/bin"',
        'sleep 0.4\n  mkdir -p "$prefix/conda-meta" "$prefix/bin"'
      )
    )
    chmodSync(mmPath, 0o755)

    let confirmCount = 0
    const joinerProjectRoot = `${fixture.workspace.projectRoot}-joiner`
    mkdirSync(joinerProjectRoot, { recursive: true })
    const service = new RemoteEnvironmentService({
      openWorkspace: async (runtimeSessionId) => ({
        ...fixture.workspace,
        projectRoot:
          runtimeSessionId === 'runtime-joiner' ? joinerProjectRoot : fixture.workspace.projectRoot
      }),
      micromambaVersion: 'test',
      confirm: async () => true,
      confirmBuild: async () => {
        confirmCount += 1
        return true
      },
      resolveBaseEnvironment: async () => ({
        packages: ['r-base=4.5'],
        channels: ['conda-forge']
      })
    })

    const builderPromise = service.bindSession({
      runtimeSessionId: 'runtime-builder',
      ref: 'plugin:bulk-rna-seq',
      pluginId: 'bulk-rna-seq',
      agent: 'BulkRnaSeq',
      cwd: fixture.localAnchor
    })
    // Wait until builder has passed confirmation and entered createEnvironment.
    await new Promise((resolve) => setTimeout(resolve, 150))
    const joinerPromise = service.bindSession({
      runtimeSessionId: 'runtime-joiner',
      ref: 'plugin:bulk-rna-seq',
      pluginId: 'bulk-rna-seq',
      agent: 'BulkRnaSeq',
      cwd: fixture.localAnchor
    })

    const [built, joined] = await Promise.all([builderPromise, joinerPromise])
    assert.equal(built.ref, 'plugin:bulk-rna-seq')
    assert.equal(joined.ref, 'plugin:bulk-rna-seq')
    assert.equal(joined.envId, built.envId)
    assert.equal(confirmCount, 1)
  } finally {
    fixture.cleanup()
  }
})

test('remote bindSession scopes activeBuilds and locks by hostId when two hosts share runtimeRoot', async () => {
  const fixtureA = createRemoteRuntimeFixture()
  const fixtureB = createRemoteRuntimeFixture()
  try {
    for (const fixture of [fixtureA, fixtureB]) {
      const mmPath = installFakeMicromamba(fixture)
      const originalMm = readFileSync(mmPath, 'utf8')
      writeFileSync(
        mmPath,
        originalMm.replace(
          'mkdir -p "$prefix/conda-meta" "$prefix/bin"',
          'sleep 0.3\n  mkdir -p "$prefix/conda-meta" "$prefix/bin"'
        )
      )
      chmodSync(mmPath, 0o755)
    }

    let confirmCount = 0
    const service = new RemoteEnvironmentService({
      openWorkspace: async (runtimeSessionId) => {
        const fixture = runtimeSessionId === 'runtime-a' ? fixtureA : fixtureB
        // Simulate two distinct SSH hosts that happen to have the same runtimeRoot string.
        // We override hostId while keeping each fixture's actual runtimeRoot for disk IO,
        // and verify activeBuilds does NOT cross-contaminate when hostId differs.
        return {
          ...fixture.workspace,
          hostId: runtimeSessionId === 'runtime-a' ? 'profile:gpu-a' : 'profile:gpu-b'
        }
      },
      micromambaVersion: 'test',
      confirm: async () => true,
      confirmBuild: async () => {
        confirmCount += 1
        return true
      },
      resolveBaseEnvironment: async () => ({
        packages: ['r-base=4.5'],
        channels: ['conda-forge']
      })
    })

    // Also verify identical runtimeRoot strings with different hostIds do not collide in buildLockKey.
    const hostAWork = { ...fixtureA.workspace, hostId: 'profile:gpu-a' }
    const hostBWork = { ...fixtureB.workspace, hostId: 'profile:gpu-b' }
    assert.notEqual(
      (service as unknown as { buildLockKey: (w: unknown, id: string) => string }).buildLockKey(
        { ...hostAWork, runtimeRoot: '/home/ubuntu/.phi/remote-runtime' },
        'env-1'
      ),
      (service as unknown as { buildLockKey: (w: unknown, id: string) => string }).buildLockKey(
        { ...hostBWork, runtimeRoot: '/home/ubuntu/.phi/remote-runtime' },
        'env-1'
      )
    )

    const [resA, resB] = await Promise.all([
      service.bindSession({
        runtimeSessionId: 'runtime-a',
        ref: 'plugin:bulk-rna-seq',
        pluginId: 'bulk-rna-seq',
        agent: 'BulkRnaSeq',
        cwd: fixtureA.localAnchor
      }),
      service.bindSession({
        runtimeSessionId: 'runtime-b',
        ref: 'plugin:bulk-rna-seq',
        pluginId: 'bulk-rna-seq',
        agent: 'BulkRnaSeq',
        cwd: fixtureB.localAnchor
      })
    ])
    assert.equal(resA.ref, 'plugin:bulk-rna-seq')
    assert.equal(resB.ref, 'plugin:bulk-rna-seq')
    assert.equal(confirmCount, 2)
  } finally {
    fixtureA.cleanup()
    fixtureB.cleanup()
  }
})

test('concurrent bindSession callers sharing a confirmation or active build do not duplicate a failed build and receive root error', async () => {
  const fixture = createRemoteRuntimeFixture()
  try {
    const mmPath = installFakeMicromamba(fixture)
    const originalMm = readFileSync(mmPath, 'utf8')
    writeFileSync(
      mmPath,
      originalMm.replace(
        'mkdir -p "$prefix/conda-meta" "$prefix/bin"',
        'sleep 0.35\n  echo "libmamba solver error: unsatisfiable spec" >&2\n  exit 1'
      )
    )
    chmodSync(mmPath, 0o755)

    let confirmCount = 0
    const service = new RemoteEnvironmentService({
      openWorkspace: async (runtimeSessionId) => ({
        ...fixture.workspace,
        hostId: 'profile:gpu-fail',
        projectRoot:
          runtimeSessionId === 'runtime-late-joiner'
            ? `${fixture.workspace.projectRoot}-late`
            : fixture.workspace.projectRoot
      }),
      micromambaVersion: 'test',
      confirm: async () => true,
      confirmBuild: async () => {
        confirmCount += 1
        await new Promise((resolve) => setTimeout(resolve, 50))
        return true
      },
      resolveBaseEnvironment: async () => ({
        packages: ['r-base=4.5'],
        channels: ['conda-forge']
      })
    })

    // Two concurrent callers share the same confirmation batch.
    const firstPromise = service.bindSession({
      runtimeSessionId: 'runtime-1',
      ref: 'plugin:bulk-rna-seq',
      pluginId: 'bulk-rna-seq',
      agent: 'BulkRnaSeq',
      cwd: fixture.localAnchor
    })
    const secondPromise = service.bindSession({
      runtimeSessionId: 'runtime-1',
      ref: 'plugin:bulk-rna-seq',
      pluginId: 'bulk-rna-seq',
      agent: 'BulkRnaSeq',
      cwd: fixture.localAnchor
    })
    // A third caller arrives mid-build and joins via activeBuilds.
    await new Promise((resolve) => setTimeout(resolve, 150))
    const thirdPromise = service.bindSession({
      runtimeSessionId: 'runtime-late-joiner',
      ref: 'plugin:bulk-rna-seq',
      pluginId: 'bulk-rna-seq',
      agent: 'BulkRnaSeq',
      cwd: fixture.localAnchor
    })

    const [first, second, third] = await Promise.all([firstPromise, secondPromise, thirdPromise])
    assert.equal(confirmCount, 1)
    const createCalls = readFakeMicromambaInvocations(fixture).filter((inv) =>
      inv.argv.includes('create')
    )
    assert.equal(createCalls.length, 1, 'failed build must not be duplicated by waiting callers')
    for (const outcome of [first, second, third]) {
      const notReady = outcome.notReady as { message?: string } | undefined
      assert.ok(notReady, 'expected notReady outcome')
      assert.match(notReady.message ?? '', /unsatisfiable spec/i)
    }
  } finally {
    fixture.cleanup()
  }
})

test('remote bindSession self-heals a stale non-conda directory left at the target prefix', async () => {
  const fixture = createRemoteRuntimeFixture()
  try {
    const mmPath = installFakeMicromamba(fixture)
    const originalMm = readFileSync(mmPath, 'utf8')
    writeFileSync(
      mmPath,
      originalMm.replace(
        'mkdir -p "$prefix/conda-meta" "$prefix/bin"',
        'if [ -d "$prefix" ] && [ ! -d "$prefix/conda-meta" ]; then\n    echo "critical libmamba Non-conda folder exists at prefix" >&2\n    exit 1\n  fi\n  mkdir -p "$prefix/conda-meta" "$prefix/bin"'
      )
    )
    chmodSync(mmPath, 0o755)

    // Pre-create an unmarked non-conda directory at the exact target envId prefix.
    const envId = createHash('sha256')
      .update(
        JSON.stringify({
          packages: ['r-base=4.5'],
          channels: ['conda-forge', 'bioconda']
        })
      )
      .digest('hex')
    const stalePrefix = join(fixture.runtimeRoot, 'envs', envId)
    mkdirSync(stalePrefix, { recursive: true })
    writeFileSync(join(stalePrefix, 'leftover.tmp'), 'stale')

    const service = new RemoteEnvironmentService({
      openWorkspace: async () => fixture.workspace,
      micromambaVersion: 'test',
      confirm: async () => true,
      confirmBuild: async () => true,
      resolveBaseEnvironment: async () => ({
        packages: ['r-base=4.5'],
        channels: ['conda-forge']
      })
    })

    const bound = await service.bindSession({
      runtimeSessionId: 'runtime-1',
      ref: 'plugin:bulk-rna-seq',
      pluginId: 'bulk-rna-seq',
      agent: 'BulkRnaSeq',
      cwd: fixture.localAnchor
    })
    assert.equal(bound.ref, 'plugin:bulk-rna-seq')
    assert.equal(bound.envId, envId)
    assert.equal(existsSync(join(stalePrefix, 'leftover.tmp')), false)
    assert.equal(existsSync(join(stalePrefix, '.phi-remote-env.json')), true)
  } finally {
    fixture.cleanup()
  }
})

test('cross-project concurrent callers with separate confirmations do not re-run a failed in-flight build', async () => {
  const fixture = createRemoteRuntimeFixture()
  try {
    const mmPath = installFakeMicromamba(fixture)
    const originalMm = readFileSync(mmPath, 'utf8')
    writeFileSync(
      mmPath,
      originalMm.replace(
        'mkdir -p "$prefix/conda-meta" "$prefix/bin"',
        'sleep 0.3\n  echo "libmamba solver error: cross-project unsatisfiable" >&2\n  exit 1'
      )
    )
    chmodSync(mmPath, 0o755)

    let resolveFirstConfirm!: (ok: boolean) => void
    let resolveSecondConfirm!: (ok: boolean) => void
    let markBothConfirmsOpen!: () => void
    const bothConfirmsOpen = new Promise<void>((resolve) => {
      markBothConfirmsOpen = resolve
    })
    let confirmIndex = 0
    const proj2Root = `${fixture.workspace.projectRoot}-proj2`
    mkdirSync(proj2Root, { recursive: true })
    const service = new RemoteEnvironmentService({
      openWorkspace: async (runtimeSessionId) => ({
        ...fixture.workspace,
        hostId: 'profile:gpu-shared',
        projectRoot:
          runtimeSessionId === 'runtime-proj-2' ? proj2Root : fixture.workspace.projectRoot
      }),
      micromambaVersion: 'test',
      confirm: async () => true,
      confirmBuild: async () => {
        confirmIndex += 1
        if (confirmIndex === 1) {
          return new Promise<boolean>((resolve) => {
            resolveFirstConfirm = resolve
          })
        }
        return new Promise<boolean>((resolve) => {
          resolveSecondConfirm = resolve
          markBothConfirmsOpen()
        })
      },
      resolveBaseEnvironment: async () => ({
        packages: ['r-base=4.5'],
        channels: ['conda-forge']
      })
    })

    const proj1 = service.bindSession({
      runtimeSessionId: 'runtime-proj-1',
      ref: 'plugin:bulk-rna-seq',
      pluginId: 'bulk-rna-seq',
      agent: 'BulkRnaSeq',
      cwd: fixture.localAnchor
    })
    // Project 2 opens its own confirmation dialog before Project 1 enters activeBuilds.
    const proj2 = service.bindSession({
      runtimeSessionId: 'runtime-proj-2',
      ref: 'plugin:bulk-rna-seq',
      pluginId: 'bulk-rna-seq',
      agent: 'BulkRnaSeq',
      cwd: fixture.localAnchor
    })
    // Wait deterministically until both confirmation dialogs are open, then approve BOTH
    // in the exact same tick so both enter createOrReuse simultaneously.
    await bothConfirmsOpen
    resolveFirstConfirm(true)
    resolveSecondConfirm(true)

    const [res1, res2] = await Promise.all([proj1, proj2])
    const createCalls = readFakeMicromambaInvocations(fixture).filter((inv) =>
      inv.argv.includes('create')
    )
    assert.equal(createCalls.length, 1, 'second project must not re-run a failed in-flight build')
    assert.match(
      (res1.notReady as { message?: string })?.message ?? '',
      /cross-project unsatisfiable/i
    )
    assert.match(
      (res2.notReady as { message?: string })?.message ?? '',
      /cross-project unsatisfiable/i
    )
  } finally {
    fixture.cleanup()
  }
})

test('remote env_request auto-installs micromamba when missing and hostProfileId is present', async () => {
  const fixture = createRemoteRuntimeFixture()
  try {
    let installCalls = 0
    const service = new RemoteEnvironmentService({
      micromambaVersion: 'test',
      openWorkspace: async () => ({
        ...fixture.workspace,
        hostProfileId: 'ssh-config:yzhang'
      }),
      confirm: async () => true,
      resolveBaseEnvironment: async () => ({
        packages: ['python=3.12'],
        channels: ['conda-forge']
      }),
      installMicromamba: async (hostProfileId, req) => {
        installCalls += 1
        assert.equal(hostProfileId, 'ssh-config:yzhang')
        assert.equal(req.runtimeRoot, fixture.workspace.runtimeRoot)
        if (!req.confirmedWarnings?.length) {
          return {
            status: 'needs-confirmation',
            warningCodes: ['shared-filesystem'],
            message: 'The runtime root has risks requiring confirmation.'
          } as Awaited<
            ReturnType<
              NonNullable<
                ConstructorParameters<typeof RemoteEnvironmentService>[0]['installMicromamba']
              >
            >
          >
        }
        assert.deepEqual(req.confirmedWarnings, ['shared-filesystem'])
        const installedPath = installFakeMicromamba(fixture)
        return {
          status: 'installed',
          installPath: installedPath,
          warningCodes: [],
          message: 'Installed fake micromamba'
        } as Awaited<
          ReturnType<
            NonNullable<
              ConstructorParameters<typeof RemoteEnvironmentService>[0]['installMicromamba']
            >
          >
        >
      }
    })
    const result = await service.request(request({ requestId: 'auto-install-micromamba' }))
    assert.equal(installCalls, 2)
    assert.ok('envId' in result, `unexpected result: ${JSON.stringify(result)}`)
  } finally {
    fixture.cleanup()
  }
})

test('resolveRemoteBaseEnvironmentFromDir reconciles unpinned pyproject.toml dependencies missing from uv.lock', async () => {
  const { resolveRemoteBaseEnvironmentFromDir } =
    await import('../src/main/agent/remote-runtime/base-environment')
  const { buildExpectedRecord } =
    await import('../src/main/agent/remote-runtime/environment-record')
  const fixture = createRemoteRuntimeFixture()
  try {
    const specDir = join(fixture.root, 'single-cell-spec')
    mkdirSync(specDir, { recursive: true })
    const uvLock = [
      'version = 1',
      'requires-python = "==3.12.*"',
      '',
      '[[package]]',
      'name = "phi-env-single-cell-scanpy"',
      'version = "0.1.0"',
      'source = { virtual = "." }',
      '',
      '[[package]]',
      'name = "anndata"',
      'version = "0.11.0"',
      'source = { registry = "https://pypi.org/simple" }',
      ''
    ].join('\n')
    const syncedPyproject = [
      '[project]',
      'name = "phi-env-single-cell"',
      'version = "0.1.0"',
      'requires-python = ">=3.12,<3.13"',
      'dependencies = ["anndata"]',
      ''
    ].join('\n')
    writeFileSync(join(specDir, 'uv.lock'), uvLock)
    writeFileSync(join(specDir, 'pyproject.toml'), syncedPyproject)

    const cleanBase = resolveRemoteBaseEnvironmentFromDir(
      specDir,
      'plugin:single-cell',
      'linux-x64'
    )
    assert.equal(cleanBase.unpinnedPyprojectDeps, undefined)
    const cleanRecord = buildExpectedRecord(
      fixture.workspace,
      {
        runtimeSessionId: 'rt-1',
        environment: 'plugin:single-cell',
        pluginId: 'single-cell',
        packages: [],
        reason: 'test'
      },
      cleanBase
    )
    assert.deepEqual(cleanRecord.added, [])

    const driftedPyproject = [
      '[project]',
      'name = "phi-env-single-cell"',
      'version = "0.1.0"',
      'requires-python = ">=3.12,<3.13"',
      'dependencies = ["anndata", "click", "statsmodels>=0.14"] # drift comment',
      ''
    ].join('\n')
    writeFileSync(join(specDir, 'pyproject.toml'), driftedPyproject)
    const driftedBase = resolveRemoteBaseEnvironmentFromDir(
      specDir,
      'plugin:single-cell',
      'linux-x64'
    )
    assert.deepEqual(driftedBase.unpinnedPyprojectDeps, ['click', 'statsmodels>=0.14'])
    const driftedRecord = buildExpectedRecord(
      fixture.workspace,
      {
        runtimeSessionId: 'rt-1',
        environment: 'plugin:single-cell',
        pluginId: 'single-cell',
        packages: [],
        reason: 'test'
      },
      driftedBase
    )
    assert.deepEqual(driftedRecord.added, ['click', 'statsmodels>=0.14'])
    assert.notEqual(driftedRecord.envId, cleanRecord.envId)
  } finally {
    fixture.cleanup()
  }
})

test('buildRemoteSourcePackageInstallScript normalizes hyphenated CRAN ref (0.3-6) against R packageVersion() dot output (0.3.6)', async () => {
  const { buildRemoteSourcePackageInstallScript } =
    await import('../src/main/agent/remote-runtime/source-packages')
  const script = buildRemoteSourcePackageInstallScript({
    runtimeRoot: '/runtime',
    binary: '/runtime/bin/micromamba',
    prefix: '/runtime/envs/env1',
    pkg: {
      language: 'r',
      name: 'ResourceSelection',
      source: 'cran',
      ref: '0.3-6',
      sha256: '0e83ea4aaa57304b99cd5cbf5c5fe306e291129bf86476c024835a0999a5710f'
    },
    urls: ['https://cloud.r-project.org/src/contrib/ResourceSelection_0.3-6.tar.gz']
  })
  assert.match(script, /phi_norm_installed=.*tr "-" "\."/)
  assert.match(script, /phi_norm_ref=.*tr "-" "\."/)
  assert.match(script, /"\$phi_norm_installed" != "\$phi_norm_ref"/)
})

test('chained bound-session remote env_request preserves root baseRef, syncs base alias, and reuses CRAN-fallback and superset environments without prompting', async () => {
  const fixture = createRemoteRuntimeFixture()
  try {
    installFakeMicromamba(fixture)
    const projectBRoot = `${fixture.workspace.projectRoot}-b`
    mkdirSync(projectBRoot, { recursive: true })
    let confirmations = 0
    const service = new RemoteEnvironmentService({
      micromambaVersion: 'test',
      openWorkspace: async (runtimeSessionId) => ({
        ...fixture.workspace,
        projectRoot: runtimeSessionId === 'runtime-b' ? projectBRoot : fixture.workspace.projectRoot
      }),
      confirm: async () => {
        confirmations += 1
        return true
      },
      resolveBaseEnvironment: async () => ({
        packages: ['r-base=4.4'],
        channels: ['conda-forge', 'bioconda']
      })
    })

    // Turn 1: extend phi:r@1 -> project:remote-h1
    const turn1 = await service.request({
      requestId: 'chain-1',
      runtimeSessionId: 'runtime-a',
      packages: ['r-jsonlite'],
      reason: 'step 1',
      environment: 'phi:r@1'
    })
    assert.ok('ref' in turn1)
    assert.equal(confirmations, 1)

    // Turn 2 (bound session passes turn1.ref): extend project:remote-h1 -> project:remote-h2
    const turn2 = await service.request({
      requestId: 'chain-2',
      runtimeSessionId: 'runtime-a',
      packages: ['r-dplyr'],
      reason: 'step 2',
      environment: turn1.ref
    })
    assert.ok('ref' in turn2)
    assert.notEqual(turn2.envId, turn1.envId)
    assert.equal(confirmations, 2)

    // Root project alias `phi:r@1` in Project A must stay synced to turn2 (not stranded at turn1),
    // and Project B requesting `['r-jsonlite', 'r-dplyr']` on `phi:r@1` must reuse turn2 without prompting!
    const reboundRoot = await service.bindSession({
      runtimeSessionId: 'runtime-a',
      ref: 'phi:r@1',
      cwd: fixture.localAnchor
    })
    assert.equal(reboundRoot.envId, turn2.envId)

    const projectBReuse = await service.request({
      requestId: 'chain-proj-b',
      runtimeSessionId: 'runtime-b',
      packages: ['r-dplyr'],
      reason: 'subset of turn2',
      environment: 'phi:r@1'
    })
    assert.ok('ref' in projectBReuse)
    assert.equal(projectBReuse.envId, turn2.envId)
    assert.equal(
      confirmations,
      2,
      'superset from chained bound-session extension reuses with 0 prompts'
    )
  } finally {
    fixture.cleanup()
  }
})
