import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { getCustomToolPath } from '../src/main/agent/environment'
import { createMissingToolRuntime } from '../src/main/agent/missing-tool-runtime'
import type { Project } from '../src/main/agent/projects'
import { readHostRemoteEnvironmentPaths } from '../src/main/agent/remote-environment-store'
import { saveRemoteHostProfile } from '../src/main/agent/remote-hosts'
import { saveCapabilityProfile } from '../src/main/agent/workspace-host/capability-profile-store'
import { parseHostCapabilityProbe } from '../src/main/agent/workspace-host/probe'
import {
  RUNTIME_ROOT_CHECK_END_SENTINEL,
  RUNTIME_ROOT_CHECK_START_SENTINEL
} from '../src/main/agent/workspace-host/runtime-root-check-script'
import { recoverRemoteWrapperTools } from '../src/main/agent/wrappers/missing-tool-recovery'
import { completeProbeOutput } from './helpers/probeFixture'
import type { RemoteDoctorReport } from '../src/shared/remoteDoctorTypes'

function report(
  checks: RemoteDoctorReport['checks'],
  ok = checks.every((check) => check.status !== 'error')
): RemoteDoctorReport {
  return {
    hostProfileId: 'host-1',
    checkedAt: '2026-11-03T00:00:00.000Z',
    ok,
    checks
  }
}

const missingNextflow = report([
  { id: 'nextflow', status: 'error', message: 'Nextflow not found' },
  { id: 'java', status: 'error', message: 'Java not found' },
  { id: 'runtime', status: 'ok', message: 'docker found' }
])
const ready = report([
  { id: 'nextflow', status: 'ok', message: 'Nextflow found' },
  { id: 'java', status: 'ok', message: 'Java found' },
  { id: 'runtime', status: 'ok', message: 'docker found' }
])

test('missing Nextflow path is validated, saved, rechecked, and then the call can continue', async () => {
  const calls: string[] = []
  const result = await recoverRemoteWrapperTools(
    {
      runtimeSessionId: 'runtime-1',
      hostProfileId: 'host-1',
      profile: 'docker',
      report: missingNextflow,
      installLocation: '/cluster/.phi/runtime/envs'
    },
    {
      search: async () => [
        {
          path: '/cluster/conda/envs/nf/bin/nextflow',
          source: 'conda',
          version: '25.04.7'
        }
      ],
      prompt: async (request) => {
        calls.push(`prompt:${request.tool.id}:${request.candidates.length}`)
        return { action: 'path', path: '/cluster/conda/envs/nf' }
      },
      validate: async (tool, path) => {
        calls.push(`validate:${tool}:${path}`)
        return { ok: true, path: '/cluster/conda/envs/nf/bin/nextflow' }
      },
      save: async (tool, path) => {
        calls.push(`save:${tool}:${path}`)
      },
      installNextflow: async () => {
        calls.push('install')
        return '/cluster/.phi/runtime/envs/phi-nextflow/bin/nextflow'
      },
      rerun: async () => {
        calls.push('rerun')
        return ready
      }
    }
  )

  assert.deepEqual(result, { status: 'ready', report: ready })
  assert.deepEqual(calls, [
    'prompt:nextflow:1',
    'validate:nextflow:/cluster/conda/envs/nf',
    'save:nextflow:/cluster/conda/envs/nf/bin/nextflow',
    'rerun'
  ])
})

test('a rejected path asks again with the reason instead of ending the call', async () => {
  const prompts: Array<{ path: string; reason: string } | undefined> = []
  const answers = ['/wrong', '/cluster/conda/envs/nf']
  const result = await recoverRemoteWrapperTools(
    {
      runtimeSessionId: 'runtime-1',
      hostProfileId: 'host-1',
      profile: 'docker',
      report: missingNextflow,
      installLocation: '/cluster/.phi/runtime/envs'
    },
    {
      search: async () => [],
      prompt: async (request) => {
        prompts.push(request.rejectedPath)
        return { action: 'path', path: answers[prompts.length - 1] }
      },
      validate: async (_tool, path) =>
        path === '/wrong'
          ? { ok: false, error: 'not-executable' }
          : { ok: true, path: '/cluster/conda/envs/nf/bin/nextflow' },
      save: async () => undefined,
      installNextflow: async () => '/unexpected',
      rerun: async () => ready
    }
  )

  assert.equal(result.status, 'ready')
  assert.deepEqual(prompts, [undefined, { path: '/wrong', reason: 'not-executable' }])
})

test('Nextflow installs only after the explicit install choice and then rechecks', async () => {
  const calls: string[] = []
  const result = await recoverRemoteWrapperTools(
    {
      runtimeSessionId: 'runtime-1',
      hostProfileId: 'host-1',
      profile: 'docker',
      report: missingNextflow,
      installLocation: '/cluster/.phi/runtime/envs'
    },
    {
      search: async () => [],
      prompt: async (request) => {
        assert.equal(request.install?.environment, 'phi-nextflow')
        assert.deepEqual(request.install?.packages, ['nextflow', 'openjdk>=17'])
        return { action: 'install' }
      },
      validate: async () => ({ ok: false, error: 'invalid-path' }),
      save: async (tool, path) => {
        calls.push(`save:${tool}:${path}`)
      },
      installNextflow: async () => {
        calls.push('install')
        return '/cluster/.phi/runtime/envs/phi-nextflow/bin/nextflow'
      },
      rerun: async () => ready
    }
  )

  assert.equal(result.status, 'ready')
  assert.deepEqual(calls, [
    'install',
    'save:nextflow:/cluster/.phi/runtime/envs/phi-nextflow/bin/nextflow'
  ])
})

test('cancelling missing Nextflow returns blocked and never installs in Auto mode', async () => {
  let installed = false
  let saved = false
  const result = await recoverRemoteWrapperTools(
    {
      runtimeSessionId: 'runtime-1',
      hostProfileId: 'host-1',
      profile: 'docker',
      report: missingNextflow,
      installLocation: '/cluster/.phi/runtime/envs'
    },
    {
      search: async () => [],
      prompt: async () => ({ action: 'cancel' }),
      validate: async () => ({ ok: false, error: 'invalid-path' }),
      save: async () => {
        saved = true
      },
      installNextflow: async () => {
        installed = true
        return '/unexpected'
      },
      rerun: async () => ready
    }
  )

  assert.deepEqual(result, {
    status: 'blocked',
    error: 'Nextflow is missing and the user declined to choose or install it.'
  })
  assert.equal(installed, false)
  assert.equal(saved, false)
})

test('missing container runtime offers path only and saves a validated executable', async () => {
  const missingRuntime = report([
    { id: 'nextflow', status: 'ok', message: 'Nextflow found' },
    { id: 'java', status: 'ok', message: 'Java found' },
    { id: 'runtime', status: 'error', message: 'singularity not found' }
  ])
  const saved: Array<[string, string]> = []
  const result = await recoverRemoteWrapperTools(
    {
      runtimeSessionId: 'runtime-1',
      hostProfileId: 'host-1',
      profile: 'singularity',
      report: missingRuntime,
      installLocation: '/cluster/.phi/runtime/envs'
    },
    {
      search: async () => [
        { path: '/opt/apptainer/bin/apptainer', source: 'common', version: '1.3.0' }
      ],
      prompt: async (request) => {
        assert.equal(request.tool.id, 'singularity')
        assert.equal(request.install, undefined)
        return { action: 'path', path: '/opt/apptainer/bin/apptainer' }
      },
      validate: async () => ({ ok: true, path: '/opt/apptainer/bin/apptainer' }),
      save: async (tool, path) => {
        saved.push([tool, path])
      },
      installNextflow: async () => {
        throw new Error('container installation must not be offered')
      },
      rerun: async () => ready
    }
  )

  assert.equal(result.status, 'ready')
  assert.deepEqual(saved, [['singularity', '/opt/apptainer/bin/apptainer']])
})

test('aborting checkRemoteWrapperEnvironment during remoteDoctor or installRemoteNextflow closes active SSH sessions immediately', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'phi-remote-wrapper-abort-'))
  try {
    const agentDir = join(workDir, 'agent')
    const profile = saveRemoteHostProfile(
      { label: 'HPC Abort Test', hostAlias: 'hpc-abort-test' },
      agentDir,
      join(workDir, 'empty-ssh-config')
    )
    const sshProject = {
      id: 'proj-ssh-abort',
      name: 'SSH Abort',
      location: {
        kind: 'ssh',
        hostProfileId: profile.id,
        remoteRoot: '/remote/proj',
        canonicalRoot: '/remote/proj'
      },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    } as unknown as Project

    // 1. Abort while remoteDoctor is executing a remote check -> closes SSH session immediately.
    let doctorClosed = false
    let notifyDoctorExec!: () => void
    const doctorExecStarted = new Promise<void>((resolve) => {
      notifyDoctorExec = resolve
    })
    const runtime1 = createMissingToolRuntime({
      agentDir,
      prompt: async () => ({ action: 'cancel' }),
      confirmEnvironmentBuild: async () => false,
      findActivePromptRun: () => ({
        phiSessionId: 'phi-1',
        cwd: workDir,
        projectId: sshProject.id
      }),
      getProject: () => sshProject,
      projectRemoteRuntimeRoot: () => ({ configured: '/remote/.phi/runtime' }),
      connectRemoteWorkspaceHost: async () => {
        throw new Error('unused')
      }
    })
    const doctorAbort = new AbortController()
    const doctorPromise = runtime1.checkRemoteWrapperEnvironment({
      project: sshProject,
      resolved: {
        projectId: sshProject.id,
        hostProfileId: profile.id,
        connectionId: 'conn-1',
        target: {
          connection: { host: profile.hostAlias },
          workspaceRoot: '/remote/proj',
          connectImpl: async () =>
            ({
              exec: () => {
                notifyDoctorExec()
                return new Promise(() => undefined)
              },
              close: async () => {
                doctorClosed = true
              }
            }) as never
        }
      } as never,
      profile: 'singularity',
      runtimeSessionId: 'rt-doctor',
      signal: doctorAbort.signal
    })
    await Promise.race([
      doctorExecStarted,
      doctorPromise.then((result) => {
        throw new Error(`doctorPromise resolved early: ${JSON.stringify(result)}`)
      })
    ])
    doctorAbort.abort(new Error('aborted during remoteDoctor'))
    await assert.rejects(doctorPromise, /aborted during remoteDoctor/)
    assert.equal(doctorClosed, true)

    // 2. Abort while installRemoteNextflow runs micromamba create -> closes SSH session & never saves path.
    const cachedProbeOutput = completeProbeOutput(
      [
        'platform.os=Linux',
        'platform.arch=x86_64',
        'libc.name=glibc',
        'tool.nextflow.available=0',
        'tool.java.available=1',
        'tool.singularity.available=1'
      ].join('\n')
    )
    saveCapabilityProfile(
      { hostAlias: profile.hostAlias, projectRoot: '/remote/proj' },
      parseHostCapabilityProbe(cachedProbeOutput),
      agentDir
    )
    let installClosed = false
    let notifyInstallExec!: () => void
    const installExecStarted = new Promise<void>((resolve) => {
      notifyInstallExec = resolve
    })
    let connectCount = 0
    const runtime2 = createMissingToolRuntime({
      agentDir,
      prompt: async () => ({ action: 'install' }),
      confirmEnvironmentBuild: async () => false,
      findActivePromptRun: () => ({
        phiSessionId: 'phi-2',
        cwd: workDir,
        projectId: sshProject.id
      }),
      getProject: () => sshProject,
      projectRemoteRuntimeRoot: () => ({ configured: '/remote/.phi/runtime' }),
      connectRemoteWorkspaceHost: async () => {
        throw new Error('unused')
      }
    })
    const installAbort = new AbortController()
    const installPromise = runtime2.checkRemoteWrapperEnvironment({
      project: sshProject,
      resolved: {
        projectId: sshProject.id,
        hostProfileId: profile.id,
        connectionId: 'conn-2',
        target: {
          connection: { host: profile.hostAlias },
          workspaceRoot: '/remote/proj',
          connectImpl: async () => {
            connectCount += 1
            if (connectCount === 1) {
              // Doctor session: runtime root ok, shell ok, nextflow missing, singularity ok.
              return {
                exec: async (cmd: string) => {
                  if (cmd.includes('nextflow'))
                    return { stdout: '', stderr: '', code: 1, signal: null }
                  return { stdout: 'phi-doctor-ready', stderr: '', code: 0, signal: null }
                },
                execWithInput: async (_cmd: string, script: string) => {
                  if (script.includes(RUNTIME_ROOT_CHECK_START_SENTINEL)) {
                    return {
                      stdout: [
                        RUNTIME_ROOT_CHECK_START_SENTINEL,
                        'path.expanded=/remote/.phi/runtime',
                        'path.exists=1',
                        'path.ancestor=/remote/.phi/runtime',
                        'path.ancestor_writable=1',
                        'path.owned=1',
                        'path.group_or_other_writable=0',
                        'path.symlink=0',
                        'path.executable=1',
                        'path.write_capacity=ok',
                        'fs.type=ext4',
                        'fs.available_kib=20971520',
                        'fs.disk_use_percent=20',
                        'fs.inode_use_percent=10',
                        'fs.shared=0',
                        'cache.entry_count=0',
                        'cache.bytes=0',
                        'probe.complete=1',
                        RUNTIME_ROOT_CHECK_END_SENTINEL
                      ].join('\n'),
                      stderr: '',
                      code: 0,
                      signal: null
                    }
                  }
                  return { stdout: cachedProbeOutput, stderr: '', code: 0, signal: null }
                },
                close: async () => undefined
              } as never
            }
            if (connectCount === 2) {
              // Discovery session: return empty candidates quickly.
              return {
                exec: async () => ({ stdout: '', stderr: '', code: 1, signal: null }),
                close: async () => undefined
              } as never
            }
            // installRemoteNextflow session: existing check returns 1, micromamba create hangs.
            let installExecCall = 0
            return {
              exec: () => {
                installExecCall += 1
                if (installExecCall === 1) {
                  return Promise.resolve({ stdout: '', stderr: '', code: 1, signal: null })
                }
                notifyInstallExec()
                return new Promise(() => undefined)
              },
              close: async () => {
                installClosed = true
              }
            } as never
          }
        }
      } as never,
      profile: 'singularity',
      runtimeSessionId: 'rt-install',
      signal: installAbort.signal
    })
    await Promise.race([
      installExecStarted,
      installPromise.then((result) => {
        throw new Error(`installPromise resolved early: ${JSON.stringify(result)}`)
      })
    ])
    installAbort.abort(new Error('aborted during micromamba create'))
    await assert.rejects(installPromise, /aborted during micromamba create/)
    assert.equal(installClosed, true)
    assert.equal(readHostRemoteEnvironmentPaths(profile.id, agentDir).nextflow, undefined)
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('confirmManagedToolBuild rejects an outdated local Nextflow before saving it to environment.json', async () => {
  if (process.platform === 'win32') return
  const workDir = mkdtempSync(join(tmpdir(), 'phi-missing-nf-old-'))
  const agentDir = join(workDir, 'agent')
  const oldNextflow = join(workDir, 'nextflow')
  writeFileSync(oldNextflow, '#!/bin/sh\necho "version 23.10.0 build 5889"\n', { mode: 0o755 })
  try {
    const runtime = createMissingToolRuntime({
      agentDir,
      prompt: async () => ({ action: 'path', path: oldNextflow }),
      confirmEnvironmentBuild: async () => false,
      findActivePromptRun: () => ({ phiSessionId: 'phi-old-nf', cwd: workDir }),
      getProject: () => undefined,
      projectRemoteRuntimeRoot: () => ({ configured: '/tmp' }),
      connectRemoteWorkspaceHost: async () => {
        throw new Error('unused')
      }
    })
    await assert.rejects(
      runtime.confirmManagedToolBuild({
        runtimeSessionId: 'rt-old-nf',
        ref: 'phi:nextflow@1',
        estimate: {}
      } as never),
      /23\.10\.0/
    )
    assert.equal(getCustomToolPath('nextflow', agentDir), undefined)
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('checkRemoteWrapperEnvironment flags outdated remote Nextflow and triggers missing-tool recovery before launch', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'phi-remote-nf-old-'))
  const agentDir = join(workDir, 'agent')
  const profile = saveRemoteHostProfile(
    {
      label: 'Old Nextflow Cluster',
      hostAlias: 'old-nf-cluster'
    },
    agentDir,
    join(workDir, 'empty-ssh-config')
  )
  let promptedToolId: string | undefined
  try {
    const runtime = createMissingToolRuntime({
      agentDir,
      prompt: async (input) => {
        promptedToolId = input.tool.id
        return { action: 'cancel' }
      },
      confirmEnvironmentBuild: async () => false,
      findActivePromptRun: () => ({ phiSessionId: 'phi-remote-old-nf', cwd: workDir }),
      getProject: () => undefined,
      projectRemoteRuntimeRoot: () => ({ configured: '/cluster/phi-runtime' }),
      connectRemoteWorkspaceHost: async () => {
        throw new Error('unused')
      }
    })

    const result = await runtime.checkRemoteWrapperEnvironment({
      project: {
        id: 'proj-old-nf',
        name: 'Old NF Project',
        workingDirectory: workDir,
        permissionMode: 'auto',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        location: {
          kind: 'ssh',
          hostProfileId: profile.id,
          remoteRoot: '/cluster/work/proj',
          canonicalRoot: '/cluster/work/proj'
        }
      },
      resolved: {
        connectionId: 'conn-1',
        name: 'old-nf-cluster',
        target: {
          connection: { host: 'old-nf-cluster', authMethod: 'agent' },
          workspaceRoot: '/cluster/work/proj',
          hpc: {
            scheduler: 'slurm',
            runtime: 'singularity',
            nextflowBin: '/cluster/miniconda3/bin/nextflow'
          },
          connectImpl: async () => ({
            exec: async (cmd: string) => {
              if (cmd.includes('phi-remote-nextflow-compat')) {
                return { stdout: 'version 22.10.6 build 5843\n', stderr: '', code: 0, signal: null }
              }
              if (cmd.includes('phi-doctor-ready')) {
                return { stdout: 'phi-doctor-ready', stderr: '', code: 0, signal: null }
              }
              if (cmd.includes('phi-capability-probe')) {
                return {
                  stdout: [
                    'host.platform=linux-x64',
                    'host.os=linux',
                    'host.arch=x64',
                    'tool.nextflow.available=1',
                    'tool.java.available=1',
                    'tool.sbatch.available=1',
                    'tool.singularity.available=1'
                  ].join('\n'),
                  stderr: '',
                  code: 0,
                  signal: null
                }
              }
              return { stdout: '', stderr: '', code: 0, signal: null }
            },
            execWithInput: async () => ({ stdout: '', stderr: '', code: 0, signal: null }),
            exists: async () => true,
            mkdirp: async () => undefined,
            readTextFile: async () => '',
            writeTextFile: async () => undefined,
            uploadFile: async () => undefined,
            close: async () => undefined
          })
        }
      },
      profile: 'singularity',
      profileExplicit: true,
      runtimeSessionId: 'rt-remote-old-nf'
    })

    assert.equal(promptedToolId, 'nextflow')
    assert.ok(
      'blocked' in result,
      'expected outdated remote Nextflow to trigger recovery and block on cancel'
    )
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
})
