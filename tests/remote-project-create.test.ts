import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  buildCreateWorkspaceCheckCommand,
  clearVerifiedRemoteHostShellCache,
  createCheckedRemoteProject
} from '../src/main/agent/remote-project-create'
import { saveRemoteHostProfile } from '../src/main/agent/remote-hosts'
import { parseHostCapabilityProbe } from '../src/main/agent/workspace-host/probe'
import { saveCapabilityProfile } from '../src/main/agent/workspace-host/capability-profile-store'
import type { Project } from '../src/main/agent/projects'
import type { RemoteSshSession } from '../src/main/agent/wrappers/remote-ssh-session'
import type { RemoteDoctorCheck, RemoteDoctorReport } from '../src/shared/remoteDoctorTypes'
import { completeProbeOutput } from './helpers/probeFixture'

const input = {
  name: 'Cluster project',
  hostProfileId: 'host-1',
  remoteRoot: '/cluster/project',
  permissionMode: 'ask' as const
}

const workspaceChecks: RemoteDoctorCheck[] = [
  'ssh',
  'sftp',
  'path',
  'path_read',
  'path_write',
  'shell'
].map((id) => ({ id, status: 'ok', message: `${id} ok` }))

function doctorReport(checks = workspaceChecks): RemoteDoctorReport {
  return {
    hostProfileId: input.hostProfileId,
    checkedAt: '2026-09-24T00:00:00.000Z',
    ok: checks.every((check) => check.status !== 'error'),
    checks
  }
}

test('remote project creation verifies the workspace and leaves software checks optional', async () => {
  const calls: string[] = []
  const project = { id: 'remote-1' } as Project
  const created = await createCheckedRemoteProject(input, {
    doctorImpl: async (hostProfileId, remoteRoot, options, dependencies) => {
      calls.push(
        `doctor:${hostProfileId}:${remoteRoot}:${options?.scope}:${dependencies?.userInitiated === true}`
      )
      return doctorReport([
        ...workspaceChecks,
        { id: 'nextflow', status: 'error', message: 'Nextflow not installed' }
      ])
    },
    createImpl: async (value) => {
      calls.push(`create:${value.hostProfileId}:${value.remoteRoot}`)
      return project
    }
  })
  assert.equal(created, project)
  assert.deepEqual(calls, [
    'doctor:host-1:/cluster/project:workspace:true',
    'create:host-1:/cluster/project'
  ])
})

test('connection or directory permission failures cannot register a project', async () => {
  for (const failedId of ['ssh', 'path', 'path_read', 'path_write', 'shell']) {
    let creates = 0
    const checks = workspaceChecks.map((check) =>
      check.id === failedId
        ? {
            ...check,
            status: 'error' as const,
            message: `${failedId} failed`,
            suggestion: 'Fix setting'
          }
        : check
    )
    await assert.rejects(
      () =>
        createCheckedRemoteProject(input, {
          doctorImpl: async () => doctorReport(checks),
          createImpl: async () => {
            creates += 1
            return {} as Project
          }
        }),
      new RegExp(`${failedId} failed`)
    )
    assert.equal(creates, 0, failedId)
  }
})

test('missing checks and malformed inputs fail before the registry is written', async () => {
  let creates = 0
  await assert.rejects(
    () =>
      createCheckedRemoteProject(input, {
        doctorImpl: async () =>
          doctorReport(workspaceChecks.filter((check) => check.id !== 'path_write')),
        createImpl: async () => {
          creates += 1
          return {} as Project
        }
      }),
    /检查未完成/
  )
  await assert.rejects(
    () =>
      createCheckedRemoteProject(
        { ...input, hostProfileId: '' },
        {
          doctorImpl: async () => {
            throw new Error('doctor must not run')
          },
          createImpl: async () => {
            creates += 1
            return {} as Project
          }
        }
      ),
    /设置无效/
  )
  assert.equal(creates, 0)
})

test('remote canonical-path duplicate errors remain visible to the creation flow', async () => {
  await assert.rejects(
    () =>
      createCheckedRemoteProject(input, {
        doctorImpl: async () => doctorReport(),
        createImpl: async () => {
          throw new Error('该服务器上的项目目录已存在')
        }
      }),
    /已存在/
  )
})

test('English failed check messages use ASCII sentence punctuation instead of fullwidth ideographic period', async () => {
  const checks = workspaceChecks.map((check) =>
    check.id === 'path'
      ? {
          ...check,
          status: 'error' as const,
          message: 'The candidate path is missing or is not a directory',
          suggestion: 'Check the absolute path on the server.'
        }
      : check
  )
  await assert.rejects(
    () =>
      createCheckedRemoteProject(input, {
        doctorImpl: async () => doctorReport(checks),
        createImpl: async () => ({}) as Project
      }),
    /The candidate path is missing or is not a directory\. Check the absolute path on the server\./
  )
})

test('default fast path verifies workspace in 1 SSH exec, passes verifiedCanonicalRoot without a 2nd connection, and skips login shell on subsequent projects', async () => {
  clearVerifiedRemoteHostShellCache()
  const agentDir = mkdtempSync(join(tmpdir(), 'phi-fast-create-'))
  try {
    const profile = saveRemoteHostProfile({ label: 'GPU Server', hostAlias: 'gpu-fast' }, agentDir)
    const cachedProfile = parseHostCapabilityProbe(
      completeProbeOutput('platform.os=Linux\nplatform.arch=x86_64\n')
    )
    saveCapabilityProfile(
      { hostAlias: profile.hostAlias, projectRoot: '/data/capsule_001' },
      cachedProfile,
      agentDir
    )

    const executedCommands: string[] = []
    let connectCalls = 0
    let warmupCalls = 0
    const receivedCanonicalRoots: Array<string | undefined> = []

    const fakeSession = (canonical: string): RemoteSshSession => ({
      exec: async (command) => {
        executedCommands.push(command)
        return {
          stdout: `__PHI_WSC_V1__\0OK\0${canonical}\0`,
          stderr: '',
          code: 0,
          signal: null
        }
      },
      close: async () => undefined
    })

    // 1st project on warm host: 1 SSH exec (includes bash -lc), 0 warmup calls
    await createCheckedRemoteProject(
      {
        name: 'capsule_034',
        hostProfileId: profile.id,
        remoteRoot: '/data/capsule_034',
        permissionMode: 'ask'
      },
      {
        agentDir,
        sftpAvailable: () => true,
        connectImpl: async () => {
          connectCalls += 1
          return fakeSession('/real/data/capsule_034')
        },
        createImpl: async (value, opts) => {
          receivedCanonicalRoots.push(opts?.verifiedCanonicalRoot)
          return { id: 'p-34', name: value.name } as Project
        },
        warmupDoctorImpl: async () => {
          warmupCalls += 1
          return doctorReport()
        }
      }
    )

    // 2nd project on the same host: 1 SSH exec (skips bash -lc!), 0 warmup calls
    await createCheckedRemoteProject(
      {
        name: 'capsule_035',
        hostProfileId: profile.id,
        remoteRoot: '/data/capsule_035',
        permissionMode: 'ask'
      },
      {
        agentDir,
        sftpAvailable: () => true,
        connectImpl: async () => {
          connectCalls += 1
          return fakeSession('/real/data/capsule_035')
        },
        createImpl: async (value, opts) => {
          receivedCanonicalRoots.push(opts?.verifiedCanonicalRoot)
          return { id: 'p-35', name: value.name } as Project
        },
        warmupDoctorImpl: async () => {
          warmupCalls += 1
          return doctorReport()
        }
      }
    )

    assert.equal(connectCalls, 2)
    assert.equal(executedCommands.length, 2)
    assert.match(executedCommands[0], /bash -lc/)
    assert.doesNotMatch(executedCommands[1], /bash -lc/)
    assert.deepEqual(receivedCanonicalRoots, ['/real/data/capsule_034', '/real/data/capsule_035'])
    assert.equal(warmupCalls, 0)
  } finally {
    clearVerifiedRemoteHostShellCache()
    rmSync(agentDir, { recursive: true, force: true })
  }
})

test('default fast path triggers non-blocking background warmup on cold host and reports granular directory errors', async () => {
  clearVerifiedRemoteHostShellCache()
  const agentDir = mkdtempSync(join(tmpdir(), 'phi-cold-create-'))
  try {
    const profile = saveRemoteHostProfile({ label: 'Cold GPU', hostAlias: 'gpu-cold' }, agentDir)

    // Granular error codes map to actionable messages without registering the project
    for (const [code, pattern] of [
      ['path', /missing or is not a directory/],
      ['path_read', /cannot be read or entered/],
      ['path_write', /not writable/],
      ['shell', /Bash login shell is unavailable/]
    ] as const) {
      let created = 0
      await assert.rejects(
        () =>
          createCheckedRemoteProject(
            {
              name: 'bad',
              hostProfileId: profile.id,
              remoteRoot: '/bad/dir',
              permissionMode: 'ask'
            },
            {
              agentDir,
              sftpAvailable: () => true,
              connectImpl: async () => ({
                exec: async () => ({
                  stdout: `__PHI_WSC_V1__\0ERR\0${code}\0`,
                  stderr: '',
                  code: 0,
                  signal: null
                }),
                close: async () => undefined
              }),
              createImpl: async () => {
                created += 1
                return {} as Project
              }
            }
          ),
        pattern
      )
      assert.equal(created, 0, code)
    }

    // Cold host triggers background warmup after returning project immediately
    let warmupStarted = false
    const created = await createCheckedRemoteProject(
      {
        name: 'first',
        hostProfileId: profile.id,
        remoteRoot: '/data/first',
        permissionMode: 'ask'
      },
      {
        agentDir,
        sftpAvailable: () => true,
        connectImpl: async () => ({
          exec: async () => ({
            stdout: '__PHI_WSC_V1__\0OK\0/data/first\0',
            stderr: '',
            code: 0,
            signal: null
          }),
          close: async () => undefined
        }),
        createImpl: async () => ({ id: 'p-cold' }) as Project,
        warmupDoctorImpl: async () => {
          warmupStarted = true
          return doctorReport()
        }
      }
    )
    assert.equal(created.id, 'p-cold')
    assert.equal(warmupStarted, true)
  } finally {
    clearVerifiedRemoteHostShellCache()
    rmSync(agentDir, { recursive: true, force: true })
  }
})

test('buildCreateWorkspaceCheckCommand executes cleanly in POSIX sh with spaces, quotes, and symlinks', () => {
  const base = mkdtempSync(join(tmpdir(), 'phi-wsc-sh-'))
  try {
    const target = join(base, "lab 'data' dir")
    mkdirSync(target, { recursive: true })
    const link = join(base, 'sym link')
    symlinkSync(target, link)

    const cmd = buildCreateWorkspaceCheckCommand(link, { checkLoginShell: false })
    const stdout = execFileSync('sh', ['-c', cmd], { encoding: 'utf8' })
    const expectedCanonical = realpathSync(target)
    assert.equal(stdout, `__PHI_WSC_V1__\0OK\0${expectedCanonical}\0`)

    const missingCmd = buildCreateWorkspaceCheckCommand(join(base, 'does-not-exist'), {
      checkLoginShell: false
    })
    const missingOut = execFileSync('sh', ['-c', missingCmd], { encoding: 'utf8' })
    assert.equal(missingOut, '__PHI_WSC_V1__\0ERR\0path\0')
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})
