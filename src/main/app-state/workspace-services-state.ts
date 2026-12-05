import type { BrowserWorkspaceRegistry } from '../browser/browser-workspace-registry'
import type { TerminalDraftService } from '../terminal/terminal-command-draft'
import type { TerminalManager } from '../terminal/terminal-manager'

type BrowserRegistryLifecycle = 'idle' | 'disposing' | 'failed'

export class WorkspaceServicesState {
  private currentBrowserWorkspaceRegistry: BrowserWorkspaceRegistry | null = null
  private currentBrowserWorkspaceRegistryLifecycle: BrowserRegistryLifecycle = 'idle'
  private currentBrowserWorkspaceRegistryDisposal: Promise<void> | null = null
  private currentTerminalManager: TerminalManager | null = null
  private currentTerminalDraftService: TerminalDraftService | null = null
  private terminalServicesDisposal: Promise<void> | null = null

  get browserWorkspaceRegistry(): BrowserWorkspaceRegistry | null {
    return this.currentBrowserWorkspaceRegistry
  }

  get browserWorkspaceRegistryLifecycle(): BrowserRegistryLifecycle {
    return this.currentBrowserWorkspaceRegistryLifecycle
  }

  get terminalManager(): TerminalManager | null {
    return this.currentTerminalManager
  }

  get terminalDraftService(): TerminalDraftService | null {
    return this.currentTerminalDraftService
  }

  setBrowserWorkspaceRegistry(registry: BrowserWorkspaceRegistry): void {
    if (
      this.currentBrowserWorkspaceRegistryLifecycle !== 'idle' ||
      this.currentBrowserWorkspaceRegistry
    ) {
      throw new Error('Browser workspace is unavailable')
    }
    this.currentBrowserWorkspaceRegistry = registry
  }

  /** Close and quit can overlap. One disposal owns all transitions; a failed registry
   * remains a tombstone because its browser resources may still be live. */
  disposeBrowserWorkspaceRegistry(onFailure: () => void): Promise<void> {
    if (this.currentBrowserWorkspaceRegistryDisposal) {
      return this.currentBrowserWorkspaceRegistryDisposal
    }
    const registry = this.currentBrowserWorkspaceRegistry
    if (!registry || this.currentBrowserWorkspaceRegistryLifecycle !== 'idle')
      return Promise.resolve()
    this.currentBrowserWorkspaceRegistryLifecycle = 'disposing'
    // Publish the shared promise before entering user-owned disposal code, including synchronous
    // throws and callbacks that can re-enter this operation during window teardown.
    this.currentBrowserWorkspaceRegistryDisposal = Promise.resolve()
      .then(() => registry.disposeAll())
      .then(
        () => {
          this.currentBrowserWorkspaceRegistry = null
          this.currentBrowserWorkspaceRegistryDisposal = null
          this.currentBrowserWorkspaceRegistryLifecycle = 'idle'
        },
        () => {
          this.currentBrowserWorkspaceRegistryDisposal = null
          this.currentBrowserWorkspaceRegistryLifecycle = 'failed'
          onFailure()
        }
      )
    return this.currentBrowserWorkspaceRegistryDisposal
  }

  setTerminalManager(manager: TerminalManager): void {
    this.currentTerminalManager = manager
  }

  setTerminalDraftService(draftService: TerminalDraftService): void {
    this.currentTerminalDraftService = draftService
  }

  /** Detach the retired pair immediately, but keep its drain observable by quit.
   * If a window reopens before that drain finishes, include the new pair too. */
  disposeTerminalServices(onFailure: () => void): Promise<void> {
    const draftService = this.currentTerminalDraftService
    const manager = this.currentTerminalManager
    if (!draftService && !manager) return this.terminalServicesDisposal ?? Promise.resolve()
    this.currentTerminalDraftService = null
    this.currentTerminalManager = null

    const disposal = Promise.allSettled([
      this.terminalServicesDisposal,
      Promise.resolve().then(() => draftService?.dispose()),
      Promise.resolve().then(() => manager?.dispose())
    ]).then(([, draftResult, managerResult]) => {
      // An earlier generation may finish after a reopened window has started another drain.
      if (this.terminalServicesDisposal === disposal) this.terminalServicesDisposal = null
      if (draftResult.status === 'rejected' || managerResult.status === 'rejected') onFailure()
    })
    this.terminalServicesDisposal = disposal
    return disposal
  }
}
