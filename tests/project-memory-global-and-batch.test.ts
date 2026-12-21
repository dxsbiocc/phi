import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { readAppSettings, updateAppSettings } from '../src/main/agent/app-settings'
import { createProject, getProject, updateProjectsMemoryBatch } from '../src/main/agent/projects'
import { buildSessionCreationOptions } from '../src/main/agent/session/session-creation-options'
import { resolveEffectiveProjectMemorySettings } from '../src/shared/projectMemoryTypes'
import {
  filterMemoryProjects,
  paginateMemoryProjects,
  summarizeProjectMemoryCounts
} from '../src/renderer/src/features/memory/lib/projectMemoryFilter'
import type { Project } from '../src/renderer/src/lib/projectTypes'

function withTempAgentEnv(run: (agentDir: string) => void): void {
  const prev = process.env.PI_CODING_AGENT_DIR
  const agentDir = mkdtempSync(join(tmpdir(), 'phi-memory-batch-'))
  process.env.PI_CODING_AGENT_DIR = agentDir
  try {
    run(agentDir)
  } finally {
    if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = prev
    rmSync(agentDir, { recursive: true, force: true })
  }
}

test('global memory policy persists and controls effective session memory without mutating projects', () => {
  withTempAgentEnv((agentDir) => {
    const dirA = join(agentDir, 'proj-a')
    mkdirSync(dirA, { recursive: true })
    const projA = createProject({
      name: 'proj-a',
      workingDirectory: dirA,
      permissionMode: 'ask'
    })
    assert.deepEqual(projA.memory, { enabled: true, learn: false })

    // Pause memory globally without touching project A's saved preference
    updateAppSettings({ projectMemoryEnabled: false }, agentDir)
    assert.equal(readAppSettings(agentDir).projectMemoryEnabled, false)
    assert.deepEqual(getProject(projA.id)?.memory, { enabled: true, learn: false })

    const effectiveWhilePaused = resolveEffectiveProjectMemorySettings(
      projA.memory,
      readAppSettings(agentDir).projectMemoryEnabled
    )
    assert.deepEqual(effectiveWhilePaused, { enabled: false, learn: false })

    const pausedSessionOpts = buildSessionCreationOptions({
      modelRuntime: {} as never,
      model: undefined,
      thinkingLevel: 'high',
      autoCompaction: undefined,
      cwd: dirA,
      sessionManager: {} as never,
      resourceLoader: undefined,
      phiAgents: [],
      remoteProjectMcpServers: undefined,
      projectBound: true,
      workMode: 'direct',
      memory: effectiveWhilePaused,
      remoteProject: null,
      phiSessionId: 'sess-paused',
      remoteContextFiles: [],
      personaMarkdown: ''
    })
    assert.equal(pausedSessionOpts.memory, undefined)

    // Resume globally -> project A's stored enabled=true is active again
    updateAppSettings({ projectMemoryEnabled: true }, agentDir)
    const effectiveAfterResume = resolveEffectiveProjectMemorySettings(
      getProject(projA.id)?.memory,
      readAppSettings(agentDir).projectMemoryEnabled
    )
    assert.deepEqual(effectiveAfterResume, { enabled: true, learn: false })

    const resumedSessionOpts = buildSessionCreationOptions({
      modelRuntime: {} as never,
      model: undefined,
      thinkingLevel: 'high',
      autoCompaction: undefined,
      cwd: dirA,
      sessionManager: {} as never,
      resourceLoader: undefined,
      phiAgents: [],
      remoteProjectMcpServers: undefined,
      projectBound: true,
      workMode: 'direct',
      memory: effectiveAfterResume,
      remoteProject: null,
      phiSessionId: 'sess-resumed',
      remoteContextFiles: [],
      personaMarkdown: ''
    })
    assert.deepEqual(resumedSessionOpts.memory, { enabled: true, learn: false })
  })
})

test('defaultProjectMemoryEnabled controls initial memory switch for newly created projects', () => {
  withTempAgentEnv((agentDir) => {
    updateAppSettings({ defaultProjectMemoryEnabled: false }, agentDir)
    const dirB = join(agentDir, 'proj-b')
    mkdirSync(dirB, { recursive: true })
    const projB = createProject({
      name: 'proj-b',
      workingDirectory: dirB,
      permissionMode: 'ask'
    })
    assert.deepEqual(projB.memory, { enabled: false, learn: false })

    // Explicit override still wins
    const dirC = join(agentDir, 'proj-c')
    mkdirSync(dirC, { recursive: true })
    const projC = createProject({
      name: 'proj-c',
      workingDirectory: dirC,
      permissionMode: 'ask',
      memoryEnabled: true
    })
    assert.deepEqual(projC.memory, { enabled: true, learn: false })
  })
})

test('updateProjectsMemoryBatch atomically updates only targeted projects and normalizes learn', () => {
  withTempAgentEnv((agentDir) => {
    const dirs = ['p1', 'p2', 'p3'].map((name) => {
      const dir = join(agentDir, name)
      mkdirSync(dir, { recursive: true })
      return createProject({ name, workingDirectory: dir, permissionMode: 'ask' })
    })

    // Enable learn on p1 first
    const withLearn = updateProjectsMemoryBatch([dirs[0].id], { enabled: true, learn: true })
    assert.deepEqual(withLearn[0].memory, { enabled: true, learn: true })

    // Batch disable p1 and p2; p3 must stay enabled
    const updated = updateProjectsMemoryBatch([dirs[0].id, dirs[1].id], { enabled: false })
    assert.equal(updated.length, 2)
    assert.deepEqual(getProject(dirs[0].id)?.memory, { enabled: false, learn: false })
    assert.deepEqual(getProject(dirs[1].id)?.memory, { enabled: false, learn: false })
    assert.deepEqual(getProject(dirs[2].id)?.memory, { enabled: true, learn: false })
  })
})

test('filterMemoryProjects and summarizeProjectMemoryCounts filter by status, host kind, and query', () => {
  const sample: Project[] = [
    {
      id: '1',
      name: 'a-7-9',
      workingDirectory: '/data/a-7-9',
      location: {
        kind: 'ssh',
        hostProfileId: 'ssh:gpu',
        remoteRoot: '/data/a-7-9',
        canonicalRoot: '/data/a-7-9'
      },
      permissionMode: 'auto',
      createdAt: '2026-12-18T00:00:00Z',
      memory: { enabled: true, learn: false }
    },
    {
      id: '2',
      name: 'b-11-4',
      workingDirectory: '/data/b-11-4',
      location: {
        kind: 'ssh',
        hostProfileId: 'ssh:gpu',
        remoteRoot: '/data/b-11-4',
        canonicalRoot: '/data/b-11-4'
      },
      permissionMode: 'auto',
      createdAt: '2026-12-18T00:00:00Z',
      memory: { enabled: false, learn: false }
    },
    {
      id: '3',
      name: 'local-analysis',
      workingDirectory: '/Users/me/local-analysis',
      location: {
        kind: 'local',
        path: '/Users/me/local-analysis',
        realPath: '/Users/me/local-analysis'
      },
      permissionMode: 'ask',
      createdAt: '2026-12-18T00:00:00Z',
      memory: { enabled: true, learn: true }
    }
  ]

  assert.deepEqual(summarizeProjectMemoryCounts(sample), {
    total: 3,
    enabled: 2,
    disabled: 1,
    local: 1,
    remote: 2
  })
  assert.deepEqual(
    filterMemoryProjects(sample, 'enabled', '').map((p) => p.id),
    ['1', '3']
  )
  assert.deepEqual(
    filterMemoryProjects(sample, 'disabled', '').map((p) => p.id),
    ['2']
  )
  assert.deepEqual(
    filterMemoryProjects(sample, 'remote', 'b-').map((p) => p.id),
    ['2']
  )
  assert.deepEqual(
    filterMemoryProjects(sample, 'local', 'users/me').map((p) => p.id),
    ['3']
  )

  const page1 = paginateMemoryProjects(sample, 1, 2)
  assert.deepEqual(
    page1.items.map((p) => p.id),
    ['1', '2']
  )
  assert.equal(page1.page, 1)
  assert.equal(page1.pageCount, 2)
  assert.equal(page1.startIndex, 1)
  assert.equal(page1.endIndex, 2)

  const clamped = paginateMemoryProjects(sample, 99, 2)
  assert.equal(clamped.page, 2)
  assert.deepEqual(
    clamped.items.map((p) => p.id),
    ['3']
  )
  assert.equal(clamped.startIndex, 3)
  assert.equal(clamped.endIndex, 3)
})
