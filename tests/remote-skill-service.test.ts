import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

import { RemoteEnvironmentService } from '../src/main/agent/remote-runtime/environment-service'
import { RemoteSkillService } from '../src/main/agent/remote-runtime/skill-service'
import { parseRemoteScriptOutput } from '../src/main/agent/remote-runtime/script-arguments'
import { scriptToolResult } from '../src/main/agent/remote-runtime/skill-service-helpers'
import type { RemoteSkillBundleFile } from '../src/main/agent/remote-runtime/types'
import type { SkillRunResult } from '../src/main/agent/content/skill-run'
import type { CommandResult } from '../src/main/agent/workspace-host/types'
import {
  createRemoteRuntimeFixture,
  installFakeMicromamba,
  readFakeMicromambaInvocations,
  type FakeMicromambaInvocation,
  writeTestSkill
} from './helpers/remoteRuntimeFixture'
import { countWorkspaceHostOperations } from './helpers/countingWorkspaceHost'

interface ServiceSetup {
  fixture: ReturnType<typeof createRemoteRuntimeFixture>
  skill: ReturnType<typeof writeTestSkill>
  environments: RemoteEnvironmentService
  environment: { ref: string; envId: string; name: string; added: string[] }
  skillService: RemoteSkillService
  listRuntimeSessionIds: Array<string | undefined>
  setSkillsEnabled(enabled: boolean): void
}

const SKILL_HOST_OPERATION_BASELINE = {
  firstUpload: 25,
  reuse: 24,
  dynamicScript: 20
} as const

const SKILL_HOST_OPERATION_LIMIT = 8

async function services(
  options: {
    sleeper?: boolean
    noisy?: boolean
    maxOutputBytes?: number
    remoteSnapshot?: boolean
  } = {}
): Promise<ServiceSetup> {
  const fixture = createRemoteRuntimeFixture()
  installFakeMicromamba(fixture)
  const skill = writeTestSkill(fixture, options)
  const environments = new RemoteEnvironmentService({
    micromambaVersion: 'test',
    openWorkspace: async () => fixture.workspace,
    confirm: async () => true,
    resolveBasePackages: async () => ['bash']
  })
  const environment = await environments.request({
    requestId: 'prepare-environment',
    runtimeSessionId: 'runtime-1',
    cwd: fixture.localAnchor,
    packages: ['coreutils'],
    reason: 'run the remote skill',
    environment: 'phi:python@1'
  })
  assert.ok('envId' in environment)
  const remoteFiles = options.remoteSnapshot ? snapshotSkill(skill.dir) : undefined
  if (options.remoteSnapshot) rmSync(skill.dir, { recursive: true, force: true })
  const listRuntimeSessionIds: Array<string | undefined> = []
  let skillsEnabled = true
  const skillService = new RemoteSkillService({
    openWorkspace: async () => fixture.workspace,
    environments,
    listSkills: async (runtimeSessionId) => {
      listRuntimeSessionIds.push(runtimeSessionId)
      return skillsEnabled
        ? [
            options.remoteSnapshot
              ? {
                  ...skill,
                  filePath: '/server/project/.phi/skills/remote-demo/SKILL.md',
                  dir: '/server/project/.phi/skills/remote-demo',
                  insidePlugin: false,
                  remoteProject: true,
                  files: remoteFiles
                }
              : { ...skill, insidePlugin: false }
          ]
        : []
    },
    ...(options.maxOutputBytes ? { maxOutputBytes: options.maxOutputBytes } : {})
  })
  return {
    fixture,
    skill,
    environments,
    environment,
    skillService,
    listRuntimeSessionIds,
    setSkillsEnabled: (enabled) => {
      skillsEnabled = enabled
    }
  }
}

function snapshotSkill(root: string, directory = root): RemoteSkillBundleFile[] {
  const files: RemoteSkillBundleFile[] = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) {
      files.push(...snapshotSkill(root, path))
      continue
    }
    assert.equal(entry.isFile(), true)
    const content = readFileSync(path)
    files.push({
      relativePath: path
        .slice(root.length + 1)
        .split('/')
        .join('/'),
      content,
      contentHash: createHash('sha256').update(content).digest('hex'),
      executable: Boolean(statSync(path).mode & 0o111)
    })
  }
  return files
}

function runRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    requestId: 'skill-request-1',
    runtimeSessionId: 'runtime-1',
    cwd: '/local/anchor-that-must-not-be-used',
    skill: 'remote-demo',
    script: 'run.sh',
    args: ['hello'],
    ...overrides
  }
}

test('remote skill paths report WorkspaceHost operation baselines', async (t) => {
  const setup = await services()
  mkdirSync(join(setup.skill.dir, 'assets'))
  writeFileSync(join(setup.skill.dir, 'assets', 'binary.bin'), Buffer.from([0, 255, 1, 2]))
  const counter = countWorkspaceHostOperations(setup.fixture.workspace)
  try {
    const first = await setup.skillService.run(runRequest({ requestId: 'count-first' }))
    assertCompletedSkillRun(first)
    assert.equal(first.exitCode, 0)
    const firstUpload = counter.snapshot()
    counter.reset()

    const reused = await setup.skillService.run(runRequest({ requestId: 'count-reuse' }))
    assertCompletedSkillRun(reused)
    assert.equal(reused.exitCode, 0)
    const reuse = counter.snapshot()
    counter.reset()

    await setup.skillService.scriptTools({ runtimeSessionId: 'runtime-1' })
    const dynamic = await setup.skillService.scriptTool({
      requestId: 'count-dynamic',
      runtimeSessionId: 'runtime-1',
      tool: 'remotedemo_json',
      args: { message: 'count' }
    })
    assert.equal(dynamic.ok, true)
    const dynamicScript = counter.snapshot()

    assertHostOperationLimit(
      'skill first upload',
      firstUpload,
      SKILL_HOST_OPERATION_BASELINE.firstUpload
    )
    assertHostOperationLimit('skill reuse', reuse, SKILL_HOST_OPERATION_BASELINE.reuse)
    assertHostOperationLimit(
      'dynamic script',
      dynamicScript,
      SKILL_HOST_OPERATION_BASELINE.dynamicScript
    )
    t.diagnostic(`skill first upload host operations: ${JSON.stringify(firstUpload)}`)
    t.diagnostic(`skill reuse host operations: ${JSON.stringify(reuse)}`)
    t.diagnostic(`dynamic script host operations: ${JSON.stringify(dynamicScript)}`)
  } finally {
    setup.fixture.cleanup()
  }
})

function assertHostOperationLimit(
  label: string,
  actual: { total: number },
  baseline: number
): void {
  assert.ok(
    actual.total <= SKILL_HOST_OPERATION_LIMIT,
    `${label}: ${actual.total} host operations exceeds ${SKILL_HOST_OPERATION_LIMIT} (baseline ${baseline})`
  )
}

test('remote skill_run uploads one content-addressed bundle and reuses it', async () => {
  const setup = await services()
  try {
    mkdirSync(join(setup.skill.dir, 'assets'))
    writeFileSync(join(setup.skill.dir, 'assets', 'binary.bin'), Buffer.from([0, 255, 1, 2]))
    let publications = 0
    const original = setup.fixture.workspace.execWithInput
    setup.fixture.workspace.execWithInput = async (...args) => {
      if (args[0].includes('phi_decode()')) publications += 1
      return original(...args)
    }
    const first = await setup.skillService.run(runRequest())
    const publicationsAfterFirst = publications
    const second = await setup.skillService.run(runRequest({ requestId: 'skill-request-2' }))
    assertCompletedSkillRun(first)
    assertCompletedSkillRun(second)
    assert.equal(first.exitCode, 0)
    assert.match(
      first.stdout,
      new RegExp(`^${escapeRegExp(setup.fixture.projectRoot)}\\|hello\\|dependency$`)
    )
    assert.equal(second.exitCode, 0)
    assert.ok(publicationsAfterFirst > 0)
    assert.equal(publications, publicationsAfterFirst)
    const bundle = assertedBundle(setup.fixture.runtimeRoot)
    assert.deepEqual(
      readFileSync(join(setup.fixture.runtimeRoot, 'skills', bundle, 'assets', 'binary.bin')),
      Buffer.from([0, 255, 1, 2])
    )
    await assertRepairsBundle(setup, bundle, () => publications)
    assert.equal(
      setup.fixture.sessions.some((session) =>
        session.commands.join('\n').includes(setup.fixture.localAnchor)
      ),
      false
    )
    assert.equal(existsSync(join(setup.fixture.localAnchor, 'started.pid')), false)
  } finally {
    setup.fixture.cleanup()
  }
})

test('remote skill_run executes a discovered server snapshot without a local source directory', async () => {
  const setup = await services({ remoteSnapshot: true })
  try {
    assert.equal(existsSync(setup.skill.dir), false)

    const result = await setup.skillService.run(
      runRequest({ requestId: 'server-snapshot-skill-run' })
    )
    assertCompletedSkillRun(result)

    assert.equal(result.exitCode, 0)
    assert.match(result.stdout, /\|hello\|dependency$/u)
    assert.equal(existsSync(setup.skill.dir), false)
    assert.deepEqual(setup.listRuntimeSessionIds, ['runtime-1'])
  } finally {
    setup.fixture.cleanup()
  }
})

test('remote dynamic skill tool executes from the discovered server snapshot', async () => {
  const setup = await services({ remoteSnapshot: true })
  try {
    const listed = await setup.skillService.scriptTools({ runtimeSessionId: 'runtime-1' })
    assert.deepEqual(
      listed.tools.map((tool) => tool.name),
      ['remotedemo_json', 'remotedemo_write']
    )
    assert.equal(existsSync(setup.skill.dir), false)

    const result = await setup.skillService.scriptTool({
      requestId: 'server-snapshot-script-tool',
      runtimeSessionId: 'runtime-1',
      tool: 'remotedemo_json',
      args: { message: 'from-server' }
    })

    assert.equal(result.ok, true)
    if (result.ok) {
      assert.deepEqual(result.output, {
        message: 'from-server',
        cwd: setup.fixture.projectRoot
      })
    }
    assert.deepEqual(setup.listRuntimeSessionIds, ['runtime-1', 'runtime-1'])
  } finally {
    setup.fixture.cleanup()
  }
})

test('remote dynamic skill tool cannot execute after its trusted source disappears', async () => {
  const setup = await services({ remoteSnapshot: true })
  try {
    await setup.skillService.scriptTools({ runtimeSessionId: 'runtime-1' })
    setup.setSkillsEnabled(false)

    const result = await setup.skillService.scriptTool({
      requestId: 'revoked-server-snapshot-script-tool',
      runtimeSessionId: 'runtime-1',
      tool: 'remotedemo_json',
      args: { message: 'must-not-run' }
    })

    assert.equal(result.ok, false)
    if (!result.ok) assert.match(result.error, /no longer trusted|untrusted/u)
  } finally {
    setup.fixture.cleanup()
  }
})

for (const change of ['disabled', 'declaration', 'script'] as const)
  test(`remembered desktop skill rejects ${change} after selection before server execution`, async () => {
    const setup = await services()
    try {
      await setup.skillService.scriptTools({ runtimeSessionId: 'runtime-1' })
      const before = readFakeMicromambaInvocations(setup.fixture)
      if (change === 'disabled') setup.setSkillsEnabled(false)
      else if (change === 'declaration') {
        const path = join(setup.skill.dir, 'SKILL.md')
        writeFileSync(path, readFileSync(path, 'utf8').replace('approval: read', 'approval: write'))
      } else writeFileSync(join(setup.skill.dir, 'scripts/json.sh'), 'echo changed-source')
      const result = await setup.skillService.scriptTool({
        requestId: `revoked-desktop-${change}`,
        runtimeSessionId: 'runtime-1',
        tool: 'remotedemo_json',
        args: { message: 'must-not-run' }
      })
      assert.equal(result.ok, false)
      if (!result.ok) assert.match(result.error, /no longer trusted|content has changed/u)
      assert.deepEqual(readFakeMicromambaInvocations(setup.fixture), before)
    } finally {
      setup.fixture.cleanup()
    }
  })

test('remote catalog without a file snapshot never reads same-text desktop skill files', async () => {
  const setup = await services()
  try {
    const service = new RemoteSkillService({
      openWorkspace: async () => {
        throw new Error('missing remote snapshot cannot open execution workspace')
      },
      environments: setup.environments,
      listSkills: async () => [{ ...setup.skill, insidePlugin: false, remoteProject: true }]
    })
    const before = readFakeMicromambaInvocations(setup.fixture)
    const listed = await service.scriptTools({ runtimeSessionId: 'runtime-1' })
    assert.deepEqual(listed.tools, [])
    assert.match(listed.problems.join('\n'), /has no discovered file snapshot/)
    const result = await service.scriptTool({
      requestId: 'missing-snapshot',
      runtimeSessionId: 'runtime-1',
      tool: 'remotedemo_json',
      args: { message: 'must-not-run' }
    })
    assert.equal(result.ok, false)
    assert.deepEqual(readFakeMicromambaInvocations(setup.fixture), before)
  } finally {
    setup.fixture.cleanup()
  }
})

test('remote skill micromamba run preserves HOME and PATH without conda contamination', async () => {
  const setup = await services()
  try {
    const result = await setup.skillService.run(runRequest())
    assertCompletedSkillRun(result)

    assert.equal(result.exitCode, 0)
    assertIsolatedSkillInvocation(readFakeMicromambaInvocations(setup.fixture).at(-1), setup)

    await setup.skillService.scriptTools()
    const dynamic = await setup.skillService.scriptTool({
      requestId: 'isolated-script-tool',
      runtimeSessionId: 'runtime-1',
      tool: 'remotedemo_json',
      args: { message: 'isolated' }
    })
    assert.equal(dynamic.ok, true)
    assertIsolatedSkillInvocation(readFakeMicromambaInvocations(setup.fixture).at(-1), setup)
  } finally {
    setup.fixture.cleanup()
  }
})

test('remote skill failures expose write-capacity guidance for runs and bundle uploads', async () => {
  const setup = await services()
  try {
    const original = setup.fixture.workspace.execWithInput
    let quotaProbes = 0
    setup.fixture.workspace.execWithInput = async (script, options) => {
      if (script.includes('.phi-write-probe-$$')) {
        quotaProbes += 1
        return commandResult('__PHI_WRITE_PROBE__=quota-exceeded\n', '', 0)
      }
      return original(script, options)
    }
    writeFileSync(join(setup.skill.dir, 'scripts', 'run.sh'), '#!/bin/sh\nexit 1\n')
    writeFileSync(join(setup.skill.dir, 'scripts', 'json.sh'), '#!/bin/sh\nexit 1\n')

    const run = await setup.skillService.run(runRequest({ requestId: 'silent-skill-run' }))
    assertCompletedSkillRun(run)
    assert.equal(run.exitCode, 1)
    assert.match(run.stderr, /Disk space or the file count quota is exhausted/u)

    await setup.skillService.scriptTools()
    const dynamic = await setup.skillService.scriptTool({
      requestId: 'silent-script-tool',
      runtimeSessionId: 'runtime-1',
      tool: 'remotedemo_json',
      args: { message: 'silent' }
    })
    assert.equal(dynamic.ok, false)
    if (!dynamic.ok) assert.match(dynamic.error, /Disk space or the file count quota is exhausted/u)
    assert.equal(quotaProbes, 2)
  } finally {
    setup.fixture.cleanup()
  }
})

test('remote skill bundle upload diagnoses a silent quota failure', async () => {
  const setup = await services()
  try {
    const original = setup.fixture.workspace.execWithInput
    let failedUpload = false
    setup.fixture.workspace.execWithInput = async (script, options) => {
      if (!failedUpload && script.includes('phi_decode()')) {
        failedUpload = true
        return commandResult('', '', 1)
      }
      if (script.includes('.phi-write-probe-$$')) {
        return commandResult('__PHI_WRITE_PROBE__=quota-exceeded\n', '', 0)
      }
      return original(script, options)
    }

    await assert.rejects(
      () => setup.skillService.run(runRequest({ requestId: 'silent-bundle-upload' })),
      /Disk space or the file count quota is exhausted/u
    )
    assert.equal(failedUpload, true)
  } finally {
    setup.fixture.cleanup()
  }
})

function assertIsolatedSkillInvocation(
  invocation: FakeMicromambaInvocation | undefined,
  setup: ServiceSetup
): void {
  assert.ok(invocation)
  assert.deepEqual(invocation.argv.slice(0, 3), ['--rc-file', '/dev/null', 'run'])
  assert.equal(invocation.env.HOME, setup.fixture.remoteHome)
  assert.equal(invocation.env.PATH, setup.fixture.serverPath)
  assert.equal(invocation.env.XDG_CACHE_HOME, join(setup.fixture.runtimeRoot, 'cache'))
  assert.notEqual(invocation.env.XDG_CACHE_HOME, join(setup.fixture.remoteHome, '.cache'))
  assert.equal(invocation.env.MAMBA_ROOT_PREFIX, setup.fixture.runtimeRoot)
  assert.equal(invocation.env.MAMBA_PKGS_DIRS, join(setup.fixture.runtimeRoot, 'pkgs'))
  assert.equal(invocation.env.CONDARC, undefined)
  assert.equal(invocation.env.MAMBARC, undefined)
  assert.equal(
    Object.keys(invocation.env).some((name) => name.startsWith('CONDA_')),
    false
  )
  assert.deepEqual(
    Object.keys(invocation.env)
      .filter((name) => name.startsWith('MAMBA_'))
      .sort(),
    ['MAMBA_PKGS_DIRS', 'MAMBA_ROOT_PREFIX']
  )
}

function commandResult(stdout: string, stderr: string, code: number): CommandResult {
  return { stdout, stderr, code, signal: null, truncated: false }
}

test('remote dynamic skill tool executes in the remote project and returns JSON', async () => {
  const setup = await services()
  try {
    const listed = await setup.skillService.scriptTools({ runtimeSessionId: 'runtime-1' })
    assert.deepEqual(
      listed.tools.map((tool) => tool.name),
      ['remotedemo_json', 'remotedemo_write']
    )
    assert.equal(setup.skillService.approvalFor('remotedemo_json', { message: 'hi' }), 'read')
    assert.equal(
      setup.skillService.approvalFor('remotedemo_write', {
        output: 'result.txt',
        content: 'hi'
      }),
      'write'
    )
    const result = await setup.skillService.scriptTool({
      requestId: 'script-tool-1',
      runtimeSessionId: 'runtime-1',
      cwd: setup.fixture.localAnchor,
      tool: 'remotedemo_json',
      args: { message: 'hello' }
    })
    assert.equal(result.ok, true)
    if (result.ok) {
      assert.deepEqual(result.output, { message: 'hello', cwd: setup.fixture.projectRoot })
    }
  } finally {
    setup.fixture.cleanup()
  }
})

test('concurrent first runs serialize one remote bundle publication', async () => {
  const setup = await services()
  try {
    const [first, second] = await Promise.all([
      setup.skillService.run(runRequest({ requestId: 'parallel-1' })),
      setup.skillService.run(runRequest({ requestId: 'parallel-2' }))
    ])
    assertCompletedSkillRun(first)
    assertCompletedSkillRun(second)
    assert.equal(first.exitCode, 0)
    assert.equal(second.exitCode, 0)
    assert.equal(readdirSync(join(setup.fixture.runtimeRoot, 'skills')).length, 1)
  } finally {
    setup.fixture.cleanup()
  }
})

test('remote skill_run cancellation terminates the WorkspaceHost process group', async () => {
  const setup = await services({ sleeper: true })
  try {
    const pending = setup.skillService.run(runRequest())
    const pidPath = join(setup.fixture.projectRoot, 'started.pid')
    const pid = Number(await waitForFile(pidPath))
    setup.skillService.cancel({ requestId: 'skill-request-1' })
    const result = await pending
    assertCompletedSkillRun(result)
    assert.equal(result.terminated, 'aborted')
    assert.equal(processExists(pid), false)
    assert.equal(existsSync(join(setup.fixture.localAnchor, 'started.pid')), false)
  } finally {
    setup.fixture.cleanup()
  }
})

test('remote dynamic skill cancellation terminates the WorkspaceHost process group', async () => {
  const setup = await services({ sleeper: true })
  try {
    await setup.skillService.scriptTools({ runtimeSessionId: 'runtime-1' })
    const pending = setup.skillService.scriptTool({
      requestId: 'dynamic-skill-request-1',
      runtimeSessionId: 'runtime-1',
      tool: 'remotedemo_json',
      args: { message: 'sleep' }
    })
    const pidPath = join(setup.fixture.projectRoot, 'dynamic-started.pid')
    const pid = Number(await waitForFile(pidPath))
    setup.skillService.cancel({ requestId: 'dynamic-skill-request-1' })
    const result = await pending

    assert.equal(result.ok, false)
    if (!result.ok) assert.equal(result.error, 'aborted')
    assert.equal(processExists(pid), false)
    assert.equal(existsSync(join(setup.fixture.localAnchor, 'dynamic-started.pid')), false)
  } finally {
    setup.fixture.cleanup()
  }
})

test('remote skill_run reports bounded output truncation', async () => {
  const setup = await services({ noisy: true, maxOutputBytes: 128 })
  try {
    const result = await setup.skillService.run(runRequest())
    assertCompletedSkillRun(result)

    assert.equal(result.exitCode, 0)
    assert.equal(result.truncated.stdout, true)
    assert.equal(result.truncated.stderr, true)
    assert.ok(Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr) <= 128)
  } finally {
    setup.fixture.cleanup()
  }
})

test('remote skill_run passes shell metacharacters as argv without injection', async () => {
  const setup = await services()
  try {
    const marker = join(setup.fixture.projectRoot, 'injected.txt')
    const argument = `$(touch ${marker}); value with spaces`

    const result = await setup.skillService.run(runRequest({ args: [argument] }))
    assertCompletedSkillRun(result)

    assert.equal(result.exitCode, 0)
    assert.match(result.stdout, /\$\(touch .*injected\.txt\); value with spaces/u)
    assert.equal(existsSync(marker), false)
  } finally {
    setup.fixture.cleanup()
  }
})

test('remote dynamic project-path refuses a symlink that escapes the project', async () => {
  const setup = await services()
  try {
    await setup.skillService.scriptTools({ runtimeSessionId: 'runtime-1' })
    const outside = join(setup.fixture.root, 'outside-output.txt')
    writeFileSync(outside, 'untouched')
    symlinkSync(outside, join(setup.fixture.projectRoot, 'output.txt'))

    const result = await setup.skillService.scriptTool({
      requestId: 'script-tool-symlink',
      runtimeSessionId: 'runtime-1',
      tool: 'remotedemo_write',
      args: { output: 'output.txt', content: 'changed' }
    })

    assert.equal(result.ok, false)
    if (!result.ok) assert.match(result.error, /outside|symlink|project-path/u)
    assert.equal(readFileSync(outside, 'utf8'), 'untouched')
  } finally {
    setup.fixture.cleanup()
  }
})

test('remote dynamic input-path resolves only inside the remote project', async () => {
  const setup = await services()
  try {
    await setup.skillService.scriptTools({ runtimeSessionId: 'runtime-1' })
    writeFileSync(join(setup.fixture.projectRoot, 'input.txt'), 'remote input')
    const remote = await setup.skillService.scriptTool({
      requestId: 'script-tool-input',
      runtimeSessionId: 'runtime-1',
      tool: 'remotedemo_write',
      args: { output: 'output.txt', content: 'written', input: 'input.txt' }
    })
    assert.equal(remote.ok, true)
    if (remote.ok) {
      assert.equal(remote.output.input, join(setup.fixture.projectRoot, 'input.txt'))
    }

    const local = await setup.skillService.scriptTool({
      requestId: 'script-tool-local-input',
      runtimeSessionId: 'runtime-1',
      tool: 'remotedemo_write',
      args: { output: 'other.txt', content: 'blocked', input: setup.fixture.localAnchor }
    })
    assert.equal(local.ok, false)
    if (!local.ok) assert.match(local.error, /project-relative paths.*No local fallback/u)
    assert.equal(existsSync(join(setup.fixture.localAnchor, 'other.txt')), false)
  } finally {
    setup.fixture.cleanup()
  }
})

test('remote skill paths reject traversal, local absolute inputs, and escaping symlinks', async () => {
  const setup = await services()
  try {
    await assert.rejects(
      () => setup.skillService.run(runRequest({ script: '../outside.sh' })),
      /scripts/u
    )
    await assert.rejects(
      () => setup.skillService.run(runRequest({ args: [setup.fixture.localAnchor] })),
      /project-relative paths.*No local fallback/u
    )
    const outside = join(setup.fixture.root, 'outside.txt')
    writeFileSync(outside, 'outside')
    symlinkSync(outside, join(setup.skill.dir, 'scripts', 'escape.txt'))
    await assert.rejects(
      () => setup.skillService.run(runRequest({ requestId: 'skill-request-escape' })),
      /symlink/u
    )
    assert.equal(readFileSync(outside, 'utf8'), 'outside')
  } finally {
    setup.fixture.cleanup()
  }
})

test('remote skill execution never falls back when the environment marker disappears', async () => {
  const setup = await services()
  try {
    const marker = join(
      setup.fixture.runtimeRoot,
      'envs',
      setup.environment.envId,
      '.phi-remote-env.json'
    )
    writeFileSync(join(setup.fixture.localAnchor, 'sentinel.txt'), 'untouched')
    await setup.fixture.workspace.runtimeHost.fs.remove(
      join('envs', setup.environment.envId, '.phi-remote-env.json')
    )

    const result = await setup.skillService.run(runRequest())

    assert.ok('notReady' in result)
    assert.match(result.notReady.message, /env_request/u)
    assert.equal(existsSync(marker), false)
    assert.equal(readFileSync(join(setup.fixture.localAnchor, 'sentinel.txt'), 'utf8'), 'untouched')
  } finally {
    setup.fixture.cleanup()
  }
})

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function assertedBundle(runtimeRoot: string): string {
  const bundles = readdirSync(join(runtimeRoot, 'skills'))
  assert.equal(bundles.length, 1)
  const bundle = bundles[0] ?? ''
  assert.match(bundle, /^[a-f0-9]{64}$/u)
  assert.equal(statSync(join(runtimeRoot, 'skills', bundle)).mode & 0o777, 0o700)
  assert.equal(statSync(join(runtimeRoot, 'skills', bundle, 'scripts')).mode & 0o777, 0o700)
  assert.equal(
    statSync(join(runtimeRoot, 'skills', bundle, 'scripts', 'run.sh')).mode & 0o777,
    0o755
  )
  return bundle
}

async function assertRepairsBundle(
  setup: ServiceSetup,
  bundle: string,
  publications: () => number
): Promise<void> {
  await setup.fixture.workspace.runtimeHost.fs.remove(
    join('skills', bundle, 'scripts', 'data', 'value.txt')
  )
  const beforeRepair = publications()
  const repaired = await setup.skillService.run(runRequest({ requestId: 'skill-request-repair' }))
  assertCompletedSkillRun(repaired)
  assert.equal(repaired.exitCode, 0)
  assert.ok(publications() > beforeRepair)
  writeFileSync(
    join(setup.fixture.runtimeRoot, 'skills', bundle, 'scripts', 'data', 'value.txt'),
    'XXXXXXXXXX'
  )
  const tampered = await setup.skillService.run(runRequest({ requestId: 'skill-request-tamper' }))
  assertCompletedSkillRun(tampered)
  assert.equal(tampered.exitCode, 0)
  assert.match(tampered.stdout, /dependency$/u)
  chmodSync(join(setup.fixture.runtimeRoot, 'skills', bundle, 'scripts'), 0o755)
  const permissionRepair = await setup.skillService.run(
    runRequest({ requestId: 'skill-request-permission' })
  )
  assertCompletedSkillRun(permissionRepair)
  assert.equal(permissionRepair.exitCode, 0)
  assert.equal(
    statSync(join(setup.fixture.runtimeRoot, 'skills', bundle, 'scripts')).mode & 0o777,
    0o700
  )
}

function assertCompletedSkillRun(
  result: Awaited<ReturnType<RemoteSkillService['run']>>
): asserts result is SkillRunResult {
  assert.equal('notReady' in result, false, 'expected the remote environment to be ready')
}

async function waitForFile(path: string): Promise<string> {
  for (let attempt = 0; attempt < 150; attempt += 1) {
    const value = existsSync(path) ? readFileSync(path, 'utf8').trim() : ''
    if (value) return value
    await delay(20)
  }
  throw new Error(`timed out waiting for ${path}`)
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test('parseRemoteScriptOutput allows undeclared scientificContext under strict outputSchema', () => {
  const output = parseRemoteScriptOutput(
    {
      name: 'demo_plot',
      description: 'demo',
      run: ['python', './scripts/plot.py'],
      args: { type: 'object', additionalProperties: false, properties: {} },
      approval: 'write',
      attachTo: ['main'],
      outputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['ok'],
        properties: { ok: { type: 'boolean' } }
      }
    },
    JSON.stringify({ ok: true, scientificContext: { 'plot.png': { summary: 'bar chart' } } })
  )
  assert.equal(output.ok, true)
  assert.deepEqual(output.scientificContext, { 'plot.png': { summary: 'bar chart' } })
})

test('scriptToolResult surfaces structured stdout JSON error on non-zero exit', () => {
  const result = scriptToolResult(
    {
      code: 1,
      stdout: JSON.stringify({ error: "Column 'gene' not found in table" }),
      stderr: '',
      truncatedStdout: false,
      truncatedStderr: false,
      terminationReason: null
    },
    {
      name: 'demo_profile',
      description: 'demo',
      run: ['python', './scripts/profile.py'],
      args: { type: 'object', additionalProperties: false, properties: {} },
      approval: 'read',
      attachTo: ['main']
    },
    { envId: 'env-1', prefix: '/remote/env', backend: 'micromamba' },
    new AbortController().signal,
    []
  )
  assert.equal(result.ok, false)
  if (!result.ok) {
    assert.equal(result.error, "Column 'gene' not found in table")
  }
})

test('RemoteSkillService surfaces trust guidance for pending remote project skills instead of unknown skill', async () => {
  const fixture = createRemoteRuntimeFixture()
  try {
    const environments = new RemoteEnvironmentService({
      openWorkspace: async () => fixture.workspace,
      micromambaVersion: '2.0.0',
      confirm: async () => true
    })
    const skills = new RemoteSkillService({
      openWorkspace: async () => fixture.workspace,
      environments,
      listSkills: async () => [
        {
          name: 'e2e-math',
          filePath: '.phi/skills/e2e-math/SKILL.md',
          dir: '.phi/skills/e2e-math',
          insidePlugin: false,
          remoteProject: true,
          remoteUnsupportedReason:
            "Remote project skill 'e2e-math' (.phi/skills/e2e-math/SKILL.md) has not been trusted yet. Ask the user to trust this server project skill in the Skills panel before running its scripts."
        }
      ]
    })
    const declared = await skills.scriptTools('rt-pending-skill')
    assert.deepEqual(declared.tools, [])
    await assert.rejects(
      skills.run(
        {
          requestId: 'req-pending-1',
          runtimeSessionId: 'rt-pending-skill',
          skill: 'e2e-math',
          script: 'scripts/double_value.py'
        },
        fixture.target
      ),
      /has not been trusted yet/
    )
  } finally {
    await fixture.workspace.projectHost.close?.()
    fixture.cleanup()
  }
})

test('RemoteSkillService preserves plugin shared lib topology (../../../lib) for scriptTool and skill_run', async () => {
  const setup = await services()
  try {
    const pluginRoot = join(setup.fixture.root, 'plugin-pkg')
    const pluginLibDir = join(pluginRoot, 'lib')
    const pluginSkillDir = join(pluginRoot, 'skills', 'plugin-demo')
    const pluginScriptsDir = join(pluginSkillDir, 'scripts')
    mkdirSync(pluginLibDir, { recursive: true })
    mkdirSync(pluginScriptsDir, { recursive: true })
    writeFileSync(join(pluginLibDir, '_common.sh'), 'PHI_SHARED_MSG="from-plugin-lib"\n')
    writeFileSync(
      join(pluginSkillDir, 'SKILL.md'),
      [
        '---',
        'name: plugin-demo',
        'description: Plugin skill importing ../../../lib/_common.sh',
        'phi:',
        '  environment: phi:python@1',
        '  scripts:',
        '    - name: check',
        '      description: Read shared plugin lib',
        '      run: [bash, ./scripts/check.sh]',
        '      approval: read',
        '      args:',
        '        type: object',
        '        additionalProperties: false',
        '        properties: {}',
        '---',
        '# Plugin Demo',
        ''
      ].join('\n')
    )
    writeFileSync(
      join(pluginScriptsDir, 'check.sh'),
      [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        'SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"',
        'source "$SCRIPT_DIR/../../../lib/_common.sh"',
        'printf \'{"shared":"%s"}\\n\' "$PHI_SHARED_MSG"',
        ''
      ].join('\n'),
      { mode: 0o755 }
    )

    const pluginSkillService = new RemoteSkillService({
      openWorkspace: async () => setup.fixture.workspace,
      environments: setup.environments,
      listSkills: async () => [
        {
          name: 'plugin-demo',
          filePath: join(pluginSkillDir, 'SKILL.md'),
          dir: pluginSkillDir,
          allowedRoot: pluginRoot,
          insidePlugin: true,
          pluginId: 'plugin-demo-pkg',
          toolPrefix: 'plugdemo'
        }
      ]
    })

    const declared = await pluginSkillService.scriptTools({ runtimeSessionId: 'runtime-1' })
    assert.deepEqual(declared.problems, [])
    assert.equal(declared.tools.length, 1)
    assert.equal(declared.tools[0]?.name, 'plugdemo_check')

    const toolRes = await pluginSkillService.scriptTool({
      requestId: 'plugin-lib-tool-1',
      runtimeSessionId: 'runtime-1',
      tool: 'plugdemo_check',
      args: {}
    })
    assert.equal(toolRes.ok, true, JSON.stringify(toolRes))
    if (toolRes.ok) {
      assert.deepEqual(toolRes.output, { shared: 'from-plugin-lib' })
    }

    const runRes = await pluginSkillService.run({
      requestId: 'plugin-lib-run-1',
      runtimeSessionId: 'runtime-1',
      skill: 'plugin-demo',
      script: 'check.sh',
      args: []
    })
    assertCompletedSkillRun(runRes)
    assert.equal(runRes.exitCode, 0)
    assert.match(runRes.stdout, /"shared":"from-plugin-lib"/u)
  } finally {
    setup.fixture.cleanup()
  }
})

test('RemoteSkillService auto-builds missing plugin: environment for unbound plugin skills', async () => {
  const fixture = createRemoteRuntimeFixture()
  try {
    installFakeMicromamba(fixture)
    const pluginRoot = join(fixture.root, 'clinical-pkg')
    const pluginSkillDir = join(pluginRoot, 'skills', 'clinical-survival')
    const pluginScriptsDir = join(pluginSkillDir, 'scripts')
    mkdirSync(pluginScriptsDir, { recursive: true })
    writeFileSync(
      join(pluginSkillDir, 'SKILL.md'),
      [
        '---',
        'name: clinical-survival',
        'description: Unbound plugin skill declaring plugin:clinical environment',
        'phi:',
        '  environment: plugin:clinical',
        '  scripts:',
        '    - name: inspect',
        '      description: Inspect clinical cohort',
        '      run: [bash, ./scripts/inspect.sh]',
        '      approval: read',
        '      args:',
        '        type: object',
        '        additionalProperties: false',
        '        properties: {}',
        '---',
        '# Clinical Survival',
        ''
      ].join('\n')
    )
    writeFileSync(
      join(pluginScriptsDir, 'inspect.sh'),
      '#!/usr/bin/env bash\nprintf \'{"ok":true}\\n\'\n',
      { mode: 0o755 }
    )

    let confirmCalls = 0
    const environments = new RemoteEnvironmentService({
      micromambaVersion: 'test',
      openWorkspace: async () => fixture.workspace,
      confirm: async () => {
        confirmCalls += 1
        return true
      },
      resolveBaseEnvironment: async (ref, pluginId) => {
        assert.equal(ref, 'plugin:clinical')
        assert.equal(pluginId, 'clinical')
        return { packages: ['bash'], channels: ['conda-forge'] }
      }
    })
    const skillService = new RemoteSkillService({
      openWorkspace: async () => fixture.workspace,
      environments,
      listSkills: async () => [
        {
          name: 'clinical-survival',
          filePath: join(pluginSkillDir, 'SKILL.md'),
          dir: pluginSkillDir,
          allowedRoot: pluginRoot,
          insidePlugin: true,
          pluginId: 'clinical',
          toolPrefix: 'clin'
        }
      ]
    })

    const declared = await skillService.scriptTools({ runtimeSessionId: 'rt-clin' })
    assert.deepEqual(declared.problems, [])
    const res = await skillService.scriptTool({
      requestId: 'clin-auto-build-1',
      runtimeSessionId: 'rt-clin',
      tool: 'clin_inspect',
      args: {}
    })
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.equal(confirmCalls, 1)
  } finally {
    fixture.cleanup()
  }
})
