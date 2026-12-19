import * as path from 'node:path'

import {
  __renderLegacyPiVirtualModule,
  collectBundledPiEntries,
  createLegacyPiVirtualModulePlugin,
  LEGACY_PI_MODULES_SPECIFIER,
  type BundledPiEntry,
  type LegacyPiLayout
} from '../../node_modules/@oh-my-pi/pi-coding-agent/scripts/legacy-pi-virtual-module'

export { LEGACY_PI_MODULES_SPECIFIER }

const repoRoot = path.resolve(import.meta.dir, '../..')
const codingAgentRoot = path.join(repoRoot, 'node_modules', '@oh-my-pi', 'pi-coding-agent')

const INSTALLED_LAYOUT: LegacyPiLayout = {
  packageDir: codingAgentRoot,
  repoRoot
}

export async function collectInstalledBundledPiEntries(): Promise<BundledPiEntry[]> {
  return collectBundledPiEntries(INSTALLED_LAYOUT)
}

export async function renderLegacyPiVirtualModule(): Promise<string> {
  return __renderLegacyPiVirtualModule(await collectInstalledBundledPiEntries())
}

export async function createPhiLegacyPiVirtualModulePlugin(): Promise<Bun.BunPlugin> {
  return createLegacyPiVirtualModulePlugin(INSTALLED_LAYOUT)
}
