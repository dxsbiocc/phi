import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  projectToolBoundaryDecision,
  sharedReferenceReadRoots
} from '../src/main/agent/engine/phi-extension/lib/project-boundary'
import {
  buildRemoteStorageProbeScript,
  parseRemoteStorageProbeOutput,
  probeLocalStorage,
  probeRemoteStorage,
  STORAGE_PROBE_END_SENTINEL,
  STORAGE_PROBE_START_SENTINEL
} from '../src/main/agent/resources/storage-probe'
import { startWrapperComposition } from '../src/main/agent/wrappers/composition/executor'
import { buildRemoteNextflowConfig } from '../src/main/agent/wrappers/composition/remote-config'
import {
  resolveCompositionInputParams,
  resolveRemoteInputPath
} from '../src/main/agent/wrappers/path-mapping'
import { LOCAL_RESOURCE_HOST_ID } from '../src/shared/sharedReferenceTypes'

test('buildRemoteStorageProbeScript is strictly O(1) with no find command and wraps output in sentinels', () => {
  const script = buildRemoteStorageProbeScript({
    anchors: [
      { source: 'runtimeRoot', path: '/work/lab/phi-runtime' },
      { source: 'workspaceRoot', path: '/data/projects/rnaseq' }
    ]
  })
  assert.ok(script.startsWith('#!/bin/sh\n'))
  assert.doesNotMatch(script, /\bfind\b/, 'probe script must never invoke recursive find')
  assert.ok(script.includes(STORAGE_PROBE_START_SENTINEL))
  assert.ok(script.includes(STORAGE_PROBE_END_SENTINEL))
  assert.ok(script.includes('/work/lab/phi-runtime'))
  assert.ok(script.includes('/data/projects/rnaseq'))
})

/**
 * Creates a temporary directory whose canonical path does not match volatile-storage
 * heuristics (`scratch` or `/tmp`), so probe tests remain deterministic on Linux and
 * under isolated CI test runners where `TMPDIR` points to `.../tmp`.
 */
function createNonVolatileTempDir(t: test.TestContext, prefix: string): string {
  const candidates = [
    tmpdir(),
    process.env.XDG_RUNTIME_DIR,
    process.env.XDG_CACHE_HOME,
    process.cwd()
  ].filter((dir): dir is string => Boolean(dir))

  for (const base of candidates) {
    try {
      const realBase = realpathSync(base)
      if (/scratch|\/tmp\b/i.test(realBase)) continue
      const dir = mkdtempSync(join(realBase, prefix))
      t.after(() => rmSync(dir, { recursive: true, force: true }))
      return dir
    } catch {
      // Try next writable non-volatile base directory.
    }
  }
  throw new Error(`Could not create a non-volatile temporary directory for ${prefix}`)
}

test('buildRemoteStorageProbeScript executes cleanly under /bin/sh, cleans up probe files, and detects group hints and read-only roots', (t) => {
  const root = createNonVolatileTempDir(t, 'phi-storage-probe-sh-')

  const workDir = join(root, 'work')
  const homeDir = join(root, 'home')
  const scratchDir = join(root, 'scratch')
  const igenomesDir = join(root, 'igenomes')
  const roDir = join(root, 'readonly-anchor')
  mkdirSync(workDir, { recursive: true })
  mkdirSync(homeDir, { recursive: true })
  mkdirSync(scratchDir, { recursive: true })
  mkdirSync(igenomesDir, { recursive: true })
  mkdirSync(roDir, { recursive: true })
  chmodSync(workDir, 0o775)
  chmodSync(homeDir, 0o700)
  chmodSync(roDir, 0o500)
  t.after(() => {
    try {
      chmodSync(roDir, 0o700)
    } catch {
      // Ignore cleanup errors.
    }
  })

  const script = buildRemoteStorageProbeScript({
    anchors: [{ source: 'readonlyAnchor', path: roDir }]
  })
  const stdout = execFileSync('/bin/sh', ['-c', script], {
    env: {
      PATH: '/usr/bin:/bin',
      HOME: homeDir,
      WORK: workDir,
      SCRATCH: scratchDir,
      IGENOMES_BASE: igenomesDir
    },
    encoding: 'utf8'
  })

  const parsed = parseRemoteStorageProbeOutput(stdout, 'cluster-1')
  assert.equal(parsed.hostProfileId, 'cluster-1')
  assert.ok(parsed.candidates.length >= 4)

  const workCandidate = parsed.candidates.find((c) => c.source === '$WORK')
  assert.ok(workCandidate)
  assert.equal(workCandidate.writable, true)
  assert.equal(workCandidate.capacityStatus, 'ok')
  assert.equal(workCandidate.groupSharedHint, true)
  assert.equal(workCandidate.volatileRisk, false)
  assert.ok(typeof workCandidate.availableBytes === 'number' && workCandidate.availableBytes > 0)

  const scratchCandidate = parsed.candidates.find((c) => c.source === '$SCRATCH')
  assert.ok(scratchCandidate)
  assert.equal(scratchCandidate.volatileRisk, true)
  assert.ok(scratchCandidate.warning)

  const roCandidate = parsed.candidates.find((c) => c.source === 'readonlyAnchor')
  assert.ok(roCandidate)
  assert.equal(roCandidate.writable, false)
  assert.ok(roCandidate.warning)

  assert.ok(
    parsed.readOnlyRoots.some((r) => r.source === '$IGENOMES_BASE' && r.readable === true),
    'expected $IGENOMES_BASE to be detected as readable read-only root'
  )

  // Verify no temporary probe directories were left behind.
  for (const dir of [workDir, homeDir, scratchDir]) {
    assert.deepEqual(
      readdirSync(dir).filter((name) => name.startsWith('.phi-storage-probe-')),
      []
    )
  }
})

test('parseRemoteStorageProbeOutput ranks shared Lustre disk above small $HOME and volatile $SCRATCH with warnings', () => {
  const kib = (gib: number): number => gib * 1024 * 1024
  const stdout = [
    'Welcome to HPC login node!',
    STORAGE_PROBE_START_SENTINEL,
    `CANDIDATE\t$HOME\t/home/alice\tnfs4\t${kib(20)}\t1\tok\t0`,
    `CANDIDATE\t$SCRATCH\t/scratch/alice\tlustre\t${kib(5000)}\t1\tok\t0`,
    `CANDIDATE\t$WORK\t/work/lab_bio\tlustre\t${kib(800)}\t1\tok\t1`,
    `CANDIDATE\tlocalDisk\t/var/local/data\text4\t${kib(2000)}\t1\tok\t0`,
    `CANDIDATE\tfullDisk\t/data/full\tgpfs\t${kib(0)}\t0\tquota-exceeded\t0`,
    'READONLY\t$IGENOMES_BASE\t/shared/igenomes\t1',
    'READONLY\twell-known\t/cvmfs/data.galaxyproject.org\t1',
    STORAGE_PROBE_END_SENTINEL
  ].join('\n')

  const result = parseRemoteStorageProbeOutput(stdout, 'hpc-cluster')
  assert.equal(result.hostProfileId, 'hpc-cluster')
  assert.equal(result.candidates.length, 5)

  // 1st: shared Lustre $WORK (non-volatile, writable, sharedFs, 800 GiB)
  assert.equal(result.candidates[0].path, '/work/lab_bio')
  assert.equal(result.candidates[0].sharedFs, true)
  assert.equal(result.candidates[0].groupSharedHint, true)
  assert.equal(result.candidates[0].volatileRisk, false)
  assert.equal(result.candidates[0].recommended, true)
  assert.equal(result.candidates[0].warning, undefined)

  // 2nd: $HOME (shared nfs4, non-volatile, 20 GiB -> low space warning)
  assert.equal(result.candidates[1].path, '/home/alice')
  assert.equal(result.candidates[1].sharedFs, true)
  assert.equal(result.candidates[1].recommended, undefined)
  assert.match(result.candidates[1].warning ?? '', /50 GiB/i)

  // 3rd: local ext4 disk (non-volatile, not sharedFs)
  assert.equal(result.candidates[2].path, '/var/local/data')
  assert.equal(result.candidates[2].sharedFs, false)

  // 4th: volatile $SCRATCH despite huge space
  assert.equal(result.candidates[3].path, '/scratch/alice')
  assert.equal(result.candidates[3].volatileRisk, true)
  assert.equal(result.candidates[3].recommended, undefined)
  assert.match(result.candidates[3].warning ?? '', /scratch|purged/i)

  // 5th: unwritable quota-exceeded disk
  assert.equal(result.candidates[4].path, '/data/full')
  assert.equal(result.candidates[4].writable, false)
  assert.equal(result.candidates[4].capacityStatus, 'quota-exceeded')
  assert.match(result.candidates[4].warning ?? '', /quota/i)

  assert.deepEqual(result.readOnlyRoots, [
    { path: '/shared/igenomes', source: '$IGENOMES_BASE', readable: true },
    { path: '/cvmfs/data.galaxyproject.org', source: 'well-known', readable: true }
  ])
})

test('probeRemoteStorage executes script via session.exec and probeLocalStorage probes local resources', async (t) => {
  let executedCommand = ''
  const remoteResult = await probeRemoteStorage(
    {
      async exec(command) {
        executedCommand = command
        return {
          stdout: [
            STORAGE_PROBE_START_SENTINEL,
            `CANDIDATE\t$DATA\t/data/shared\tbeegfs\t${100 * 1024 * 1024}\t1\tok\t1`,
            STORAGE_PROBE_END_SENTINEL
          ].join('\n'),
          stderr: '',
          code: 0,
          signal: null
        }
      }
    },
    'host-beegfs',
    { anchors: [{ source: 'runtimeRoot', path: '/data/phi-runtime' }] }
  )
  assert.ok(executedCommand.includes(STORAGE_PROBE_START_SENTINEL))
  assert.equal(remoteResult.candidates[0]?.sharedFs, true)
  assert.equal(remoteResult.candidates[0]?.recommended, true)

  const localRoot = createNonVolatileTempDir(t, 'phi-local-probe-')
  const agentDir = join(localRoot, 'agent')
  const extraDir = join(localRoot, 'external-disk')
  mkdirSync(agentDir, { recursive: true })
  mkdirSync(extraDir, { recursive: true })

  const localResult = probeLocalStorage(agentDir, [{ source: 'external', path: extraDir }])
  assert.equal(localResult.hostProfileId, LOCAL_RESOURCE_HOST_ID)
  assert.equal(localResult.candidates.length, 2)
  assert.ok(localResult.candidates.some((c) => c.source === 'default' && c.writable))
  assert.ok(localResult.candidates.some((c) => c.source === 'external' && c.writable))
  assert.equal(localResult.candidates.filter((c) => c.recommended).length, 1)
})

test('projectToolBoundaryDecision allows read-only access and hard-denies mutations in shared reference roots', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'phi-shared-ref-boundary-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const project = join(root, 'project')
  const agentDir = join(root, 'agent')
  const writableRoot = join(root, 'phi-resources')
  const assetsDir = join(writableRoot, 'assets', 'star_index', 'abc123')
  const roRoot = join(root, 'igenomes')
  const extraRoRoot = join(root, 'extra-refdata')

  mkdirSync(project, { recursive: true })
  mkdirSync(agentDir, { recursive: true })
  mkdirSync(assetsDir, { recursive: true })
  mkdirSync(roRoot, { recursive: true })
  mkdirSync(extraRoRoot, { recursive: true })

  const genomeFile = join(assetsDir, 'genome.fa')
  const extraFile = join(extraRoRoot, 'annotation.gtf')
  writeFileSync(genomeFile, '>chr1\nACGT\n')
  writeFileSync(extraFile, 'chr1\t.\tgene\t1\t4\t.\t+\t.\tID=g1\n')
  symlinkSync('/etc', join(writableRoot, 'assets', 'escape'))

  writeFileSync(
    join(agentDir, 'resource-stores.json'),
    JSON.stringify({
      version: 1,
      hosts: {
        local: {
          writableRoot,
          sharingMode: 'user',
          readOnlyRoots: [roRoot]
        }
      }
    })
  )

  const loadedRoots = sharedReferenceReadRoots(agentDir)
  assert.deepEqual(loadedRoots, [join(writableRoot, 'assets'), roRoot])

  // Read-only file tools are allowed without prompting in configured and extra shared roots.
  for (const [toolName, input] of [
    ['read', { path: genomeFile }],
    ['glob', { path: join(writableRoot, 'assets') }],
    ['grep', { path: roRoot }],
    ['ast_grep', { path: extraFile }]
  ] as const) {
    assert.deepEqual(
      projectToolBoundaryDecision(project, toolName, input, agentDir, [extraRoRoot]),
      { allowed: true },
      `expected ${toolName} to be allowed`
    )
  }

  // Non-mutating bash reads are allowed.
  for (const cmd of [
    `cat ${genomeFile}`,
    `ls -la ${roRoot}`,
    `head -n 2 ${extraFile}`,
    `cp ${genomeFile} ./local_copy.fa`
  ]) {
    assert.deepEqual(
      projectToolBoundaryDecision(project, 'bash', { command: cmd }, agentDir, [extraRoRoot]),
      { allowed: true },
      `expected read-only bash to be allowed: ${cmd}`
    )
  }

  // Write file tools are hard-denied (approvable: false).
  for (const toolName of ['write', 'edit', 'ast_edit']) {
    const decision = projectToolBoundaryDecision(
      project,
      toolName,
      { path: genomeFile },
      agentDir,
      [extraRoRoot]
    )
    assert.equal(decision.allowed, false, toolName)
    assert.equal(!decision.allowed && decision.approvable, false, `${toolName} must be hard-denied`)
    assert.match(!decision.allowed ? decision.reason : '', /immutable|read-only/i)
  }

  // Mutating bash commands and cd targeting shared reference roots are hard-denied (approvable: false).
  for (const cmd of [
    `rm -rf ${assetsDir}`,
    `echo x > ${genomeFile}`,
    `echo x >> ${extraFile}`,
    `mv ${genomeFile} ./stolen.fa`,
    `chmod +w ${genomeFile}`,
    `cp ./evil.fa ${genomeFile}`,
    `cd ${assetsDir}`,
    `bash -c "rm -f ${genomeFile}"`
  ]) {
    const decision = projectToolBoundaryDecision(project, 'bash', { command: cmd }, agentDir, [
      extraRoRoot
    ])
    assert.equal(decision.allowed, false, `expected denial: ${cmd}`)
    assert.equal(!decision.allowed && decision.approvable, false, `must be hard-denied: ${cmd}`)
  }

  // Symlink escaping out of shared assets must not be allowed.
  const escapeDecision = projectToolBoundaryDecision(
    project,
    'read',
    { path: join(writableRoot, 'assets', 'escape', 'passwd') },
    agentDir
  )
  assert.equal(escapeDecision.allowed, false)

  // When sharingMode is disabled, writableRoot/assets is excluded while readOnlyRoots remain.
  writeFileSync(
    join(agentDir, 'resource-stores.json'),
    JSON.stringify({
      hosts: {
        local: {
          writableRoot,
          sharingMode: 'disabled',
          readOnlyRoots: [roRoot]
        }
      }
    })
  )
  assert.deepEqual(sharedReferenceReadRoots(agentDir), [roRoot])
})

test('resolveCompositionInputParams admits SSH inputs in sharedReadRoots with allowedRemoteRoot and rejects outside paths', () => {
  const ssh = {
    kind: 'ssh' as const,
    hostProfileId: 'hpc-1',
    remoteRoot: '/home/alice/proj',
    canonicalRoot: '/work/alice/proj'
  }
  const manifest = {
    id: 'nf-core/star-align',
    name: 'STAR Align',
    summary: 'Align reads',
    params: {
      reads: { kind: 'input' as const, type: 'file', required: true },
      index: { kind: 'input' as const, type: 'directory', required: true },
      threads: { kind: 'option' as const, type: 'integer', required: false }
    },
    outputs: {}
  }

  const sharedReadRoots = ['/work/lab/phi-resources/assets', '/shared/igenomes']
  const admitted = resolveCompositionInputParams(
    manifest,
    {
      reads: 'fastq/sample_R1.fq.gz',
      index: '/work/lab/phi-resources/assets/star_index/deadbeef/payload',
      threads: 8
    },
    { remote: true, projectLocation: ssh, sharedReadRoots }
  )

  assert.deepEqual(admitted.errors, [])
  assert.equal(admitted.params.reads, '/work/alice/proj/fastq/sample_R1.fq.gz')
  assert.equal(admitted.params.index, '/work/lab/phi-resources/assets/star_index/deadbeef/payload')
  assert.equal(admitted.params.threads, 8)
  assert.equal(admitted.inputs[0]?.allowedRemoteRoot, '/work/alice/proj')
  assert.equal(admitted.inputs[1]?.allowedRemoteRoot, '/work/lab/phi-resources/assets')

  // Paths outside both project root and sharedReadRoots (including sibling prefixes) stay rejected.
  const rejectedOutside = resolveRemoteInputPath('index', '/other/data/star_index', {
    projectLocation: ssh,
    sharedReadRoots
  })
  assert.match(rejectedOutside.errors[0] ?? '', /outside the remote project directory/)

  const rejectedSibling = resolveRemoteInputPath('index', '/shared/igenomes-evil/hg38.fa', {
    projectLocation: ssh,
    sharedReadRoots
  })
  assert.match(rejectedSibling.errors[0] ?? '', /outside the remote project directory/)

  // Local execution cleanly accepts inputs inside sharedReadRoots.
  const local = {
    kind: 'local' as const,
    path: '/Users/alice/project',
    realPath: '/Users/alice/project'
  }
  const localRes = resolveCompositionInputParams(
    manifest,
    {
      reads: 'data/r1.fq.gz',
      index: '/Users/alice/.phi/resources/assets/star_index/deadbeef/payload'
    },
    {
      remote: false,
      projectLocation: local,
      sharedReadRoots: ['/Users/alice/.phi/resources/assets']
    }
  )
  assert.deepEqual(localRes.errors, [])
  assert.equal(
    localRes.params.index,
    '/Users/alice/.phi/resources/assets/star_index/deadbeef/payload'
  )
})

test('buildRemoteNextflowConfig emits Docker -v and Singularity -B :ro mounts when readOnlyBindMounts is set', () => {
  const baseline = buildRemoteNextflowConfig({ scheduler: 'slurm', runtime: 'singularity' })
  assert.doesNotMatch(baseline, /docker\.runOptions/)
  assert.doesNotMatch(baseline, /singularity\.runOptions/)

  const singularityCfg = buildRemoteNextflowConfig(
    { scheduler: 'slurm', runtime: 'singularity' },
    undefined,
    {
      readOnlyBindMounts: [
        '/work/lab/phi-resources/assets',
        '/shared/igenomes/',
        '/work/lab/phi-resources/assets'
      ]
    }
  )
  assert.match(
    singularityCfg,
    /singularity\.runOptions = '-B "\/work\/lab\/phi-resources\/assets:\/work\/lab\/phi-resources\/assets:ro" -B "\/shared\/igenomes:\/shared\/igenomes:ro"'/
  )

  const dockerCfg = buildRemoteNextflowConfig(
    { scheduler: 'local', runtime: 'docker' },
    undefined,
    {
      dockerBundleDir: '/work/run/bundles/abc123',
      readOnlyBindMounts: ['/work/lab/phi-resources/assets', '/work/run/bundles/abc123']
    }
  )
  assert.match(
    dockerCfg,
    /docker\.runOptions = '-u \$\(id -u\):\$\(id -g\) -v "\/work\/run\/bundles\/abc123:\/work\/run\/bundles\/abc123:ro" -v "\/work\/lab\/phi-resources\/assets:\/work\/lab\/phi-resources\/assets:ro"'/
  )
  assert.doesNotMatch(dockerCfg, /singularity\.runOptions/)
})

test('startWrapperComposition emits deduplicated Docker :ro bind mounts for componentDir and readOnlyBindMounts', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'phi-docker-mounts-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const componentDir = join(root, 'component')
  const wrapperDir = join(componentDir, 'wrapper')
  const capturedPath = join(root, 'captured-docker.config')
  mkdirSync(wrapperDir, { recursive: true })
  writeFileSync(join(wrapperDir, 'params.json'), '{}\n')

  // Fake nextflow binary that locates the docker-bundle.config passed via -c and copies it out.
  const fakeNf = join(root, 'nextflow')
  writeFileSync(
    fakeNf,
    [
      '#!/bin/sh',
      'while [ "$#" -gt 0 ]; do',
      '  if [ "$1" = "-c" ] && [ -f "$2" ]; then',
      '    case "$2" in *docker-bundle.config) cp "$2" "$PHI_CAPTURED_CONFIG" ;; esac',
      '  fi',
      '  shift',
      'done',
      'exit 0'
    ].join('\n')
  )
  chmodSync(fakeNf, 0o755)

  const sharedAssets = join(root, 'shared', 'assets')
  const roRefs = join(root, 'igenomes')

  const proc = startWrapperComposition(wrapperDir, {}, 'docker', {
    launch: {
      source: 'host',
      command: fakeNf,
      runtimeRoot: root,
      env: { ...process.env, PHI_CAPTURED_CONFIG: capturedPath } as Record<string, string>
    },
    readOnlyBindMounts: [sharedAssets, componentDir, `${roRefs}/`, sharedAssets]
  })
  const result = await proc.done
  assert.equal(result.success, true, result.output)

  const generated = readFileSync(capturedPath, 'utf8')
  const expectedLine = `docker.runOptions = '-u $(id -u):$(id -g) -v "${componentDir}:${componentDir}:ro" -v "${sharedAssets}:${sharedAssets}:ro" -v "${roRefs}:${roRefs}:ro"'`
  assert.ok(generated.includes(expectedLine), `unexpected docker config:\n${generated}`)
})
