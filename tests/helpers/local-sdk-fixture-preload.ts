import { createLocalSdkFixtureNetwork } from './local-sdk-fixture-network'

if (!process.env.PHI_LOCAL_SDK_FIXTURE || !process.env.PI_CODING_AGENT_DIR) {
  throw new Error('Disposable profile required for fixture transport')
}

// Bun preloads this before the SDK imports. Only an explicitly configured
// loopback fixture transport may delegate; no external catalogue or login traffic.
export const fixtureNetwork = createLocalSdkFixtureNetwork(globalThis.fetch)
globalThis.fetch = fixtureNetwork.fetch
