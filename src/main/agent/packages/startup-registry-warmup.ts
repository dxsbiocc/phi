import { writeAppLog } from '../app-logger'
import { loadOrBuildCapabilityIndex } from './capability-index-store'
import { syncOfficialConnectorRegistry } from './official-connector-registry'
import { syncPreferredOfficialRegistry } from './official-website-registry'

export interface StartupRegistryWarmupDeps {
  syncOfficialWebsite?: (agentDir: string) => Promise<unknown>
  syncOfficialConnectors?: (agentDir: string) => Promise<unknown>
  onFailure?: (registry: 'official_website' | 'official_connectors', error: unknown) => void
}

/**
 * Best-effort background warm-up for official Phi capability catalogs on app startup.
 * Never throws or blocks window launch; ensures local and remote sessions have
 * pre-routing catalog caches ready even on a cold-start install.
 */
export async function warmOfficialRegistryCachesInBackground(
  agentDir: string,
  deps: StartupRegistryWarmupDeps = {}
): Promise<void> {
  const syncWebsite =
    deps.syncOfficialWebsite ?? ((dir: string) => syncPreferredOfficialRegistry({ agentDir: dir }))
  const syncConnectors =
    deps.syncOfficialConnectors ??
    ((dir: string) => syncOfficialConnectorRegistry({ agentDir: dir }))
  const reportFailure =
    deps.onFailure ??
    ((registry: 'official_website' | 'official_connectors', error: unknown) => {
      writeAppLog({
        level: 'info',
        event: 'startup_registry_warmup_failed',
        metadata: {
          registry,
          message: error instanceof Error ? error.message : String(error)
        }
      })
    })

  const tasks: Array<{
    name: 'official_website' | 'official_connectors'
    run: () => Promise<unknown>
  }> = [
    { name: 'official_website', run: () => syncWebsite(agentDir) },
    { name: 'official_connectors', run: () => syncConnectors(agentDir) }
  ]

  await Promise.allSettled(
    tasks.map(async (task) => {
      try {
        await task.run()
      } catch (error) {
        reportFailure(task.name, error)
      }
    })
  )
  if (process.env.PHI_UNIFIED_INDEX !== '0') {
    try {
      loadOrBuildCapabilityIndex(agentDir)
    } catch {
      // Warm-up is best-effort and must never throw.
    }
  }
}
