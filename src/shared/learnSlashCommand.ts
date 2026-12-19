export interface LearnSlashCommandResult {
  matched: boolean
  prompt: string
  focusTopic?: string
}

const LEARN_COMMAND_BODY_RE = /^\/learn(?:\s+([\s\S]+))?$/u
const FILE_REFERENCE_HEADER_RE = /^[ \t]*(?:引用文件\s*[：:]|Referenced files\s*:)[ \t]*(.*)$/iu
const FILE_REFERENCE_BULLET_RE = /^[ \t]*(?:[-*•])[ \t]+\S.*$/u

const BASE_LEARN_PROMPT = [
  '$learn',
  '请对当前会话的真实成败轨迹进行复盘与三层经验路由内化：',
  '1. 对照本轮真实工具输出、验证通过的脚本/产物与 failureHistory 排障诊断，过滤未验证猜测与引擎底层噪音；',
  '2. 按三层认识论路由（Tier 1 项目特异事实与避坑约定 → Project Memory learned.md / 实证记忆；Tier 2 跨项目可复用方法论与 Anti-patterns 踩坑反例 → SKILL.md；Tier 3 固定契约可复现标准管线 → 结构化封装提案并引导调用 $create-wrapper）整理候选清单；',
  '3. 先通过 ask_user_question 向我展示候选清单并确认落盘目标与作用域，确认前绝不静默修改全局或项目文件。'
].join('\n')

interface SplitFileReferencesResult {
  headerBlock: string
  body: string
}

function skipBlankLines(lines: string[], startIndex: number): number {
  let index = startIndex
  while (index < lines.length && lines[index]?.trim() === '') index += 1
  return index
}

function splitLeadingFileReferences(rawInput: string): SplitFileReferencesResult | null {
  const lines = rawInput.split(/\r?\n/)
  let lineIndex = skipBlankLines(lines, 0)

  const firstLine = lines[lineIndex]
  if (firstLine === undefined) return null

  const headerMatch = FILE_REFERENCE_HEADER_RE.exec(firstLine)
  if (!headerMatch) return null

  const hasInlineRefs = Boolean(headerMatch[1]?.trim())
  lineIndex += 1

  let bulletCount = 0
  while (lineIndex < lines.length && FILE_REFERENCE_BULLET_RE.test(lines[lineIndex] ?? '')) {
    bulletCount += 1
    lineIndex += 1
  }

  if (!hasInlineRefs && bulletCount === 0) return null

  const headerEndLine = lineIndex
  lineIndex = skipBlankLines(lines, lineIndex)
  if (lineIndex >= lines.length) return null

  const headerBlock = lines.slice(0, headerEndLine).join('\n').trim()
  const body = lines.slice(lineIndex).join('\n')
  return { headerBlock, body }
}

export function expandLearnSlashCommand(rawInput: string): LearnSlashCommandResult {
  if (typeof rawInput !== 'string' || rawInput.length === 0) {
    return { matched: false, prompt: rawInput ?? '' }
  }

  const splitRefs = splitLeadingFileReferences(rawInput)
  const candidateBody = (splitRefs ? splitRefs.body : rawInput).trim()

  const match = LEARN_COMMAND_BODY_RE.exec(candidateBody)
  if (!match) {
    return { matched: false, prompt: rawInput }
  }

  const focusTopic = match[1]?.trim()
  const expandedBody = focusTopic
    ? `${BASE_LEARN_PROMPT}\n\n重点复盘范围：${focusTopic}`
    : BASE_LEARN_PROMPT

  const finalPrompt = splitRefs ? `${splitRefs.headerBlock}\n${expandedBody}` : expandedBody

  return focusTopic
    ? { matched: true, prompt: finalPrompt, focusTopic }
    : { matched: true, prompt: finalPrompt }
}
