export interface PromoteMemoryPromptInput {
  readonly projectName: string
  readonly kind: 'procedural' | 'empirical'
  readonly text: string
  readonly evidencePaths?: readonly string[]
  readonly stalePaths?: readonly string[]
}

function normalizeSingleLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/**
 * Build a `/learn` slash-command draft that quotes a verified project memory entry
 * so the user can review and send it in a project chat to promote it into a reusable
 * Skill, Agent, Wrapper proposal, or Plugin.
 */
export function buildPromoteMemoryPrompt(input: PromoteMemoryPromptInput): string {
  const cleanedProjectName = normalizeSingleLine(input.projectName)
  const cleanedText = normalizeSingleLine(input.text)
  const kindLabel = input.kind === 'procedural' ? '程序经验 (learned.md)' : '实证结论 (empirical)'
  const lines = [
    `/learn 请评估将以下来自项目「${cleanedProjectName}」的${kindLabel}提升为跨项目可复用能力（Skill / Agent / Wrapper / Plugin）：`,
    `- 原始经验：${cleanedText}`
  ]
  const evidence = (input.evidencePaths ?? []).map((item) => item.trim()).filter(Boolean)
  if (evidence.length > 0) {
    lines.push(`- 关联证据路径：${evidence.join(', ')}`)
  }
  const stale = (input.stalePaths ?? []).map((item) => item.trim()).filter(Boolean)
  if (stale.length > 0) {
    lines.push(`- 注意（以下证据文件已变更，提升前请先核验）：${stale.join(', ')}`)
  }
  lines.push('请先判断是否具备跨项目复用价值，再通过 ask_user_question 确认目标类型与落盘作用域。')
  return lines.join('\n')
}
