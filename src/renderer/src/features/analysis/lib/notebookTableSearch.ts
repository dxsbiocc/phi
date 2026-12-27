import {
  buildBigramPostingCorpus,
  queryBigramPostingCorpus,
  queryBigramPostingIndices,
  type BigramPostingCorpus
} from '../../../lib/fastSubstringFilter'
import type { ParsedHtmlTable } from './notebookHtmlTable'

const tableCorpusCache = new WeakMap<ParsedHtmlTable, BigramPostingCorpus<string[]>>()

function getNotebookTableCorpus(table: ParsedHtmlTable): BigramPostingCorpus<string[]> {
  let corpus = tableCorpusCache.get(table)
  if (!corpus) {
    const columnCount = table.headers.length
    corpus = buildBigramPostingCorpus(table.rows, (row) => {
      let haystack = ''
      for (let c = 0; c < columnCount; c += 1) {
        if (c > 0) haystack += '\n'
        const cell = row[c]
        if (cell) haystack += cell.toLowerCase()
      }
      return haystack
    })
    tableCorpusCache.set(table, corpus)
  }
  return corpus
}

/**
 * Filters parsed DataFrame HTML table rows using a lazily constructed per-table
 * `BigramPostingCorpus`. Avoids eager `rows * cols` `.toLowerCase()` allocations on mount
 * while preserving exact visible-column matching when columns are hidden.
 */
export function filterNotebookTableRows(
  table: ParsedHtmlTable | null,
  query: string,
  visibleColumnIndexes: readonly number[]
): string[][] {
  if (!table) return []
  const normalizedQuery = query.trim().toLowerCase()
  if (!normalizedQuery) return table.rows
  if (visibleColumnIndexes.length === 0) return []

  const corpus = getNotebookTableCorpus(table)
  const allColumnsVisible = visibleColumnIndexes.length === table.headers.length
  if (allColumnsVisible && !normalizedQuery.includes('\n') && !normalizedQuery.includes('\r')) {
    return queryBigramPostingCorpus(corpus, normalizedQuery)
  }

  const candidateIndices = queryBigramPostingIndices(corpus, normalizedQuery)
  if (candidateIndices.length === 0) return []

  const matched: string[][] = []
  for (let i = 0; i < candidateIndices.length; i += 1) {
    const row = table.rows[candidateIndices[i]]
    for (let c = 0; c < visibleColumnIndexes.length; c += 1) {
      const cell = row?.[visibleColumnIndexes[c]]
      if (cell && cell.toLowerCase().includes(normalizedQuery)) {
        matched.push(row)
        break
      }
    }
  }
  return matched
}
