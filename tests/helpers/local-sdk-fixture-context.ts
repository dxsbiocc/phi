import { join } from 'node:path'
import { AuthStorage } from '@oh-my-pi/pi-ai'
import { ModelRegistry } from '@oh-my-pi/pi-coding-agent'
import type { RuntimeContext } from '../../src/main/agent/engine/in-process/common'
import { contextForModelAccess } from '../../src/main/agent/engine/in-process/runtime-context'
import { contexts } from '../../src/main/agent/engine/in-process/state'

/**
 * Real SDK registry, auth and engine context, but explicitly scoped to static
 * synthetic models.yml. SDK selection may request discovery when a saved/default
 * model is disabled. Catalogue/usage transport must reject, not return fake models.
 */
export async function createLocalSdkFixtureContext(agentDir: string): Promise<{
  ctx: RuntimeContext
  catalogueAttempts(): number
  close(): void
}> {
  if (!process.env.PHI_LOCAL_SDK_FIXTURE || agentDir !== process.env.PI_CODING_AGENT_DIR) {
    throw new Error('Disposable profile required for fixture context')
  }
  let attempts = 0
  const denyCatalogue = (async () => {
    attempts++
    throw new Error('Online model discovery is outside the static-model fixture')
  }) as typeof fetch
  const denyUsage = (async () => {
    throw new Error('Credential usage lookup is outside the static-model fixture')
  }) as typeof fetch
  const authStorage = await AuthStorage.create(join(agentDir, 'auth.db'), {
    usageFetch: denyUsage
  })
  try {
    const modelRegistry = new ModelRegistry(authStorage, join(agentDir, 'models.yml'), {
      fetch: denyCatalogue
    })
    const ctx = contextForModelAccess(agentDir, { authStorage, modelRegistry })
    // Decision requests and runtime snapshots independently look up this profile.
    // Seed the same disposable context, rather than creating a second live registry.
    contexts.set(agentDir, Promise.resolve(ctx))
    return {
      ctx,
      catalogueAttempts: () => attempts,
      close() {
        contexts.delete(agentDir)
        authStorage.close()
      }
    }
  } catch (error) {
    authStorage.close()
    throw error
  }
}
