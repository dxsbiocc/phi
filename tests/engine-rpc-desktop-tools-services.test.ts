import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import test from 'node:test'

import { validateRemotePresentedFiles } from '../src/main/agent/deliverables/remote-present-files'
import { ensureRemoteProjectAnchor } from '../src/main/agent/remote-project-anchor'
import type { RemoteSshSession } from '../src/main/agent/wrappers/remote-ssh-session'
import { wrapperJobHostHandlers } from '../src/main/agent/wrappers/composition/job-host-handlers'
import { WrapperJobManager } from '../src/main/agent/wrappers/composition/job-manager'
import { WRAPPER_CATALOG_HOST_METHODS } from '../src/main/agent/wrappers/composition/job-types'
import { writeGffreadFixture } from './helpers/compositionFixtures'

test('remote present validation preserves SSH references and descriptions', async (t) => {
  let inspected = 0
  const agentDir = mkdtempSync(join(tmpdir(), 'phi-remote-services-'))
  t.after(() => rmSync(agentDir, { recursive: true, force: true }))
  const identity = { sessionId: 'phi-session', projectId: 'project' }
  const location = {
    kind: 'ssh' as const,
    hostProfileId: 'profile',
    remoteRoot: '/server/project',
    canonicalRoot: '/server/project'
  }
  const anchor = ensureRemoteProjectAnchor(identity.projectId, agentDir)
  const dependencies = {
    agentDir,
    getManifest: () =>
      ({
        kind: 'project',
        cwd: anchor,
        projectId: identity.projectId,
        projectLocation: location
      }) as never,
    getProject: () => ({ id: identity.projectId, location }) as never,
    getHostProfile: () => ({ id: 'profile', label: 'Selected', hostAlias: 'selected' }),
    connectHost: async () =>
      ({
        execBounded: async () => {
          inspected++
          return {
            stdout: 'ok\t31\n',
            stderr: '',
            code: 0,
            signal: null,
            stdoutTruncated: false,
            stderrTruncated: false
          }
        },
        close: async () => undefined
      }) as unknown as RemoteSshSession
  }
  const batch = await validateRemotePresentedFiles(
    identity,
    [{ path: 'reports/final.txt', description: 'Final report' }],
    dependencies
  )
  assert.deepEqual(batch.files, [
    {
      path: 'ssh://selected/server/project/reports/final.txt',
      displayPath: 'reports/final.txt',
      bytes: 31,
      description: 'Final report'
    }
  ])
  assert.deepEqual(batch.rejected, [])
  assert.equal(inspected, 1)
  const invalid = await validateRemotePresentedFiles(
    identity,
    [{ path: '../desktop-file' }],
    dependencies
  )
  assert.equal(invalid.files.length, 0)
  assert.equal(invalid.rejected.length, 1)
  assert.equal(inspected, 1)
})

test('wrapper handlers discover the real catalog and refuse an unavailable project', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'phi-wrapper-services-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const origins: Array<string | undefined> = []
  const jobs = new WrapperJobManager({
    agentDir: () => join(root, 'agent'),
    resolveProjectForRun: (origin) => {
      origins.push(origin)
      return undefined
    }
  })
  const sourceRoot = join(root, 'desktop-wrapper-catalog')
  writeGffreadFixture(sourceRoot)
  const handlers = wrapperJobHostHandlers(jobs, { discovery: { sourceRoot } })

  const searched = (await handlers[WRAPPER_CATALOG_HOST_METHODS.search]({
    query: 'annotation conversion'
  })) as { details: { results: Array<{ id: string }> } }
  assert.deepEqual(
    searched.details.results.map((entry) => entry.id),
    ['nf-core/modules/gffread']
  )
  const inspected = (await handlers[WRAPPER_CATALOG_HOST_METHODS.inspect]({
    id: 'nf-core/modules/gffread'
  })) as { details: { manifest: { id: string } } }
  assert.equal(inspected.details.manifest.id, 'nf-core/modules/gffread')

  const unavailable = (await handlers['wrapperJob.start']({
    id: 'synthetic/missing-wrapper',
    originSessionId: 'runtime-session'
  })) as { error?: string }
  assert.match(unavailable.error ?? '', /拒绝本机执行/)
  assert.deepEqual(origins, ['runtime-session'])

  assert.equal(await handlers['wrapperJob.status']({ runId: 'missing-run' }), undefined)
})
