import { getUiLanguage } from '../../../lib/i18n'

const MISSING_REMOTE_TOOL_PREFIX = '该 agent 在远程项目中缺少：'

export function summarizeAgentDiagnostics(
  diagnostics: readonly string[] | undefined,
  language: 'en' | 'zh-CN' = getUiLanguage()
): string[] {
  if (!diagnostics?.length) return []
  const missingTools: string[] = []
  const other: string[] = []
  for (const message of diagnostics) {
    if (message.startsWith(MISSING_REMOTE_TOOL_PREFIX)) {
      const tool = message.slice(MISSING_REMOTE_TOOL_PREFIX.length).trim()
      if (tool) missingTools.push(tool)
    } else {
      other.push(message)
    }
  }
  if (missingTools.length <= 1) return [...diagnostics]
  const summary =
    missingTools.length <= 3
      ? `${MISSING_REMOTE_TOOL_PREFIX}${missingTools.join(language === 'en' ? ', ' : '、')}`
      : language === 'en'
        ? `${MISSING_REMOTE_TOOL_PREFIX}${missingTools.slice(0, 2).join(', ')} (+${missingTools.length - 2} more)`
        : `${MISSING_REMOTE_TOOL_PREFIX}${missingTools.slice(0, 2).join('、')} 等 ${missingTools.length} 项工具`
  return [...other, summary]
}
