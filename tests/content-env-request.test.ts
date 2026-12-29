import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createEnvironmentBindingExtension } from '../src/main/agent/engine/phi-extension'
import { createEnvironmentBuilds } from '../src/main/agent/content/environment-builds'
import { bindAgentSession } from '../src/main/agent/content/environment-gate'
import {
  buildEnvironment,
  describeEnvironment,
  readyEnvironment
} from '../src/main/agent/content/environment-refs'
import { requestProjectEnvironment } from '../src/main/agent/content/env-request'
import { handleEnvironmentDiagnoseRequest } from '../src/main/agent/content/env-diagnose-tool'
import { formatDiagnosticReportSummary } from '../src/main/agent/environment/diagnose-format'
import {
  buildEnvRequestTool,
  type EnvRequestBinding
} from '../src/main/agent/content/env-request-tool'
import { createSkillHost } from '../src/main/agent/content/skill-host'
import { runSkillScript } from '../src/main/agent/content/skill-run'
import {
  buildScriptTools,
  buildSkillRunTool,
  type SkillHostRequest
} from '../src/main/agent/content/skill-tools'
import {
  currentPlatform,
  parseEnvironmentSpec,
  removeTree,
  runInEnvironment,
  updateEnvironmentEntry,
  type EnvironmentSpec,
  type PhiPlatform
} from '../src/main/agent/envs'
import { getMicromambaPath } from '../src/main/agent/envs/paths'
import { findPlatform } from '../src/main/agent/envs/platform'
import { solverFailureText, type SolveExplicitLockInput } from '../src/main/agent/envs/solve'
import { MAMBA_JSON_MISSING_OMICWAS } from './helpers/micromambaJsonFailures'
import { copyMinimal, envIdFor, installReady, shell, skillStub } from './helpers/fakeEnvironment'
import { createTestRuntimeRoot } from './helpers/testRuntimeRoot'

const FIXTURE = join(process.cwd(), 'tests/fixtures/envs/minimal')

const BASE_SPEC = `name: phi-python
channels:
  - conda-forge
dependencies:
  - python=3.12
description: base python
host:
  - name: python
    description: CPython
sourcePackages:
  - language: r
    name: ggplot2
    source: cran
    ref: 3.5.0
    sha256: 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
`

interface Harness {
  project: string
  environmentsDir: string
  platform: PhiPlatform
  questions: string[]
  solved: SolveExplicitLockInput[]
  started: string[]
  buildTargets: Array<{ platform: PhiPlatform; runtime?: 'wsl2' }>
  confirm: boolean
  failSolve?: string
  failBuild?: string
}

function lockText(platform: string): string {
  return readFileSync(join(FIXTURE, 'locks', `${platform}.txt`), 'utf8')
}

function writePhiBase(environmentsDir: string): void {
  const dir = join(environmentsDir, 'phi-python')
  mkdirSync(join(dir, 'locks'), { recursive: true })
  writeFileSync(join(dir, 'environment.yml'), BASE_SPEC)
  cpSync(join(FIXTURE, 'locks'), join(dir, 'locks'), { recursive: true })
}

function harness(): Harness {
  const project = mkdtempSync(join(tmpdir(), 'phi-env-request-'))
  const environmentsDir = join(project, 'bundled')
  const platform = currentPlatform()
  writePhiBase(environmentsDir)
  const state: Harness = {
    project,
    environmentsDir,
    platform,
    questions: [],
    solved: [],
    started: [],
    buildTargets: [],
    confirm: true
  }
  return state
}

function remove(path: string): void {
  rmSync(path, { recursive: true, force: true })
}

async function request(
  state: Harness,
  params: Record<string, unknown>,
  extraDeps: Partial<Parameters<typeof requestProjectEnvironment>[1]> = {}
): Promise<Awaited<ReturnType<typeof requestProjectEnvironment>>> {
  return requestProjectEnvironment(
    {
      runtimeSessionId: 'runtime-1',
      cwd: state.project,
      environment: 'phi:python@1',
      ...params
    },
    {
      platform: state.platform,
      environmentsDir: state.environmentsDir,
      confirm: async (asked) => {
        state.questions.push(asked.question)
        return state.confirm
      },
      solve: async (input) => {
        state.solved.push(input)
        if (state.failSolve) throw new Error(state.failSolve)
        return lockText(input.platform === 'win32-x64' ? 'linux-x64' : input.platform)
      },
      builds: {
        list: () => [],
        cancel() {
          return undefined
        },
        async start(descriptor, options) {
          state.started.push(options.ref)
          state.buildTargets.push({ platform: descriptor.platform, runtime: descriptor.runtime })
          if (state.failBuild) throw new Error(state.failBuild)
          return {
            envId: `built-${descriptor.spec.name}`,
            prefix: join(state.project, 'prefix'),
            metadata: descriptor as never
          }
        }
      },
      ...extraDeps
    }
  )
}

function readProjectSpec(project: string, name: string): EnvironmentSpec {
  const text = readFileSync(join(project, '.phi', 'environments', name, 'environment.yml'), 'utf8')
  const parsed = parseEnvironmentSpec(text)
  assert.equal(parsed.ok, true, parsed.ok ? '' : parsed.errors.join('; '))
  if (!parsed.ok) throw new Error('spec')
  return parsed.spec
}

test('env_request rejects invalid packages, reasons, and references', async () => {
  const state = harness()
  try {
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ packages: [], reason: 'because' }, /1 to 20/],
      [
        {
          packages: Array.from({ length: 21 }, (_item, index) => `pkg${index}`),
          reason: 'because'
        },
        /1 to 20/
      ],
      [{ packages: ['defaults::six'], reason: 'because' }, /channel prefixes/],
      [{ packages: ['anaconda::numpy'], reason: 'because' }, /channel prefixes/],
      [{ packages: ['https://example.com::pkg'], reason: 'because' }, /channel prefixes/],
      [{ packages: ['::numpy'], reason: 'because' }, /channel prefixes/],
      [{ packages: ['conda-forge::bioconda::pkg'], reason: 'because' }, /invalid conda match spec/],
      [{ packages: ['conda-forge::'], reason: 'because' }, /invalid conda match spec/],
      [{ packages: ['   '], reason: 'because' }, /invalid conda match spec/],
      [{ packages: ['conda-forge::pip'], reason: 'because' }, /pip/],
      [{ packages: ['bioconda::pip'], reason: 'because' }, /pip/],
      [{ packages: ['conda-forge::pip>=24'], reason: 'because' }, /pip/],
      [{ packages: ['PIP'], reason: 'because' }, /pip/],
      [{ packages: ['pip'], reason: 'because' }, /pip/],
      [{ packages: ['pip=24'], reason: 'because' }, /pip/],
      [{ packages: ['six;rm'], reason: 'because' }, /invalid conda match spec/],
      [{ packages: ['six'], reason: '   ' }, /reason/],
      [{ packages: ['six'], reason: 'x'.repeat(501) }, /reason/],
      [{ packages: ['six'], reason: 'because', environment: './environment.yml' }, /phi:<name>/]
    ]
    for (const [params, pattern] of cases) {
      const result = await request(state, params)
      assert.ok('error' in result, JSON.stringify(result))
      if ('error' in result) assert.match(result.error, pattern)
    }
    assert.deepEqual(state.questions, [])
    assert.equal(state.solved.length, 0)
    assert.equal(existsSync(join(state.project, '.phi')), false)

    state.confirm = false
    const accepted = await request(state, { packages: ['name>=1.2,<2'], reason: 'bounds' })
    assert.deepEqual(accepted, { declined: true })
    assert.equal(state.questions.length, 1)
  } finally {
    remove(state.project)
  }
})

test('a declined env_request and a failed solve write nothing', async () => {
  const state = harness()
  try {
    state.confirm = false
    const declined = await request(state, { packages: ['six'], reason: 'need six' })
    assert.deepEqual(declined, { declined: true })
    assert.equal(state.solved.length, 0)
    assert.equal(existsSync(join(state.project, '.phi', 'environments')), false)

    state.confirm = true
    state.failSolve = 'solver\nblew up'
    const failed = await request(state, { packages: ['six'], reason: 'need six' })
    assert.deepEqual(failed, { error: 'solver blew up' })
    assert.equal(state.started.length, 0)
    assert.equal(existsSync(join(state.project, '.phi', 'environments')), false)
    assert.equal(existsSync(join(state.project, '.phi', 'environments.json')), false)
  } finally {
    remove(state.project)
  }
})

test('env_request writes a project environment, then builds it, and a second request extends it', async () => {
  const state = harness()
  try {
    const first = await request(state, { packages: ['six'], reason: 'need six' })
    const expectedSourcePackages = [
      {
        name: 'ggplot2',
        source: 'cran',
        ref: '3.5.0',
        sha256: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
      }
    ]
    assert.deepEqual(first, {
      ref: 'project:python-x1',
      envId: 'built-python-x1',
      name: 'python-x1',
      added: ['six'],
      sourcePackages: expectedSourcePackages
    })
    assert.deepEqual(state.questions, [
      '基于 phi:python@1 创建隔离扩展环境（不修改基础环境），并安装 six。原因：need six'
    ])
    assert.equal(state.solved.length, 1)
    const solved = state.solved[0]
    assert.ok(solved)
    assert.equal(solved.condaOverrides, undefined)
    assert.equal(solved.spec.name, 'python-x1')
    const expectedChannels =
      state.platform === 'win32-x64' ? ['conda-forge'] : ['conda-forge', 'bioconda']
    assert.deepEqual(solved.spec.channels, expectedChannels)
    assert.deepEqual(solved.spec.dependencies, ['python=3.12', 'six'])
    assert.equal(solved.spec.description, 'base python')
    assert.deepEqual(solved.spec.host, [{ name: 'python', description: 'CPython' }])
    assert.equal(solved.spec.sourcePackages?.[0]?.name, 'ggplot2')
    assert.deepEqual(state.started, ['project:python-x1'])

    const spec = readProjectSpec(state.project, 'python-x1')
    assert.equal(spec.name, 'python-x1')
    assert.deepEqual(spec.dependencies, ['python=3.12', 'six'])
    assert.deepEqual(spec.channels, expectedChannels)
    assert.equal(spec.description, 'base python')
    assert.deepEqual(spec.host, [{ name: 'python', description: 'CPython' }])
    assert.equal(spec.sourcePackages?.[0]?.name, 'ggplot2')
    assert.equal(
      readFileSync(
        join(state.project, '.phi', 'environments', 'python-x1', 'locks', `${state.platform}.txt`),
        'utf8'
      ),
      lockText(state.platform)
    )
    assert.deepEqual(
      JSON.parse(readFileSync(join(state.project, '.phi', 'environments.json'), 'utf8')),
      {
        version: 1,
        overrides: { 'phi:python@1': 'project:python-x1' }
      }
    )

    const second = await request(state, { packages: ['requests'], reason: 'http' })
    assert.deepEqual(second, {
      ref: 'project:python-x2',
      envId: 'built-python-x2',
      name: 'python-x2',
      added: ['requests'],
      sourcePackages: expectedSourcePackages
    })
    assert.deepEqual(
      state.questions[1],
      '基于 project:python-x1 创建隔离扩展环境（不修改基础环境），并安装 requests。原因：http'
    )
    const extended = state.solved[1]
    assert.ok(extended)
    assert.deepEqual(extended.spec.dependencies, ['python=3.12', 'six', 'requests'])
    assert.deepEqual(extended.spec.channels, expectedChannels)
    assert.equal(extended.spec.sourcePackages?.[0]?.name, 'ggplot2')
    assert.equal(
      existsSync(join(state.project, '.phi', 'environments', 'python-x1', 'environment.yml')),
      true
    )
    assert.deepEqual(
      JSON.parse(readFileSync(join(state.project, '.phi', 'environments.json'), 'utf8')),
      {
        version: 1,
        overrides: { 'phi:python@1': 'project:python-x2' }
      }
    )
    assert.equal(readProjectSpec(state.project, 'python-x2').name, 'python-x2')
  } finally {
    remove(state.project)
  }
})

test('a Windows request for a WSL base keeps the WSL target through solve and build', async () => {
  const state = harness()
  try {
    state.platform = 'win32-x64'
    const result = await request(state, {
      environment: 'phi:python-wsl@1',
      packages: ['six'],
      reason: 'need six'
    })
    assert.ok('ref' in result, JSON.stringify(result))
    assert.match(state.questions[0] ?? '', /WSL2/)
    assert.equal(state.solved[0]?.platform, 'linux-x64')
    assert.equal(state.solved[0]?.runtime, 'wsl2')
    assert.deepEqual(state.buildTargets, [{ platform: 'linux-x64', runtime: 'wsl2' }])
    assert.equal(
      readFileSync(
        join(state.project, '.phi/environments/python-wsl-x1/locks/linux-x64.txt'),
        'utf8'
      ),
      lockText('linux-x64')
    )
    const bound = await request(state, {
      boundSession: true,
      environment: 'phi:python-wsl@1',
      packages: ['requests'],
      reason: 'need requests'
    })
    assert.ok('error' in bound)
    assert.match(bound.error, /Windows agent shell cannot be bound/)
    assert.equal(state.questions.length, 1)
  } finally {
    remove(state.project)
  }
})

test('a failed project environment build preserves the previously ready override', async () => {
  const state = harness()
  try {
    const original = await request(state, { packages: ['six'], reason: 'need six' })
    assert.ok('ref' in original, JSON.stringify(original))
    const overridePath = join(state.project, '.phi', 'environments.json')
    const before = readFileSync(overridePath, 'utf8')
    state.failBuild = 'dependency install failed'
    const failed = await request(state, { packages: ['requests'], reason: 'need requests' })
    assert.deepEqual(failed, { error: 'dependency install failed' })
    assert.deepEqual(state.started, ['project:python-x1', 'project:python-x2'])
    assert.equal(readFileSync(overridePath, 'utf8'), before)
  } finally {
    remove(state.project)
  }
})

test('skill host and bindSession resolve through the project override', async () => {
  const project = mkdtempSync(join(tmpdir(), 'phi-env-override-'))
  const runtime = mkdtempSync(join(tmpdir(), 'phi-env-runtime-'))
  try {
    const platform = currentPlatform()
    const environmentsDir = join(runtime, 'environments')
    copyMinimal(join(environmentsDir, 'phi-python'))
    copyMinimal(join(project, '.phi', 'environments', 'python-x1'), 'python-x1')
    writeFileSync(
      join(project, '.phi', 'environments.json'),
      `${JSON.stringify({ version: 1, overrides: { 'phi:python@1': 'project:python-x1' } }, null, 2)}\n`
    )
    const skillDir = join(project, 'echo')
    mkdirSync(join(skillDir, 'scripts'), { recursive: true })
    writeFileSync(join(skillDir, 'scripts', 'echo.py'), 'print(1)\n')
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      `---
name: echo
description: Echo script arguments as JSON.
phi:
  environment: phi:python@1
  toolPrefix: echo
  scripts:
    - name: echo
      description: Print the flags passed to the script as JSON.
      run: [python, ./scripts/echo.py]
      args:
        type: object
        additionalProperties: false
        properties:
          message:
            type: string
      approval: read
---
Echo script arguments as JSON.
`
    )
    const asked: string[] = []
    const builds = {
      list: () => [],
      cancel() {
        return undefined
      },
      start() {
        throw new Error('the override test must not build')
      }
    }
    const host = createSkillHost({
      runtimeRoot: runtime,
      environmentsDir,
      platform,
      listSkillDirs: async () => [skillDir],
      builds,
      confirmBuild: async (prompt) => {
        asked.push(prompt.ref)
        return false
      }
    })
    assert.equal(host.approvalFor('env_request', {}), undefined)
    await host.scriptTools({ cwd: project })
    const run = await host.run({
      requestId: 'run-1',
      cwd: project,
      skill: 'echo',
      script: 'echo.py',
      runtimeSessionId: 'runtime-1'
    })
    assert.ok(run && typeof run === 'object' && 'notReady' in run)
    if ('notReady' in run) assert.equal(run.notReady.ref, 'project:python-x1')
    const tool = await host.scriptTool({
      requestId: 'tool-1',
      cwd: project,
      tool: 'echo',
      args: {},
      runtimeSessionId: 'runtime-1'
    })
    assert.equal(tool.ok, false)
    if (!tool.ok) assert.match(tool.error, /project:python-x1/)
    assert.deepEqual(asked, ['project:python-x1', 'project:python-x1'])

    const bound = await bindAgentSession(
      { runtimeSessionId: 'runtime-1', ref: 'phi:python@1', agent: 'Scanpy', cwd: project },
      {
        root: runtime,
        environmentsDir,
        platform,
        builds,
        confirmBuild: async (prompt) => {
          asked.push(prompt.ref)
          return false
        }
      }
    )
    assert.ok('notReady' in bound)
    if ('notReady' in bound) assert.equal(bound.notReady.ref, 'project:python-x1')

    const projectDescriptor = describeEnvironment('project:python-x1', {
      projectDir: project,
      platform
    })
    installReady(runtime, projectDescriptor, { python: shell(['echo from-project']) })
    const executed = await runSkillScript({
      root: runtime,
      projectDir: project,
      skill: skillStub(skillDir, 'echo', 'phi:python@1'),
      script: 'echo.py',
      environmentsDir,
      platform
    })
    assert.equal(executed.envId, envIdFor(projectDescriptor))
    assert.match(executed.stdout, /from-project/)
    assert.deepEqual(executed.warnings, [])

    writeFileSync(
      join(project, '.phi', 'environments.json'),
      `${JSON.stringify({ version: 1, overrides: { 'phi:python@1': 'project:gone-x1' } }, null, 2)}\n`
    )
    const phi = describeEnvironment('phi:python@1', { environmentsDir, platform })
    installReady(runtime, phi, { python: shell(['echo base']) })
    const ignored = await bindAgentSession(
      { runtimeSessionId: 'runtime-1', ref: 'phi:python@1', agent: 'Scanpy', cwd: project },
      { root: runtime, environmentsDir, platform }
    )
    assert.ok(!('notReady' in ignored))
    if (!('notReady' in ignored)) {
      assert.equal(ignored.ref, 'phi:python@1')
      assert.match(ignored.warnings?.[0] ?? '', /missing project environment 'project:gone-x1'/)
    }
  } finally {
    remove(project)
    remove(runtime)
  }
})

test('a bound env_request swaps the live bash variables and skill environment', async () => {
  const binding: EnvRequestBinding = {
    ref: 'phi:python@1',
    variables: { PATH: '/old/bin', HOME: '/old' }
  }
  let handler:
    ((event: { toolName: string; input: unknown }) => { input?: unknown } | undefined) | undefined
  createEnvironmentBindingExtension(binding)({
    on(event, fn) {
      if (event === 'tool_call') {
        handler = fn as NonNullable<typeof handler>
      }
    }
  } as never)
  if (!handler) throw new Error('binding extension did not register tool_call')
  const rewrite = handler

  const before = rewrite({ toolName: 'bash', input: { command: 'python -c "import six"' } })
  const beforeEnv = (before?.input as { env?: Record<string, string> } | undefined)?.env
  assert.equal(beforeEnv?.PATH, '/old/bin')

  const seen: string[] = []
  const requestHost: SkillHostRequest = async (method, params) => {
    assert.ok(params && typeof params === 'object' && !Array.isArray(params))
    const requestParams = params as Record<string, unknown>
    if (method === 'skills.run' || method === 'skills.scriptTool') {
      seen.push(String(requestParams.sessionEnvironment))
      return { notReady: { ref: 'x', envId: 'e', message: 'not ready' } }
    }
    if (method === 'environments.request') {
      assert.ok(
        requestParams.environment === 'phi:python@1' || requestParams.environment === 'plugin:demo'
      )
      return {
        ref: 'project:python-x1',
        envId: 'project-p0000000000-python-x1-abcdefabcdef',
        name: 'python-x1',
        added: ['six']
      }
    }
    if (method === 'environments.bindSession') {
      assert.equal(requestParams.ref, 'project:python-x1')
      return {
        ref: 'project:python-x1',
        envId: 'project-p0000000000-python-x1-abcdefabcdef',
        variables: { PATH: '/new/bin', HOME: '/new' }
      }
    }
    throw new Error(`unexpected ${method}`)
  }
  const ctx = { cwd: '/proj', recentUserImages: () => [] }
  const skillRun = buildSkillRunTool(requestHost, {
    runtimeSessionId: 'runtime-1',
    environmentBinding: binding
  })
  const scriptTool = buildScriptTools(
    [
      {
        name: 'echo',
        description: 'echo',
        parameters: { type: 'object', properties: {} },
        attachTo: ['Scanpy'],
        skill: 'echo',
        approval: 'read'
      }
    ],
    requestHost,
    { runtimeSessionId: 'runtime-1', environmentBinding: binding }
  )[0]
  assert.ok(scriptTool)
  await skillRun.execute(
    'call-1',
    { skill: 'echo', script: 'echo.py' },
    undefined,
    ctx as never,
    undefined
  )
  await scriptTool.execute('call-2', {}, undefined, ctx as never, undefined)

  const tool = buildEnvRequestTool(requestHost, {
    runtimeSessionId: 'runtime-1',
    binding,
    agent: 'Scanpy'
  })
  assert.equal(tool.approval, 'read')
  const result = await tool.execute(
    'call-3',
    { packages: ['six'], reason: 'need six' },
    undefined,
    ctx as never,
    undefined
  )
  const text = (result.content as Array<{ text: string }>).map((block) => block.text).join('')
  assert.match(text, /python-x1/)
  assert.equal(result.isError, undefined)
  assert.equal(binding.ref, 'project:python-x1')
  assert.equal(binding.variables.PATH, '/new/bin')

  await skillRun.execute(
    'call-4',
    { skill: 'echo', script: 'echo.py' },
    undefined,
    ctx as never,
    undefined
  )
  await scriptTool.execute('call-5', {}, undefined, ctx as never, undefined)
  assert.deepEqual(seen, ['phi:python@1', 'phi:python@1', 'project:python-x1', 'project:python-x1'])

  const after = rewrite({ toolName: 'bash', input: { command: 'python -c "import six"' } })
  const afterInput = after?.input as { command?: string; env?: Record<string, string> } | undefined
  assert.equal(afterInput?.env?.PATH, '/new/bin')
  assert.match(afterInput?.command ?? '', /import six/)

  const main = buildEnvRequestTool(requestHost, {
    runtimeSessionId: 'runtime-1',
    requireEnvironment: true
  })
  const missing = await main.execute(
    'call-6',
    { packages: ['six'], reason: 'need six' },
    undefined,
    ctx as never,
    undefined
  )
  assert.equal(missing.isError, true)
  const sent = await main.execute(
    'call-7',
    { packages: ['six'], reason: 'need six', environment: 'plugin:demo' },
    undefined,
    ctx as never,
    undefined
  )
  assert.match(
    (sent.content as Array<{ text: string }>).map((block) => block.text).join(''),
    /python-x1/
  )
})

function integrationSkip(): string | false {
  if (process.env.PHI_RUNTIME_INTEGRATION !== '1') {
    return 'network integration: set PHI_RUNTIME_INTEGRATION=1 (npm run test:runtime)'
  }
  if (process.env.PHI_OFFLINE === '1') return 'PHI_OFFLINE=1'
  try {
    getMicromambaPath()
    return false
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

test(
  'env_request solves and builds six without changing the base environment',
  { skip: integrationSkip(), timeout: 900_000 },
  async () => {
    const platform = findPlatform()
    if (!platform) throw new Error(`unsupported platform: ${process.platform}-${process.arch}`)
    const root = createTestRuntimeRoot('env-request-six')
    const project = mkdtempSync(join(tmpdir(), 'phi-env-request-project-'))
    try {
      const environmentsDir = join(root, 'environments')
      copyMinimal(join(environmentsDir, 'phi-python'))
      const base = describeEnvironment('phi:python@1', { environmentsDir, platform })
      const baseHandle = await buildEnvironment(root, base)
      const baseMissing = await runInEnvironment(baseHandle, ['python', '-c', 'import six'], {
        cwd: project
      })
      assert.notEqual(baseMissing.exitCode, 0)

      const result = await requestProjectEnvironment(
        {
          runtimeSessionId: 'runtime-1',
          cwd: project,
          packages: ['six'],
          reason: 'need six',
          environment: 'phi:python@1'
        },
        {
          root,
          platform,
          environmentsDir,
          confirm: async () => true,
          builds: createEnvironmentBuilds({ root })
        }
      )
      assert.ok(!('error' in result) && !('declined' in result), JSON.stringify(result))
      if ('error' in result || 'declined' in result) return
      assert.equal(result.ref, 'project:python-x1')
      assert.deepEqual(result.added, ['six'])
      const spec = parseEnvironmentSpec(
        readFileSync(join(project, '.phi', 'environments', 'python-x1', 'environment.yml'), 'utf8')
      )
      assert.equal(spec.ok, true)
      if (!spec.ok) return
      assert.deepEqual(spec.spec.dependencies, ['python=3.12', 'six'])
      const lock = readFileSync(
        join(project, '.phi', 'environments', 'python-x1', 'locks', `${platform}.txt`),
        'utf8'
      )
      assert.match(lock, /# download-bytes: \d+/)
      assert.equal(lock.includes('# baseline:'), false)

      const created = describeEnvironment(result.ref, { projectDir: project, platform })
      const handle = readyEnvironment(root, created)
      assert.equal(handle.envId, result.envId)
      const imported = await runInEnvironment(handle, ['python', '-c', 'import six'], {
        cwd: project
      })
      assert.equal(imported.exitCode, 0, imported.stderr)

      const baseStillMissing = await runInEnvironment(baseHandle, ['python', '-c', 'import six'], {
        cwd: project
      })
      assert.notEqual(baseStillMissing.exitCode, 0)
    } finally {
      removeTree(root)
      remove(project)
    }
  }
)

test('Windows env_request rewrites compatible conda aliases and notes adaptation', async () => {
  const state = harness()
  try {
    writeFileSync(
      join(state.environmentsDir, 'phi-python', 'locks', 'win32-x64.txt'),
      lockText('linux-x64')
    )
    state.platform = 'win32-x64'
    const result = await request(state, {
      packages: ['sklearn>=1.4'],
      reason: 'ML clustering'
    })
    assert.ok('ref' in result, JSON.stringify(result))
    if (!('ref' in result)) return
    assert.deepEqual(result.added, ['scikit-learn>=1.4'])
    assert.match(state.questions[0] ?? '', /scikit-learn>=1\.4/)
    assert.match(result.notice ?? '', /sklearn>=1\.4 → scikit-learn>=1\.4/)
    assert.equal(state.solved[0]?.platform, 'win32-x64')
    assert.deepEqual(state.solved[0]?.spec.dependencies, ['python=3.12', 'scikit-learn>=1.4'])
  } finally {
    remove(state.project)
  }
})

test('Windows env_request routes bioconda packages to ready WSL2 Python or R environments with bioconda channel', async () => {
  const state = harness()
  try {
    writeFileSync(
      join(state.environmentsDir, 'phi-python', 'locks', 'win32-x64.txt'),
      lockText('linux-x64')
    )
    // Also seed bundled phi-r fixture for phi:r@1 -> phi:r-wsl@1
    const rDir = join(state.environmentsDir, 'phi-r')
    mkdirSync(join(rDir, 'locks'), { recursive: true })
    writeFileSync(
      join(rDir, 'environment.yml'),
      'name: phi-r\nchannels:\n  - conda-forge\ndependencies:\n  - r-base=4.4\n'
    )
    cpSync(join(FIXTURE, 'locks'), join(rDir, 'locks'), { recursive: true })
    writeFileSync(join(rDir, 'locks', 'win32-x64.txt'), lockText('linux-x64'))

    state.platform = 'win32-x64'
    const readyWsl = (): { status: 'ready'; executable: string; distro: string } => ({
      status: 'ready',
      executable: 'C:\\Windows\\System32\\wsl.exe',
      distro: 'Ubuntu'
    })

    const pyResult = await request(
      state,
      { environment: 'phi:python@1', packages: ['pysam'], reason: 'read BAM' },
      { probeWsl: readyWsl, listRemoteHosts: () => [] }
    )
    assert.ok('ref' in pyResult, JSON.stringify(pyResult))
    if (!('ref' in pyResult)) return
    assert.equal(pyResult.ref, 'project:python-wsl-x1')
    assert.match(pyResult.notice ?? '', /phi:python-wsl@1/)
    assert.equal(state.solved[0]?.platform, 'linux-x64')
    assert.equal(state.solved[0]?.runtime, 'wsl2')
    assert.deepEqual(state.solved[0]?.spec.channels, ['conda-forge', 'bioconda'])

    const rResult = await request(
      state,
      { environment: 'phi:r@1', packages: ['bioconductor-deseq2'], reason: 'RNA-seq DE' },
      { probeWsl: readyWsl, listRemoteHosts: () => [] }
    )
    assert.ok('ref' in rResult, JSON.stringify(rResult))
    if (!('ref' in rResult)) return
    assert.equal(rResult.ref, 'project:r-wsl-x1')
    assert.equal(state.solved[1]?.platform, 'linux-x64')
    assert.equal(state.solved[1]?.runtime, 'wsl2')
    assert.deepEqual(state.solved[1]?.spec.channels, ['conda-forge', 'bioconda'])
  } finally {
    remove(state.project)
  }
})

test('Windows env_request returns structured guidance instead of raw solver errors when WSL2 is missing or solve fails', async () => {
  const state = harness()
  try {
    writeFileSync(
      join(state.environmentsDir, 'phi-python', 'locks', 'win32-x64.txt'),
      lockText('linux-x64')
    )
    state.platform = 'win32-x64'

    const missingWsl = await request(
      state,
      { environment: 'phi:python@1', packages: ['pysam'], reason: 'read BAM' },
      {
        probeWsl: () => ({ status: 'missing' }),
        listRemoteHosts: () => [{ id: 'h1', label: 'Cluster', hostAlias: 'slurm-01' }]
      }
    )
    assert.ok('error' in missingWsl)
    if (!('error' in missingWsl)) return
    assert.equal(missingWsl.guidance?.code, 'windows_bioconda_unsupported')
    assert.equal(missingWsl.guidance?.options[0]?.id, 'setup-wsl2')
    assert.equal(missingWsl.guidance?.options[1]?.id, 'use-remote-host')
    assert.equal(state.questions.length, 0)
    assert.equal(state.solved.length, 0)

    state.failSolve = 'LibMambaUnsatisfiableError: nothing provides requested custom-bio-tool'
    const solverFail = await request(
      state,
      { environment: 'phi:python@1', packages: ['custom-bio-tool'], reason: 'need bio tool' },
      {
        probeWsl: () => ({ status: 'missing' }),
        listRemoteHosts: () => []
      }
    )
    assert.ok('error' in solverFail)
    if (!('error' in solverFail)) return
    assert.equal(solverFail.guidance?.code, 'windows_bioconda_unsupported')
    assert.match(solverFail.error, /wsl --install/)
  } finally {
    remove(state.project)
  }
})

test('local env_request includes bioconda after conda-forge on non-Windows platforms even for unlisted bio packages', async () => {
  const state = harness()
  try {
    writeFileSync(
      join(state.environmentsDir, 'phi-python', 'locks', 'win32-x64.txt'),
      lockText('linux-x64')
    )
    const baseSpecBefore = readFileSync(
      join(state.environmentsDir, 'phi-python', 'environment.yml'),
      'utf8'
    )
    for (const targetPlatform of ['linux-x64', 'darwin-arm64'] as const) {
      const iter = harness()
      try {
        iter.platform = targetPlatform
        const result = await request(iter, {
          packages: ['pydeseq2', 'gseapy', 'pysradb'],
          reason: 'differential expression and GEO retrieval'
        })
        assert.ok('ref' in result, JSON.stringify(result))
        assert.deepEqual(iter.solved[0]?.spec.channels, ['conda-forge', 'bioconda'])
      } finally {
        remove(iter.project)
      }
    }
    assert.equal(
      readFileSync(join(state.environmentsDir, 'phi-python', 'environment.yml'), 'utf8'),
      baseSpecBefore
    )

    // Native Windows (without WSL) keeps conda-forge only and preserves Windows guardrails.
    state.platform = 'win32-x64'
    const nativeWin = await request(state, {
      packages: ['scipy'],
      reason: 'stats'
    })
    assert.ok('ref' in nativeWin, JSON.stringify(nativeWin))
    assert.deepEqual(state.solved[0]?.spec.channels, ['conda-forge'])
  } finally {
    remove(state.project)
  }
})

test('local env_request normalizes allowlisted channel prefixes and whitespace across solve and approval UI', async () => {
  const state = harness()
  try {
    const result = await request(state, {
      packages: [
        '  conda-forge::openpyxl  ',
        'Bioconda::bioconductor-deseq2>=1.42',
        'CONDA-FORGE::numpy=1.26'
      ],
      reason: 'excel and RNA-seq'
    })
    assert.ok('ref' in result, JSON.stringify(result))
    if (!('ref' in result)) return
    assert.deepEqual(result.added, ['openpyxl', 'bioconductor-deseq2>=1.42', 'numpy=1.26'])
    assert.match(state.questions[0] ?? '', /openpyxl、bioconductor-deseq2>=1\.42、numpy=1\.26/)
    assert.doesNotMatch(state.questions[0] ?? '', /::/)
    assert.deepEqual(state.solved[0]?.spec.dependencies, [
      'python=3.12',
      'openpyxl',
      'bioconductor-deseq2>=1.42',
      'numpy=1.26'
    ])
  } finally {
    remove(state.project)
  }
})

test('local env_request production entry falls back to a CRAN source package when conda lacks it', async () => {
  const state = harness()
  const root = mkdtempSync(join(tmpdir(), 'phi-cran-local-root-'))
  const originalFetch = globalThis.fetch
  const fetched: string[] = []
  const archive = Buffer.from('fake omicwas tarball bytes')
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input)
    fetched.push(url)
    if (url === 'https://cran.r-project.org/src/contrib/PACKAGES') {
      return new Response(
        'Package: omicwas\nVersion: 0.8.0\nImports: glmnet, dplyr, MASS\nNeedsCompilation: no\n'
      )
    }
    if (url === 'https://cran.r-project.org/src/contrib/omicwas_0.8.0.tar.gz') {
      return new Response(archive)
    }
    return new Response('missing', { status: 404 })
  }) as typeof fetch
  try {
    const result = await request(
      state,
      { packages: ['r-omicwas'], reason: 'run omicwas::ctcisQTL' },
      {
        root,
        solve: async (input) => {
          state.solved.push(input)
          if (input.spec.dependencies.includes('r-omicwas')) {
            // Exactly what solveDryRun throws for a real `create --dry-run --json` failure.
            throw new Error(
              `${input.platform}:\n${solverFailureText({ code: 1, stdout: MAMBA_JSON_MISSING_OMICWAS, stderr: '' })}`
            )
          }
          return lockText(input.platform === 'win32-x64' ? 'linux-x64' : input.platform)
        }
      }
    )
    assert.ok('ref' in result, JSON.stringify(result))
    assert.equal(state.questions.length, 1, 'the approved package needs no second prompt')
    assert.equal(state.solved.length, 2)
    assert.equal(state.started.length, 1)
    assert.match(result.notice ?? '', /built from CRAN source: omicwas 0\.8\.0/)
    assert.deepEqual(result.added, ['r-omicwas'], 'reports what the user asked for, not its deps')

    const spec = readProjectSpec(state.project, result.name)
    assert.ok(!spec.dependencies.includes('r-omicwas'))
    assert.ok(spec.dependencies.includes('r-glmnet') && spec.dependencies.includes('r-dplyr'))
    assert.ok(spec.dependencies.includes('r-mass'), 'recommended packages are conda deps')
    const sha = createHash('sha256').update(archive).digest('hex')
    assert.deepEqual(
      spec.sourcePackages?.map((pkg) => `${pkg.name}@${pkg.ref}:${pkg.sha256}`),
      [
        'ggplot2@3.5.0:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
        `omicwas@0.8.0:${sha}`
      ]
    )
    assert.ok(existsSync(join(root, 'sources', sha)), 'archive is cached for the source installer')
    assert.deepEqual(fetched, [
      'https://cran.r-project.org/src/contrib/PACKAGES',
      'https://cran.r-project.org/src/contrib/omicwas_0.8.0.tar.gz'
    ])

    // env_diagnose (real host handler, default listing) shows the agent this environment
    // already provides the package, with a reuse call it can make instead of a new build.
    const diagnosis = formatDiagnosticReportSummary(
      await handleEnvironmentDiagnoseRequest(
        { cwd: state.project, topic: 'managed', package: 'r-omicwas, r-glmnet, r-foo' },
        {
          root,
          environmentsDir: state.environmentsDir,
          platform: state.platform,
          detectHost: () => [],
          listRemoteHosts: () => []
        }
      )
    )
    assert.match(
      diagnosis,
      new RegExp(
        `- ${result.ref}（替代 phi:python@1） \\[命中 2/3：r-omicwas, r-glmnet；缺：r-foo\\]`
      )
    )
    assert.match(diagnosis, new RegExp(`覆盖度提示：${result.ref} 命中最多`))

    // Asking again from the original base reuses the CRAN-built environment: no solve,
    // no new project environment, no download.
    const again = await request(
      state,
      { packages: ['r-omicwas'], reason: 'run omicwas again' },
      { root, solve: async () => assert.fail('a satisfied request must not solve') }
    )
    assert.ok('ref' in again, JSON.stringify(again))
    assert.equal(again.ref, result.ref)
    assert.match(again.notice ?? '', /Reused existing environment/)
    assert.equal(state.solved.length, 2)
    assert.equal(fetched.length, 2)

    // Without the override the base is the bundled environment; the earlier sibling
    // environment is still found and the override is restored to it.
    writeFileSync(
      join(state.project, '.phi', 'environments.json'),
      '{ "version": 1, "overrides": {} }\n'
    )
    const sibling = await request(
      state,
      { packages: ['r-omicwas'], reason: 'run omicwas from the base' },
      { root, solve: async () => assert.fail('a satisfied request must not solve') }
    )
    assert.ok('ref' in sibling, JSON.stringify(sibling))
    assert.equal(sibling.ref, result.ref)
    const overrides = JSON.parse(
      readFileSync(join(state.project, '.phi', 'environments.json'), 'utf8')
    ) as { overrides: Record<string, string> }
    assert.equal(overrides.overrides['phi:python@1'], result.ref)
    // The fake builder never installs, so each reuse above still had to be approved.
    assert.equal(state.questions.length, 3)

    // Once the environment is installed, binding it installs nothing and is not asked.
    const built = describeEnvironment(result.ref, {
      projectDir: state.project,
      environmentsDir: state.environmentsDir,
      platform: state.platform
    })
    const envId = installReady(root, built, {})
    updateEnvironmentEntry(root, envId, {
      name: built.spec.name,
      kind: 'project',
      platform: built.platform,
      prefix: join(root, 'envs', envId),
      status: 'ready',
      lockSha256: createHash('sha256').update(built.lockText).digest('hex')
    })
    state.confirm = false
    const startedBefore = state.started.length
    const ready = await request(
      state,
      { packages: ['r-omicwas'], reason: 'run omicwas once installed' },
      { root, solve: async () => assert.fail('a satisfied request must not solve') }
    )
    assert.ok('ref' in ready, JSON.stringify(ready))
    assert.equal(ready.ref, result.ref)
    assert.equal(state.questions.length, 3, 'an installed environment is bound without asking')
    assert.equal(state.started.length, startedBefore + 1)

    // A request the installed environment cannot satisfy is still asked before anything runs.
    const missing = await request(state, { packages: ['r-foo'], reason: 'needs r-foo' }, { root })
    assert.deepEqual(missing, { declined: true })
    assert.equal(state.questions.length, 4)
  } finally {
    globalThis.fetch = originalFetch
    remove(root)
    remove(state.project)
  }
})

test('local env_request enforces real prefix metadata before skipping confirmation, supports sharedEnvRoots, and prevents self-cycle overrides', async () => {
  const { retargetOverrides } = await import('../src/main/agent/content/env-request-reuse')
  const { saveEnvironmentStorageConfig } = await import('../src/main/agent/envs/storage-config')

  const state = harness()
  const root = mkdtempSync(join(tmpdir(), 'phi-env-reuse-guard-'))
  const sharedRoot = mkdtempSync(join(tmpdir(), 'phi-env-shared-root-'))
  const agentDir = mkdtempSync(join(tmpdir(), 'phi-env-agent-dir-'))
  try {
    const created = await request(
      state,
      { packages: ['six'], reason: 'seed project env' },
      { root, agentDir }
    )
    assert.ok('ref' in created)
    const built = describeEnvironment(created.ref, {
      projectDir: state.project,
      environmentsDir: state.environmentsDir,
      platform: state.platform
    })
    const envId = installReady(root, built, {})
    updateEnvironmentEntry(root, envId, {
      name: built.spec.name,
      kind: 'project',
      platform: built.platform,
      prefix: join(root, 'envs', envId),
      status: 'ready',
      lockSha256: createHash('sha256').update(built.lockText).digest('hex')
    })

    rmSync(join(root, 'envs', envId, '.phi', 'env.json'), { force: true })
    state.confirm = false
    const questionsBefore = state.questions.length
    const startedBefore = state.started.length
    const blockedOnCorrupt = await request(
      state,
      { packages: ['six'], reason: 'must prompt when metadata missing' },
      { root, agentDir }
    )
    assert.deepEqual(blockedOnCorrupt, { declined: true })
    assert.equal(state.questions.length, questionsBefore + 1)
    assert.equal(state.started.length, startedBefore)

    rmSync(join(root, 'envs'), { recursive: true, force: true })
    rmSync(join(root, 'index.json'), { force: true })
    installReady(sharedRoot, built, {})
    saveEnvironmentStorageConfig({ sharedEnvRoots: [sharedRoot] }, agentDir)
    const fromShared = await request(
      state,
      { packages: ['six'], reason: 'reuse from shared root' },
      { root, agentDir }
    )
    assert.ok('ref' in fromShared, JSON.stringify(fromShared))
    assert.equal(fromShared.ref, created.ref)
    assert.equal(state.questions.length, questionsBefore + 1)

    retargetOverrides(state.project, created.ref, created.ref, created.ref)
    const overrides = JSON.parse(
      readFileSync(join(state.project, '.phi', 'environments.json'), 'utf8')
    ) as { overrides: Record<string, string> }
    assert.equal(overrides.overrides[created.ref], undefined)
  } finally {
    remove(root)
    remove(sharedRoot)
    remove(agentDir)
    remove(state.project)
  }
})

test('environments.request protocol schema accepts guidance and env_diagnose normalizes bare R names while filtering non-extendable refs', async () => {
  const { KERNEL_HOST_CAPABILITY_REGISTRY } =
    await import('../src/shared/kernel-protocol/host-capabilities')
  const winState = harness()
  try {
    writeFileSync(
      join(winState.environmentsDir, 'phi-python', 'locks', 'win32-x64.txt'),
      lockText('linux-x64')
    )
    winState.platform = 'win32-x64'
    const winBlocked = await request(
      winState,
      { packages: ['pysam'], reason: 'bioconda on win32 without WSL2' },
      { probeWsl: () => ({ status: 'missing' }), listRemoteHosts: () => [] }
    )
    assert.ok('error' in winBlocked && winBlocked.guidance)
    const parsed =
      KERNEL_HOST_CAPABILITY_REGISTRY['environments.request'].result.safeParse(winBlocked)
    assert.equal(parsed.success, true, JSON.stringify(parsed))
  } finally {
    remove(winState.project)
  }

  const diagText = formatDiagnosticReportSummary({
    platform: { os: 'darwin', arch: 'arm64', phiPlatform: 'osx-arm64' },
    hostDependencies: [],
    remoteHosts: [],
    packageQuery: 'omicwas, limma',
    managedEnvironments: [
      {
        ref: 'skill:custom-skill',
        name: 'custom-skill',
        source: 'skill',
        state: 'ready',
        packages: ['r-base', 'omicwas', 'bioconductor-limma']
      },
      {
        ref: 'project:r-x1',
        name: 'r-x1',
        source: 'project',
        state: 'ready',
        packages: ['r-base', 'omicwas']
      }
    ]
  })
  assert.doesNotMatch(diagText, /environment="skill:custom-skill"/)
  assert.match(
    diagText,
    /env_request\(environment="project:r-x1", packages=\["r-omicwas", "bioconductor-limma"\]\)/
  )
})
