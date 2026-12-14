import { defineCopy } from './i18n'

const english = {
  protocolTitles: {
    phi_capabilities: 'Capabilities',
    phi_task_candidates: 'Task Candidates',
    phi_live_resource_snapshot: 'Runtime Resource Snapshot',
    phi_capability_hint: 'Capability Hint',
    phi_agents: 'Available Specialists',
    phi_runtime_environments: 'Runtime Environments',
    phi_notebook_runtime: 'Notebook Runtime',
    phi_recovery_context: 'Recovery Context',
    phi_steer: 'Steering Instruction',
    phi_agent_run_finished: 'Subagent Finished',
    phi_plan_run_finished: 'Plan Run Finished',
    phi_shell_jobs_finished: 'Shell Jobs Finished',
    phi_wrapper_run_finished: 'Wrapper Run Finished',
    phi_research_plan_paused: 'Research Plan Paused'
  },
  capabilitySections: {
    mcp: 'MCP',
    wrappers: 'Wrappers',
    skills: 'Skills',
    specialists: 'Specialists',
    other: 'Other'
  },
  capabilityStatus: {
    native: 'Native',
    activate: 'On demand',
    unavailable: 'Unavailable'
  },
  itemCount: (count: number) => `${count} ${count === 1 ? 'item' : 'items'}`,
  lineCount: (count: number) => `${count} ${count === 1 ? 'line' : 'lines'}`,
  expandBlock: (title: string) => `Expand ${title}`,
  collapseBlock: (title: string) => `Collapse ${title}`
} as const

export const phiProtocolCopy = defineCopy(english, {
  protocolTitles: {
    phi_capabilities: '能力清单',
    phi_task_candidates: '任务推荐能力',
    phi_live_resource_snapshot: '运行时资源快照',
    phi_capability_hint: '能力提示',
    phi_agents: '可用专家智能体',
    phi_runtime_environments: '运行环境',
    phi_notebook_runtime: 'Notebook 运行时',
    phi_recovery_context: '恢复上下文',
    phi_steer: '运行中引导',
    phi_agent_run_finished: '子智能体完成通知',
    phi_plan_run_finished: '计划运行完成通知',
    phi_shell_jobs_finished: '终端任务完成通知',
    phi_wrapper_run_finished: '流程任务完成通知',
    phi_research_plan_paused: '研究计划暂停通知'
  },
  capabilitySections: {
    mcp: 'MCP 工具',
    wrappers: 'Wrappers',
    skills: 'Skills',
    specialists: '专家智能体',
    other: '其他'
  },
  capabilityStatus: {
    native: '直连',
    activate: '按需激活',
    unavailable: '不可用'
  },
  itemCount: (count) => `${count} 项`,
  lineCount: (count) => `${count} 行`,
  expandBlock: (title) => `展开${title}`,
  collapseBlock: (title) => `收起${title}`
})

export function phiProtocolBlockTitle(tag: string): string {
  const normalized = tag.toLowerCase()
  const titles = phiProtocolCopy.protocolTitles as Record<string, string>
  if (normalized in titles) return titles[normalized]
  return normalized
    .replace(/^phi_/, '')
    .split('_')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}
