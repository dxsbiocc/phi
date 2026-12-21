import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  WRAPPER_MIRROR_DIRECT,
  condaChannelMirrorsFromBaseUrl,
  normalizeCondaMirrorBaseUrl,
  normalizeRegistryMirrorHost,
  normalizeWrapperMirrorSettings,
  resolveEffectiveWrapperMirrors
} from '../src/shared/wrapperMirrorTypes'
import { readWrapperMirrorSettings, updateAppSettings } from '../src/main/agent/app-settings'
import { prepareNextflowProfile } from '../src/main/agent/wrappers/composition/conda-profile'
import {
  buildContainerMirrorNextflowConfig,
  renderRemoteCondarc,
  renderRemoteMambarc
} from '../src/main/agent/wrappers/composition/mirror-config'
import { writeMambarc } from '../src/main/agent/envs/runtime'
import {
  buildRemoteLaunchScript,
  buildRemoteNextflowConfig
} from '../src/main/agent/wrappers/composition/remote-config'
import { resolveWindowsLocalFallback } from '../src/main/agent/wrappers/composition/job-runtime-helpers'

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

test('wrapper mirror normalization validates hosts, URLs, and direct overrides', () => {
  assert.equal(normalizeRegistryMirrorHost('https://docker.m.daocloud.io/'), 'docker.m.daocloud.io')
  assert.equal(
    normalizeRegistryMirrorHost('mirror.internal:5000/dockerhub/'),
    'mirror.internal:5000/dockerhub'
  )
  assert.equal(normalizeRegistryMirrorHost(''), undefined)
  assert.equal(normalizeRegistryMirrorHost('direct', { allowDirect: false }), null)
  assert.equal(normalizeRegistryMirrorHost('direct', { allowDirect: true }), WRAPPER_MIRROR_DIRECT)
  assert.equal(normalizeRegistryMirrorHost('bad host with spaces'), null)
  assert.equal(normalizeRegistryMirrorHost("evil.com'; rm -rf /"), null)
  assert.equal(normalizeRegistryMirrorHost('notadomain'), null)

  assert.equal(
    normalizeCondaMirrorBaseUrl('https://mirrors.tuna.tsinghua.edu.cn/anaconda/cloud/'),
    'https://mirrors.tuna.tsinghua.edu.cn/anaconda/cloud'
  )
  assert.equal(normalizeCondaMirrorBaseUrl('direct', { allowDirect: true }), WRAPPER_MIRROR_DIRECT)
  assert.equal(normalizeCondaMirrorBaseUrl('direct', { allowDirect: false }), null)
  assert.equal(normalizeCondaMirrorBaseUrl('ftp://mirrors.example.com/conda'), null)
  assert.equal(normalizeCondaMirrorBaseUrl('https://user:pass@mirrors.example.com/conda'), null)
  assert.equal(normalizeCondaMirrorBaseUrl('https://mirrors.example.com/conda?foo=1'), null)

  assert.deepEqual(
    condaChannelMirrorsFromBaseUrl('https://mirrors.tuna.tsinghua.edu.cn/anaconda/cloud/'),
    {
      'conda-forge': 'https://mirrors.tuna.tsinghua.edu.cn/anaconda/cloud/conda-forge',
      bioconda: 'https://mirrors.tuna.tsinghua.edu.cn/anaconda/cloud/bioconda'
    }
  )
})

test('resolveEffectiveWrapperMirrors applies global defaults, remote overrides, and direct bypass', () => {
  const globalMirrors = {
    dockerRegistry: 'docker.m.daocloud.io',
    quayRegistry: 'quay.m.daocloud.io',
    condaMirrorBaseUrl: 'https://mirrors.tuna.tsinghua.edu.cn/anaconda/cloud'
  }
  assert.deepEqual(resolveEffectiveWrapperMirrors(globalMirrors), globalMirrors)

  const effective = resolveEffectiveWrapperMirrors(globalMirrors, {
    dockerRegistry: WRAPPER_MIRROR_DIRECT,
    quayRegistry: 'quay.nju.edu.cn'
  })
  assert.deepEqual(effective, {
    quayRegistry: 'quay.nju.edu.cn',
    condaMirrorBaseUrl: 'https://mirrors.tuna.tsinghua.edu.cn/anaconda/cloud'
  })
})

test('app settings persists and validates global wrapperMirrors', () => {
  const dir = makeTempDir('phi-mirror-settings-')
  try {
    const saved = updateAppSettings(
      {
        wrapperMirrors: {
          dockerRegistry: 'https://docker.m.daocloud.io/',
          quayRegistry: 'quay.nju.edu.cn',
          condaMirrorBaseUrl: 'https://mirrors.bfsu.edu.cn/anaconda/cloud/'
        }
      },
      dir
    )
    assert.deepEqual(saved.wrapperMirrors, {
      dockerRegistry: 'docker.m.daocloud.io',
      quayRegistry: 'quay.nju.edu.cn',
      condaMirrorBaseUrl: 'https://mirrors.bfsu.edu.cn/anaconda/cloud'
    })
    assert.deepEqual(readWrapperMirrorSettings(dir), saved.wrapperMirrors)

    assert.throws(
      () => updateAppSettings({ wrapperMirrors: { dockerRegistry: 'direct' } }, dir),
      /镜像源配置无效/
    )
    assert.equal(normalizeWrapperMirrorSettings('not-an-object'), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('buildContainerMirrorNextflowConfig rewrites Docker Hub and explicit quay.io/docker.io refs', () => {
  const dir = makeTempDir('phi-mirror-nf-')
  try {
    mkdirSync(join(dir, 'modules'), { recursive: true })
    writeFileSync(
      join(dir, 'modules', 'tools.nf'),
      [
        'process FASTQC {',
        "  container \"${ workflow.containerEngine == 'singularity' && !task.ext.singularity_pull_docker_container ?",
        "      'https://depot.galaxyproject.org/singularity/fastqc:0.12.1' :",
        "      'quay.io/biocontainers/fastqc:0.12.1' }\"",
        '}',
        'process TRINITY {',
        "  container 'quay.io/biocontainers/trinity:2.15.1--pl5321h9f5acd7_1'",
        '}',
        'process SAMTOOLS {',
        "  container 'docker.io/biocontainers/samtools:1.19'",
        '}'
      ].join('\n'),
      'utf-8'
    )
    const mainNf = join(dir, 'main.nf')
    writeFileSync(mainNf, "include { FASTQC; TRINITY; SAMTOOLS } from './modules/tools'\n", 'utf-8')

    const mirrors = {
      dockerRegistry: 'docker.m.daocloud.io',
      quayRegistry: 'quay.m.daocloud.io'
    }

    const dockerCfg = buildContainerMirrorNextflowConfig({
      profile: 'docker',
      mirrors,
      wrapperMainNf: mainNf
    })
    assert.match(dockerCfg, /docker\.registry = 'docker\.m\.daocloud\.io'/)
    assert.match(
      dockerCfg,
      /withName: 'FASTQC'[\s\S]*container = 'quay\.m\.daocloud\.io\/biocontainers\/fastqc:0\.12\.1'/
    )
    assert.match(
      dockerCfg,
      /withName: 'TRINITY'[\s\S]*container = 'quay\.m\.daocloud\.io\/biocontainers\/trinity:2\.15\.1--pl5321h9f5acd7_1'/
    )
    assert.match(
      dockerCfg,
      /withName: 'SAMTOOLS'[\s\S]*container = 'docker\.m\.daocloud\.io\/biocontainers\/samtools:1\.19'/
    )

    // Singularity preserves FASTQC's native https:// .sif URL while rewriting OCI-only processes
    const singCfg = buildContainerMirrorNextflowConfig({
      profile: 'singularity',
      mirrors,
      wrapperMainNf: mainNf
    })
    assert.match(singCfg, /singularity\.registry = 'docker\.m\.daocloud\.io'/)
    assert.doesNotMatch(singCfg, /withName: 'FASTQC'/)
    assert.match(
      singCfg,
      /withName: 'TRINITY'[\s\S]*container = 'quay\.m\.daocloud\.io\/biocontainers\/trinity:2\.15\.1--pl5321h9f5acd7_1'/
    )

    // Conda profile emits no container mirror config
    assert.equal(
      buildContainerMirrorNextflowConfig({ profile: 'conda', mirrors, wrapperMainNf: mainNf }),
      ''
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('local conda profile preserves proxy_servers and remote launch separates mambarc/condarc', () => {
  const dir = makeTempDir('phi-conda-mirror-')
  try {
    writeMambarc(dir, { proxy: { https: 'http://127.0.0.1:7890' } })
    prepareNextflowProfile(
      'conda',
      dir,
      { PATH: '/usr/bin' },
      '/usr/bin/micromamba',
      undefined,
      'https://mirrors.tuna.tsinghua.edu.cn/anaconda/cloud'
    )
    const mirroredRc = readFileSync(join(dir, 'mambarc'), 'utf-8')
    assert.match(mirroredRc, /mirrors\.tuna\.tsinghua\.edu\.cn\/anaconda\/cloud\/conda-forge/)
    assert.match(mirroredRc, /mirrors\.tuna\.tsinghua\.edu\.cn\/anaconda\/cloud\/bioconda/)
    assert.match(mirroredRc, /https: http:\/\/127\.0\.0\.1:7890/)

    // Clearing the mirror resets mambarc to official channels while preserving proxy_servers
    prepareNextflowProfile('conda', dir, { PATH: '/usr/bin' }, '/usr/bin/micromamba', undefined)
    const clearedRc = readFileSync(join(dir, 'mambarc'), 'utf-8')
    assert.doesNotMatch(clearedRc, /mirrored_channels/)
    assert.match(clearedRc, /https: http:\/\/127\.0\.0\.1:7890/)

    const remoteMambaRc = renderRemoteMambarc('https://mirrors.ustc.edu.cn/anaconda/cloud')
    assert.match(remoteMambaRc, /channel_alias: https:\/\/mirrors\.ustc\.edu\.cn\/anaconda\/cloud/)
    assert.match(remoteMambaRc, /mirrors\.ustc\.edu\.cn\/anaconda\/cloud\/bioconda/)

    const remoteCondaRc = renderRemoteCondarc('https://mirrors.ustc.edu.cn/anaconda/cloud')
    assert.match(remoteCondaRc, /channel_alias: https:\/\/mirrors\.ustc\.edu\.cn\/anaconda\/cloud/)
    assert.doesNotMatch(remoteCondaRc, /mirrored_channels/)

    const remoteNfCfg = buildRemoteNextflowConfig(
      { scheduler: 'local', runtime: 'docker' },
      undefined,
      {
        profile: 'docker',
        mirrors: { dockerRegistry: 'docker.1ms.run' }
      }
    )
    assert.match(remoteNfCfg, /docker\.registry = 'docker\.1ms\.run'/)

    const launchSh = buildRemoteLaunchScript({
      layout: {
        runDir: '/remote/runs/wrun_1',
        bundleDir: '/remote/bundle',
        componentDir: '/remote/bundle/comp',
        paramsFile: '/remote/runs/wrun_1/params.json',
        configFile: '/remote/runs/wrun_1/nextflow.config',
        workDir: '/remote/runs/wrun_1/work',
        outDir: '/remote/runs/wrun_1/out'
      },
      profile: 'conda',
      hpc: { scheduler: 'local', runtime: 'conda' },
      mambaRcFile: '/remote/runs/wrun_1/mambarc',
      condaRcFile: '/remote/runs/wrun_1/condarc'
    })
    assert.match(launchSh, /export MAMBARC='\/remote\/runs\/wrun_1\/mambarc'/)
    assert.match(launchSh, /export CONDARC='\/remote\/runs\/wrun_1\/condarc'/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('resolveWindowsLocalFallback auto-routes to remote or returns fast local fallback guidance', () => {
  const fakeRemote = {
    connectionId: 'conn_1',
    projectId: 'proj_1',
    hostProfileId: 'host_1',
    target: {
      connection: { host: 'gpu-box' },
      workspaceRoot: '/data/work',
      hpc: { scheduler: 'local' as const, runtime: 'conda' as const }
    }
  }

  // Non-Windows proceeds locally
  assert.deepEqual(
    resolveWindowsLocalFallback({
      overrides: {},
      nextflowLaunch: { platform: 'darwin-arm64', hostNextflowPath: () => undefined }
    }),
    { kind: 'proceed_local' }
  )

  // Windows with configured host Nextflow proceeds locally
  assert.deepEqual(
    resolveWindowsLocalFallback({
      overrides: {},
      nextflowLaunch: { platform: 'win32-x64', hostNextflowPath: () => 'C:\\tools\\nextflow' }
    }),
    { kind: 'proceed_local' }
  )

  // Windows without host Nextflow + remote available + POSIX paths -> auto-routes to remote
  const autoRemote = resolveWindowsLocalFallback({
    overrides: { input: '/data/reads.fastq.gz', threads: 4 },
    inputParamKeys: ['input'],
    nextflowLaunch: { platform: 'win32-x64', hostNextflowPath: () => undefined },
    resolveRemote: () => fakeRemote
  })
  assert.equal(autoRemote.kind, 'auto_remote')
  if (autoRemote.kind === 'auto_remote') {
    assert.equal(autoRemote.resolved.hostProfileId, 'host_1')
  }

  // Windows without host Nextflow + remote available + relative local input path -> does NOT silently send to remote
  const relativeLocalBlocked = resolveWindowsLocalFallback({
    overrides: { input: 'reads.fastq.gz' },
    inputParamKeys: ['input'],
    nextflowLaunch: { platform: 'win32-x64', hostNextflowPath: () => undefined },
    resolveRemote: () => fakeRemote
  })
  assert.equal(relativeLocalBlocked.kind, 'blocked')
  if (relativeLocalBlocked.kind === 'blocked') {
    assert.match(relativeLocalBlocked.error, /WINDOWS_LOCAL_NEXTFLOW_UNAVAILABLE/)
  }

  // Windows without host Nextflow + Windows drive paths -> fails fast with remote/local fallback guidance
  const localPathsBlocked = resolveWindowsLocalFallback({
    overrides: { input: 'C:\\Users\\alice\\reads.fastq.gz' },
    nextflowLaunch: { platform: 'win32-x64', hostNextflowPath: () => undefined },
    resolveRemote: () => fakeRemote
  })
  assert.equal(localPathsBlocked.kind, 'blocked')
  if (localPathsBlocked.kind === 'blocked') {
    assert.match(localPathsBlocked.error, /WINDOWS_LOCAL_NEXTFLOW_UNAVAILABLE/)
    assert.match(localPathsBlocked.error, /target: "remote"/)
  }

  // Windows without host Nextflow and no remote -> fails fast with automatic local script fallback guidance
  const noRemoteBlocked = resolveWindowsLocalFallback({
    overrides: { input: 'reads.fastq.gz' },
    nextflowLaunch: { platform: 'win32-x64', hostNextflowPath: () => undefined },
    resolveRemote: () => ({ reason: 'no remote server' })
  })
  assert.equal(noRemoteBlocked.kind, 'blocked')
  if (noRemoteBlocked.kind === 'blocked') {
    assert.match(noRemoteBlocked.error, /WINDOWS_LOCAL_NEXTFLOW_UNAVAILABLE/)
    assert.match(noRemoteBlocked.error, /windows_local_nextflow_unavailable/)
  }
})
