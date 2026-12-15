import type { PhiRLockPlatform, PhiRProgressEvent, PhiRRepo } from './phi-r'
import type { PhiPlatform } from './platform'

export interface PhiRSpecGitHubPackage {
  name: string
  repo: string
  ref: string
  sha256?: string
}

export interface PhiRSpecArchivedPackage {
  name: string
  version: string
}

export interface PhiRSpec {
  id: string
  r: string
  bioconductor?: string
  platforms?: PhiRLockPlatform[]
  repos: Record<string, PhiRRepo>
  packages: string[]
  archived?: PhiRSpecArchivedPackage[]
  github: PhiRSpecGitHubPackage[]
}

export interface EnsurePhiRFromSpecOptions {
  root: string
  envId: string
  specPath: string
  platform: PhiPlatform
  fetch?: typeof globalThis.fetch
  onProgress?: (event: PhiRProgressEvent) => void
  /** Override R_HOME discovery (used by tests or explicit host overrides). */
  rHome?: string
  /** Override R script execution (used by tests). */
  runRCommand?: (cmd: string, args: string[], env: NodeJS.ProcessEnv) => Promise<string>
  extractArchive?: (archivePath: string, destDir: string, kind: 'zip' | 'tar.gz') => Promise<void>
}
