type DiffScanState = {
  added: number
  removed: number
  hasOldFileHeader: boolean
  hasFileHeaders: boolean
  oldLinesLeft: number
  newLinesLeft: number
  hunkAdded: number
  hunkRemoved: number
  inHunk: boolean
}

function advanceHunkLine(state: DiffScanState, line: string): void {
  if (line.startsWith('\\ No newline at end of file')) return
  if (line.startsWith(' ')) {
    state.oldLinesLeft -= 1
    state.newLinesLeft -= 1
  } else if (line.startsWith('+')) {
    state.newLinesLeft -= 1
    state.hunkAdded += 1
  } else if (line.startsWith('-')) {
    state.oldLinesLeft -= 1
    state.hunkRemoved += 1
  } else {
    state.inHunk = false
    return
  }
  if (state.oldLinesLeft < 0 || state.newLinesLeft < 0) {
    state.inHunk = false
    return
  }
  if (state.oldLinesLeft === 0 && state.newLinesLeft === 0) {
    state.added += state.hunkAdded
    state.removed += state.hunkRemoved
    state.inHunk = false
  }
}

const HUNK_HEADER_RE = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/

export function diffStat(output: string): { added: number; removed: number } | null {
  if (!output.includes('--- ') || !output.includes('+++ ') || !output.includes('@@ -')) {
    return null
  }
  const state: DiffScanState = {
    added: 0,
    removed: 0,
    hasOldFileHeader: false,
    hasFileHeaders: false,
    oldLinesLeft: 0,
    newLinesLeft: 0,
    hunkAdded: 0,
    hunkRemoved: 0,
    inHunk: false
  }

  for (const line of output.split(/\r?\n/)) {
    if (state.inHunk) {
      advanceHunkLine(state, line)
      if (state.inHunk) continue
    }
    if (line.startsWith('--- ')) {
      state.hasOldFileHeader = true
      state.hasFileHeaders = false
      continue
    }
    if (line.startsWith('+++ ')) {
      state.hasFileHeaders = state.hasOldFileHeader
      continue
    }
    const hunk = state.hasFileHeaders ? HUNK_HEADER_RE.exec(line) : null
    if (!hunk) continue
    state.oldLinesLeft = hunk[1] === undefined ? 1 : Number(hunk[1])
    state.newLinesLeft = hunk[2] === undefined ? 1 : Number(hunk[2])
    state.hunkAdded = 0
    state.hunkRemoved = 0
    state.inHunk = state.oldLinesLeft + state.newLinesLeft > 0
  }
  return state.added || state.removed ? { added: state.added, removed: state.removed } : null
}
