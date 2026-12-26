import type { HighlightRange } from '../../../../../shared/searchTypes'

export interface PaletteCommandItem {
  id: string
  label: string
  keywords: string[]
  shortcut?: string
  run: () => void | Promise<void>
}

export interface MatchedPaletteCommand {
  command: PaletteCommandItem
  labelHighlights: HighlightRange[]
  score: number
}

function normalize(value: string): string {
  return value.normalize('NFKC').toLocaleLowerCase()
}

function mergeHighlightRanges(ranges: HighlightRange[]): HighlightRange[] {
  if (ranges.length <= 1) return ranges
  ranges.sort((a, b) => a.start - b.start || a.end - b.end)
  const merged: HighlightRange[] = [{ start: ranges[0].start, end: ranges[0].end }]
  for (let i = 1; i < ranges.length; i += 1) {
    const prev = merged[merged.length - 1]
    const next = ranges[i]
    if (next.start <= prev.end) {
      if (next.end > prev.end) prev.end = next.end
    } else {
      merged.push({ start: next.start, end: next.end })
    }
  }
  return merged
}

export function filterPaletteCommands(
  commands: readonly PaletteCommandItem[],
  rawQuery: string
): MatchedPaletteCommand[] {
  const trimmed = normalize(rawQuery).trim()
  if (!trimmed) {
    return commands.map((command) => ({
      command,
      labelHighlights: [],
      score: 1
    }))
  }

  const terms = Array.from(new Set(trimmed.split(/\s+/).filter(Boolean)))
  const matched: MatchedPaletteCommand[] = []

  for (const command of commands) {
    const normalizedLabel = normalize(command.label)
    const combined = `${normalizedLabel} ${command.keywords.map(normalize).join(' ')}`
    if (!terms.every((term) => combined.includes(term))) continue

    const labelHighlights: HighlightRange[] = []
    let score = 1
    for (const term of terms) {
      const idx = normalizedLabel.indexOf(term)
      if (idx !== -1) {
        score += idx === 0 ? 3 : 2
        labelHighlights.push({ start: idx, end: idx + term.length })
      } else {
        score += 0.8
      }
    }

    matched.push({ command, labelHighlights: mergeHighlightRanges(labelHighlights), score })
  }

  return matched.sort((a, b) => b.score - a.score)
}
