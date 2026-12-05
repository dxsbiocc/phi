import assert from 'node:assert/strict'
import test from 'node:test'
import { createLocalSdkFixtureNetwork } from './helpers/local-sdk-fixture-network'

test('SDK fixture fetch cannot delegate before its exact private origin is configured', async () => {
  let calls = 0
  const delegate = (async () => {
    calls++
    return new Response('fixture')
  }) as typeof fetch
  const network = createLocalSdkFixtureNetwork(delegate)
  await assert.rejects(network.fetch('http://127.0.0.1:17001/v1/systemone', { method: 'POST' }))
  for (const origin of [
    'https://example.invalid:17001',
    'http://localhost:17001',
    'http://127.0.0.1:17001/path',
    'http://127.0.0.1'
  ]) {
    assert.throws(() => network.allowLoopbackOrigin(origin))
  }
  network.allowLoopbackOrigin('http://127.0.0.1:17001')
  assert.throws(() => network.allowLoopbackOrigin('http://127.0.0.1:17002'))
  assert.equal(calls, 0)
  assert.equal(network.deniedRequests(), 1)
})

test('SDK fixture fetch delegates only its synthetic transports and refuses redirects', async () => {
  const calls: Array<{ redirect: RequestRedirect | undefined }> = []
  const network = createLocalSdkFixtureNetwork((async (_input, init) => {
    calls.push({ redirect: init?.redirect })
    return new Response('fixture')
  }) as typeof fetch)
  const origin = 'http://127.0.0.1:17001'
  network.allowLoopbackOrigin(origin)
  for (const url of [
    'https://example.invalid/v1/chat/completions',
    'http://127.0.0.1:17002/v1/systemone',
    'http://user:pass@127.0.0.1:17001/v1/systemone',
    origin + '/v1/models',
    origin + '/v1/systemone?redirect=somewhere'
  ]) {
    await assert.rejects(network.fetch(url, { method: 'POST' }), /Unexpected SDK fixture/)
  }
  await assert.rejects(network.fetch(origin + '/v1/systemone'), /Unexpected SDK fixture/)
  await assert.rejects(
    network.fetch(origin + '/v1/systemone', {
      method: 'POST',
      proxy: 'http://example.invalid'
    } as RequestInit),
    /Unexpected SDK fixture/
  )
  assert.equal(calls.length, 0)
  assert.equal(network.deniedRequests(), 7)

  await network.fetch(new Request(origin + '/v1/systemone', { method: 'POST', redirect: 'follow' }))
  await network.fetch(origin + '/v1/chat/completions', { method: 'POST', redirect: 'follow' })
  await network.fetch(origin + '/session/v1/chat/completions', { method: 'POST' })
  assert.deepEqual(calls, [{ redirect: 'error' }, { redirect: 'error' }, { redirect: 'error' }])
})

test('gateway fixture delegates its exact origin with unchanged manual redirects only', async () => {
  const calls: Array<RequestInit | undefined> = []
  const network = createLocalSdkFixtureNetwork(
    (async (_input, init) => {
      calls.push(init)
      return new Response(null, { status: 307, headers: { location: '/key/v1/chat/completions' } })
    }) as typeof fetch,
    true
  )
  const origin = 'https://127.0.0.1:17001'
  network.allowLoopbackOrigin(origin)
  const init: RequestInit = { method: 'POST', redirect: 'manual' }
  await assert.rejects(network.fetch(`${origin}/key/v1/chat/completions`, { method: 'POST' }))
  await assert.rejects(network.fetch(`${origin}/v1/models`, init))
  await assert.rejects(network.fetch('https://127.0.0.1:17002/key/v1/chat/completions', init))
  assert.equal(network.deniedRequests(), 3)
  assert.equal(calls.length, 0)
  const result = await network.fetch(`${origin}/key/v1/chat/completions`, init)
  assert.equal(result.status, 307)
  assert.equal(calls[0], init)
})
