import type { UiLanguage } from './uiLanguage'

export type ToolApprovalCapabilityKind = 'plugin' | 'wrapper' | 'mcp' | 'skill' | 'external_skill'
export type ToolApprovalCapabilityAction = 'install' | 'enable'

export interface ToolApprovalCapabilityMetadata {
  kind: ToolApprovalCapabilityKind
  action: ToolApprovalCapabilityAction
}

const VALID_KINDS = new Set<string>(['plugin', 'wrapper', 'mcp', 'skill', 'external_skill'])
const VALID_ACTIONS = new Set<string>(['install', 'enable'])

const SUMMARY_KIND_MAP: Readonly<Record<string, ToolApprovalCapabilityKind>> = {
  plugin: 'plugin',
  wrapper: 'wrapper',
  connector: 'mcp',
  skill: 'skill'
}

export function isToolApprovalCapabilityMetadata(
  value: unknown
): value is ToolApprovalCapabilityMetadata {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as { kind?: unknown; action?: unknown }
  return (
    typeof record.kind === 'string' &&
    VALID_KINDS.has(record.kind) &&
    typeof record.action === 'string' &&
    VALID_ACTIONS.has(record.action)
  )
}

export function inferCapabilityInstallMetadata(
  summary: string
): ToolApprovalCapabilityMetadata | undefined {
  const firstLine = summary
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean)
  if (!firstLine) return undefined
  const match = /^(Install|Enable)\s+(Plugin|Wrapper|Connector|Skill):/i.exec(firstLine)
  if (match) {
    const kind = SUMMARY_KIND_MAP[match[2].toLowerCase()]
    if (kind) {
      return {
        kind,
        action: match[1].toLowerCase() === 'enable' ? 'enable' : 'install'
      }
    }
  }
  if (/^允许从 GitHub \S+ 安装外部技能 /.test(firstLine)) {
    return { kind: 'external_skill', action: 'install' }
  }
  return undefined
}

export function formatCapabilityInstallTitle(
  meta: ToolApprovalCapabilityMetadata,
  language: UiLanguage
): string {
  if (language === 'en') {
    const verb = meta.action === 'enable' ? 'Enable' : 'Install'
    switch (meta.kind) {
      case 'plugin':
        return `${verb} Plugin`
      case 'wrapper':
        return `${verb} Wrapper`
      case 'mcp':
        return `${verb} MCP Connector`
      case 'skill':
        return `${verb} Skill`
      case 'external_skill':
        return `${verb} Third-Party Skill`
    }
  }
  const verb = meta.action === 'enable' ? '启用' : '安装'
  switch (meta.kind) {
    case 'plugin':
      return `${verb}插件`
    case 'wrapper':
      return `${verb} Wrapper`
    case 'mcp':
      return `${verb} MCP 连接器`
    case 'skill':
      return `${verb}技能`
    case 'external_skill':
      return `${verb}第三方技能`
  }
}

export function formatCapabilityApprovalLabel(
  toolName: string,
  summary: string | undefined,
  language: UiLanguage,
  metadata?: ToolApprovalCapabilityMetadata
): string | undefined {
  if (toolName === 'capability_install') {
    const resolved = metadata ?? (summary ? inferCapabilityInstallMetadata(summary) : undefined)
    if (resolved) return formatCapabilityInstallTitle(resolved, language)
    return language === 'en' ? 'Install capability' : '安装功能模块'
  }
  if (toolName === 'find_skills') {
    return language === 'en' ? 'Search external skills (unverified)' : '搜索外部技能（未验证）'
  }
  return undefined
}
