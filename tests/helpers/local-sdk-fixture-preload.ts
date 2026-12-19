import { createLocalSdkFixtureNetwork } from './local-sdk-fixture-network'

if (!process.env.PHI_LOCAL_SDK_FIXTURE || !process.env.PI_CODING_AGENT_DIR) {
  throw new Error('Disposable profile required for fixture transport')
}

// Bun preloads this before the SDK imports. Only an explicitly configured
// loopback fixture transport may delegate; no external catalogue or login traffic.
process.env.NODE_ENV ??= 'test'
const gateway = process.env.PHI_LOCAL_SDK_FIXTURE === 'gateway'
export const fixtureNetwork = createLocalSdkFixtureNetwork(globalThis.fetch, gateway)
if (gateway) {
  const base = process.env.PHI_GATEWAY_FIXTURE_PROVIDER_URL
  if (!base || !process.env.PHI_GATEWAY_FIXTURE_ROOT) {
    throw new Error('Disposable gateway fixture origin required')
  }
  fixtureNetwork.allowLoopbackOrigin(base)
}
globalThis.fetch = fixtureNetwork.fetch
