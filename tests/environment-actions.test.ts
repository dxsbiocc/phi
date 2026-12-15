import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { writeRuntimePluginFixture } from './helpers/runtimePluginFixture'
import { createManagedEnvironmentActions } from '../src/main/agent/environment/actions'
import { readEnvironmentIndex, updateEnvironmentEntry } from '../src/main/agent/envs'
import type { EnvironmentBuilds } from '../src/main/agent/content/environment-builds'
import { installPlugin } from '../src/main/agent/plugins/loader'
import { copyMinimal } from './helpers/fakeEnvironment'

const ENV_ID = 'phi-python-0123456789ab'

function fakeBuilds(building = false): EnvironmentBuilds {
  return {
    start: async () => {
      throw new Error('not used')
    },
    list: () =>
      building
        ? [
            {
              envId: ENV_ID,
              ref: 'phi:python@1',
              state: 'building',
              phase: 'create',
              message: 'building',
              startedAt: '2026-10-01T00:00:00.000Z',
              estimate: { packages: 1, cachedPackages: 0 },
              progress: { packages: 1, packagesDone: 0 }
            }
          ]
        : [],
    cancel: () => undefined
  }
}

function actions(
  root: string,
  building = false
): ReturnType<typeof createManagedEnvironmentActions> {
  return createManagedEnvironmentActions({
    root,
    builds: fakeBuilds(building),
    catalog: async () => []
  })
}

function addIndexEntry(
  root: string,
  referrers: string[] = [],
  envId = ENV_ID,
  name = 'phi-python'
): string {
  const prefix = join(root, 'envs', envId)
  mkdirSync(prefix, { recursive: true })
  writeFileSync(join(prefix, 'payload.bin'), Buffer.alloc(37))
  updateEnvironmentEntry(root, envId, {
    name,
    kind: 'base',
    platform: 'darwin-arm64',
    prefix,
    status: 'ready',
    lockSha256: 'a'.repeat(64),
    referrers,
    updatedAt: '2026-10-01T00:00:00.000Z'
  })
  return prefix
}

function writePluginWithEnvironment(root: string): string {
  const pluginDir = join(root, 'other-plugin-source')
  const skillDir = join(pluginDir, 'skills', 'other-skill')
  mkdirSync(skillDir, { recursive: true })
  writeFileSync(
    join(pluginDir, 'phi-package.yaml'),
    `schemaVersion: 1
id: other-plugin
type: plugin
version: 1.0.0
title: Other plugin
summary: Plugin without a private environment.
toolPrefix: other
components:
  skills: [skills/other-skill]
environments:
  demo:
    spec: environments/demo/environment.yml
`
  )
  writeFileSync(
    join(skillDir, 'SKILL.md'),
    `---
name: other-skill
description: Other plugin fixture.
---
Use the fixture.
`
  )
  copyMinimal(join(pluginDir, 'environments', 'demo'), 'demo')
  return pluginDir
}

test('managed environment actions reject invalid IPC arguments with readable messages', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-environment-actions-'))
  try {
    await assert.rejects(actions(root).list('relative/project'), /项目目录必须是绝对路径/)
    await assert.rejects(actions(root).build('', undefined), /环境引用不能为空/)
    await assert.rejects(actions(root).build('./environment.yml', undefined), /技能私有路径环境/)
    await assert.rejects(actions(root).build('phi:python@1', undefined, 42), /插件标识无效/)
    await assert.rejects(actions(root).remove('../bad'), /envId 无效/)
    await assert.rejects(actions(root).rebuild('bad'), /envId 无效/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a missing WSL2 prerequisite is reported before queueing while native Windows Python can build', async () => {
  const started: string[] = []
  let probes = 0
  const env = createManagedEnvironmentActions({
    root: '/runtime-unused',
    platform: 'win32-x64',
    probeWsl: async () => {
      probes += 1
      return { status: 'missing' }
    },
    builds: {
      ...fakeBuilds(),
      start: async (descriptor) => {
        started.push(descriptor.platform)
        return undefined as never
      }
    },
    catalog: async () => []
  })

  await assert.rejects(env.build('phi:python-wsl@1'), /wsl --install/)
  assert.deepEqual(started, [])
  assert.equal(probes, 1)
  await env.build('phi:python@1')
  assert.deepEqual(started, ['win32-x64'])
  assert.equal(probes, 1)
})

test('plugin environment builds require the installed owning plugin and remember it for rebuild', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'phi-plugin-environment-actions-'))
  const root = join(temp, 'runtime')
  const agentDir = join(temp, 'agent')
  const starts: Array<{ owner?: string; requestedBy?: string }> = []
  const repairs: Array<{ owner?: string; name: string }> = []
  try {
    const installed = installPlugin(writeRuntimePluginFixture(temp), {
      agentDir,
      runtimeRoot: root
    })
    assert.equal(installed.ok, true, JSON.stringify(installed.errors))
    const other = installPlugin(writePluginWithEnvironment(temp), {
      agentDir,
      runtimeRoot: root
    })
    assert.equal(other.ok, true, JSON.stringify(other.errors))

    const builds: EnvironmentBuilds = {
      start: async (descriptor, options) => {
        starts.push({
          owner: descriptor.owner,
          requestedBy: options.requestedBy?.plugin
        })
        return undefined as never
      },
      list: () => [],
      cancel: () => undefined
    }
    const pluginActions = createManagedEnvironmentActions({
      root,
      agentDir,
      builds,
      catalog: async () => [],
      repair: async (options) => {
        repairs.push({ owner: options.owner, name: options.spec.name })
        return undefined as never
      }
    })

    await assert.rejects(pluginActions.build('plugin:demo'), /构建插件私有环境时必须提供插件标识/)
    await assert.rejects(
      pluginActions.build('plugin:demo', undefined, 'visualization'),
      /插件 visualization 未声明环境 demo/
    )
    await assert.rejects(
      pluginActions.build('plugin:demo', undefined, 'missing-plugin'),
      /找不到已安装插件：missing-plugin/
    )
    await assert.rejects(
      pluginActions.build('phi:python@1', undefined, 'visualization'),
      /插件标识只能用于插件私有环境/
    )

    const built = await pluginActions.build('plugin:demo', undefined, 'other-plugin')
    assert.match(built.envId, /^plugin-other-plugin-demo-[0-9a-f]{12}$/)
    assert.deepEqual(starts, [{ owner: 'other-plugin', requestedBy: 'other-plugin' }])

    await pluginActions.rebuild(built.envId)
    assert.deepEqual(repairs, [{ owner: 'other-plugin', name: 'demo' }])
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('remove refuses referenced and actively building environments', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-environment-remove-guard-'))
  try {
    addIndexEntry(root, ['skill:scanpy'])
    await assert.rejects(actions(root).remove(ENV_ID), /仍被引用/)
    await assert.rejects(actions(root, true).remove(ENV_ID), /正在构建/)
    const cleaned = await actions(root, true).clean()
    assert.deepEqual(cleaned.skipped, [{ envId: ENV_ID, reason: 'building' }])
    assert.ok(readEnvironmentIndex(root).environments[ENV_ID])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('remove deletes an unreferenced prefix through the runtime removal primitives', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-environment-remove-'))
  try {
    const prefix = addIndexEntry(root)
    const result = await actions(root).remove(ENV_ID)
    assert.equal(result.removed, true)
    assert.ok(result.bytesFreed >= 37)
    assert.equal(existsSync(prefix), false)
    assert.equal(readEnvironmentIndex(root).environments[ENV_ID], undefined)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('clean reports collected prefixes and the bytes they occupied', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-environment-clean-'))
  try {
    addIndexEntry(root)
    const orphanId = 'phi-orphan-abcdef012345'
    const orphan = join(root, 'envs', orphanId)
    mkdirSync(orphan, { recursive: true })
    writeFileSync(join(orphan, 'orphan.bin'), Buffer.alloc(19))

    const result = await actions(root).clean()
    assert.deepEqual(result.removed, [ENV_ID])
    assert.deepEqual(result.orphans, [orphanId])
    assert.ok(result.bytesFreed >= 56)
    assert.equal(existsSync(orphan), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('clean drops legacy versioned plugin references from orphaned environments', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-environment-clean-legacy-plugin-'))
  const envId = 'plugin-visualization-viz-abcdef012345'
  try {
    const prefix = addIndexEntry(root, ['plugin:visualization@1.0.2'], envId, 'viz')
    const environmentActions = createManagedEnvironmentActions({
      root,
      builds: fakeBuilds(),
      catalog: async () => [
        {
          ref: `orphaned:${envId}`,
          envId,
          state: 'ready',
          source: 'orphaned',
          referrers: ['plugin:visualization@1.0.2'],
          consumers: []
        }
      ]
    })

    const result = await environmentActions.clean()

    assert.deepEqual(result.removed, [envId])
    assert.equal(existsSync(prefix), false)
    assert.equal(readEnvironmentIndex(root).environments[envId], undefined)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('clean skips the actively building environment and still removes unrelated entries', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-environment-clean-building-'))
  const removableId = 'phi-r-abcdef012345'
  try {
    const buildingPrefix = addIndexEntry(root)
    const removablePrefix = addIndexEntry(root, [], removableId, 'phi-r')

    const result = await actions(root, true).clean()
    assert.deepEqual(result.removed, [removableId])
    assert.deepEqual(result.skipped, [{ envId: ENV_ID, reason: 'building' }])
    assert.equal(existsSync(buildingPrefix), true)
    assert.equal(existsSync(removablePrefix), false)
    assert.deepEqual(readEnvironmentIndex(root).environments[ENV_ID]?.referrers, [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('force remove deletes a referenced environment while keeping active-build guard', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-environment-force-remove-'))
  try {
    const prefix = addIndexEntry(root, ['skill:omics-qc'])

    await assert.rejects(actions(root).remove(ENV_ID), /仍被引用/)
    const result = await actions(root).remove(ENV_ID, { force: true })

    assert.equal(result.removed, true)
    assert.ok(result.bytesFreed >= 5)
    assert.equal(existsSync(prefix), false)
    assert.equal(readEnvironmentIndex(root).environments[ENV_ID], undefined)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('check verifies an installed environment against its descriptor lock and trimCache trims packages', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-environment-check-trim-'))
  try {
    const environmentsDir = join(root, 'official')
    copyMinimal(join(environmentsDir, 'phi-python'), 'phi-python')
    addIndexEntry(root)
    const packagesCache = join(root, 'cache', 'packages')
    mkdirSync(packagesCache, { recursive: true })
    writeFileSync(join(packagesCache, 'pkg.conda'), Buffer.alloc(64))

    let checkedLock = ''
    let trimmedRoot = ''
    const manager = createManagedEnvironmentActions({
      root,
      environmentsDir,
      builds: fakeBuilds(),
      catalog: async () => [
        {
          ref: 'phi:python@1',
          envId: ENV_ID,
          state: 'ready',
          source: 'official',
          referrers: [],
          consumers: []
        }
      ],
      platform: 'darwin-arm64',
      check: async (_checkRoot, envId, lockText) => {
        checkedLock = lockText
        return { envId, ok: true, problems: [] }
      },
      trimCache: async (targetRoot) => {
        trimmedRoot = targetRoot
        rmSync(join(targetRoot, 'cache', 'packages', 'pkg.conda'))
      }
    })

    const checkResult = await manager.check(ENV_ID)
    assert.deepEqual(checkResult, { envId: ENV_ID, ok: true, problems: [] })
    assert.match(checkedLock, /@EXPLICIT/)

    const trimResult = await manager.trimCache()
    assert.equal(trimmedRoot, root)
    assert.ok(trimResult.bytesFreed >= 64)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('clean and remove handle absent orphaned environments and unversioned stale plugin referrers', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-environment-clean-absent-orphaned-'))
  const cleanId = 'plugin-bulk-rna-seq-bulk-rna-seq-3b3c6e39c1a2'
  const removeId = 'plugin-single-cell-single-cell-598a3f9d9fa6'
  try {
    updateEnvironmentEntry(root, cleanId, {
      name: 'bulk-rna-seq',
      kind: 'base',
      platform: 'darwin-arm64',
      prefix: join(root, 'envs', cleanId),
      status: 'absent',
      referrers: ['plugin:bulk-rna-seq'],
      lockSha256: 'a'.repeat(64)
    })
    updateEnvironmentEntry(root, removeId, {
      name: 'single-cell',
      kind: 'base',
      platform: 'darwin-arm64',
      prefix: join(root, 'envs', removeId),
      status: 'absent',
      referrers: [],
      lockSha256: 'b'.repeat(64)
    })

    const manager = createManagedEnvironmentActions({
      root,
      builds: fakeBuilds(),
      catalog: async () => [
        {
          ref: `orphaned:${cleanId}`,
          envId: cleanId,
          state: 'absent',
          source: 'orphaned',
          referrers: ['plugin:bulk-rna-seq'],
          consumers: []
        },
        {
          ref: `orphaned:${removeId}`,
          envId: removeId,
          state: 'absent',
          source: 'orphaned',
          referrers: [],
          consumers: []
        }
      ]
    })

    // Manual remove works on absent orphaned entries.
    const removed = await manager.remove(removeId)
    assert.equal(removed.removed, true)
    assert.equal(readEnvironmentIndex(root).environments[removeId], undefined)

    // Clean strips unversioned plugin:<id> stale referrer and removes the absent orphaned entry.
    const cleaned = await manager.clean()
    assert.deepEqual(cleaned.removed, [cleanId])
    assert.equal(readEnvironmentIndex(root).environments[cleanId], undefined)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('rebuild removes the existing prefix and runs through environmentBuilds so it appears in background jobs', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'phi-environment-rebuild-tracked-'))
  const root = join(temp, 'runtime')
  const agentDir = join(temp, 'agent')
  const starts: Array<{ ref: string; owner?: string; requestedBy?: string }> = []
  try {
    const installed = installPlugin(writePluginWithEnvironment(temp), {
      agentDir,
      runtimeRoot: root
    })
    assert.equal(installed.ok, true, JSON.stringify(installed.errors))

    const builds: EnvironmentBuilds = {
      start: async (descriptor, options) => {
        starts.push({
          ref: options.ref,
          owner: descriptor.owner,
          requestedBy: options.requestedBy?.plugin
        })
        return undefined as never
      },
      list: () => [],
      cancel: () => undefined
    }
    const manager = createManagedEnvironmentActions({
      root,
      agentDir,
      builds,
      catalog: async () => []
    })

    const built = await manager.build('plugin:demo', undefined, 'other-plugin')
    const prefix = addIndexEntry(root, [], built.envId, 'demo')
    assert.equal(existsSync(prefix), true)
    starts.length = 0

    await manager.rebuild(built.envId)

    assert.equal(existsSync(prefix), false)
    assert.deepEqual(starts, [
      { ref: 'plugin:demo', owner: 'other-plugin', requestedBy: 'other-plugin' }
    ])
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})
