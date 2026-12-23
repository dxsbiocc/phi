import assert from 'node:assert/strict'
import test from 'node:test'
import { createTrustedDialogRequestCoordinator } from '../src/renderer/src/lib/trustedOverlayRequests'

test('a cancelled dialog request cannot publish or cancel a later request with the same key', () => {
  const requests: Array<{ publish: () => void; cancel: () => void }> = []
  const published: string[] = []
  const coordinator = createTrustedDialogRequestCoordinator({
    request: (_key, publish, cancel) => requests.push({ publish, cancel })
  })
  coordinator.request('catalog', () => published.push('old'))
  coordinator.cancel('catalog')
  coordinator.request('catalog', () => published.push('current'))
  requests[0].publish()
  requests[0].cancel()
  assert.deepEqual(published, [])
  requests[1].publish()
  assert.deepEqual(published, ['current'])
})
