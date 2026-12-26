import { mergeHighlightRanges, type HighlightRange } from '../../../../../shared/searchTypes'
import { computeAsciiSearchMask } from '../../../lib/fastSubstringFilter'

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

interface PreparedPaletteCommand {
  command: PaletteCommandItem
  rawLabel: string
  normalizedLabel: string
  combined: string
  asciiMask: number
  defaultMatch: MatchedPaletteCommand
}

const preparedCommandCache = new WeakMap<readonly PaletteCommandItem[], PreparedPaletteCommand[]>()

function normalize(value: string): string {
  return value.normalize('NFKC').toLocaleLowerCase()
}

function compileCommand(command: PaletteCommandItem): PreparedPaletteCommand {
  const normalizedLabel = normalize(command.label)
  const combined =
    command.keywords.length > 0
      ? `${normalizedLabel}\n${command.keywords.map(normalize).join('\n')}`
      : normalizedLabel
  return {
    command,
    rawLabel: command.label,
    normalizedLabel,
    combined,
    asciiMask: computeAsciiSearchMask(combined),
    defaultMatch: {
      command,
      labelHighlights: [],
      score: 1
    }
  }
}

function getPreparedCommands(
  commands: readonly PaletteCommandItem[]
): readonly PreparedPaletteCommand[] {
  let cached = preparedCommandCache.get(commands)
  if (cached && cached.length === commands.length) {
    let valid = true
    for (let i = 0; i < commands.length; i += 1) {
      if (cached[i].command !== commands[i] || cached[i].rawLabel !== commands[i].label) {
        valid = false
        break
      }
    }
    if (valid) return cached
  }
  cached = commands.map(compileCommand)
  preparedCommandCache.set(commands, cached)
  return cached
}

export function filterPaletteCommands(
  commands: readonly PaletteCommandItem[],
  rawQuery: string
): MatchedPaletteCommand[] {
  if (commands.length === 0) return []
  const prepared = getPreparedCommands(commands)
  const trimmed = normalize(rawQuery).trim()
  if (!trimmed) {
    const all = new Array<MatchedPaletteCommand>(prepared.length)
    for (let i = 0; i < prepared.length; i += 1) {
      all[i] = prepared[i].defaultMatch
    }
    return all
  }

  const terms: string[] = []
  let queryMask = 0
  for (const rawTerm of trimmed.split(/\s+/)) {
    if (!rawTerm || terms.includes(rawTerm)) continue
    terms.push(rawTerm)
    queryMask |= computeAsciiSearchMask(rawTerm)
  }

  const matched: MatchedPaletteCommand[] = []
  for (let i = 0; i < prepared.length; i += 1) {
    const entry = prepared[i]
    if ((entry.asciiMask & queryMask) !== queryMask) continue

    let allFound = true
    for (let t = 0; t < terms.length; t += 1) {
      if (!entry.combined.includes(terms[t])) {
        allFound = false
        break
      }
    }
    if (!allFound) continue

    const labelHighlights: HighlightRange[] = []
    let score = 1
    for (let t = 0; t < terms.length; t += 1) {
      const term = terms[t]
      const idx = entry.normalizedLabel.indexOf(term)
      if (idx !== -1) {
        score += idx === 0 ? 3 : 2
        labelHighlights.push({ start: idx, end: idx + term.length })
      } else {
        score += 0.8
      }
    }

    matched.push({
      command: entry.command,
      labelHighlights: mergeHighlightRanges(labelHighlights),
      score
    })
  }

  return matched.sort((a, b) => b.score - a.score)
}
