const maxVisibleLines = 48
const maxVisibleChars = 5000

export type FoldedOutput = {
  isFoldable: boolean
  previewText: string
  totalLines: number
}

function countNewlines(text: string, startIndex = 0): number {
  let count = 0
  let pos = startIndex
  while (pos < text.length) {
    const nl = text.indexOf('\n', pos)
    if (nl === -1) break
    count += 1
    pos = nl + 1
  }
  return count
}

export function foldedOutput(text: string): FoldedOutput {
  let pos = 0
  let linesFound = 0
  let cutIndex = text.length
  while (linesFound < maxVisibleLines && pos <= text.length) {
    const nl = text.indexOf('\n', pos)
    if (nl === -1) {
      linesFound += 1
      cutIndex = text.length
      pos = text.length + 1
      break
    }
    linesFound += 1
    if (linesFound === maxVisibleLines) {
      cutIndex = nl > 0 && text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl
      pos = nl + 1
      break
    }
    pos = nl + 1
  }

  const hasMoreLines = pos <= text.length
  const totalLines = hasMoreLines ? linesFound + 1 + countNewlines(text, pos) : linesFound
  const isFoldable = totalLines > maxVisibleLines || text.length > maxVisibleChars
  if (!isFoldable) {
    return { isFoldable: false, previewText: text, totalLines }
  }

  const rawLinePreview = text.slice(0, cutIndex)
  const linePreview = rawLinePreview.includes('\r')
    ? rawLinePreview.replace(/\r\n/g, '\n')
    : rawLinePreview
  const previewText =
    linePreview.length > maxVisibleChars
      ? `${linePreview.slice(0, maxVisibleChars)}\n...`
      : linePreview
  return { isFoldable: true, previewText, totalLines }
}
