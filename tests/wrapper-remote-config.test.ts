import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  buildRemoteLaunchScript,
  buildRemoteConfiguredLaunchScript,
  buildRemotePreflightScript,
  buildRemoteSbatchScript,
  buildRemoteNextflowConfig,
  computeRemoteHostResourceLimits,
  parseRemotePreflightCondaTool,
  parseRemotePreflightHostResources,
  remoteOverrideComponentDir,
  remoteRunLayout,
  remoteSharedBundlesRoot,
  stripRemotePreflightMachineLines
} from '../src/main/agent/wrappers/composition/remote-config'
import { extractWrapperFailureDiagnostic } from '../src/main/agent/wrappers/remote-runtime-guidance'
import { controllerFor } from '../src/main/agent/wrappers/composition/remote-controller'

test('slurm settings become process and executor config', () => {
  const config = buildRemoteNextflowConfig({
    scheduler: 'slurm',
    queue: 'cpu',
    account: 'lab1',
    clusterOptions: '--qos=normal',
    queueSize: 20,
    singularityCacheDir: '/shared/sif'
  })
  assert.match(config, /process\.executor = 'slurm'/)
  assert.match(config, /process\.queue = 'cpu'/)
  assert.match(config, /process\.clusterOptions = '--account=lab1 --qos=normal'/)
  assert.match(config, /executor\.queueSize = 20/)
  assert.match(config, /singularity\.cacheDir = '\/shared\/sif'/)
})

test('the local scheduler keeps processes on the host and omits slurm-only settings', () => {
  const config = buildRemoteNextflowConfig({
    scheduler: 'local',
    queue: 'ignored',
    account: 'ignored'
  })
  assert.match(config, /process\.executor = 'local'/)
  assert.doesNotMatch(config, /queue|account|clusterOptions/)
})

test('config values are escaped so they cannot break out of a Groovy string', () => {
  const config = buildRemoteNextflowConfig({
    scheduler: 'slurm',
    queue: "a'b\\c",
    singularityCacheDir: "/x/it's"
  })
  assert.match(config, /process\.queue = 'a\\'b\\\\c'/)
  assert.match(config, /singularity\.cacheDir = '\/x\/it\\'s'/)
})

test('remoteRunLayout keeps runs and bundles under the workspace root, with posix paths', () => {
  const layout = remoteRunLayout({
    workspaceRoot: '/data/lab/.phi',
    runId: 'wrun_1',
    bundleHash: 'abc123',
    componentRelPath: 'modules/nf-core/fastqc'
  })
  assert.equal(layout.runDir, '/data/lab/.phi/wrappers/runs/wrun_1')
  assert.equal(layout.bundleDir, '/data/lab/.phi/wrappers/bundles/abc123')
  assert.equal(layout.componentDir, '/data/lab/.phi/wrappers/bundles/abc123/modules/nf-core/fastqc')
  assert.equal(layout.paramsFile, '/data/lab/.phi/wrappers/runs/wrun_1/params.json')
  assert.equal(layout.configFile, '/data/lab/.phi/wrappers/runs/wrun_1/phi_remote.config')
  assert.equal(layout.outDir, '/data/lab/.phi/wrappers/runs/wrun_1/results')
})

test('remoteRunLayout tolerates a trailing slash on the workspace root', () => {
  const layout = remoteRunLayout({
    workspaceRoot: '/data/lab/.phi/',
    runId: 'r',
    bundleHash: 'h',
    componentRelPath: 'modules/x'
  })
  assert.equal(layout.runDir, '/data/lab/.phi/wrappers/runs/r')
})

test('remoteSharedBundlesRoot and remoteOverrideComponentDir enforce safe paths and precedence', () => {
  assert.equal(
    remoteSharedBundlesRoot({
      remoteCacheRoot: '/shared/cache',
      remoteHome: '/home/user',
      workspaceRoot: '/data/proj'
    }),
    '/shared/cache/wrappers/bundles'
  )
  assert.equal(
    remoteSharedBundlesRoot({
      remoteCacheRoot: '../unsafe',
      remoteHome: '/home/user',
      workspaceRoot: '/data/proj'
    }),
    '/home/user/.phi/wrappers/bundles'
  )
  assert.equal(
    remoteSharedBundlesRoot({
      remoteHome: '/home/user\nMOTD',
      workspaceRoot: '/data/proj'
    }),
    '/data/proj/wrappers/bundles'
  )
  assert.equal(
    remoteOverrideComponentDir('/data/proj', 'modules/nf-core/diann'),
    '/data/proj/wrappers/overrides/modules/nf-core/diann'
  )
  assert.throws(() => remoteOverrideComponentDir('/data/proj', '../escape'))
})

test('extractWrapperFailureDiagnostic ignores (empty) and Nextflow Tip noise to surface real causes', () => {
  const diannLog = [
    'ERROR ~ Error executing process > DIANN',
    'Caused by:',
    '  Missing output file(s) `*.log.txt` expected by process `DIANN`',
    'Command output:',
    '  WARNING: no spectral library provided, FASTA digest not enabled: nothing to do',
    'Command error:',
    '  (empty)',
    'Work dir:',
    '  /data/work/ab/cd',
    'Tip: view the complete command output by changing to the process work dir',
    "-- Check '.nextflow.log' file for details",
    'WARN: Got an interrupted exception while taking agent result',
    '| java.lang.InterruptedException'
  ].join('\n')
  const diag = extractWrapperFailureDiagnostic(diannLog)
  assert.ok(diag)
  assert.match(diag, /Missing output file\(s\) `\*\.log\.txt`/)
  assert.doesNotMatch(diag, /Tip:|InterruptedException|\(empty\)/)
})

const LAYOUT = remoteRunLayout({
  workspaceRoot: '/w',
  runId: 'r1',
  bundleHash: 'h1',
  componentRelPath: 'modules/nf-core/fastqc'
})

test('launch script runs nextflow from runDir against the absolute component main.nf', () => {
  const script = buildRemoteLaunchScript({ layout: LAYOUT, profile: 'singularity', hpc: undefined })
  assert.match(script, /cd '\/w\/wrappers\/runs\/r1'/)
  assert.doesNotMatch(script, /cd '\/w\/wrappers\/bundles\//)
  assert.match(
    script,
    /'nextflow' 'run' '\/w\/wrappers\/bundles\/h1\/modules\/nf-core\/fastqc\/wrapper\/main\.nf'/
  )
  assert.match(script, /'-params-file' '\/w\/wrappers\/runs\/r1\/params\.json'/)
  assert.match(script, /'-profile' 'singularity'/)
  assert.match(script, /'-c' '\/w\/wrappers\/runs\/r1\/phi_remote\.config'/)
  assert.match(script, /'-w' '\/w\/wrappers\/runs\/r1\/work'/)
  assert.match(script, /echo "\$rc" > 'exit_code'/)
})

test('launch script skips the launcher version check that stalls on slow or offline hosts', () => {
  const script = buildRemoteLaunchScript({ layout: LAYOUT, profile: 'docker', hpc: undefined })
  const check = script.indexOf('export NXF_DISABLE_CHECK_LATEST=true')
  assert.ok(check >= 0)
  assert.ok(check < script.indexOf("'nextflow' 'run'"))
})

test('launch script runs setup commands first and honors an explicit nextflow path', () => {
  const script = buildRemoteLaunchScript({
    layout: LAYOUT,
    profile: 'conda',
    hpc: {
      scheduler: 'slurm',
      nextflowBin: '/opt/nf/bin/nextflow',
      setupCommands: ['module load java', '']
    }
  })
  assert.ok(script.indexOf('module load java') < script.indexOf('nextflow'))
  assert.match(script, /'\/opt\/nf\/bin\/nextflow' 'run'/)
})

test('a custom Docker binary directory is added to the remote launch PATH', () => {
  const script = buildRemoteLaunchScript({
    layout: LAYOUT,
    profile: 'docker',
    hpc: {
      scheduler: 'local',
      containerRuntimeBin: '/opt/docker/bin/docker'
    }
  })
  assert.match(script, /export PATH='\/opt\/docker\/bin':"\$PATH"/)
  const preflight = buildRemotePreflightScript({
    hpc: {
      scheduler: 'local',
      runtime: 'docker',
      containerRuntimeBin: '/opt/docker/bin/docker'
    },
    profile: 'docker'
  })
  assert.match(preflight, /\/opt\/docker\/bin\/docker/)
})

test('an absolute Nextflow path puts its directory first on PATH, so the env Java is used', () => {
  const hpc = { scheduler: 'local' as const, nextflowBin: '/data/envs/nextflow/bin/nextflow' }
  const script = buildRemoteLaunchScript({ layout: LAYOUT, profile: 'docker', hpc })
  assert.match(script, /export PATH='\/data\/envs\/nextflow\/bin':"\$PATH"/)
  assert.ok(script.indexOf('export PATH') < script.indexOf("'run'"))
  const preflight = buildRemotePreflightScript({ hpc, profile: 'docker' })
  assert.ok(
    preflight.indexOf("export PATH='/data/envs/nextflow/bin'") <
      preflight.indexOf('command -v java')
  )
})

test('shared remote launch runs setup in the head process and records setup failure', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phi-shared-launch-'))
  try {
    const file = join(dir, 'launch.sh')
    writeFileSync(
      file,
      buildRemoteConfiguredLaunchScript({
        runDir: dir,
        setupCommands: ['echo SETUP >> setup.marker', 'false'],
        commands: ['echo MUST_NOT_RUN >> setup.marker']
      })
    )
    assert.throws(() => execFileSync('bash', [file], { cwd: dir, stdio: 'ignore' }))
    assert.equal(readFileSync(join(dir, 'setup.marker'), 'utf8'), 'SETUP\n')
    assert.equal(readFileSync(join(dir, 'exit_code'), 'utf8').trim(), '1')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a failing setup command stops the launch and is recorded as the exit code', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phi-launch-'))
  try {
    const layout = remoteRunLayout({
      workspaceRoot: dir,
      runId: 'r',
      bundleHash: 'h',
      componentRelPath: 'c'
    })
    const script = buildRemoteLaunchScript({
      layout: { ...layout, runDir: dir },
      profile: 'docker',
      hpc: { scheduler: 'local', setupCommands: ['false'] }
    })
    const file = join(dir, 'launch.sh')
    writeFileSync(file, script)
    // the script now exits with the failing code too, which execFileSync reports as a throw
    assert.throws(() => execFileSync('bash', [file], { cwd: dir, stdio: 'ignore' }))
    const exit = execFileSync('cat', [join(dir, 'exit_code')])
      .toString()
      .trim()
    assert.notEqual(exit, '0')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the launch script loads the login profile first so `module load` works in a batch shell', () => {
  const script = buildRemoteLaunchScript({
    layout: LAYOUT,
    profile: 'singularity',
    hpc: { scheduler: 'slurm', setupCommands: ['module load nextflow'] }
  })
  const profileAt = script.indexOf('/etc/profile')
  assert.ok(profileAt > 0, 'sources /etc/profile')
  assert.ok(script.indexOf('.bash_profile') > 0, 'sources the user profile')
  assert.ok(profileAt < script.indexOf('set -e'), 'profile is sourced before errexit is on')
  assert.ok(profileAt < script.indexOf('module load nextflow'))
})

/** A stand-in `nextflow` that exists on PATH checks and reports a supported version. */
const CURRENT_NEXTFLOW = (() => {
  const file = join(mkdtempSync(join(tmpdir(), 'phi-current-nf-')), 'nextflow')
  writeFileSync(file, "#!/bin/sh\necho '      version 26.04.6 build 12646'\n")
  execFileSync('chmod', ['+x', file])
  return file
})()

function runPreflight(
  hpc: Parameters<typeof buildRemotePreflightScript>[0]['hpc'],
  env: NodeJS.ProcessEnv = {},
  workspaceRoot?: string
): { code: number; stdout: string; stderr: string } {
  const dir = mkdtempSync(join(tmpdir(), 'phi-preflight-'))
  try {
    const file = join(dir, 'preflight.sh')
    writeFileSync(file, buildRemotePreflightScript({ hpc, profile: 'singularity', workspaceRoot }))
    try {
      const stdout = execFileSync('bash', [file], {
        env: { PATH: '/usr/bin:/bin', HOME: dir, ...env },
        stdio: ['ignore', 'pipe', 'pipe']
      }).toString()
      return { code: 0, stdout, stderr: '' }
    } catch (error) {
      const failed = error as { status: number; stdout: Buffer; stderr: Buffer }
      return {
        code: failed.status,
        stdout: failed.stdout.toString(),
        stderr: failed.stderr.toString()
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('preflight fails, naming the setting to fix, when nextflow is not there', () => {
  const result = runPreflight({ scheduler: 'local', nextflowBin: '/nowhere/nextflow' })
  assert.notEqual(result.code, 0)
  assert.match(result.stderr, /nextflow/i)
  assert.match(result.stderr, /Nextflow 路径|setup|PATH/i)
})

test('preflight fails when slurm is chosen but sbatch is missing', () => {
  const result = runPreflight({ scheduler: 'slurm', nextflowBin: CURRENT_NEXTFLOW })
  assert.notEqual(result.code, 0)
  assert.match(result.stderr, /sbatch/)
})

test('preflight warns about a runtime missing on the Slurm login node', () => {
  const result = runPreflight({
    scheduler: 'slurm',
    runtime: 'singularity',
    nextflowBin: CURRENT_NEXTFLOW,
    setupCommands: ['sbatch() { :; }', 'squeue() { :; }', 'scontrol() { :; }', 'scancel() { :; }']
  })
  assert.equal(result.code, 0, result.stderr)
  assert.match(result.stdout, /WARN.*(singularity|apptainer)/i)
})

test('preflight runs setup commands first so a module can supply the local runtime', () => {
  const result = runPreflight({
    scheduler: 'local',
    runtime: 'singularity',
    nextflowBin: CURRENT_NEXTFLOW,
    setupCommands: ['echo SETUP-RAN', 'singularity() { :; }']
  })
  assert.equal(result.code, 0, result.stderr)
  assert.match(result.stdout, /SETUP-RAN/)
})

test('preflight blocks a server work directory without write permission', () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-readonly-workspace-'))
  chmodSync(root, 0o500)
  try {
    const result = runPreflight(
      {
        scheduler: 'local',
        nextflowBin: CURRENT_NEXTFLOW,
        setupCommands: ['singularity() { :; }']
      },
      {},
      root
    )
    assert.notEqual(result.code, 0)
    assert.match(result.stderr, /工作目录.*权限/)
  } finally {
    chmodSync(root, 0o700)
    rmSync(root, { recursive: true, force: true })
  }
})

test('a site requiring sbatch cannot silently launch the head process on the login node', () => {
  assert.throws(
    () => controllerFor({ scheduler: 'local', controller: 'sbatch' }),
    /必须使用 Slurm 调度/
  )
  assert.ok(controllerFor({ scheduler: 'slurm', controller: 'sbatch' }))
})

test('sbatch preflight warns about compute-only tools without running setup on login', () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-sbatch-preflight-'))
  const bin = join(root, 'bin')
  mkdirSync(bin)
  try {
    for (const command of ['sbatch', 'squeue', 'scontrol', 'scancel']) {
      const file = join(bin, command)
      writeFileSync(file, '#!/bin/sh\nexit 0\n')
      chmodSync(file, 0o755)
    }
    const result = runPreflight(
      {
        scheduler: 'slurm',
        controller: 'sbatch',
        nextflowBin: '/not-on-login/nextflow',
        setupCommands: ['false']
      },
      { PATH: `${bin}:/bin` },
      root
    )
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stdout, /WARN.*Nextflow/)
    assert.match(result.stdout, /WARN.*singularity/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("the launch script exits with Nextflow's own code, so a scheduler sees a failed run as failed", () => {
  const dir = mkdtempSync(join(tmpdir(), 'phi-launch-'))
  try {
    const layout = {
      ...remoteRunLayout({
        workspaceRoot: dir,
        runId: 'r',
        bundleHash: 'h',
        componentRelPath: 'c'
      }),
      runDir: dir
    }
    const script = buildRemoteLaunchScript({
      layout,
      profile: 'docker',
      hpc: { scheduler: 'local', setupCommands: ['exit 7'] }
    })
    const file = join(dir, 'launch.sh')
    writeFileSync(file, script)
    let status = 0
    try {
      execFileSync('bash', [file], { cwd: dir, stdio: 'ignore' })
    } catch (error) {
      status = (error as { status: number }).status
    }
    assert.equal(status, 7)
    assert.equal(
      execFileSync('cat', [join(dir, 'exit_code')])
        .toString()
        .trim(),
      '7'
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

function directives(script: string): string[] {
  return script
    .split('\n')
    .filter((line) => line.startsWith('#SBATCH '))
    .map((line) => line.slice('#SBATCH '.length))
}

test('the sbatch script names the job, pins its directory and sends logs where Phi reads them', () => {
  const script = buildRemoteSbatchScript({
    layout: LAYOUT,
    runId: 'wrun_ab-1',
    hpc: { scheduler: 'slurm' }
  })
  const lines = directives(script)
  assert.ok(script.startsWith('#!/bin/bash\n'))
  assert.ok(lines.includes('--job-name=phi-wrun_ab-1'))
  assert.ok(lines.includes('--chdir=/w/wrappers/runs/r1'))
  assert.ok(lines.includes('--output=/w/wrappers/runs/r1/logs/stdout.log'))
  assert.ok(lines.includes('--error=/w/wrappers/runs/r1/logs/stderr.log'))
  assert.match(script, /\nbash launch\.sh\n$/)
})

test('a slurm head job gets a modest allocation and a long time limit by default', () => {
  const lines = directives(
    buildRemoteSbatchScript({ layout: LAYOUT, runId: 'r', hpc: { scheduler: 'slurm' } })
  )
  assert.ok(lines.includes('--cpus-per-task=1'))
  assert.ok(lines.includes('--mem=4G'))
  assert.ok(
    lines.includes('--time=2-00:00:00'),
    'the partition default is often far shorter than a pipeline'
  )
})

test('the head job uses the connection queue and account, and the local scheduler gets no size defaults', () => {
  const slurm = directives(
    buildRemoteSbatchScript({
      layout: LAYOUT,
      runId: 'r',
      hpc: { scheduler: 'slurm', queue: 'cpu', account: 'lab1' }
    })
  )
  assert.ok(slurm.includes('--partition=cpu'))
  assert.ok(slurm.includes('--account=lab1'))
  const local = directives(
    buildRemoteSbatchScript({ layout: LAYOUT, runId: 'r', hpc: { scheduler: 'local' } })
  )
  assert.ok(!local.some((line) => line.startsWith('--cpus-per-task') || line.startsWith('--mem')))
})

test('controller options come last, one directive per flag, so they override the defaults', () => {
  const lines = directives(
    buildRemoteSbatchScript({
      layout: LAYOUT,
      runId: 'r',
      hpc: { scheduler: 'slurm', controllerOptions: '--time=7-00:00:00  --qos=long' }
    })
  )
  assert.deepEqual(lines.slice(-2), ['--time=7-00:00:00', '--qos=long'])
  assert.ok(lines.indexOf('--time=7-00:00:00') > lines.indexOf('--time=2-00:00:00'))
})

test('a flag that could smuggle in a new script line is refused', () => {
  const script = buildRemoteSbatchScript({
    layout: LAYOUT,
    runId: 'r',
    hpc: { scheduler: 'slurm', controllerOptions: '--qos=long\nrm -rf ~' }
  })
  assert.doesNotMatch(script, /^rm -rf/m)
})

test('preflight needs sbatch when the head process is a Slurm job, even for the local scheduler', () => {
  const result = runPreflight({
    scheduler: 'local',
    controller: 'sbatch',
    nextflowBin: CURRENT_NEXTFLOW
  })
  assert.notEqual(result.code, 0)
  assert.match(result.stderr, /sbatch/)
})

test('the remote run config carries per-run resources after the site settings', () => {
  const config = buildRemoteNextflowConfig(
    { scheduler: 'slurm', queue: 'cpu' },
    { cpus: 12, memory: '48 GB', time: '8h' }
  )
  assert.ok(config.indexOf("process.queue = 'cpu'") < config.indexOf("withName: '.*'"))
  assert.match(config, /process\.resourceLimits = \[:\]/)
  assert.match(config, /cpus = 12/)
  assert.match(config, /memory = '48 GB'/)
  assert.doesNotMatch(buildRemoteNextflowConfig({ scheduler: 'slurm' }), /withName/)
})

test('docker remote config mounts the staged bundle directory read-only for moduleDir/bin scripts', () => {
  const config = buildRemoteNextflowConfig({ scheduler: 'local' }, undefined, {
    dockerBundleDir: '/data/lab/wrappers/bundles/abc123'
  })
  assert.match(
    config,
    /docker\.runOptions = '-u \$\(id -u\):\$\(id -g\) -v "\/data\/lab\/wrappers\/bundles\/abc123:\/data\/lab\/wrappers\/bundles\/abc123:ro"'/
  )
  assert.doesNotMatch(buildRemoteNextflowConfig({ scheduler: 'local' }), /docker\.runOptions/)
})

test('connection-level Nextflow config comes after the site settings and before run resources', () => {
  const config = buildRemoteNextflowConfig(
    { scheduler: 'slurm', queue: 'cpu', nextflowConfig: "process.conda = '/shared/envs/rnaseq'" },
    { memory: '40 GB' }
  )
  const queue = config.indexOf("process.queue = 'cpu'")
  const site = config.indexOf("process.conda = '/shared/envs/rnaseq'")
  const resources = config.indexOf("memory = '40 GB'")
  assert.ok(queue >= 0 && queue < site && site < resources)
})

test('preflight refuses a Nextflow too old for the wrappers, and lets an unreadable version through', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phi-nf-version-'))
  try {
    const fakeNextflow = (name: string, output: string): string => {
      const file = join(dir, name)
      writeFileSync(file, `#!/bin/sh\nprintf '%s\\n' ${JSON.stringify(output)}\n`)
      execFileSync('chmod', ['+x', file])
      return file
    }
    const run = (nextflowBin: string): ReturnType<typeof runPreflight> =>
      runPreflight({
        scheduler: 'local',
        runtime: 'singularity',
        nextflowBin,
        setupCommands: ['singularity() { :; }']
      })

    const old = run(fakeNextflow('old', '      N E X T F L O W\n      version 22.10.6 build 5843'))
    assert.notEqual(old.code, 0)
    assert.match(old.stderr, /22\.10\.6/)
    assert.match(old.stderr, /25\.04\.0/)
    assert.match(old.stderr, /No such variable: versions/)

    assert.equal(run(fakeNextflow('new', '      version 26.04.6 build 12646')).code, 0)
    assert.equal(run(fakeNextflow('exact', '      version 25.04.0 build 1')).code, 0)
    assert.equal(run(fakeNextflow('odd', 'Downloading nextflow dependencies...')).code, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('non-Slurm preflight piggybacks a non-failing host resource probe while Slurm preflight omits it', () => {
  const localScript = buildRemotePreflightScript({
    hpc: { scheduler: 'local', nextflowBin: CURRENT_NEXTFLOW },
    profile: 'docker'
  })
  assert.match(localScript, /PHI_REMOTE_HOST_RESOURCES=/)
  assert.match(localScript, /\/proc\/meminfo/)

  const slurmScript = buildRemotePreflightScript({
    hpc: { scheduler: 'slurm', nextflowBin: CURRENT_NEXTFLOW },
    profile: 'singularity'
  })
  assert.doesNotMatch(slurmScript, /PHI_REMOTE_HOST_RESOURCES=/)
})

test('parseRemotePreflightHostResources and computeRemoteHostResourceLimits compute safe caps and strip probe lines', () => {
  const stdout = ['WARN: some warning line', 'PHI_REMOTE_HOST_RESOURCES=16 46137344', ''].join('\n')

  const parsed = parseRemotePreflightHostResources(stdout)
  assert.deepEqual(parsed, {
    cpuCount: 16,
    memAvailableBytes: 46137344 * 1024
  })
  assert.deepEqual(computeRemoteHostResourceLimits(parsed!), {
    cpus: 15,
    memory: '35 GB'
  })

  // Small-host boundary checks: 2 CPUs stay 2, 1.5 GB available -> MB label
  assert.deepEqual(
    computeRemoteHostResourceLimits({
      cpuCount: 2,
      memAvailableBytes: Math.floor(1.5 * 1024 ** 3)
    }),
    { cpus: 2, memory: '1024 MB' }
  )

  assert.equal(parseRemotePreflightHostResources('WARN: nothing here\n'), undefined)
  assert.equal(parseRemotePreflightHostResources('PHI_REMOTE_HOST_RESOURCES=0 0\n'), undefined)
  assert.equal(stripRemotePreflightMachineLines(stdout), 'WARN: some warning line')
})

test('buildRemoteNextflowConfig applies autoResourceLimits on non-Slurm hosts before site config, while explicit resources or Slurm override it', () => {
  const autoLimits = { cpus: 15, memory: '35 GB' }

  // 1. Direct non-Slurm host with no explicit resources -> uses autoResourceLimits before site config
  const localAuto = buildRemoteNextflowConfig(
    { scheduler: 'local', nextflowConfig: "process.resourceLimits = [memory: '64 GB']" },
    undefined,
    { autoResourceLimits: autoLimits }
  )
  assert.match(localAuto, /process\.resourceLimits = \[cpus: 15, memory: '35 GB'\]/)
  assert.ok(
    localAuto.indexOf("process.resourceLimits = [cpus: 15, memory: '35 GB']") <
      localAuto.indexOf("process.resourceLimits = [memory: '64 GB']"),
    'site nextflowConfig comes after autoResourceLimits so site caps win'
  )

  // 2. Explicit per-run resources always override autoResourceLimits
  const localExplicit = buildRemoteNextflowConfig(
    { scheduler: 'local' },
    { cpus: 8, memory: '40 GB' },
    { autoResourceLimits: autoLimits }
  )
  assert.match(localExplicit, /process\.resourceLimits = \[:\]/)
  assert.doesNotMatch(localExplicit, /memory: '35 GB'/)
  assert.match(localExplicit, /cpus = 8/)
  assert.match(localExplicit, /memory = '40 GB'/)

  // 3. Slurm ignores autoResourceLimits
  const slurmAuto = buildRemoteNextflowConfig({ scheduler: 'slurm', queue: 'cpu' }, undefined, {
    autoResourceLimits: autoLimits
  })
  assert.match(slurmAuto, /process\.resourceLimits = \[:\]/)
  assert.doesNotMatch(slurmAuto, /memory: '35 GB'/)
})

test('buildRemoteNextflowConfig honors effective run profile over default hpc.runtime for container bind mounts', () => {
  const singularityOverride = buildRemoteNextflowConfig(
    { scheduler: 'local', runtime: 'docker' },
    undefined,
    {
      profile: 'singularity',
      readOnlyBindMounts: ['/shared/bundles/abc123']
    }
  )
  assert.match(
    singularityOverride,
    /singularity\.runOptions = '-B "\/shared\/bundles\/abc123:\/shared\/bundles\/abc123:ro"'/
  )
  assert.doesNotMatch(singularityOverride, /docker\.runOptions/)

  const condaOverride = buildRemoteNextflowConfig(
    { scheduler: 'local', runtime: 'singularity' },
    undefined,
    {
      profile: 'conda',
      readOnlyBindMounts: ['/shared/bundles/abc123']
    }
  )
  assert.doesNotMatch(condaOverride, /singularity\.runOptions/)
  assert.doesNotMatch(condaOverride, /docker\.runOptions/)
})

test('launch script bridges apptainer-only hosts for -profile singularity and preflight prefers mamba over conda', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phi-apptainer-mamba-'))
  try {
    const binDir = join(dir, 'bin')
    const runDir = join(dir, 'run')
    mkdirSync(binDir, { recursive: true })
    mkdirSync(runDir, { recursive: true })

    // Fake apptainer and fake nextflow that checks `command -v singularity`
    writeFileSync(join(binDir, 'apptainer'), '#!/bin/sh\necho "apptainer 1.3.0"\n')
    chmodSync(join(binDir, 'apptainer'), 0o755)
    writeFileSync(
      join(binDir, 'nextflow'),
      '#!/bin/sh\nif [ "$1" = "-version" ]; then echo "version 25.04.0"; exit 0; fi\ncommand -v singularity > resolved_singularity.txt\n'
    )
    chmodSync(join(binDir, 'nextflow'), 0o755)
    writeFileSync(join(binDir, 'java'), '#!/bin/sh\necho "openjdk 17"\n')
    chmodSync(join(binDir, 'java'), 0o755)
    writeFileSync(join(binDir, 'conda'), '#!/bin/sh\nexit 0\n')
    chmodSync(join(binDir, 'conda'), 0o755)
    writeFileSync(join(binDir, 'mamba'), '#!/bin/sh\nexit 0\n')
    chmodSync(join(binDir, 'mamba'), 0o755)

    const layout = {
      ...remoteRunLayout({
        workspaceRoot: dir,
        runId: 'r1',
        bundleHash: 'h1',
        componentRelPath: 'modules/nf-core/fastqc'
      }),
      runDir
    }
    const launchPath = join(runDir, 'launch.sh')
    writeFileSync(
      launchPath,
      buildRemoteLaunchScript({
        layout,
        profile: 'singularity',
        hpc: { scheduler: 'local', nextflowBin: join(binDir, 'nextflow') }
      })
    )
    execFileSync('/bin/bash', [launchPath], {
      cwd: runDir,
      env: { HOME: dir, PATH: `${binDir}:/usr/bin:/bin` }
    })
    assert.match(
      readFileSync(join(runDir, 'resolved_singularity.txt'), 'utf8').trim(),
      /\.phi-bin\/singularity$/
    )

    // Preflight prefers mamba over conda when both exist, and config emits conda.useMamba = true
    const preflightOut = execFileSync(
      '/bin/bash',
      [
        '-c',
        buildRemotePreflightScript({
          hpc: { scheduler: 'local', runtime: 'conda', nextflowBin: join(binDir, 'nextflow') },
          profile: 'conda',
          workspaceRoot: dir
        })
      ],
      { env: { HOME: dir, PATH: `${binDir}:/usr/bin:/bin` }, encoding: 'utf8' }
    )
    assert.equal(parseRemotePreflightCondaTool(preflightOut), 'mamba')

    const mambaCfg = buildRemoteNextflowConfig(
      { scheduler: 'local', runtime: 'conda' },
      undefined,
      {
        profile: 'conda',
        remoteCondaConfig: { useMamba: true, cacheDir: '/shared/wrappers/nextflow-conda' }
      }
    )
    assert.match(mambaCfg, /conda\.useMamba = true/)
    assert.match(mambaCfg, /conda\.cacheDir = '\/shared\/wrappers\/nextflow-conda'/)

    // Singularity runs without explicit singularityCacheDir get a shared fallback honoring NXF_SINGULARITY_CACHEDIR
    const singDefaultCfg = buildRemoteNextflowConfig(
      { scheduler: 'local', runtime: 'singularity' },
      undefined,
      {
        profile: 'singularity',
        defaultSingularityCacheDir: '/data/proj/wrappers/nextflow-singularity'
      }
    )
    assert.match(
      singDefaultCfg,
      /singularity\.cacheDir = System\.getenv\('NXF_SINGULARITY_CACHEDIR'\) \?: '\/data\/proj\/wrappers\/nextflow-singularity'/
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
