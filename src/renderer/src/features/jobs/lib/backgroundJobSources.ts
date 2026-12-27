import type {
  BackgroundAgentJob,
  BackgroundShellJob
} from '../../../../../shared/backgroundJobTypes'
import type { EnvironmentBuild } from '../../../../../shared/environmentBuildTypes'
import type { McpConnectorSetupProgress } from '../../../../../shared/mcpConnectorCatalog'
import type { RemoteJupyterStartJob } from '../../../../../shared/remoteJupyterJobTypes'
import type { NotebookAiGenerationJob } from '../../../../../shared/notebookAiJobTypes'
import type { PluginInstallJob } from '../../../../../shared/pluginInstallJobTypes'
import type { OlderKernelWaitJob } from '../../../../../shared/olderKernelWaitJobTypes'
import type { ResourceUninstallJob } from '../../../../../shared/resourceUninstallJobTypes'
import type { RemoteProjectUploadJob } from '../../../../../shared/remoteProjectUploadTypes'
import type { WrapperRun } from '../../../../../shared/wrapperTypes'

export type BackgroundJobsData = {
  agentJobs: BackgroundAgentJob[]
  shellJobs: BackgroundShellJob[]
  wrapperRuns: WrapperRun[]
  environmentBuilds: EnvironmentBuild[]
  connectorJobs: McpConnectorSetupProgress[]
  uploadJobs: RemoteProjectUploadJob[]
  jupyterJobs: RemoteJupyterStartJob[]
  notebookAiJobs: NotebookAiGenerationJob[]
  pluginInstallJobs: PluginInstallJob[]
  resourceUninstallJobs: ResourceUninstallJob[]
  olderKernelWaitJobs: OlderKernelWaitJob[]
}

export type PollSource = Exclude<
  keyof BackgroundJobsData,
  'resourceUninstallJobs' | 'olderKernelWaitJobs'
>
export const SOURCE_READERS: {
  [K in PollSource]: (api: Window['api']) => Promise<BackgroundJobsData[K]>
} = {
  agentJobs: (api) => api.listAgentJobs(),
  shellJobs: (api) => listOrEmpty(api.listShellJobs),
  wrapperRuns: (api) => api.listWrapperRuns(),
  environmentBuilds: (api) => listOrEmpty(api.listEnvironmentBuilds),
  connectorJobs: (api) => listOrEmpty(api.listLocalConnectorJobs),
  uploadJobs: (api) => listOrEmpty(api.listRemoteProjectUploads),
  jupyterJobs: (api) => listOrEmpty(api.listRemoteJupyterJobs),
  notebookAiJobs: (api) => listOrEmpty(api.listNotebookAiGenerationJobs),
  pluginInstallJobs: (api) => listOrEmpty(api.listPluginInstallJobs)
}
export const POLL_SOURCES = Object.keys(SOURCE_READERS) as PollSource[]

/** Only sources with complete or lifecycle event coverage may skip fast idle reconciliation. */
export function needsFastPoll(
  source: PollSource,
  api: Window['api'],
  data: BackgroundJobsData
): boolean {
  switch (source) {
    case 'agentJobs':
      // Lifecycle events identify new/background work, not all progress or lost remote events.
      return (
        typeof api.onAgentEvent !== 'function' ||
        data.agentJobs.some(
          (job) => job.canControl !== false && (job.state === 'queued' || job.state === 'running')
        )
      )
    case 'wrapperRuns':
      return typeof api.onWrapperRunsChanged !== 'function'
    case 'environmentBuilds':
      return typeof api.onEnvironmentBuildsChanged !== 'function'
    case 'connectorJobs':
      return typeof api.onMcpConnectorSetupChanged !== 'function'
    case 'uploadJobs':
      return typeof api.onRemoteProjectUploadsChanged !== 'function'
    case 'jupyterJobs':
      return typeof api.onRemoteJupyterJobsChanged !== 'function'
    case 'pluginInstallJobs':
      return typeof api.onPluginInstallJobsChanged !== 'function'
    default:
      // Runtime shell jobs and notebook AI jobs have no complete push feed.
      return true
  }
}

function listOrEmpty<T>(list: (() => Promise<T[]>) | undefined): Promise<T[]> {
  return typeof list === 'function' ? list() : Promise.resolve([])
}
