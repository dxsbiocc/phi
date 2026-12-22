import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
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

import {
  resolveRemoteBaseEnvironment,
  resolveRemoteBaseEnvironmentFromDir
} from '../src/main/agent/remote-runtime/base-environment'
import { RemoteEnvironmentService } from '../src/main/agent/remote-runtime/environment-service'
import {
  buildRemoteRSpecInstallScript,
  resolveRemoteRYamlPlan
} from '../src/main/agent/remote-runtime/r-yaml-environment'
import { ensureRemoteUvBinary } from '../src/main/agent/remote-runtime/remote-uv-toolchain'
import { RemoteSkillService } from '../src/main/agent/remote-runtime/skill-service'
import type {
  RemoteRuntimeWorkspace,
  RemoteSkillSource
} from '../src/main/agent/remote-runtime/types'
import { LocalHost } from '../src/main/agent/workspace-host/local-host'
import type { HostCapabilityProfile, WorkspaceHost } from '../src/main/agent/workspace-host/types'

function withFakePlatform(
  host: LocalHost,
  platform: HostCapabilityProfile['platform']
): WorkspaceHost {
  return {
    fs: host.fs,
    exec: host.exec,
    transfer: host.transfer,
    capabilities: () => ({ ...host.capabilities(), platform }),
    close: async () => undefined
  }
}

function createFakeWorkspace(
  projectRoot: string,
  runtimeRoot: string,
  platform: HostCapabilityProfile['platform'],
  overrides: { micromambaPath?: string; uvPath?: string } = {}
): RemoteRuntimeWorkspace {
  const projectHost = withFakePlatform(new LocalHost(projectRoot), platform)
  const runtimeHost = withFakePlatform(new LocalHost(runtimeRoot), platform)
  const execWithInput: RemoteRuntimeWorkspace['execWithInput'] = (script, options) =>
    new Promise((resolve, reject) => {
      const child = spawn('/bin/sh', ['-s'], { stdio: ['pipe', 'pipe', 'pipe'] })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8')
      })
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8')
      })
      const onAbort = (): void => {
        child.kill('SIGTERM')
      }
      options?.signal?.addEventListener('abort', onAbort, { once: true })
      child.on('error', reject)
      child.on('close', (code) => {
        options?.signal?.removeEventListener('abort', onAbort)
        resolve({
          code: code ?? 1,
          stdout,
          stderr,
          truncated: false,
          ...(options?.signal?.aborted ? { terminationReason: 'cancelled' as const } : {})
        })
      })
      child.stdin.end(script)
    })
  return {
    projectHost,
    runtimeHost,
    hostId: `test:${platform.arch}`,
    projectRoot,
    runtimeRoot,
    ...(overrides.micromambaPath ? { micromambaPath: overrides.micromambaPath } : {}),
    ...(overrides.uvPath ? { uvPath: overrides.uvPath } : {}),
    execWithInput,
    close: async () => {
      await Promise.all([projectHost.close(), runtimeHost.close()])
    }
  }
}

function writeExecutable(filePath: string, content: string): void {
  writeFileSync(filePath, content, 'utf8')
  chmodSync(filePath, 0o755)
}

function createFakeUvScript(): string {
  return `#!/bin/sh
set -eu
case "$1" in
  --version)
    echo "uv 0.14.0 (fake-arm64)"
    exit 0
    ;;
  venv)
    prefix=""
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --python) shift 2 ;;
        --*) shift ;;
        *) prefix="$1"; shift ;;
      esac
    done
    mkdir -p "$prefix/bin"
    cat > "$prefix/bin/python" <<'PY'
#!/bin/sh
if [ "$1" = "-c" ]; then
  echo "uv-arm64-ok"
  exit 0
fi
exec /bin/sh "$@"
PY
    chmod +x "$prefix/bin/python"
    exit 0
    ;;
  export)
    echo "numpy==2.1.0 --hash=sha256:0000"
    exit 0
    ;;
  pip)
    exit 0
    ;;
  *)
    exit 0
    ;;
esac
`
}

function createFakeMicromambaScript(logFile: string): string {
  return `#!/bin/sh
set -eu
echo "MM_CALL: $*" >> "${logFile}"
while [ "$#" -gt 0 ]; do
  case "$1" in
    --rc-file) shift 2 ;;
    create)
      shift
      prefix=""
      while [ "$#" -gt 0 ]; do
        case "$1" in
          -p) prefix="$2"; shift 2 ;;
          *) shift ;;
        esac
      done
      mkdir -p "$prefix/conda-meta" "$prefix/bin" "$prefix/lib/R/library"
      echo "# created" > "$prefix/conda-meta/history"
      cat > "$prefix/bin/Rscript" <<'RS'
#!/bin/sh
echo "RSCRIPT_CALL: $*" >> "${logFile}"
if [ -n "\${R_LIBS:-}" ] || [ -n "\${R_LIBS_SITE:-}" ] || [ -n "\${R_HOME:-}" ]; then
  echo "LEAKED_R_ENV" >&2
  exit 91
fi
exit 0
RS
      chmod +x "$prefix/bin/Rscript"
      cat > "$prefix/bin/python" <<'PY'
#!/bin/sh
echo "CONDA_PY_OK"
PY
      chmod +x "$prefix/bin/python"
      exit 0
      ;;
    run)
      shift
      prefix=""
      while [ "$#" -gt 0 ]; do
        case "$1" in
          -p) prefix="$2"; shift 2 ;;
          *) break ;;
        esac
      done
      export PATH="$prefix/bin:$PATH"
      exec "$@"
      ;;
    *) shift ;;
  esac
done
`
}

test('remote linux-arm64 uv relay + r.yaml two-stage build + skill local ./environment.yml', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-remote-sync-ext-'))
  try {
    const projectRoot = join(root, 'remote-project')
    const runtimeRoot = join(root, 'remote-runtime')
    const agentDir = join(root, 'agent-dir')
    const envsDir = join(root, 'bundled-envs')
    const fakeBinDir = join(root, 'fake-bin')
    mkdirSync(projectRoot, { recursive: true })
    mkdirSync(runtimeRoot, { recursive: true })
    mkdirSync(agentDir, { recursive: true })
    mkdirSync(envsDir, { recursive: true })
    mkdirSync(fakeBinDir, { recursive: true })

    // 1. Test linux-arm64 uv toolchain desktop relay
    const armTarSrc = join(root, 'arm-uv-src')
    mkdirSync(join(armTarSrc, 'uv-aarch64-unknown-linux-gnu'), { recursive: true })
    writeExecutable(join(armTarSrc, 'uv-aarch64-unknown-linux-gnu', 'uv'), createFakeUvScript())
    const armTarball = join(root, 'uv-aarch64-unknown-linux-gnu.tar.gz')
    execFileSync('tar', ['-czf', armTarball, '-C', armTarSrc, 'uv-aarch64-unknown-linux-gnu'])
    const armTarBytes = readFileSync(armTarball)
    const armTarSha = createHash('sha256').update(armTarBytes).digest('hex')
    const customManifest = join(root, 'manifest.json')
    writeFileSync(
      customManifest,
      JSON.stringify({
        uv: {
          version: '0.14.0',
          platforms: {
            'linux-arm64': {
              url: 'https://127.0.0.1.invalid/uv-aarch64-unknown-linux-gnu.tar.gz',
              mirrorPrefixes: [],
              sha256: armTarSha,
              archivePath: 'uv-aarch64-unknown-linux-gnu/uv'
            }
          }
        }
      })
    )

    const armWorkspace = createFakeWorkspace(projectRoot, runtimeRoot, {
      os: 'linux',
      arch: 'aarch64',
      libc: { name: 'glibc', version: '2.39' }
    })
    const provisionedArmUv = await ensureRemoteUvBinary(
      armWorkspace,
      new AbortController().signal,
      {
        agentDir,
        manifestPath: customManifest,
        fetch: async () => new Response(armTarBytes, { status: 200 })
      }
    )
    assert.equal(provisionedArmUv, join(runtimeRoot, 'bin', 'uv-0.14.0', 'uv'))
    assert.ok(existsSync(provisionedArmUv))
    await armWorkspace.close()

    // 2. Test r.yaml-only two-stage build + caching + invalidation on spec change
    const rEnvDir = join(envsDir, 'phi-r')
    mkdirSync(rEnvDir, { recursive: true })
    writeFileSync(
      join(rEnvDir, 'r.yaml'),
      [
        'backend: phi-r',
        'id: phi-r',
        'r: "4.5.3"',
        'bioconductor: "3.22"',
        'packages:',
        '  - tidyverse',
        '  - gelnet',
        ''
      ].join('\n')
    )
    const mmLog = join(root, 'mm.log')
    const fakeMm = join(fakeBinDir, 'micromamba')
    writeExecutable(fakeMm, createFakeMicromambaScript(mmLog))

    const envService = new RemoteEnvironmentService({
      openWorkspace: async () =>
        createFakeWorkspace(
          projectRoot,
          runtimeRoot,
          { os: 'linux', arch: 'aarch64', libc: { name: 'glibc', version: '2.39' } },
          { micromambaPath: fakeMm, uvPath: provisionedArmUv }
        ),
      resolveBaseEnvironment: (ref, pluginId, platform) =>
        resolveRemoteBaseEnvironment(ref, pluginId, agentDir, {
          platform,
          environmentsDir: envsDir
        }),
      confirm: async () => true,
      agentDir
    })

    const boundR = await envService.bindSession({
      runtimeSessionId: 'rt-1',
      ref: 'phi:r@1',
      agent: 'BulkRnaSeq'
    })
    assert.equal(typeof boundR.envId, 'string')
    assert.ok((boundR.envId as string).length === 64)
    const logAfterFirst = readFileSync(mmLog, 'utf8')
    assert.match(logAfterFirst, /MM_CALL:.*create.*r-base=4\.5\.3.*c-compiler/u)
    assert.match(logAfterFirst, /RSCRIPT_CALL:.*install\.packages/u)
    assert.match(logAfterFirst, /RSCRIPT_CALL:.*requireNamespace/u)

    // Second bind hits cache (no extra micromamba create)
    const createCountBefore = logAfterFirst.split('MM_CALL:').length - 1
    const boundR2 = await envService.bindSession({
      runtimeSessionId: 'rt-1',
      ref: 'phi:r@1',
      agent: 'BulkRnaSeq'
    })
    assert.equal(boundR2.envId, boundR.envId)
    const createCountAfter = readFileSync(mmLog, 'utf8').split('MM_CALL:').length - 1
    assert.equal(createCountAfter, createCountBefore)

    // 3. Test remote Skill local ./environment.yml (uv.lock-backed skill)
    const localSkillDir = join(root, 'skills', 'local-uv-skill')
    mkdirSync(join(localSkillDir, 'scripts'), { recursive: true })
    writeFileSync(
      join(localSkillDir, 'SKILL.md'),
      [
        '---',
        'name: local-uv-skill',
        'description: Skill with local uv.lock environment',
        'phi:',
        '  environment: ./environment.yml',
        '  toolPrefix: localuv',
        '  scripts:',
        '    - name: check',
        '      description: Check local uv skill env',
        '      approval: read',
        '      run: [python, ./scripts/check.py]',
        '      args:',
        '        type: object',
        '        additionalProperties: false',
        '        properties: {}',
        '---',
        '# Local UV Skill',
        ''
      ].join('\n')
    )
    writeFileSync(
      join(localSkillDir, 'uv.lock'),
      'version = 1\nrequires-python = ">=3.12"\n\n[[package]]\nname = "numpy"\nversion = "2.1.0"\n'
    )
    writeFileSync(
      join(localSkillDir, 'scripts', 'check.py'),
      'echo \'{"status":"SKILL_UV_LOCAL_OK"}\'\n'
    )

    const skillSource: RemoteSkillSource = {
      name: 'local-uv-skill',
      dir: localSkillDir,
      filePath: join(localSkillDir, 'SKILL.md'),
      insidePlugin: false
    }

    const skillService = new RemoteSkillService({
      openWorkspace: async () =>
        createFakeWorkspace(
          projectRoot,
          runtimeRoot,
          { os: 'linux', arch: 'aarch64', libc: { name: 'glibc', version: '2.39' } },
          { micromambaPath: fakeMm, uvPath: provisionedArmUv }
        ),
      environments: envService,
      listSkills: async () => [skillSource]
    })

    const tools = await skillService.scriptTools({ runtimeSessionId: 'rt-1' })
    assert.deepEqual(tools.problems, [])
    assert.equal(tools.tools.length, 1)
    assert.equal(tools.tools[0]?.name, 'localuv_check')

    const runResult = await skillService.run({
      requestId: 'req-skill-run-1',
      runtimeSessionId: 'rt-1',
      skill: 'local-uv-skill',
      script: 'check.py'
    })
    assert.equal(runResult.exitCode, 0)
    assert.match(runResult.stdout, /SKILL_UV_LOCAL_OK/u)

    const toolResult = await skillService.scriptTool({
      requestId: 'req-skill-tool-1',
      runtimeSessionId: 'rt-1',
      tool: 'localuv_check',
      args: {}
    })
    assert.equal(toolResult.ok, true)
    assert.match(JSON.stringify(toolResult), /SKILL_UV_LOCAL_OK/u)

    // 4. Bug 1 regression: updating skill-local uv.lock rebuilds to a NEW envId (not stale alias)
    const oldSkillEnvId = 'envId' in runResult ? runResult.envId : ''
    assert.equal(oldSkillEnvId.length, 64)
    writeFileSync(
      join(localSkillDir, 'uv.lock'),
      'version = 1\nrequires-python = ">=3.12"\n\n[[package]]\nname = "numpy"\nversion = "2.2.0"\n'
    )
    const runResultUpdated = await skillService.run({
      requestId: 'req-skill-run-2',
      runtimeSessionId: 'rt-1',
      skill: 'local-uv-skill',
      script: 'check.py'
    })
    assert.ok('exitCode' in runResultUpdated && runResultUpdated.exitCode === 0)
    assert.notEqual(runResultUpdated.envId, oldSkillEnvId)

    // 5. Bug 2 regression: extending an r.yaml-backed env via env_request preserves rSpec
    const rScriptCallsBeforeExtend = readFileSync(mmLog, 'utf8').split('RSCRIPT_CALL:').length - 1
    const extendedR = await envService.request({
      requestId: 'req-extend-r',
      runtimeSessionId: 'rt-1',
      environment: boundR.ref as string,
      packages: ['r-data.table'],
      reason: 'Need data.table on top of r.yaml base'
    })
    assert.ok('envId' in extendedR && extendedR.envId.length === 64)
    assert.notEqual(extendedR.envId, boundR.envId)
    const rScriptCallsAfterExtend = readFileSync(mmLog, 'utf8').split('RSCRIPT_CALL:').length - 1
    assert.ok(
      rScriptCallsAfterExtend > rScriptCallsBeforeExtend,
      'extending an r.yaml env must re-install rSpec packages into the new prefix'
    )

    // 6. Bug 7 regression: declining skill-local build propagates abort instead of "Call env_request"
    writeFileSync(
      join(localSkillDir, 'uv.lock'),
      'version = 1\nrequires-python = ">=3.12"\n\n[[package]]\nname = "scipy"\nversion = "1.14.0"\n'
    )
    const decliningEnvService = new RemoteEnvironmentService({
      openWorkspace: async () =>
        createFakeWorkspace(
          projectRoot,
          runtimeRoot,
          { os: 'linux', arch: 'aarch64', libc: { name: 'glibc', version: '2.39' } },
          { micromambaPath: fakeMm, uvPath: provisionedArmUv }
        ),
      micromambaVersion: '2.9.0-0',
      confirm: async () => false,
      agentDir
    })
    const decliningSkillService = new RemoteSkillService({
      openWorkspace: async () =>
        createFakeWorkspace(
          projectRoot,
          runtimeRoot,
          { os: 'linux', arch: 'aarch64', libc: { name: 'glibc', version: '2.39' } },
          { micromambaPath: fakeMm, uvPath: provisionedArmUv }
        ),
      environments: decliningEnvService,
      listSkills: async () => [skillSource]
    })
    const declinedTools = await decliningSkillService.scriptTools({ runtimeSessionId: 'rt-2' })
    assert.deepEqual(declinedTools.problems, [])
    const declinedRun = await decliningSkillService.run({
      requestId: 'req-skill-decline-run',
      runtimeSessionId: 'rt-2',
      skill: 'local-uv-skill',
      script: 'check.py'
    })
    assert.ok('terminated' in declinedRun && declinedRun.terminated === 'aborted')
    const declinedTool = await decliningSkillService.scriptTool({
      requestId: 'req-skill-decline-tool',
      runtimeSessionId: 'rt-2',
      tool: 'localuv_check',
      args: {}
    })
    assert.equal(declinedTool.ok, false)
    assert.match(declinedTool.error ?? '', /取消/u)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('adversarial regressions: r.lock.json PhiRLock schema, arm64 unavailable isolation, tarball deps', () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-remote-adv-'))
  try {
    // Bug 4: r.lock.json uses PhiRLock schema (roots + repos + platforms)
    const lockOnlyDir = join(root, 'r-lock-only')
    mkdirSync(lockOnlyDir, { recursive: true })
    writeFileSync(
      join(lockOnlyDir, 'r.lock.json'),
      JSON.stringify({
        lockVersion: 1,
        id: 'bulk-r',
        r: '4.5.3',
        bioconductor: '3.22',
        roots: ['DESeq2', 'ggplot2'],
        repos: {
          cran: { url: 'https://packagemanager.posit.co/cran/2026-12-01', mirrors: [] },
          bioc: {
            url: 'https://bioconductor.org/packages/3.22/bioc',
            mirrors: ['https://mirrors.westlake.edu.cn/bioconductor/packages/3.22/bioc']
          }
        },
        platforms: {}
      })
    )
    const lockPlan = resolveRemoteRYamlPlan(lockOnlyDir)
    assert.deepEqual(lockPlan.rSpec.packages, ['DESeq2', 'ggplot2'])
    assert.ok(lockPlan.rSpec.repos.includes('https://packagemanager.posit.co/cran/2026-12-01'))
    assert.ok(
      lockPlan.rSpec.repos.includes(
        'https://mirrors.westlake.edu.cn/bioconductor/packages/3.22/bioc'
      )
    )
    // Bug 5: Linux R base toolchain includes graphics/font libs for ragg/systemfonts
    assert.ok(lockPlan.packages.includes('freetype'))
    assert.ok(lockPlan.packages.includes('harfbuzz'))
    assert.ok(lockPlan.packages.includes('libpng'))

    // Bug 5 & final audit: tarball install script resolves multi-line DESCRIPTION deps and verifies sha256 per mirror
    const fakeSha = 'a'.repeat(64)
    const script = buildRemoteRSpecInstallScript({
      runtimeRoot: '/srv/runtime',
      binary: '/srv/runtime/bin/micromamba',
      prefix: '/srv/runtime/envs/abc',
      rSpec: {
        ...lockPlan.rSpec,
        archived: [{ name: 'gelnet', version: '1.2.1' }],
        github: [
          { name: 'tidyestimate', repo: 'kaiaragaki/tidyestimate', ref: 'v1.1.1', sha256: fakeSha }
        ]
      }
    })
    assert.match(script, /read\.dcf\(file\.path\(pkg_dir, "DESCRIPTION"\)/u)
    assert.match(script, /gsub\("\[\\r\\n\]\+"/u)
    assert.match(script, /\[\[:space:\]\]\*\\\\\(\.\*\$/u)
    assert.match(script, /phi_sha_mismatch=1/u)
    assert.match(script, /R CMD INSTALL --no-docs/u)

    // Bug 6: linux-x64.unavailable.json must NOT block linux-arm64
    const armOnlyDir = join(root, 'arm-only-uv')
    mkdirSync(armOnlyDir, { recursive: true })
    writeFileSync(
      join(armOnlyDir, 'uv.lock'),
      'version = 1\nrequires-python = ">=3.12"\n\n[[package]]\nname = "numpy"\nversion = "2.1.0"\n'
    )
    writeFileSync(
      join(armOnlyDir, 'linux-x64.unavailable.json'),
      JSON.stringify({ platform: 'linux-x64', modules: [], reason: 'x64 unsupported' })
    )
    const armResolved = resolveRemoteBaseEnvironmentFromDir(armOnlyDir, 'phi:arm@1', 'linux-arm64')
    assert.equal(armResolved.backend, 'uv')
    assert.throws(
      () => resolveRemoteBaseEnvironmentFromDir(armOnlyDir, 'phi:arm@1', 'linux-x64'),
      /unavailable on linux-x64/u
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Bug 3 regression: plugin uv env update after env_request does not inherit stale added or loop', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-remote-uv-plugin-'))
  try {
    const projectRoot = join(root, 'remote-project')
    const runtimeRoot = join(root, 'remote-runtime')
    const fakeBinDir = join(root, 'fake-bin')
    mkdirSync(projectRoot, { recursive: true })
    mkdirSync(runtimeRoot, { recursive: true })
    mkdirSync(fakeBinDir, { recursive: true })
    const fakeUv = join(fakeBinDir, 'uv')
    writeExecutable(fakeUv, createFakeUvScript())

    let currentLockText =
      'version = 1\nrequires-python = ">=3.12"\n\n[[package]]\nname = "numpy"\nversion = "2.1.0"\n'
    let confirmCalls = 0

    const envService = new RemoteEnvironmentService({
      openWorkspace: async () =>
        createFakeWorkspace(
          projectRoot,
          runtimeRoot,
          { os: 'linux', arch: 'x86_64', libc: { name: 'glibc', version: '2.39' } },
          { uvPath: fakeUv }
        ),
      micromambaVersion: '2.9.0-0',
      confirm: async () => {
        confirmCalls += 1
        return true
      },
      resolveBaseEnvironment: async () => ({
        backend: 'uv',
        packages: ['numpy'],
        channels: ['pypi'],
        uvLockText: currentLockText,
        uvLockSha256: createHash('sha256').update(currentLockText).digest('hex'),
        pythonVersion: '3.12'
      })
    })

    // 1. Extend plugin:uv-test with scipy via env_request (alias now has added: ['scipy'])
    const extended = await envService.request({
      requestId: 'req-plug-1',
      runtimeSessionId: 'rt-plug',
      environment: 'plugin:uv-test',
      pluginId: 'test.plugin',
      packages: ['scipy'],
      reason: 'Need scipy'
    })
    assert.ok('envId' in extended && extended.envId.length === 64)

    // 2. Plugin updates its uv.lock; specialist binds plugin:uv-test
    currentLockText =
      'version = 1\nrequires-python = ">=3.12"\n\n[[package]]\nname = "numpy"\nversion = "2.2.0"\n'
    const bound1 = await envService.bindSession({
      runtimeSessionId: 'rt-plug',
      ref: 'plugin:uv-test',
      pluginId: 'test.plugin',
      agent: 'TestAgent'
    })
    assert.equal(typeof bound1.envId, 'string')
    const confirmsAfterFirstBind = confirmCalls

    // 3. Second bind MUST hit cache with zero rebuilds / zero extra confirmations
    const bound2 = await envService.bindSession({
      runtimeSessionId: 'rt-plug',
      ref: 'plugin:uv-test',
      pluginId: 'test.plugin',
      agent: 'TestAgent'
    })
    assert.equal(bound2.envId, bound1.envId)
    assert.equal(confirmCalls, confirmsAfterFirstBind)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
