import assert from 'node:assert/strict'
import test from 'node:test'
import { createJupyterRuntimeStatusRefresh } from '../src/renderer/src/lib/app-shell/useRunningJupyterRuntimes'
import type { AnalysisJupyterRuntimeStatus } from '../src/renderer/src/types'

function status(): AnalysisJupyterRuntimeStatus {
  return {
    server: { projectCwd: '/projects/work', state: 'ready', hasEndpoint: true, port: 8888 },
    notebooks: { activeSessionCount: 0, busySessionCount: 0, sessions: [] }
  }
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

test('runtime sidebar polls join a slow IPC and simultaneous explicit refreshes share one trailing read', async () => {
  const first = deferred<AnalysisJupyterRuntimeStatus[]>()
  const second = deferred<AnalysisJupyterRuntimeStatus[]>()
  let reads = 0
  const publications: AnalysisJupyterRuntimeStatus[][] = []
  const refresh = createJupyterRuntimeStatusRefresh(
    () => (++reads === 1 ? first : second).promise,
    (statuses) => publications.push(statuses)
  )
  const initial = refresh.poll()
  for (let i = 0; i < 1000; i++) assert.equal(refresh.poll(), initial)
  const explicit = refresh.refresh()
  for (let i = 0; i < 1000; i++) assert.equal(refresh.refresh(), explicit)
  await Promise.resolve()
  assert.equal(reads, 1)
  const old = [status()]
  first.resolve(old)
  await initial
  await Promise.resolve()
  assert.equal(reads, 2)
  assert.deepEqual(publications, [old])
  const latest = [{ ...status(), server: { ...status().server, port: 8889 } }]
  second.resolve(latest)
  await explicit
  assert.deepEqual(publications, [old, latest])
  assert.equal(reads, 2)
})

test('a rejected read preserves existing status and allows a pending refresh and ordinary polling to recover', async () => {
  const established = [status()]
  let reads = 0
  const publications: AnalysisJupyterRuntimeStatus[][] = []
  const refresh = createJupyterRuntimeStatusRefresh(
    async () => {
      reads += 1
      if (reads === 2) throw new Error('temporary IPC error')
      if (reads === 3) return [{ ...status(), server: { ...status().server, startedAt: 'new' } }]
      return reads === 4 ? [] : established
    },
    (statuses) => publications.push(statuses)
  )
  await refresh.poll()
  const failed = refresh.poll()
  const latest = refresh.refresh()
  await Promise.all([failed, latest])
  assert.deepEqual(publications, [established], 'timestamp-only update must not publish a new list')
  await refresh.poll()
  assert.deepEqual(publications, [established, []])
  assert.equal(reads, 4)
})
