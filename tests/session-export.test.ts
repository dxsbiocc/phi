import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { remoteReference, remoteReferenceScope } from './helpers/sessionRuntimeReferenceFixture'
import { exportPhiSession } from '../src/main/agent/session/session-export'
import { buildSessionProvenance } from '../src/main/agent/session/session-provenance'
import {
  appendSessionEvent,
  beginRuntimeReferenceAdoption,
  createPhiSession,
  findPhiSessionById,
  updateSessionManifest
} from '../src/main/agent/session/session-store'

async function withFixture(
  run: (input: {
    phiDir: string
    destination: string
    sessionId: string
    sessionDir: string
    runtimePath: string
    blobHash: string
  }) => Promise<void>
): Promise<void> {
  const previous = process.env.PI_CODING_AGENT_DIR
  const root = mkdtempSync(join(tmpdir(), 'phi-session-export-test-'))
  const phiDir = join(root, 'phi')
  const destination = join(root, 'exports')
  mkdirSync(phiDir)
  mkdirSync(destination)
  process.env.PI_CODING_AGENT_DIR = phiDir
  try {
    const runtimeDir = join(phiDir, 'runtime')
    mkdirSync(runtimeDir)
    const runtimePath = join(runtimeDir, 'runtime-session.jsonl')
    const blob = Buffer.from('image bytes')
    const blobHash = createHash('sha256').update(blob).digest('hex')
    mkdirSync(join(phiDir, 'blobs'))
    writeFileSync(join(phiDir, 'blobs', blobHash), blob)
    writeFileSync(runtimePath, `{"type":"image","data":"blob:sha256:${blobHash}"}\n`)
    mkdirSync(join(runtimeDir, 'runtime-session'))
    writeFileSync(join(runtimeDir, 'runtime-session', 'tool.txt'), 'runtime artifact')

    const session = createPhiSession({
      kind: 'project',
      projectId: 'project-1',
      cwd: join(root, 'project'),
      cwdRealPath: join(root, 'project'),
      permissionMode: 'ask',
      runtimeSessionPath: runtimePath
    })
    appendSessionEvent(session.sessionId, { type: 'user_message', content: 'private prompt' })
    writeFileSync(join(session.dir, 'tool-outputs', 'output.txt'), 'private tool output')
    mkdirSync(join(session.dir, 'artifacts', 'prompt-images'))
    writeFileSync(join(session.dir, 'artifacts', 'prompt-images', 'image.png'), blob)
    await run({
      phiDir,
      destination,
      sessionId: session.sessionId,
      sessionDir: session.dir,
      runtimePath,
      blobHash
    })
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previous
    rmSync(root, { recursive: true, force: true })
  }
}

test('full export copies only one Phi session, its runtime history, artifacts, and referenced blobs', async () => {
  await withFixture(async ({ destination, sessionId, sessionDir, blobHash }) => {
    const result = await exportPhiSession(sessionId, destination)
    assert.ok(result.path.startsWith(realpathSync(destination)))
    assert.equal(result.runtimeIncluded, true)
    assert.equal(result.blobCount, 1)
    assert.match(
      readFileSync(join(result.path, 'phi-session', 'messages.jsonl'), 'utf8'),
      /private prompt/
    )
    assert.equal(
      readFileSync(join(result.path, 'phi-session', 'tool-outputs', 'output.txt'), 'utf8'),
      'private tool output'
    )
    assert.equal(
      readFileSync(
        join(result.path, 'phi-session', 'artifacts', 'prompt-images', 'image.png')
      ).toString(),
      'image bytes'
    )
    assert.match(
      readFileSync(join(result.path, 'runtime', 'runtime-session.jsonl'), 'utf8'),
      /blob:sha256:/
    )
    assert.equal(
      readFileSync(join(result.path, 'runtime', 'artifacts', 'tool.txt'), 'utf8'),
      'runtime artifact'
    )
    assert.equal(
      readFileSync(join(result.path, 'runtime', 'blobs', blobHash)).toString(),
      'image bytes'
    )
    assert.equal(
      JSON.parse(readFileSync(join(result.path, 'export-info.json'), 'utf8')).sessionId,
      sessionId
    )
    assert.equal(existsSync(join(sessionDir, 'messages.jsonl')), true)
    assert.equal(readdirSync(destination).length, 1)
  })
})

test('full export rejects an active session and destinations inside Phi data', async () => {
  await withFixture(async ({ destination, phiDir, sessionId }) => {
    await assert.rejects(exportPhiSession(sessionId, phiDir), /Phi 数据目录之外/)
    updateSessionManifest(sessionId, { status: 'running', currentRunId: 'run-1' })
    await assert.rejects(exportPhiSession(sessionId, destination), /运行结束/)
    assert.deepEqual(readdirSync(destination), [])
  })
})

test('full export refuses symlinked session data and cleans its temporary folder', async () => {
  await withFixture(async ({ destination, sessionId, sessionDir }) => {
    symlinkSync(join(sessionDir, 'messages.jsonl'), join(sessionDir, 'artifacts', 'linked.jsonl'))
    await assert.rejects(exportPhiSession(sessionId, destination), /链接或特殊文件/)
    assert.deepEqual(readdirSync(destination), [])
  })
})

test('full export fails when a referenced blob is missing instead of claiming completeness', async () => {
  await withFixture(async ({ destination, phiDir, sessionId, blobHash }) => {
    rmSync(join(phiDir, 'blobs', blobHash))
    await assert.rejects(exportPhiSession(sessionId, destination))
    assert.deepEqual(readdirSync(destination), [])
  })
})

test('full export rejects a corrupted referenced blob', async () => {
  await withFixture(async ({ destination, phiDir, sessionId, blobHash }) => {
    writeFileSync(join(phiDir, 'blobs', blobHash), 'corrupted')
    await assert.rejects(exportPhiSession(sessionId, destination), /资源校验失败/)
    assert.deepEqual(readdirSync(destination), [])
  })
})

test('full export refuses a runtime history path outside Phi ownership', async () => {
  await withFixture(async ({ destination, sessionId }) => {
    const outside = join(destination, 'outside.jsonl')
    writeFileSync(outside, '{"private":"external"}\n')
    updateSessionManifest(sessionId, { runtimeSessionPath: outside })
    await assert.rejects(exportPhiSession(sessionId, destination), /Phi 数据目录之外/)
    assert.deepEqual(readdirSync(destination), ['outside.jsonl'])
  })
})

test('full export refuses a missing referenced runtime history', async () => {
  await withFixture(async ({ destination, runtimePath, sessionId }) => {
    rmSync(runtimePath)
    await assert.rejects(exportPhiSession(sessionId, destination), /已不存在/)
    assert.deepEqual(readdirSync(destination), [])
  })
})

test('remote full export reports missing server capability before touching a same-text desktop journal', async () => {
  await withFixture(async ({ destination, sessionId, sessionDir, runtimePath }) => {
    updateSessionManifest(sessionId, {
      runtimeSessionPath: undefined,
      projectLocation: {
        kind: 'ssh',
        hostProfileId: remoteReferenceScope.hostProfileId,
        remoteRoot: remoteReferenceScope.projectRoot,
        canonicalRoot: remoteReferenceScope.projectRoot
      }
    })
    beginRuntimeReferenceAdoption(sessionId, remoteReferenceScope, 'server-proof').adopt(
      remoteReference(sessionId)
    )
    const raw = JSON.parse(readFileSync(join(sessionDir, 'manifest.json'), 'utf8'))
    // A damaged mixed manifest must never route the retained remote identity through legacy local IO.
    writeFileSync(
      join(sessionDir, 'manifest.json'),
      JSON.stringify({ ...raw, runtimeSessionPath: runtimePath })
    )
    const before = readFileSync(runtimePath)
    await assert.rejects(exportPhiSession(sessionId, destination), /需要显式恢复/)
    assert.deepEqual(readFileSync(runtimePath), before)
    assert.deepEqual(readdirSync(destination), [])
    writeFileSync(join(sessionDir, 'manifest.json'), JSON.stringify(raw))
    await assert.rejects(exportPhiSession(sessionId, destination), /服务器操作/)
    assert.deepEqual(readdirSync(destination), [])
  })
})

test('full export writes provenance.json with env_request CRAN sourcePackages and written artifacts', async () => {
  await withFixture(async ({ destination, sessionId }) => {
    appendSessionEvent(sessionId, {
      type: 'tool_call_completed',
      toolCallId: 'call-env-1',
      toolName: 'env_request',
      isError: false,
      output:
        '已添加 r-dadjoke。环境 r-x1（project:r-x1）。Not on conda-forge/bioconda; built from CRAN source: dadjoke 1.0. Dependencies from conda: none',
      details: {
        ref: 'project:r-x1',
        envId: 'env_r_x1',
        name: 'r-x1',
        added: ['r-dadjoke'],
        sourcePackages: [
          {
            name: 'dadjoke',
            source: 'cran',
            ref: '1.0',
            sha256: 'b'.repeat(64)
          }
        ]
      }
    })
    appendSessionEvent(sessionId, {
      type: 'tool_call_started',
      toolCallId: 'call-write-1',
      toolName: 'write',
      args: { path: 'results/summary.tsv' }
    })
    appendSessionEvent(sessionId, {
      type: 'tool_call_completed',
      toolCallId: 'call-write-1',
      toolName: 'write',
      isError: false,
      output: 'wrote results/summary.tsv'
    })

    const result = await exportPhiSession(sessionId, destination)
    const exportInfo = JSON.parse(readFileSync(join(result.path, 'export-info.json'), 'utf8'))
    assert.equal(exportInfo.provenanceIncluded, true)
    assert.equal(exportInfo.environmentCount, 1)
    assert.equal(exportInfo.artifactCount, 1)

    const provenance = JSON.parse(readFileSync(join(result.path, 'provenance.json'), 'utf8'))
    assert.equal(provenance.format, 'phi-session-provenance-v1')
    assert.equal(provenance.sessionId, sessionId)
    assert.deepEqual(provenance.executionHost, { kind: 'local' })
    assert.equal(provenance.environments.length, 1)
    assert.equal(provenance.environments[0].ref, 'project:r-x1')
    assert.equal(provenance.environments[0].envId, 'env_r_x1')
    assert.deepEqual(provenance.environments[0].sourcePackages, [
      { name: 'dadjoke', source: 'cran', ref: '1.0', sha256: 'b'.repeat(64) }
    ])
    assert.deepEqual(provenance.artifacts, ['results/summary.tsv'])
  })
})

test('buildSessionProvenance captures remote SSH host identity and parses text-only CRAN fallback records', async () => {
  await withFixture(async ({ sessionId }) => {
    updateSessionManifest(sessionId, {
      projectLocation: {
        kind: 'ssh',
        hostProfileId: 'ssh-config:GPU',
        remoteRoot: '/data/project',
        canonicalRoot: '/data/project'
      }
    })
    const manifest = findPhiSessionById(sessionId)!
    const messagesJsonl = [
      JSON.stringify({
        type: 'tool_call_completed',
        toolCallId: 'call-remote-env',
        toolName: 'env_request',
        isError: false,
        output:
          '已添加 r-dadjoke。环境 remote-4c731ed9b8bdfa98（project:remote-4c731ed9b8bdfa98）。Not on conda-forge/bioconda; built from CRAN source: dadjoke 1.0. Dependencies from conda: none'
      })
    ].join('\n')

    const provenance = buildSessionProvenance({
      manifest,
      messagesJsonl,
      exportedAt: '2026-12-29T12:00:00.000Z'
    })
    assert.deepEqual(provenance.executionHost, {
      kind: 'remote',
      hostProfileId: 'ssh-config:GPU'
    })
    assert.equal(provenance.environments.length, 1)
    assert.equal(provenance.environments[0]?.ref, 'project:remote-4c731ed9b8bdfa98')
    assert.deepEqual(provenance.environments[0]?.sourcePackages, [
      { name: 'dadjoke', source: 'cran', ref: '1.0' }
    ])
  })
})
