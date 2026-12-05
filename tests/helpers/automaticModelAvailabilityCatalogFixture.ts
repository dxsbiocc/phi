import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { getContext } from '../../src/main/agent/engine/in-process/runtime-context'
import { fixtureNetwork } from './local-sdk-fixture-preload'
import { createLocalSdkFixtureContext } from './local-sdk-fixture-context'

const agentDir = process.env.PI_CODING_AGENT_DIR
if (!agentDir || !process.env.PHI_LOCAL_SDK_FIXTURE) throw new Error('Disposable profile required')

// The no-socket case has no permitted inference origin. It drives the real
// registry's discovery path while retaining the same static model/context wiring
// used by the availability integration fixture.
await writeFile(
  join(agentDir, 'models.yml'),
  JSON.stringify({
    providers: {
      'phi-static-model': {
        api: 'openai-completions',
        auth: 'none',
        baseUrl: 'http://127.0.0.1:1/v1',
        models: [
          {
            id: 'local',
            name: 'local',
            reasoning: false,
            input: ['text'],
            contextWindow: 4096,
            maxTokens: 1024,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
          }
        ]
      }
    }
  })
)
const fixture = await createLocalSdkFixtureContext(agentDir)
try {
  const registry = fixture.ctx.modelRegistry
  assert.equal(await getContext(agentDir), fixture.ctx)
  assert.equal(registry.find('phi-static-model', 'local')?.id, 'local')
  // CommandCode's public catalogue is discoverable even without credentials.
  // The pinned SDK uses the injected transport; it must never reach global fetch.
  await registry.refreshDiscoverableProviders(['commandcode'], 'online')
  assert.ok(fixture.catalogueAttempts() > 0)
  assert.equal(fixtureNetwork.deniedRequests(), 0)
  assert.equal(registry.find('phi-static-model', 'local')?.id, 'local')
  process.stdout.write('PASS isolated catalogue discovery\n')
} finally {
  fixture.close()
}
