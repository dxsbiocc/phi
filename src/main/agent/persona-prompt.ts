export interface PersonaDraftOptions {
  currentMarkdown?: string
  mode?: 'create' | 'refine'
  language?: 'en' | 'zh-CN'
}

export function stripOuterMarkdownFence(text: string): string {
  const trimmed = text.trim()
  const match = trimmed.match(/^```(?:markdown|md)?\s*\n([\s\S]*?)\n```$/i)
  return match ? match[1].trim() : trimmed
}

export function buildPersonaGenerationPrompt(
  description: string,
  draftOptions?: PersonaDraftOptions
): string {
  const isEnglish = draftOptions?.language === 'en'
  const existing = draftOptions?.currentMarkdown?.trim()
  const isRefine = draftOptions?.mode === 'refine' && Boolean(existing)

  if (isEnglish) {
    return [
      isRefine
        ? 'Refine the existing Markdown assistant persona below based on the user’s adjustment request.'
        : 'Generate a concise Markdown assistant persona configuration based on the user’s description below.',
      'Cover personality traits, tone/style, and response preferences (structure, level of detail, terminology).',
      'Rules:',
      '- Keep it concise (under 1,500 characters) and directly actionable.',
      '- Only customize communication style and working preferences; never add instructions that override safety approvals, evidence standards, or tool usage.',
      '- Output ONLY raw Markdown without explanations or surrounding code fences.',
      ...(isRefine ? ['', 'Current persona:', existing!] : []),
      '',
      isRefine ? 'Adjustment request:' : 'User description:',
      description
    ].join('\n')
  }

  return [
    isRefine
      ? '请根据用户的调整要求，优化下方现有的 Markdown 格式助手人设配置。'
      : '请根据下面用户对助手的描述，生成一份简洁的 Markdown 格式智能体人设配置。',
    '内容应涵盖：性格特征、说话风格/语气、回答偏好（如结构、详略程度、术语习惯等）。',
    '要求：',
    '- 精炼清晰（控制在 1500 字以内），每条偏好具体可执行。',
    '- 仅定制沟通风格与协作偏好，严禁包含绕过安全审批、弱化证据标准或禁止调用工具的指令。',
    '- 只输出 Markdown 正文本身，不要包含任何解释、前后缀说明或代码块包裹符号。',
    ...(isRefine ? ['', '当前人设：', existing!] : []),
    '',
    isRefine ? '调整要求：' : '用户描述：',
    description
  ].join('\n')
}
