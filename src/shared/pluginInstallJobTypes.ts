/**
 * In-memory record of one Phi Plugin install/upgrade attempt.
 *
 * The main process owns the list; the renderer only reads it through IPC and
 * mirrors terminal records into its display-only background job history.
 */
export type PluginInstallAction = 'install' | 'upgrade' | 'uninstall'

export type InstallPackageType = 'plugin' | 'mcp' | 'wrapper' | 'skill'

export type PluginInstallState = 'running' | 'succeeded' | 'failed'

/**
 * Stable failure code. The renderer turns it into a short user-facing sentence;
 * the detailed cause is written to the main-process log instead of this record.
 */
export type PluginInstallFailure = 'install-failed' | 'upgrade-failed' | 'uninstall-failed'

export interface PluginInstallJob {
  id: string
  pluginId: string
  /** Package kind being installed; omitted or `'plugin'` for Phi plugins. */
  packageType?: InstallPackageType
  /** Plugin or package display title at the time the attempt started. */
  title: string
  /** Target version at the time the attempt started. */
  version: string
  action: PluginInstallAction
  state: PluginInstallState
  startedAt: string
  finishedAt?: string
  failure?: PluginInstallFailure
}
