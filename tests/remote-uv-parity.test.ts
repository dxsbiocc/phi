import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { discoverPhiAgents } from '../src/main/agent/agents/discovery'
import { resolveBunExecutable } from '../src/main/agent/engine/bun-executable'
import { KERNEL_HOST_CAPABILITY_REGISTRY } from '../src/shared/kernel-protocol/host-capabilities'
import type { EnvSetupState } from '../src/shared/envSetupTypes'
import { setEnvSetupBroadcaster } from '../src/main/agent/envs/env-setup-events'
import { pluginVersionDir, writePluginRegistry } from '../src/main/agent/plugins/store'
import {
  assertRpcChildEnvironment,
  rpcChildEnvironmentCommand
} from '../src/main/agent/engine/phi-extension/extensions/rpc-child-environment'
import { rewriteBoundBashInput } from '../src/main/agent/engine/phi-extension/lib/environment'
import { resolveBoundPythonInterpreter } from '../src/main/agent/engine/phi-extension/lib/eval-env-guard'
import {
  validateChildEnvironmentExecution,
  type RpcChildEnvironmentResource
} from '../src/main/agent/engine/phi-extension/lib/rpc-child-resources'
import { buildRemoteHostProbeScript } from '../src/main/agent/environment/remote-diagnose'
import { RemoteKernelspecAdapter } from '../src/main/agent/notebook/remote-kernelspec-adapter'
import { resolveRemoteBaseEnvironment } from '../src/main/agent/remote-runtime/base-environment'
import { RemoteRuntimeController } from '../src/main/agent/remote-runtime/controller'
import { RemoteEnvironmentService } from '../src/main/agent/remote-runtime/environment-service'
import { warmExecutable } from './helpers/firstExec'
import {
  createRemoteRuntimeFixture,
  WARM_ARG,
  type RemoteRuntimeFixture
} from './helpers/remoteRuntimeFixture'

const SAMPLE_UV_LOCK = [
  'version = 1',
  'requires-python = ">=3.12,<3.13"',
  '',
  '[[package]]',
  'name = "phi-single-cell"',
  'version = "1.0.0"',
  'source = { virtual = "envs/single-cell" }',
  '',
  '[[package]]',
  'name = "anndata"',
  'version = "0.11.1"',
  'source = { registry = "https://pypi.org/simple" }',
  '',
  '[[package]]',
  'name = "scanpy"',
  'version = "1.10.4"',
  'source = { registry = "https://pypi.org/simple" }',
  ''
].join('\n')

function buildFakeUvTarball(scratchDir: string): {
  tarballBytes: Buffer
  sha256: string
  manifestPath: string
} {
  const pkgDir = join(scratchDir, 'uv-pkg', 'uv-x86_64-unknown-linux-gnu')
  mkdirSync(pkgDir, { recursive: true })
  const fakeUvPath = join(pkgDir, 'uv')
  const fakeUvScript = `#!/bin/sh
set -eu
if [ "\${1:-}" = "${WARM_ARG}" ]; then exit 0; fi
if [ "\${1:-}" = "--version" ]; then
  printf 'uv 0.14.0\\n'
  exit 0
fi
if env | grep -q '^CONDA_PREFIX='; then
  printf 'leaked CONDA_PREFIX into uv invocation\\n' >&2
  exit 91
fi
[ "\${UV_NO_BUILD:-}" = "1" ] || { printf 'UV_NO_BUILD missing\\n' >&2; exit 92; }
phi_cmd="\${1:-}"
shift || true
printf '%s %s\\n' "$phi_cmd" "$*" >> "\${UV_CACHE_DIR:?}/../uv-invocations.log"
if [ "$phi_cmd" = "venv" ]; then
  phi_py_ver="3.12"
  phi_target=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --python) phi_py_ver="$2"; shift 2 ;;
      --managed-python|--relocatable) shift ;;
      *) phi_target="$1"; shift ;;
    esac
  done
  phi_managed_py="\${UV_PYTHON_INSTALL_DIR:?}/cpython-\${phi_py_ver}-linux-x86_64-gnu/bin"
  mkdir -p "$phi_managed_py" "$phi_target/bin"
  cat > "$phi_managed_py/python3" <<'PYEOF'
#!/bin/sh
if [ "\${1:-}" = "-c" ]; then
  shift
  printf 'VIRTUAL_ENV=%s|PYTHONUTF8=%s|CONDA=%s|CODE=%s\\n' "\${VIRTUAL_ENV:-}" "\${PYTHONUTF8:-}" "\${CONDA_PREFIX:-}" "$1"
  exit 0
fi
printf 'UV_MANAGED_PYTHON|VIRTUAL_ENV=%s|PYTHONUTF8=%s|CONDA=%s|ARGS=%s\\n' "\${VIRTUAL_ENV:-}" "\${PYTHONUTF8:-}" "\${CONDA_PREFIX:-}" "$*"
PYEOF
  chmod 755 "$phi_managed_py/python3"
  ln -sf "$phi_managed_py/python3" "$phi_target/bin/python"
  ln -sf "$phi_managed_py/python3" "$phi_target/bin/python3"
  printf 'home = %s\\n' "$phi_managed_py" > "$phi_target/pyvenv.cfg"
  exit 0
fi
if [ "$phi_cmd" = "export" ]; then
  if [ ! -f "./pyproject.toml" ]; then
    printf "thread 'main' panicked: could not find root\\n" >&2
    exit 101
  fi
  phi_proj_name=$(sed -n 's/^name = "\\([^"]*\\)".*/\\1/p' "./pyproject.toml" | head -n 1)
  if [ -z "$phi_proj_name" ] || ! grep -Fq "name = \\"$phi_proj_name\\"" "./uv.lock"; then
    printf "could not find root\\n" >&2
    exit 101
  fi
  phi_out=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --output-file) phi_out="$2"; shift 2 ;;
      *) shift ;;
    esac
  done
  printf '%s\\n' '--index-url https://pypi.org/simple' 'anndata==0.11.1 --hash=sha256:aaaa' 'scanpy==1.10.4 --hash=sha256:bbbb' > "$phi_out"
  exit 0
fi
if [ "$phi_cmd" = "pip" ]; then
  phi_sub="\${1:-}"
  shift || true
  if [ "$phi_sub" = "sync" ]; then
    phi_req=""
    phi_has_hashes=0
    phi_only_bin=0
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --require-hashes) phi_has_hashes=1; shift ;;
        --only-binary) [ "\${2:-}" = ":all:" ] && phi_only_bin=1; shift 2 ;;
        --python|--default-index) shift 2 ;;
        *) phi_req="$1"; shift ;;
      esac
    done
    [ "$phi_has_hashes" -eq 1 ] && [ "$phi_only_bin" -eq 1 ] && [ -f "$phi_req" ] || exit 93
    exit 0
  fi
  if [ "$phi_sub" = "install" ]; then
    phi_py=""
    phi_pkgs=""
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --python) phi_py="$2"; shift 2 ;;
        --only-binary|--default-index) shift 2 ;;
        *) phi_pkgs="$phi_pkgs $1"; shift ;;
      esac
    done
    printf '%s\\n' "$phi_pkgs" > "$(dirname "$phi_py")/../installed-extra.txt"
    exit 0
  fi
fi
exit 94
`
  writeFileSync(fakeUvPath, fakeUvScript, { mode: 0o755 })
  warmExecutable(fakeUvPath, [WARM_ARG])
  const tarballPath = join(scratchDir, 'uv-linux-x64.tar.gz')
  execFileSync('tar', [
    '-czf',
    tarballPath,
    '-C',
    join(scratchDir, 'uv-pkg'),
    'uv-x86_64-unknown-linux-gnu'
  ])
  const tarballBytes = readFileSync(tarballPath)
  const sha256 = createHash('sha256').update(tarballBytes).digest('hex')
  const manifestPath = join(scratchDir, 'runtime-manifest.json')
  writeFileSync(
    manifestPath,
    JSON.stringify(
      {
        uv: {
          version: '0.14.0-test',
          platforms: {
            'linux-x64': {
              url: 'https://127.0.0.1:9/unreachable-uv.tar.gz',
              mirrorPrefixes: [],
              sha256,
              archivePath: 'uv-x86_64-unknown-linux-gnu/uv'
            }
          }
        }
      },
      null,
      2
    )
  )
  return { tarballBytes, sha256, manifestPath }
}

function writeInstalledUvPlugin(
  agentDir: string,
  pluginId: string
): { pluginDir: string; skillDir: string } {
  const pluginDir = pluginVersionDir(pluginId, '1.0.0', agentDir)
  mkdirSync(join(pluginDir, 'environments'), { recursive: true })
  mkdirSync(join(pluginDir, 'skills', 'sc-qc', 'scripts'), { recursive: true })
  mkdirSync(join(pluginDir, 'agents'), { recursive: true })
  writeFileSync(
    join(pluginDir, 'agents', 'SingleCellExpert.md'),
    [
      '---',
      'name: SingleCellExpert',
      'description: Dedicated single-cell RNA-seq clustering specialist running in remote uv environment',
      'environment: plugin:single-cell',
      'skills: sc-qc',
      'tools: read, bash, skill_run',
      '---',
      '',
      'You are the single-cell Python specialist.'
    ].join('\n') + '\n'
  )
  writeFileSync(
    join(pluginDir, 'phi-package.yaml'),
    [
      'schemaVersion: 1',
      `id: ${pluginId}`,
      'type: plugin',
      'version: 1.0.0',
      'title: Single Cell Suite',
      'summary: Single-cell Python analysis suite',
      'toolPrefix: scsuite',
      'components:',
      '  skills:',
      '    - skills/sc-qc',
      '  agents:',
      '    - agents/SingleCellExpert.md',
      'environments:',
      '  single-cell:',
      '    pyproject: environments/pyproject.toml',
      ''
    ].join('\n')
  )
  writePluginRegistry(
    {
      version: 1,
      plugins: {
        [pluginId]: {
          version: '1.0.0',
          source: 'local',
          installedAt: new Date().toISOString()
        }
      }
    },
    agentDir
  )
  // Intentionally omit environments/environment.yml to prove pure uv.lock parity!
  writeFileSync(
    join(pluginDir, 'environments', 'pyproject.toml'),
    '[project]\nname = "drifted-project-name"\nversion = "1.0.0"\nrequires-python = ">=3.12,<3.13"\n'
  )
  writeFileSync(join(pluginDir, 'environments', 'uv.lock'), SAMPLE_UV_LOCK)

  const skillDir = join(pluginDir, 'skills', 'sc-qc')
  writeFileSync(
    join(skillDir, 'SKILL.md'),
    [
      '---',
      'name: sc-qc',
      'description: Run single-cell QC in remote uv environment.',
      'phi:',
      '  environment: plugin:single-cell',
      '  scripts:',
      '    - name: inspect',
      '      description: Inspect single-cell runtime in JSON.',
      '      run: [python3, ./scripts/inspect.py]',
      '      args:',
      '        type: object',
      '        additionalProperties: false',
      '        required: [sample]',
      '        properties:',
      '          sample:',
      '            type: string',
      '      approval: read',
      '---',
      'Single-cell QC skill.',
      ''
    ].join('\n')
  )
  const pyScript = `#!/usr/bin/env python3\nimport sys\nprint("ok")\n`
  writeFileSync(join(skillDir, 'scripts', 'qc.py'), pyScript, { mode: 0o755 })
  // Make inspect.py return valid JSON when invoked by our fake python3:
  const jsonWrapper = join(skillDir, 'scripts', 'inspect_json.sh')
  writeFileSync(
    jsonWrapper,
    `#!/bin/sh\nprintf '{"venv":"%s","python":"%s","conda":"%s","args":"%s"}\\n' "\${VIRTUAL_ENV:-}" "$(command -v python)" "\${CONDA_PREFIX:-}" "$*"\n`,
    { mode: 0o755 }
  )
  writeFileSync(
    join(skillDir, 'SKILL.md'),
    readFileSync(join(skillDir, 'SKILL.md'), 'utf8').replace(
      'run: [python3, ./scripts/inspect.py]',
      'run: [sh, ./scripts/inspect_json.sh]'
    )
  )
  return { pluginDir, skillDir }
}

if (process.env.PHI_REMOTE_UV_PROD_ONLY !== '1')
  test('remote uv end-to-end parity across toolchain relay, bindSession, env_request, skills, rpc-child, notebook, and diagnose without micromamba', async () => {
    const fixture: RemoteRuntimeFixture = createRemoteRuntimeFixture()
    const scratch = mkdtempSync(join(tmpdir(), 'phi-remote-uv-e2e-'))
    const setupEvents: EnvSetupState[] = []
    setEnvSetupBroadcaster((state) => setupEvents.push(state))

    try {
      // Deliberately DO NOT install micromamba on fixture!
      assert.equal(existsSync(join(fixture.runtimeRoot, 'bin')), false)

      const { tarballBytes, manifestPath } = buildFakeUvTarball(scratch)
      const agentDir = join(scratch, 'agent-dir')
      const { pluginDir, skillDir } = writeInstalledUvPlugin(agentDir, 'single-cell-plugin')

      let desktopDownloads = 0
      const fakeDesktopFetch: typeof globalThis.fetch = async () => {
        desktopDownloads += 1
        return new Response(tarballBytes, { status: 200 })
      }

      const service = new RemoteEnvironmentService({
        micromambaVersion: 'unused-for-uv',
        agentDir,
        uvManifestPath: manifestPath,
        uvFetch: fakeDesktopFetch,
        openWorkspace: async () => fixture.workspace,
        confirm: async () => true,
        confirmBuild: async (req) => {
          assert.deepEqual(req.packages, ['anndata', 'scanpy'])
          return true
        },
        resolveBaseEnvironment: (ref, pluginId, platform) =>
          resolveRemoteBaseEnvironment(ref, pluginId, agentDir, { platform })
      })

      // 1. Surface A: Specialist / Main Session bindSession auto-provisions remote uv via desktop-relay & builds uv.lock
      const bound = await service.bindSession({
        runtimeSessionId: 'rt-uv-1',
        ref: 'plugin:single-cell',
        pluginId: 'single-cell-plugin',
        agent: 'SingleCellSpecialist',
        cwd: fixture.projectRoot
      })
      // Verify strict kernel-protocol Zod wire schema compliance!
      const wireParsed =
        KERNEL_HOST_CAPABILITY_REGISTRY['environments.bindSession'].result.parse(bound)
      assert.ok('variables' in wireParsed, JSON.stringify(wireParsed))
      const envId = wireParsed.envId
      const expectedPrefix = join(fixture.runtimeRoot, 'envs', envId)
      const expectedVenv = join(expectedPrefix, 'venv')
      assert.equal(wireParsed.variables.VIRTUAL_ENV, expectedVenv)
      assert.equal(wireParsed.variables.PATH, `${join(expectedVenv, 'bin')}:/usr/bin:/bin`)
      assert.equal(wireParsed.variables.PYTHONUTF8, '1')
      assert.equal(wireParsed.variables.CONDA_PREFIX, undefined)
      assert.equal(desktopDownloads, 1)
      assert.equal(existsSync(join(fixture.runtimeRoot, 'bin', 'uv-0.14.0-test', 'uv')), true)
      assert.ok(setupEvents.some((e) => e.stage === 'preparing' && e.runtime === 'python'))
      assert.ok(setupEvents.some((e) => e.stage === 'done' && e.percent === 100))

      // Verify bound bash & eval interpreter helpers honor VIRTUAL_ENV and block input.env VIRTUAL_ENV spoofing
      const rewritten = rewriteBoundBashInput(
        {
          command: 'python -V',
          env: { VIRTUAL_ENV: '/spoofed/venv', UV_CACHE_DIR: '/spoofed/cache', USER_TAG: 'ok' }
        },
        { ref: 'plugin:single-cell', variables: wireParsed.variables },
        { CONDA_PREFIX: '/host/conda' }
      )
      assert.ok(rewritten)
      const rewrittenEnv = rewritten.env as Record<string, string>
      assert.equal(rewrittenEnv.VIRTUAL_ENV, expectedVenv)
      assert.equal(rewrittenEnv.UV_CACHE_DIR, undefined)
      assert.equal(rewrittenEnv.USER_TAG, 'ok')
      assert.equal(
        resolveBoundPythonInterpreter({
          ref: 'plugin:single-cell',
          variables: wireParsed.variables
        }),
        join(expectedVenv, 'bin', 'python3')
      )

      // 2. Surface B: Remote Skills (skill_run & scriptTool) through RemoteRuntimeController without micromamba
      const controller = new RemoteRuntimeController({
        micromambaVersion: 'unused-for-uv',
        agentDir,
        resolveTarget: () =>
          ({
            runtimeSessionId: 'rt-uv-1',
            sessionId: 'sess-1',
            projectId: 'proj-1',
            hostProfileId: 'host-1',
            projectRoot: fixture.projectRoot,
            runtimeRoot: fixture.runtimeRoot
          }) as never,
        openWorkspace: async () => fixture.workspace,
        confirmEnvironment: async () => true,
        resolveBaseEnvironment: (ref, pluginId, platform) =>
          resolveRemoteBaseEnvironment(ref, pluginId, agentDir, { platform }),
        listSkills: async () => [
          {
            name: 'sc-qc',
            filePath: join(skillDir, 'SKILL.md'),
            dir: skillDir,
            insidePlugin: true,
            pluginId: 'single-cell-plugin',
            toolPrefix: 'scsuite',
            allowedRoot: pluginDir
          }
        ]
      })

      const skillRunRes = await controller.runSkill({
        requestId: 'uv-skill-run-1',
        runtimeSessionId: 'rt-uv-1',
        cwd: fixture.localAnchor,
        skill: 'sc-qc',
        script: 'qc.py',
        args: ['--sample', 'S1']
      })
      assert.ok(!('notReady' in skillRunRes), JSON.stringify(skillRunRes))
      assert.equal(skillRunRes.exitCode, 0)
      assert.match(skillRunRes.stdout, new RegExp(`VIRTUAL_ENV=${expectedVenv}`))
      assert.match(skillRunRes.stdout, /PYTHONUTF8=1/)
      assert.match(skillRunRes.stdout, /CONDA=\|/)

      const toolsListed = await controller.scriptTools({ runtimeSessionId: 'rt-uv-1' })
      assert.equal(toolsListed.problems.length, 0)
      assert.equal(toolsListed.tools[0]?.name, 'scsuite_inspect')
      const scriptToolRes = await controller.runScriptTool({
        requestId: 'uv-script-tool-1',
        runtimeSessionId: 'rt-uv-1',
        tool: 'scsuite_inspect',
        args: { sample: 'PBMC' }
      })
      assert.equal(scriptToolRes.ok, true)
      if (scriptToolRes.ok) {
        const out = scriptToolRes.output as Record<string, string>
        assert.equal(out.venv, expectedVenv)
        assert.equal(out.python, join(expectedVenv, 'bin', 'python'))
        assert.equal(out.conda, '')
      }

      // 3. Surface C: RPC Child Environment execution & symlink escape protection
      const readyDesc = await service.describeReadyInWorkspace(
        'plugin:single-cell',
        fixture.workspace
      )
      assert.ok(readyDesc?.execution)
      assert.equal(readyDesc.execution.backend, 'uv')
      assert.equal(readyDesc.execution.micromambaPath, undefined)
      const validatedExec = validateChildEnvironmentExecution(readyDesc.execution)
      assert.equal(validatedExec.backend, 'uv')

      const childResource: RpcChildEnvironmentResource = {
        ...readyDesc,
        execution: validatedExec,
        binding: {
          serverId: 'srv-1',
          serverIdentitySha256: 'a'.repeat(64),
          projectId: 'proj-1',
          projectRoot: fixture.projectRoot
        }
      }
      assertRpcChildEnvironment(childResource)
      const wrappedShellCmd = rpcChildEnvironmentCommand(
        childResource,
        'printf "%s|%s" "$VIRTUAL_ENV" "$(command -v python)"'
      )
      const childOut = execFileSync('/bin/sh', ['-c', wrappedShellCmd], { encoding: 'utf8' })
      assert.equal(childOut, `${expectedVenv}|${join(expectedVenv, 'bin', 'python')}`)

      // Symlink escape test: pointing venv/bin/python outside runtimeRoot must fail closed!
      const pythonLink = join(expectedVenv, 'bin', 'python')
      const originalTarget = readFileSync(join(expectedVenv, 'pyvenv.cfg'), 'utf8')
        .trim()
        .replace(/^home = /, '')
      rmSync(pythonLink)
      symlinkSync('/bin/sh', pythonLink)
      assert.throws(() => assertRpcChildEnvironment(childResource), /cannot be verified/)
      rmSync(pythonLink)
      symlinkSync(join(originalTarget, 'python3'), pythonLink)

      // 4. Surface D: Remote Notebook KernelSpec points argv & VIRTUAL_ENV to <prefix>/venv
      // Create an alias for phi:jupyter@1 pointing to our uv environment to verify kernelspec generation
      const uvBase = await resolveRemoteBaseEnvironment(
        'plugin:single-cell',
        'single-cell-plugin',
        agentDir,
        { platform: 'linux-x64' }
      )
      const jupyterUvService = new RemoteEnvironmentService({
        micromambaVersion: 'unused-for-uv',
        agentDir,
        uvManifestPath: manifestPath,
        uvFetch: fakeDesktopFetch,
        openWorkspace: async () => fixture.workspace,
        confirm: async () => true,
        resolveBaseEnvironment: async () => uvBase
      })
      await jupyterUvService.build({
        runtimeSessionId: 'rt-uv-1',
        ref: 'phi:jupyter@1',
        reason: 'prepare uv jupyter'
      })
      const kernelAdapter = new RemoteKernelspecAdapter({
        environments: jupyterUvService,
        openWorkspace: async () => fixture.workspace
      })
      // Reuses the already-built uv toolchain (desktopDownloads stays 1!)
      assert.equal(desktopDownloads, 1)
      const listedKernels = await kernelAdapter.list({ runtimeSessionId: 'rt-uv-1' })
      assert.equal(listedKernels.kernels[0]?.status, 'ready')
      const kernelSpecJson = JSON.parse(
        readFileSync(
          join(fixture.runtimeRoot, 'jupyter', 'kernels', 'phi-python', 'kernel.json'),
          'utf8'
        )
      ) as { argv: string[]; env: Record<string, string> }
      assert.equal(kernelSpecJson.argv[0], join(expectedVenv, 'bin', 'python'))
      assert.equal(kernelSpecJson.env.VIRTUAL_ENV, expectedVenv)
      assert.equal(kernelSpecJson.env.CONDA_PREFIX, undefined)

      // 5. Surface E: env_request extending a uv environment + rejecting R packages on uv
      const rOnUv = await service.request({
        requestId: 'uv-ext-r',
        runtimeSessionId: 'rt-uv-1',
        environment: `project:remote-${envId.slice(0, 16)}`,
        packages: ['r-seurat'],
        reason: 'wrong ecosystem'
      })
      assert.ok('error' in rOnUv)
      assert.match(
        rOnUv.error,
        /Cannot install R\/Bioconductor package 'r-seurat' into uv Python environment/
      )

      const extended = await service.request({
        requestId: 'uv-ext-py',
        runtimeSessionId: 'rt-uv-1',
        environment: `project:remote-${envId.slice(0, 16)}`,
        packages: ['seaborn=0.13.2'],
        reason: 'plot violin'
      })
      assert.ok('envId' in extended, JSON.stringify(extended))
      assert.notEqual(extended.envId, envId)
      const extraInstalled = readFileSync(
        join(fixture.runtimeRoot, 'envs', extended.envId, 'venv', 'installed-extra.txt'),
        'utf8'
      ).trim()
      assert.equal(extraInstalled, 'seaborn==0.13.2')
      // Base environment remains untouched
      assert.equal(existsSync(join(expectedVenv, 'installed-extra.txt')), false)

      // 6. Surface F: Remote host diagnose script detects uv venv python interpreter
      const probeScript = buildRemoteHostProbeScript({
        workspacePath: fixture.projectRoot,
        configuredRuntimeRoot: fixture.runtimeRoot
      })
      const probeOut = execFileSync('/bin/sh', ['-c', probeScript], { encoding: 'utf8' })
      assert.match(probeOut, new RegExp(`ENV=${envId}\\t[^\\n]*\\tpython`))

      // 7. Deleting .phi-uv-ready.json invalidates readiness probe (no silent fallback)
      rmSync(join(expectedPrefix, '.phi-uv-ready.json'))
      assert.equal(
        await service.describeReadyInWorkspace('plugin:single-cell', fixture.workspace),
        undefined
      )
    } finally {
      setEnvSetupBroadcaster(undefined)
      fixture.cleanup()
      rmSync(scratch, { recursive: true, force: true })
    }
  })

const bunRuntime = 'Bun' in globalThis
const prodWiringOnly = process.env.PHI_REMOTE_UV_PROD_ONLY === '1'

if (!bunRuntime) {
  test('production-default Main session, PlanStep, and Specialist E2E remote uv wiring (via Bun runtime)', () => {
    const bunExe = resolveBunExecutable({ resourcesPath: join(process.cwd(), 'resources') })
    const selfPath = fileURLToPath(import.meta.url)
    const result = spawnSync(bunExe, ['test', '--timeout', '30000', selfPath], {
      cwd: process.cwd(),
      env: { ...process.env, PHI_REMOTE_UV_PROD_ONLY: '1' },
      encoding: 'utf8',
      timeout: 60_000
    })
    assert.equal(
      result.status,
      0,
      `Bun E2E remote uv wiring test failed (status=${result.status}):\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`
    )
  })
} else if (prodWiringOnly || bunRuntime) {
  test('production-default Main session, PlanStep, and Specialist E2E remote uv wiring', async () => {
    const { createSession } = await import('../src/main/agent/engine/in-process/session-creation')
    const { setWorkerOutbound } = await import('../src/main/agent/engine/in-process/ipc')
    const { sessions } = await import('../src/main/agent/engine/in-process/state')
    const { createPhiAgentSession } = await import('../src/main/agent/engine/in-process/subagents')
    const { getContext } = await import('../src/main/agent/engine/in-process/runtime-context')

    const fixture: RemoteRuntimeFixture = createRemoteRuntimeFixture()
    const scratch = mkdtempSync(join(tmpdir(), 'phi-remote-uv-prod-wiring-'))
    const agentDir = join(scratch, 'agent-dir')
    const sessionId = `prod-remote-uv-${Date.now()}`

    try {
      const { tarballBytes, manifestPath } = buildFakeUvTarball(scratch)
      const { pluginDir, skillDir } = writeInstalledUvPlugin(agentDir, 'single-cell-plugin')
      const uvPath = join(fixture.runtimeRoot, 'bin', 'uv-preinstalled', 'uv')
      // Exercise auto-provisioning through RemoteEnvironmentService with uvManifestPath on a RemoteRuntimeController:
      const controller = new RemoteRuntimeController({
        micromambaVersion: 'unused-for-uv',
        agentDir,
        resolveTarget: () =>
          ({
            runtimeSessionId: sessionId,
            sessionId,
            projectId: 'proj-remote-1',
            hostProfileId: 'host-remote-1',
            projectRoot: fixture.projectRoot,
            runtimeRoot: fixture.runtimeRoot
          }) as never,
        openWorkspace: async () => fixture.workspace,
        confirmEnvironment: async () => true,
        confirmBuild: async () => true,
        resolveBaseEnvironment: (ref, pluginId, platform) =>
          resolveRemoteBaseEnvironment(ref, pluginId, agentDir, { platform }),
        listSkills: async () => [
          {
            name: 'sc-qc',
            filePath: join(skillDir, 'SKILL.md'),
            dir: skillDir,
            insidePlugin: true,
            pluginId: 'single-cell-plugin',
            toolPrefix: 'scsuite',
            allowedRoot: pluginDir
          }
        ]
      })
      void uvPath
      // Inject test manifest/fetch into controller.environments options for offline deterministic uv binary relay
      Object.assign(
        (controller.environments as unknown as { options: Record<string, unknown> }).options,
        {
          uvManifestPath: manifestPath,
          uvFetch: async () => new Response(tarballBytes, { status: 200 })
        }
      )

      const bindCalls: Array<Record<string, unknown>> = []
      setWorkerOutbound({
        send: () => undefined,
        event: () => undefined,
        async hostRequest(method, params) {
          const trusted =
            params && typeof params === 'object' && !Array.isArray(params)
              ? {
                  ...(params as Record<string, unknown>),
                  remoteSessionId: sessionId,
                  projectId: 'proj-remote-1'
                }
              : params
          if (method === 'environments.bindSession') {
            bindCalls.push(trusted as Record<string, unknown>)
            return controller.bindEnvironment(trusted)
          }
          if (method === 'environments.build') return controller.buildEnvironment(trusted)
          if (method === 'environments.request') return controller.requestEnvironment(trusted)
          if (method === 'skills.scriptTools') return controller.scriptTools(trusted)
          if (method === 'skills.run') return controller.runSkill(trusted)
          if (method === 'skills.scriptTool') return controller.runScriptTool(trusted)
          return null
        }
      })

      const runtimeCtx = await getContext(agentDir)
      const fakeModel = {
        id: 'test-model',
        name: 'Test Model',
        api: 'openai-completions' as const,
        provider: 'test-provider',
        baseUrl: 'http://127.0.0.1:1',
        reasoning: false,
        input: ['text'] as ('text' | 'image')[],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128_000,
        maxTokens: 4096
      }
      runtimeCtx.modelRegistry.registerProvider('test-provider', {
        baseUrl: 'http://127.0.0.1:1',
        apiKey: 'test-key',
        api: 'openai-completions',
        models: [fakeModel]
      })
      const resolvedModel =
        runtimeCtx.modelRegistry.find('test-provider', 'test-model') ?? fakeModel
      const mockStream = (prompts: string[], toolsOut: string[][]): never =>
        ((
          _m: unknown,
          context: { systemPrompt?: string | string[]; tools?: Array<{ name?: string }> }
        ) => {
          prompts.push(
            Array.isArray(context.systemPrompt)
              ? context.systemPrompt.join('\n\n')
              : String(context.systemPrompt ?? '')
          )
          toolsOut.push(
            (context.tools ?? [])
              .map((t) => (typeof t?.name === 'string' ? t.name : ''))
              .filter(Boolean)
          )
          const done = {
            role: 'assistant',
            content: [{ type: 'text', text: 'OK' }],
            api: 'openai-completions',
            provider: 'test-provider',
            model: 'test-model',
            usage: {
              input: 1,
              output: 1,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 2,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
            },
            stopReason: 'stop',
            timestamp: Date.now()
          }
          return {
            async *[Symbol.asyncIterator]() {
              yield { type: 'start', partial: done }
              yield { type: 'done', reason: 'stop', message: done }
            },
            result: async () => done
          }
        }) as never

      // Surface 1 & 2: Main session (default options + remote SSH host + phi:base@1 uv.lock)
      await createSession(
        {
          sessionId,
          cwd: fixture.projectRoot,
          agentDir,
          isSshHost: true,
          environment: { ref: 'phi:base@1' },
          model: { provider: 'test-provider', id: 'test-model' }
        },
        {
          modelAccess: {
            authStorage: runtimeCtx.authStorage,
            modelRegistry: runtimeCtx.modelRegistry
          }
        }
      )
      const mainEntry = sessions.get(sessionId)
      assert.ok(mainEntry, 'Main session must be created')
      const mainPrompts: string[] = []
      const mainTools: string[][] = []
      ;(mainEntry.result.session as unknown as { agent: { streamFn: unknown } }).agent.streamFn =
        mockStream(mainPrompts, mainTools)
      await mainEntry.result.session.prompt(
        'Run single-cell RNA-seq QC with sc-qc and SingleCellExpert.'
      )

      assert.ok(
        bindCalls.some((c) => c.ref === 'phi:base@1' && c.agent === 'Main'),
        'Main session must bind phi:base@1 (uv.lock) via environments.bindSession'
      )
      assert.ok(mainPrompts[0]?.includes('sc-qc'), 'Main prompt must inject plugin skill sc-qc')
      assert.ok(
        mainPrompts[0]?.includes('SingleCellExpert'),
        'Main prompt must inject plugin specialist SingleCellExpert'
      )
      assert.ok(
        mainTools[0]?.includes('scsuite_inspect') && mainTools[0]?.includes('skill_run'),
        `Main tools must include scsuite_inspect and skill_run; got ${mainTools[0]?.join(', ')}`
      )

      // Surface 3: PlanStep subagent under default options
      const discovered = discoverPhiAgents({
        cwd: fixture.projectRoot,
        agentDir,
        bundledDir: join(process.cwd(), 'resources', 'agents')
      })
      const planStepDef = discovered.agents.find((a) => a.name === 'PlanStep')
      assert.ok(planStepDef)
      const planStepSession = await createPhiAgentSession(planStepDef, {
        sessionId,
        cwd: fixture.projectRoot,
        agentDir,
        ctx: runtimeCtx,
        resourceOptions: { cwd: fixture.projectRoot, agentDir },
        enableToolApproval: false,
        projectBound: true,
        planStep: true,
        planRunId: 'plan-uv-1',
        stepId: 'step-uv-1',
        parent: () => ({ session: { model: resolvedModel } }) as never
      })
      assert.ok(planStepSession)
      const planPrompts: string[] = []
      const planTools: string[][] = []
      ;(planStepSession as unknown as { agent: { streamFn: unknown } }).agent.streamFn = mockStream(
        planPrompts,
        planTools
      )
      await planStepSession.prompt('Execute step 1: run single-cell QC with sc-qc.')
      assert.ok(planPrompts[0]?.includes('sc-qc'), 'PlanStep prompt must expose sc-qc skill')
      assert.ok(
        planTools[0]?.includes('skill_run') &&
          planTools[0]?.includes('env_build') &&
          planTools[0]?.includes('env_request'),
        `PlanStep tools must expose skill_run, env_build, and env_request; got ${planTools[0]?.join(', ')}`
      )
      await planStepSession.dispose().catch(() => undefined)

      // Surface 4: Specialist delegation (SingleCellExpert bound to uv-only plugin:single-cell)
      const specialistDef = discovered.agents.find((a) => a.name === 'SingleCellExpert')
      assert.ok(specialistDef, 'SingleCellExpert must be discovered from installed uv plugin')
      const specialistSession = await createPhiAgentSession(specialistDef, {
        sessionId,
        cwd: fixture.projectRoot,
        agentDir,
        ctx: runtimeCtx,
        resourceOptions: { cwd: fixture.projectRoot, agentDir },
        enableToolApproval: false,
        projectBound: true,
        parent: () => ({ session: { model: resolvedModel } }) as never
      })
      assert.ok(specialistSession)
      const specPrompts: string[] = []
      const specTools: string[][] = []
      ;(specialistSession as unknown as { agent: { streamFn: unknown } }).agent.streamFn =
        mockStream(specPrompts, specTools)
      await specialistSession.prompt('Run single-cell clustering in bound uv environment.')
      assert.ok(
        bindCalls.some(
          (c) =>
            c.ref === 'plugin:single-cell' &&
            c.pluginId === 'single-cell-plugin' &&
            c.agent === 'SingleCellExpert'
        ),
        'SingleCellExpert must bind uv-only plugin:single-cell via environments.bindSession'
      )
      assert.ok(specPrompts[0]?.includes('sc-qc'), 'SingleCellExpert prompt must include sc-qc')
      assert.ok(
        specTools[0]?.includes('bash') &&
          specTools[0]?.includes('skill_run') &&
          specTools[0]?.includes('read'),
        `SingleCellExpert tools must include bash, skill_run, read; got ${specTools[0]?.join(', ')}`
      )
      await specialistSession.dispose().catch(() => undefined)
      await mainEntry.result.session.dispose().catch(() => undefined)
      sessions.delete(sessionId)
    } finally {
      setWorkerOutbound(undefined)
      fixture.cleanup()
      rmSync(scratch, { recursive: true, force: true })
    }
  })
}
