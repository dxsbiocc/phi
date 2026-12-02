export type InteractionPreviewPage = {
  readonly title: string
  readonly body: string
  readonly kind: 'markdown' | 'code'
}

const RAW_DIFF_HEADER = /^--- [^\n]+\n\+\+\+ [^\n]+/u
const BACKTICK_FENCE_OPEN = /^\s{0,3}(`{3,})[^`]*$/u
const TILDE_FENCE_OPEN = /^\s{0,3}(~{3,}).*$/u
const SECTION_HEADING = /^#{1,2}[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/u

type ActiveFence = {
  readonly char: '`' | '~'
  readonly length: number
}

type RawSection = {
  readonly title: string
  readonly lines: string[]
}

function openingFence(line: string): ActiveFence | null {
  const backtickMatch = BACKTICK_FENCE_OPEN.exec(line)
  if (backtickMatch?.[1]) {
    return { char: '`', length: backtickMatch[1].length }
  }
  const tildeMatch = TILDE_FENCE_OPEN.exec(line)
  if (tildeMatch?.[1]) {
    return { char: '~', length: tildeMatch[1].length }
  }
  return null
}

function closesFence(line: string, fence: ActiveFence): boolean {
  const trimmed = line.trim()
  if (trimmed.length < fence.length) return false
  for (let index = 0; index < trimmed.length; index += 1) {
    if (trimmed[index] !== fence.char) return false
  }
  return true
}

function isRawDiff(text: string): boolean {
  return text.startsWith('diff --git ') || RAW_DIFF_HEADER.test(text)
}

function appendLine(introLines: string[], sections: RawSection[], line: string): void {
  const current = sections[sections.length - 1]
  if (current) current.lines.push(line)
  else introLines.push(line)
}

function splitMarkdownSections(lines: readonly string[]): {
  introLines: string[]
  sections: RawSection[]
} {
  const introLines: string[] = []
  const sections: RawSection[] = []
  let fence: ActiveFence | null = null

  for (const line of lines) {
    if (fence) {
      if (closesFence(line, fence)) fence = null
      appendLine(introLines, sections, line)
      continue
    }

    const opened = openingFence(line)
    if (opened) {
      fence = opened
      appendLine(introLines, sections, line)
      continue
    }

    const headingMatch = SECTION_HEADING.exec(line)
    if (headingMatch?.[1]) {
      sections.push({ title: headingMatch[1].trim(), lines: [] })
      continue
    }

    appendLine(introLines, sections, line)
  }

  return { introLines, sections }
}

export function parseInteractionPreviewPages(preview: string): InteractionPreviewPage[] {
  const trimmed = preview.replace(/\r\n?/gu, '\n').trim()
  if (!trimmed) return []

  if (isRawDiff(trimmed)) {
    return [{ title: '', body: trimmed, kind: 'code' }]
  }

  const { introLines, sections } = splitMarkdownSections(trimmed.split('\n'))
  if (sections.length === 0) {
    return [{ title: '', body: trimmed, kind: 'markdown' }]
  }

  const pages: InteractionPreviewPage[] = []
  const introBody = introLines.join('\n').trim()
  if (introBody) {
    pages.push({ title: '', body: introBody, kind: 'markdown' })
  }

  for (const section of sections) {
    const body = section.lines.join('\n').trim()
    if (!body) continue
    pages.push({ title: section.title, body, kind: 'markdown' })
  }

  if (pages.length === 0) {
    if (sections.length === 1) {
      return [{ title: sections[0]!.title, body: '', kind: 'markdown' }]
    }
    return [{ title: '', body: trimmed, kind: 'markdown' }]
  }

  return pages
}
