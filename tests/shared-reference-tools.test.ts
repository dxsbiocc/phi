import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import type { PhiToolContext } from '../src/main/agent/engine/types'
import {
  buildResourceSearchTool,
  buildResourceStoreConfigureTool,
  buildResourceTools,
  commitLocalSharedAsset,
  commitRemoteSharedAsset,
  configureHostResourceStore,
  makeTreeWritable,
  readHostResourceStoreConfig,
  readRemoteRegistryCache,
  REMOTE_ASSET_VERIFICATION_NOTE,
  remoteRegistryCachePath,
  RESOURCE_HOST_METHODS,
  RESOURCE_SEARCH_TOOL_NAME,
  RESOURCE_STORE_CONFIGURE_TOOL_NAME,
  saveHostResourceStoreConfig,
  searchSharedResources,
  type SearchSharedResourcesResult
} from '../src/main/agent/resources/index'
import { wrapperJobHostHandlers } from '../src/main/agent/wrappers/composition/job-host-handlers'
import { WrapperJobManager } from '../src/main/agent/wrappers/composition/job-manager'
import type { ResolvedRemoteTarget } from '../src/main/agent/wrappers/remote-connection-resolver'
import { KERNEL_HOST_CAPABILITY_REGISTRY } from '../src/shared/kernel-protocol'
import { LOCAL_RESOURCE_HOST_ID, type SharedAssetRecord } from '../src/shared/sharedReferenceTypes'
import { createLocalShellSession } from './helpers/localShellSession'

const toolContext: PhiToolContext = { cwd: '/tmp/phi-project', recentUserImages: () => [] }

function makeRecord(
  overrides: Partial<SharedAssetRecord> & { kind: string; fingerprint: string }
): SharedAssetRecord {
  return {
    schemaVersion: 1,
    assetId: `${overrides.kind}/${overrides.fingerprint}`,
    wrapperId: 'nf-core/modules/star-genomegenerate',
    outputId: 'index',
    outputType: 'directory',
    payloadRelativePath: '.',
    toolVersionFingerprint: 'container:quay.io/biocontainers/star:2.7.11a',
    platform: { os: 'linux', arch: 'x86_64' },
    keyParams: { sjdb_overhang: 99 },
    createdAt: '2026-12-07T00:00:00.000Z',
    ...overrides
  }
}

test('resource_search locally: filters by kind & query, returns exact payloadPath, lists shallow readOnlyRoots, and honors disabled mode', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-res-tools-local-'))
  const agentDir = join(root, 'agent')
  const storeRoot = join(agentDir, 'resources')
  const roRoot = join(root, 'igenomes')
  const starSrc = join(root, 'star-src')
  const fastaSrc = join(root, 'genome.fa')

  mkdirSync(agentDir, { recursive: true })
  mkdirSync(join(roRoot, 'Homo_sapiens', 'UCSC', 'hg38'), { recursive: true })
  mkdirSync(join(roRoot, 'Mus_musculus'), { recursive: true })
  writeFileSync(join(roRoot, '.hidden_dir'), 'ignore')
  writeFileSync(join(roRoot, 'README.txt'), 'shallow entry')
  mkdirSync(starSrc, { recursive: true })
  writeFileSync(join(starSrc, 'SAindex'), 'STAR_INDEX')
  writeFileSync(fastaSrc, '>chr1\nACGT\n')

  try {
    saveHostResourceStoreConfig(
      LOCAL_RESOURCE_HOST_ID,
      {
        writableRoot: storeRoot,
        sharingMode: 'user',
        readOnlyRoots: [roRoot]
      },
      agentDir
    )

    const starCommit = commitLocalSharedAsset({
      writableRoot: storeRoot,
      sharingMode: 'user',
      sourcePath: starSrc,
      record: makeRecord({
        kind: 'star_index',
        fingerprint: 'aaaaaaaaaaaaaaaaaaaaaaaa',
        labels: { species: 'Homo sapiens', assembly: 'GRCh38', release: '112' },
        keyParams: { sjdb_overhang: 99 }
      })
    })
    const refCommit = commitLocalSharedAsset({
      writableRoot: storeRoot,
      sharingMode: 'user',
      sourcePath: fastaSrc,
      record: makeRecord({
        kind: 'reference_genome',
        fingerprint: 'bbbbbbbbbbbbbbbbbbbbbbbb',
        wrapperId: 'nf-core/modules/reference-fetch',
        outputId: 'fasta',
        outputType: 'file',
        payloadRelativePath: 'genome.fa',
        labels: { species: 'Mus musculus', assembly: 'GRCm39' },
        keyParams: { release: 'M33' }
      })
    })

    // 1) Unfiltered local search returns both assets + shallow (non-recursive, dotfile-free) readOnlyRoots
    const all = await searchSharedResources({ target: { remote: false }, agentDir })
    assert.equal(all.hostProfileId, LOCAL_RESOURCE_HOST_ID)
    assert.equal(all.remote, false)
    assert.equal(all.configured, true)
    assert.equal(all.sharingMode, 'user')
    assert.equal(all.writableRoot, storeRoot)
    assert.equal(all.assets.length, 2)
    assert.deepEqual(all.readOnlyRoots, [
      { root: roRoot, entries: ['Homo_sapiens', 'Mus_musculus', 'README.txt'] }
    ])

    // 2) Filter by kind & multi-word query
    const starOnly = await searchSharedResources({
      kind: 'STAR_INDEX',
      query: 'GRCh38 99',
      target: { remote: false },
      agentDir
    })
    assert.equal(starOnly.assets.length, 1)
    assert.equal(starOnly.assets[0].assetId, 'star_index/aaaaaaaaaaaaaaaaaaaaaaaa')
    assert.equal(realpathSync(starOnly.assets[0].payloadPath), realpathSync(starCommit.payloadPath))

    const mouseFasta = await searchSharedResources({
      kind: 'reference_genome',
      query: 'GRCm39 genome.fa',
      target: { remote: false },
      agentDir
    })
    assert.equal(mouseFasta.assets.length, 1)
    assert.equal(
      realpathSync(mouseFasta.assets[0].payloadPath),
      realpathSync(refCommit.payloadPath)
    )

    // 3) sharingMode === 'disabled' omits writableRoot and returns empty assets while keeping readOnlyRoots
    saveHostResourceStoreConfig(
      LOCAL_RESOURCE_HOST_ID,
      { sharingMode: 'disabled', readOnlyRoots: [roRoot] },
      agentDir
    )
    const disabled = await searchSharedResources({ target: { remote: false }, agentDir })
    assert.equal(disabled.sharingMode, 'disabled')
    assert.equal('writableRoot' in disabled, false)
    assert.deepEqual(disabled.assets, [])
    assert.deepEqual(disabled.readOnlyRoots, [
      { root: roRoot, entries: ['Homo_sapiens', 'Mus_musculus', 'README.txt'] }
    ])
  } finally {
    makeTreeWritable(storeRoot)
    rmSync(root, { recursive: true, force: true })
  }
})

test('resource_search remotely: unconfigured probe, registry cache hit/refresh/invalidation, and configure workflow', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-res-tools-remote-'))
  const agentDir = join(root, 'agent')
  const remoteWorkspace = join(root, 'remote-workspace')
  const storeA = join(root, 'remote-store-a')
  const storeB = join(root, 'remote-store-b')
  const roRoot = join(root, 'remote-igenomes')
  const srcA1 = join(remoteWorkspace, 'star-a1')
  const srcA2 = join(remoteWorkspace, 'star-a2')
  const srcB1 = join(remoteWorkspace, 'salmon-b1')

  mkdirSync(agentDir, { recursive: true })
  mkdirSync(remoteWorkspace, { recursive: true })
  mkdirSync(storeA, { recursive: true })
  mkdirSync(storeB, { recursive: true })
  mkdirSync(join(roRoot, 'GRCh38', 'deep_nested_dir'), { recursive: true })
  mkdirSync(srcA1, { recursive: true })
  mkdirSync(srcA2, { recursive: true })
  mkdirSync(srcB1, { recursive: true })
  writeFileSync(join(srcA1, 'SAindex'), 'A1')
  writeFileSync(join(srcA2, 'SAindex'), 'A2')
  writeFileSync(join(srcB1, 'pos.bin'), 'B1')

  const hostProfileId = 'hpc-cluster-tools'
  let sshConnectCount = 0
  let sshExecCount = 0
  const makeCountingSession = (): ReturnType<typeof createLocalShellSession> => {
    const base = createLocalShellSession(remoteWorkspace)
    return {
      ...base,
      exec: async (cmd: string) => {
        sshExecCount += 1
        return base.exec(cmd)
      }
    }
  }
  const remoteTarget = {
    connection: { host: 'login.hpc.test' },
    workspaceRoot: remoteWorkspace,
    agentDir,
    connectImpl: async () => {
      sshConnectCount += 1
      return makeCountingSession()
    }
  }
  const target = { remote: true as const, hostProfileId, remoteTarget }

  try {
    // 1) Unconfigured remote host returns configured: false + O(1) probe + recommendation
    const unconfigured = await searchSharedResources({ target, agentDir })
    assert.equal(unconfigured.configured, false)
    assert.equal(unconfigured.remote, true)
    assert.equal(unconfigured.hostProfileId, hostProfileId)
    assert.deepEqual(unconfigured.assets, [])
    assert.ok(unconfigured.probe)
    assert.ok(unconfigured.probe.candidates.length > 0)
    assert.match(unconfigured.recommendation ?? '', /Probed storage candidates:/)

    // 2) Configure storeA via configureHostResourceStore
    const configured = configureHostResourceStore({
      sharingMode: 'group',
      writableRoot: storeA,
      readOnlyRoots: [roRoot],
      target,
      agentDir
    })
    assert.equal(configured.ok, true)
    assert.equal(configured.hostProfileId, hostProfileId)
    assert.equal(configured.config.sharingMode, 'group')
    assert.equal(configured.config.writableRoot, storeA)
    assert.ok(configured.config.confirmedAt)
    assert.deepEqual(readHostResourceStoreConfig(hostProfileId, agentDir), configured.config)

    // Seed one remote asset into storeA
    const seedSession = createLocalShellSession(remoteWorkspace)
    await commitRemoteSharedAsset(seedSession, {
      writableRoot: storeA,
      sharingMode: 'group',
      sourceRemotePath: srcA1,
      linkSourceToAsset: false,
      record: makeRecord({
        kind: 'star_index',
        fingerprint: '111111111111111111111111',
        labels: { assembly: 'GRCh38' }
      })
    })

    // 3) First remote search: cache miss -> SSH exec + writes cache + lists shallow readOnlyRoots
    sshConnectCount = 0
    sshExecCount = 0
    const first = await searchSharedResources({ target, agentDir })
    assert.equal(first.configured, true)
    assert.equal(first.fromCache, false)
    assert.equal(first.note, REMOTE_ASSET_VERIFICATION_NOTE)
    assert.equal(first.assets.length, 1)
    assert.equal(first.assets[0].assetId, 'star_index/111111111111111111111111')
    assert.equal(
      first.assets[0].payloadPath,
      `${storeA}/assets/star_index/111111111111111111111111/payload`
    )
    assert.deepEqual(first.readOnlyRoots, [{ root: roRoot, entries: ['GRCh38'] }])
    assert.equal(sshConnectCount, 1)
    assert.ok(sshExecCount >= 1)
    assert.equal(existsSync(remoteRegistryCachePath(hostProfileId, agentDir)), true)

    // 4) Second remote search: cache hit -> ZERO SSH connections or execs!
    sshConnectCount = 0
    sshExecCount = 0
    const second = await searchSharedResources({ target, agentDir })
    assert.equal(second.fromCache, true)
    assert.equal(second.note, REMOTE_ASSET_VERIFICATION_NOTE)
    assert.equal(second.assets.length, 1)
    assert.equal(sshConnectCount, 0)
    assert.equal(sshExecCount, 0)

    // 5) Commit a 2nd asset; refresh: true bypasses cache and discovers it
    await commitRemoteSharedAsset(seedSession, {
      writableRoot: storeA,
      sharingMode: 'group',
      sourceRemotePath: srcA2,
      linkSourceToAsset: false,
      record: makeRecord({
        kind: 'star_index',
        fingerprint: '222222222222222222222222',
        labels: { assembly: 'GRCm39' }
      })
    })
    sshConnectCount = 0
    const refreshed = await searchSharedResources({ refresh: true, target, agentDir })
    assert.equal(refreshed.fromCache, false)
    assert.equal(refreshed.assets.length, 2)
    assert.equal(sshConnectCount, 1)

    // 6) Changing writableRoot automatically invalidates the cache (both on readRemoteRegistryCache and configure)
    assert.equal(readRemoteRegistryCache(hostProfileId, storeB, agentDir), undefined)
    await commitRemoteSharedAsset(seedSession, {
      writableRoot: storeB,
      sharingMode: 'user',
      sourceRemotePath: srcB1,
      linkSourceToAsset: false,
      record: makeRecord({
        kind: 'salmon_index',
        fingerprint: '333333333333333333333333',
        wrapperId: 'nf-core/modules/salmon-index',
        labels: { species: 'human' }
      })
    })
    configureHostResourceStore({
      sharingMode: 'user',
      writableRoot: storeB,
      readOnlyRoots: [],
      target,
      agentDir
    })
    assert.equal(existsSync(remoteRegistryCachePath(hostProfileId, agentDir)), false)
    sshConnectCount = 0
    const afterSwitch = await searchSharedResources({ target, agentDir })
    assert.equal(afterSwitch.fromCache, false)
    assert.equal(afterSwitch.writableRoot, storeB)
    assert.equal(afterSwitch.assets.length, 1)
    assert.equal(afterSwitch.assets[0].kind, 'salmon_index')
    assert.equal(sshConnectCount, 1)

    // 7) Reject mismatched hostProfileId, invalid sharingMode, and missing writableRoot when enabled
    assert.throws(
      () =>
        configureHostResourceStore({
          hostProfileId: 'other-cluster',
          sharingMode: 'user',
          writableRoot: storeB,
          target,
          agentDir
        }),
      /Cannot configure shared resource store/
    )
    assert.throws(
      () =>
        configureHostResourceStore({
          sharingMode: 'user',
          target,
          agentDir
        }),
      /writableRoot is required/
    )
  } finally {
    makeTreeWritable(storeA)
    makeTreeWritable(storeB)
    rmSync(root, { recursive: true, force: true })
  }
})

test('wrapperJobHostHandlers exposes resources.search & resources.configure and integrates with resource tools and protocol schemas', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-res-tools-host-'))
  const agentDir = join(root, 'agent')
  const storeRoot = join(root, 'custom-store')
  const starSrc = join(root, 'star-dir')
  mkdirSync(agentDir, { recursive: true })
  mkdirSync(storeRoot, { recursive: true })
  mkdirSync(starSrc, { recursive: true })
  writeFileSync(join(starSrc, 'SAindex'), 'HOST_TEST')

  try {
    const manager = new WrapperJobManager({ agentDir: () => agentDir })
    const handlers = wrapperJobHostHandlers(manager)
    assert.equal(typeof handlers[RESOURCE_HOST_METHODS.search], 'function')
    assert.equal(typeof handlers[RESOURCE_HOST_METHODS.configure], 'function')

    const tools = buildResourceTools(
      (method, params, context) => {
        const handler = handlers[method]
        assert.ok(handler, `missing host handler for ${method}`)
        return handler(params, context)
      },
      { runtimeSessionId: 'sess-res-1' }
    )
    const [searchTool, configureTool] = tools
    assert.equal(searchTool.name, RESOURCE_SEARCH_TOOL_NAME)
    assert.equal(searchTool.approval, 'read')
    assert.equal(searchTool.site, 'host')
    assert.equal(searchTool.loadMode, 'discoverable')
    assert.equal(configureTool.name, RESOURCE_STORE_CONFIGURE_TOOL_NAME)
    assert.equal(configureTool.approval, 'write')
    assert.equal(configureTool.site, 'host')
    assert.equal(configureTool.loadMode, 'discoverable')

    // Validation errors on tool inputs return isError: true
    const badMode = await configureTool.execute(
      'tc-bad-mode',
      { sharingMode: 'public', writableRoot: storeRoot },
      undefined,
      toolContext
    )
    assert.equal(badMode.isError, true)
    const missingRoot = await configureTool.execute(
      'tc-missing-root',
      { sharingMode: 'user' },
      undefined,
      toolContext
    )
    assert.equal(missingRoot.isError, true)

    // Configure local store via tool -> handler -> host-config-store
    const cfgRes = await configureTool.execute(
      'tc-cfg',
      { sharingMode: 'user', writableRoot: storeRoot, readOnlyRoots: [] },
      undefined,
      toolContext
    )
    assert.equal(cfgRes.isError, undefined)
    assert.equal(
      KERNEL_HOST_CAPABILITY_REGISTRY['resources.configure'].result.safeParse(cfgRes.details)
        .success,
      true
    )

    commitLocalSharedAsset({
      writableRoot: storeRoot,
      sharingMode: 'user',
      sourcePath: starSrc,
      record: makeRecord({
        kind: 'star_index',
        fingerprint: 'cccccccccccccccccccccccc',
        labels: { species: 'human', assembly: 'GRCh38' }
      })
    })

    // Search via tool -> handler -> searchSharedResources
    const searchRes = await searchTool.execute(
      'tc-search',
      { kind: 'star_index', query: 'GRCh38' },
      undefined,
      toolContext
    )
    assert.equal(searchRes.isError, undefined)
    assert.equal(
      KERNEL_HOST_CAPABILITY_REGISTRY['resources.search'].result.safeParse(searchRes.details)
        .success,
      true
    )
    const details = searchRes.details as SearchSharedResourcesResult
    assert.equal(details.assets.length, 1)
    assert.equal(details.assets[0].assetId, 'star_index/cccccccccccccccccccccccc')

    // Verify SSH host scope cannot fall back to desktop local store
    const sshHandlers = wrapperJobHostHandlers(manager, {
      scopeFor: () => ({
        executionHost: 'ssh',
        originSessionId: 'ssh-sess',
        ownsRun: () => false
      })
    })
    await assert.rejects(
      () => sshHandlers[RESOURCE_HOST_METHODS.search]({}, { originSessionId: 'ssh-sess' }),
      /SSH project cannot access the desktop shared reference store/
    )

    // Verify standalone builders match buildResourceTools
    assert.equal(
      buildResourceSearchTool(async () => ({}), { runtimeSessionId: 's' }).name,
      RESOURCE_SEARCH_TOOL_NAME
    )
    assert.equal(
      buildResourceStoreConfigureTool(async () => ({}), { runtimeSessionId: 's' }).name,
      RESOURCE_STORE_CONFIGURE_TOOL_NAME
    )
  } finally {
    makeTreeWritable(storeRoot)
    rmSync(root, { recursive: true, force: true })
  }
})

test('wrapperJobHostHandlers routes remote manager context through configure -> search cleanly', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-res-tools-remote-host-'))
  const agentDir = join(root, 'agent')
  const remoteWorkspace = join(root, 'remote-ws')
  const remoteStore = join(root, 'remote-store')
  mkdirSync(agentDir, { recursive: true })
  mkdirSync(remoteWorkspace, { recursive: true })
  mkdirSync(remoteStore, { recursive: true })

  const session = createLocalShellSession(remoteWorkspace)
  const resolved: ResolvedRemoteTarget = {
    target: {
      connection: { host: 'cluster.test' },
      workspaceRoot: remoteWorkspace,
      agentDir,
      connectImpl: async () => session
    },
    connectionId: 'conn-1',
    projectId: 'proj-1',
    hostProfileId: 'cluster-profile-1'
  }
  const manager = new WrapperJobManager({
    agentDir: () => agentDir,
    resolveRemoteTarget: () => resolved
  })
  const handlers = wrapperJobHostHandlers(manager)
  const [searchTool, configureTool] = buildResourceTools(
    (method, params, context) => handlers[method](params, context),
    { runtimeSessionId: 'sess-remote-1' }
  )

  try {
    const before = await searchTool.execute('tc-1', {}, undefined, toolContext)
    assert.equal(before.isError, undefined)
    assert.equal((before.details as SearchSharedResourcesResult).configured, false)
    assert.equal(
      KERNEL_HOST_CAPABILITY_REGISTRY['resources.search'].result.safeParse(before.details).success,
      true
    )

    const cfg = await configureTool.execute(
      'tc-2',
      { sharingMode: 'group', writableRoot: remoteStore },
      undefined,
      toolContext
    )
    assert.equal(cfg.isError, undefined)

    const after = await searchTool.execute('tc-3', {}, undefined, toolContext)
    assert.equal(after.isError, undefined)
    const afterDetails = after.details as SearchSharedResourcesResult
    assert.equal(afterDetails.configured, true)
    assert.equal(afterDetails.hostProfileId, 'cluster-profile-1')
    assert.equal(afterDetails.writableRoot, remoteStore)
    assert.equal(afterDetails.note, REMOTE_ASSET_VERIFICATION_NOTE)
  } finally {
    makeTreeWritable(remoteStore)
    rmSync(root, { recursive: true, force: true })
  }
})
