const INPUT_FILE_REFERENCE_LABELS = ['引用文件：', 'Referenced files:'] as const
const INPUT_FILE_REFERENCE_BULLET_PATTERN = /^\s*-\s*`[^`]+`\s*$/
const PHI_PROTOCOL_BLOCK_PATTERN = /<(phi_[a-z][a-z0-9_]*)(?:\s+[^<>]*)?>[\s\S]*?<\/\1\s*>/gi
const PHI_PROTOCOL_SELF_CLOSING_PATTERN = /<phi_[a-z][a-z0-9_]*(?:\s+[^<>]*?)?\/>/gi
const PHI_PROTOCOL_TRUNCATED_BLOCK_PATTERN =
  /(?:^|\r?\n)\s*<phi_[a-z][a-z0-9_]*(?:\s+[^<>]*)?>\r?\n[\s\S]*$/i

export function messageContentTitleText(content: string | null | undefined): string {
  if (!content) return ''

  // Older sessions or truncated titles may carry complete or truncated `<phi_*>` protocol blocks.
  const instructionStart = content.indexOf('<phi_next_action_instruction>')
  const truncatedContent = instructionStart >= 0 ? content.slice(0, instructionStart) : content
  const visibleContent = truncatedContent
    .replace(PHI_PROTOCOL_BLOCK_PATTERN, ' ')
    .replace(PHI_PROTOCOL_SELF_CLOSING_PATTERN, ' ')
    .replace(PHI_PROTOCOL_TRUNCATED_BLOCK_PATTERN, ' ')
  const bodyLines: string[] = []
  const lines = visibleContent.split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (INPUT_FILE_REFERENCE_LABELS.some((label) => line.trim().startsWith(label))) {
      while (
        index + 1 < lines.length &&
        INPUT_FILE_REFERENCE_BULLET_PATTERN.test(lines[index + 1])
      ) {
        index += 1
      }
      continue
    }
    bodyLines.push(line)
  }

  return bodyLines.join('\n').replace(/\s+/g, ' ').trim()
}
