import { defineCopy } from '../../../lib/i18n'
import type {
  EmpiricalMemoryKind,
  EmpiricalMemoryStatus
} from '../../../../../shared/projectMemoryTypes'

const EMPIRICAL_KIND_EN: Record<EmpiricalMemoryKind, string> = {
  finding: 'Finding',
  dataset_fact: 'Dataset fact',
  hypothesis_verdict: 'Hypothesis verdict'
}

const EMPIRICAL_KIND_ZH: Record<EmpiricalMemoryKind, string> = {
  finding: '研究发现',
  dataset_fact: '数据集事实',
  hypothesis_verdict: '假设结论'
}

const EMPIRICAL_STATUS_EN: Record<EmpiricalMemoryStatus, string> = {
  verified: 'Verified',
  exploratory: 'Exploratory',
  refuted: 'Refuted'
}

const EMPIRICAL_STATUS_ZH: Record<EmpiricalMemoryStatus, string> = {
  verified: '已验证',
  exploratory: '探索性',
  refuted: '已证伪'
}

/** Fixed interface copy; resource names, user input, and protocol values stay untouched. */
export const memoryUi = defineCopy(
  {
    lessonsCount: (count: number) => `Agent lessons (${count})`,
    memory: 'Memory',
    withProjectMemoryEnabledPhiSummarizesCompletedProject:
      'With project memory enabled, Phi summarizes completed project conversations in the background using the current session model and provides the summary to future sessions. Summaries are stored only on this computer, including for remote projects. This setting applies to new sessions.',
    allowingTheAgentToRecordLessonsLetsIt:
      'Allowing the agent to record lessons lets it save project conventions and useful fixes while working. You can review and delete each lesson here.',
    noProjectsYet: 'No projects yet',
    remoteProject: 'Remote project',
    localProject: 'Local project',
    collapse: 'Collapse',
    viewMemory: 'View memory',
    projectMemory: 'Project memory',
    allowTheAgentToRecordLessons: 'Allow the agent to record lessons',
    noMemoryYetWhenEnabledPhiGeneratesA:
      'No memory yet. When enabled, Phi generates a summary in the background when you create a new session after project conversations have finished and been idle for a while.',
    conversationSummary: 'Conversation summary',
    updatedValue: (value0: unknown) => ` · Updated ${value0}`,
    updatedAt: (value0: string) => `Updated ${value0}`,
    deleteThisLesson: 'Delete this lesson',
    clearingMemoryExcludesExistingConversationsFromFutureSummaries:
      'Clearing memory excludes existing conversations from future summaries. Only later conversations will create new memory.',
    cancel: 'Cancel',
    confirmClear: 'Confirm clear',
    clearMemory: 'Clear memory',
    memoryLayers: 'Memory layers',
    empiricalTab: 'Empirical findings',
    empiricalTabCount: (count: number) => `Empirical findings (${count})`,
    proceduralTab: 'Procedural lessons',
    proceduralTabCount: (count: number) => `Procedural lessons (${count})`,
    noEmpiricalFindings: 'No verified findings or dataset facts recorded yet.',
    noProceduralLessons: 'No workflow or environment lessons recorded yet.',
    empiricalKind: (kind: EmpiricalMemoryKind) => EMPIRICAL_KIND_EN[kind],
    empiricalStatus: (status: EmpiricalMemoryStatus) => EMPIRICAL_STATUS_EN[status],
    staleSourceLabel: 'Source modified',
    staleSourceTooltip: (paths: readonly string[]) =>
      `Bound evidence files changed or missing since recording: ${paths.join(', ')}. Re-verify this finding before relying on it.`,
    evidenceLabel: 'Evidence',
    deleteEmpiricalFinding: 'Delete finding',
    globalControlsTitle: 'Global memory policy',
    globalEnableMemory: 'Enable project memory globally',
    globalEnableMemoryHint:
      'Turn off to pause memory injection and background summaries across all projects without changing individual project toggles. Applies to new sessions.',
    globalPausedBanner:
      'Project memory is paused globally. New sessions will not read or write project memory until re-enabled; each project keeps its saved toggle below.',
    defaultNewProjectMemory: 'Enable memory by default for new projects',
    defaultNewProjectMemoryHint:
      'Controls the initial memory switch when creating new local or remote projects.',
    enabledSummary: (enabled: number, total: number) => `${enabled} / ${total} enabled`,
    searchProjectsPlaceholder: 'Search projects by name or path…',
    filterAll: (count: number) => `All (${count})`,
    filterEnabled: (count: number) => `Enabled (${count})`,
    filterDisabled: (count: number) => `Disabled (${count})`,
    filterLocal: (count: number) => `Local (${count})`,
    filterRemote: (count: number) => `Remote (${count})`,
    selectAllVisible: 'Select all shown',
    selectedCount: (count: number) => `${count} selected`,
    batchEnable: (count: number) => `Enable (${count})`,
    batchDisable: (count: number) => `Disable (${count})`,
    batchClear: (count: number) => `Clear memory (${count})`,
    batchClearConfirm: (count: number) =>
      `Clear stored memory for ${count} selected projects? Existing conversations will not be re-summarized.`,
    batchClearedSuccess: (count: number) => `Cleared memory for ${count} projects.`,
    batchClearPartialError: (cleared: number, failed: number) =>
      `Cleared ${cleared} projects; ${failed} failed.`,
    noMatchingProjects: 'No projects match the current filter.',
    pausedGloballyChip: 'Paused globally',
    selectProjectAria: (name: string) => `Select ${name}`,
    pageRangeSummary: (start: number, end: number, total: number) =>
      `Showing ${start}–${end} of ${total}`,
    backToMemoryList: 'Back to projects',
    promoteToCapability: 'Promote to Skill / Agent',
    promoteToCapabilityTooltip:
      'Open a project chat prefilled with /learn to promote this entry into a reusable Skill, Agent, Wrapper, or Plugin'
  },
  {
    lessonsCount: (count: number) => `agent 记录的经验（${count}）`,
    memory: '记忆',
    withProjectMemoryEnabledPhiSummarizesCompletedProject:
      '开启项目记忆后，Phi 会在后台用当前会话的模型总结这个项目里已结束的对话，并在之后的新会话里提供这份总结。总结只保存在这台电脑上，远程项目也一样，不会写到服务器。设置对新会话生效。',
    allowingTheAgentToRecordLessonsLetsIt:
      '“允许 agent 记录经验”会让 agent 在工作中主动记下项目约定、非显而易见的修复等经验。每条经验都可以在这里查看和删除。',
    noProjectsYet: '还没有项目',
    remoteProject: '远程项目',
    localProject: '本地项目',
    collapse: '收起',
    viewMemory: '查看记忆',
    projectMemory: '项目记忆',
    allowTheAgentToRecordLessons: '允许 agent 记录经验',
    noMemoryYetWhenEnabledPhiGeneratesA:
      '还没有记忆。开启后，项目里的对话结束并空闲一段时间，下次新建会话时会在后台生成总结。',
    conversationSummary: '对话总结',
    updatedValue: (value0: unknown) => ` · 更新于 ${value0}`,
    updatedAt: (value0: string) => `更新于 ${value0}`,
    deleteThisLesson: '删除这条经验',
    clearingMemoryExcludesExistingConversationsFromFutureSummaries:
      '清空后，已有对话不会再被总结；只有之后的对话会形成新记忆。',
    cancel: '取消',
    confirmClear: '确认清空',
    clearMemory: '清空记忆',
    memoryLayers: '记忆层级',
    empiricalTab: '实证发现',
    empiricalTabCount: (count: number) => `实证发现（${count}）`,
    proceduralTab: '操作经验',
    proceduralTabCount: (count: number) => `操作经验（${count}）`,
    noEmpiricalFindings: '尚未记录实证发现或数据集事实。',
    noProceduralLessons: '尚未记录流程或环境经验。',
    empiricalKind: (kind: EmpiricalMemoryKind) => EMPIRICAL_KIND_ZH[kind],
    empiricalStatus: (status: EmpiricalMemoryStatus) => EMPIRICAL_STATUS_ZH[status],
    staleSourceLabel: '源文件已变更',
    staleSourceTooltip: (paths: readonly string[]) =>
      `自记录以来，以下关联证据文件已变更或缺失：${paths.join('、')}。建议重新验证后再采信此发现。`,
    evidenceLabel: '证据文件',
    deleteEmpiricalFinding: '删除发现',
    globalControlsTitle: '全局记忆策略',
    globalEnableMemory: '全局启用项目记忆',
    globalEnableMemoryHint:
      '关闭后可一键暂停所有项目的记忆注入与后台总结，同时保留各项目原有开关配置；对新会话生效。',
    globalPausedBanner:
      '项目记忆已全局暂停：之后的新会话不会读取或写入任何项目记忆，恢复开关即可还原下方各项目的配置。',
    defaultNewProjectMemory: '新建项目默认开启记忆',
    defaultNewProjectMemoryHint: '控制新建本地或远程项目时记忆开关的初始状态。',
    enabledSummary: (enabled: number, total: number) => `已开启 ${enabled} / ${total}`,
    searchProjectsPlaceholder: '按项目名称或路径筛选…',
    filterAll: (count: number) => `全部（${count}）`,
    filterEnabled: (count: number) => `已开启（${count}）`,
    filterDisabled: (count: number) => `已关闭（${count}）`,
    filterLocal: (count: number) => `本地（${count}）`,
    filterRemote: (count: number) => `远程（${count}）`,
    selectAllVisible: '全选当前列表',
    selectedCount: (count: number) => `已选 ${count} 项`,
    batchEnable: (count: number) => `批量开启（${count}）`,
    batchDisable: (count: number) => `批量关闭（${count}）`,
    batchClear: (count: number) => `批量清空（${count}）`,
    batchClearConfirm: (count: number) =>
      `确认清空已选 ${count} 个项目的历史记忆？已有对话不会再被重新总结。`,
    batchClearedSuccess: (count: number) => `已清空 ${count} 个项目的历史记忆。`,
    batchClearPartialError: (cleared: number, failed: number) =>
      `已清空 ${cleared} 个项目，${failed} 个项目清空失败。`,
    noMatchingProjects: '没有符合当前筛选条件的项目。',
    pausedGloballyChip: '已全局暂停',
    selectProjectAria: (name: string) => `选择 ${name}`,
    pageRangeSummary: (start: number, end: number, total: number) =>
      `第 ${start}–${end} 项，共 ${total} 项`,
    backToMemoryList: '返回项目列表',
    promoteToCapability: '提升为技能 / 智能体',
    promoteToCapabilityTooltip:
      '在项目对话中预填 /learn，将此条经验评估并提升为可复用的 Skill、Agent、Wrapper 或 Plugin'
  }
)
