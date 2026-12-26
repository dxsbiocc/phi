import { useCallback, useMemo, useState } from 'react'
import { computeAsciiSearchMask } from '../../lib/fastSubstringFilter'
import {
  findActiveInputInvocationReference,
  formatPromptAgentReference,
  formatSkillPromptReference,
  removeInputInvocationReferenceRange,
  uniqueEnabledInputSkills,
  type InputReferenceCursor,
  type InputReferenceKeyboardEvent
} from '../../lib/inputReferences'
import type { PromptAgentSummary, SkillSummary } from '../../types'
import type {
  InputInvocationReferenceCandidate,
  InputInvocationReferenceMenuState
} from './InputInvocationReferenceMenu'

type UseInputInvocationReferenceMenuOptions = {
  input: string
  skills: readonly SkillSummary[]
  promptAgents: readonly PromptAgentSummary[]
  onInsertReference: (body: string, referenceText: string, cursor: number) => void
}

type UseInputInvocationReferenceMenuResult = {
  menuState: InputInvocationReferenceMenuState | null
  highlightedIndex: number
  onHighlight: (index: number) => void
  onInputChanged: (inputElement: InputReferenceCursor | null) => void
  onInputCursorChanged: (inputElement: InputReferenceCursor | null) => void
  onKeyDown: (event: InputReferenceKeyboardEvent) => boolean
  onSelect: (candidate: InputInvocationReferenceCandidate) => void
}

export interface PreparedInvocationEntry {
  candidate: InputInvocationReferenceCandidate
  lowerName: string
  asciiMask: number
}

export interface PreparedInvocationCorpus {
  entries: readonly PreparedInvocationEntry[]
  allCandidates: InputInvocationReferenceCandidate[]
  charPostings: Map<number, Int32Array>
  bigramPostings: Map<number, Int32Array>
  queryCache: Map<string, InputInvocationReferenceCandidate[]>
}

const DEFAULT_NAME_COLLATOR = new Intl.Collator(undefined)
const MAX_INVOCATION_QUERY_CACHE = 32

const preparedSkillsCache = new WeakMap<readonly SkillSummary[], PreparedInvocationCorpus>()
const preparedAgentsCache = new WeakMap<readonly PromptAgentSummary[], PreparedInvocationCorpus>()

function buildInvocationCorpus(entries: PreparedInvocationEntry[]): PreparedInvocationCorpus {
  entries.sort((left, right) =>
    DEFAULT_NAME_COLLATOR.compare(left.candidate.name, right.candidate.name)
  )

  const allCandidates = new Array<InputInvocationReferenceCandidate>(entries.length)
  const charBuckets = new Map<number, number[]>()
  const bigramBuckets = new Map<number, number[]>()

  for (let idx = 0; idx < entries.length; idx += 1) {
    const entry = entries[idx]
    allCandidates[idx] = entry.candidate
    const name = entry.lowerName
    const seenChars = new Set<number>()
    const seenBigrams = new Set<number>()

    for (let i = 0; i < name.length; i += 1) {
      const ch = name.charCodeAt(i)
      if (!seenChars.has(ch)) {
        seenChars.add(ch)
        let list = charBuckets.get(ch)
        if (!list) {
          list = []
          charBuckets.set(ch, list)
        }
        list.push(idx)
      }
      if (i > 0) {
        const bg = (name.charCodeAt(i - 1) << 16) | ch
        if (!seenBigrams.has(bg)) {
          seenBigrams.add(bg)
          let list = bigramBuckets.get(bg)
          if (!list) {
            list = []
            bigramBuckets.set(bg, list)
          }
          list.push(idx)
        }
      }
    }
  }

  const charPostings = new Map<number, Int32Array>()
  for (const [ch, list] of charBuckets) charPostings.set(ch, Int32Array.from(list))

  const bigramPostings = new Map<number, Int32Array>()
  for (const [bg, list] of bigramBuckets) bigramPostings.set(bg, Int32Array.from(list))

  return {
    entries,
    allCandidates,
    charPostings,
    bigramPostings,
    queryCache: new Map()
  }
}

export function prepareSkillInvocationCandidates(
  skills: readonly SkillSummary[]
): PreparedInvocationCorpus {
  let cached = preparedSkillsCache.get(skills)
  if (cached) return cached

  const deduped = uniqueEnabledInputSkills(skills)
  const entries = deduped.map((skill): PreparedInvocationEntry => {
    const lowerName = skill.name.toLowerCase()
    return {
      candidate: {
        id: skill.id,
        ...(skill.icon ? { icon: skill.icon } : {}),
        kind: 'skill',
        name: skill.name,
        description: skill.description,
        referenceText: formatSkillPromptReference(skill)
      },
      lowerName,
      asciiMask: computeAsciiSearchMask(lowerName)
    }
  })

  cached = buildInvocationCorpus(entries)
  preparedSkillsCache.set(skills, cached)
  return cached
}

export function prepareAgentInvocationCandidates(
  promptAgents: readonly PromptAgentSummary[]
): PreparedInvocationCorpus {
  let cached = preparedAgentsCache.get(promptAgents)
  if (cached) return cached

  const entries = promptAgents.map((agent): PreparedInvocationEntry => {
    const lowerName = agent.name.toLowerCase()
    return {
      candidate: {
        id: agent.id,
        ...(agent.icon ? { icon: agent.icon } : {}),
        kind: 'agent',
        name: agent.name,
        description: agent.description,
        referenceText: formatPromptAgentReference(agent),
        agent,
        ...(agent.scope ? { scope: agent.scope } : {}),
        ...(agent.trustState ? { trustState: agent.trustState } : {}),
        ...(agent.available !== undefined ? { available: agent.available } : {}),
        ...(agent.diagnostics ? { diagnostics: agent.diagnostics } : {})
      },
      lowerName,
      asciiMask: computeAsciiSearchMask(lowerName)
    }
  })

  cached = buildInvocationCorpus(entries)
  preparedAgentsCache.set(promptAgents, cached)
  return cached
}

const EMPTY_CANDIDATES: InputInvocationReferenceCandidate[] = []

/**
 * Inverted bigram/character posting lookup over pre-sorted candidates:
 * - empty query: O(1) reference to pre-sorted `allCandidates`
 * - non-empty query: selects the shortest bigram/char posting list (already in
 *   alphabetical order), partitions `startsWith` vs `includes` in O(k) without `.sort()`,
 *   and caches bounded prefix queries per corpus lifetime.
 */
export function filterPreparedInvocationCandidates(
  corpus: PreparedInvocationCorpus,
  query: string
): InputInvocationReferenceCandidate[] {
  const { entries } = corpus
  if (entries.length === 0) return EMPTY_CANDIDATES
  const normalizedQuery = query.trim().toLowerCase()
  if (!normalizedQuery) return corpus.allCandidates

  const cached = corpus.queryCache.get(normalizedQuery)
  if (cached !== undefined) return cached

  let narrowest: Int32Array | undefined
  if (normalizedQuery.length === 1) {
    narrowest = corpus.charPostings.get(normalizedQuery.charCodeAt(0))
  } else {
    for (let j = 1; j < normalizedQuery.length; j += 1) {
      const bg = (normalizedQuery.charCodeAt(j - 1) << 16) | normalizedQuery.charCodeAt(j)
      const posting = corpus.bigramPostings.get(bg)
      if (!posting) {
        narrowest = undefined
        break
      }
      if (!narrowest || posting.length < narrowest.length) {
        narrowest = posting
        if (narrowest.length <= 1) break
      }
    }
  }

  let result: InputInvocationReferenceCandidate[]
  if (!narrowest || narrowest.length === 0) {
    result = EMPTY_CANDIDATES
  } else {
    const needleMask = computeAsciiSearchMask(normalizedQuery)
    const prefixMatches: InputInvocationReferenceCandidate[] = []
    let substringMatches: InputInvocationReferenceCandidate[] | null = null

    for (let k = 0; k < narrowest.length; k += 1) {
      const entry = entries[narrowest[k]]
      if ((entry.asciiMask & needleMask) !== needleMask) continue
      const idx = entry.lowerName.indexOf(normalizedQuery)
      if (idx === 0) prefixMatches.push(entry.candidate)
      else if (idx > 0) {
        substringMatches ??= []
        substringMatches.push(entry.candidate)
      }
    }

    if (!substringMatches) {
      result = prefixMatches.length === 0 ? EMPTY_CANDIDATES : prefixMatches
    } else if (prefixMatches.length === 0) {
      result = substringMatches
    } else {
      for (let i = 0; i < substringMatches.length; i += 1) {
        prefixMatches.push(substringMatches[i])
      }
      result = prefixMatches
    }
  }

  if (corpus.queryCache.size >= MAX_INVOCATION_QUERY_CACHE) {
    const oldest = corpus.queryCache.keys().next().value
    if (oldest !== undefined) corpus.queryCache.delete(oldest)
  }
  corpus.queryCache.set(normalizedQuery, result)
  return result
}

export function useInputInvocationReferenceMenu({
  input,
  skills,
  promptAgents,
  onInsertReference
}: UseInputInvocationReferenceMenuOptions): UseInputInvocationReferenceMenuResult {
  const [inputCursor, setInputCursor] = useState(() => input.length)
  const [dismissedReferenceKey, setDismissedReferenceKey] = useState<string | null>(null)
  const [highlightedIndex, setHighlightedIndex] = useState(0)
  const effectiveInputCursor = Math.min(inputCursor, input.length)
  const activeQuery = useMemo(
    () => findActiveInputInvocationReference(input, effectiveInputCursor),
    [effectiveInputCursor, input]
  )
  const activeKey = activeQuery
    ? `${activeQuery.kind}:${activeQuery.start}:${activeQuery.end}:${activeQuery.query}`
    : null
  const visibleQuery = activeKey && activeKey !== dismissedReferenceKey ? activeQuery : null

  const preparedSkills = useMemo(() => prepareSkillInvocationCandidates(skills), [skills])
  const preparedAgents = useMemo(
    () => prepareAgentInvocationCandidates(promptAgents),
    [promptAgents]
  )

  const menuState = useMemo<InputInvocationReferenceMenuState | null>(() => {
    if (!visibleQuery) return null

    const candidates = filterPreparedInvocationCandidates(
      visibleQuery.kind === 'skill' ? preparedSkills : preparedAgents,
      visibleQuery.query
    )

    return {
      kind: visibleQuery.kind,
      query: visibleQuery.query,
      operator: visibleQuery.operator,
      candidates
    }
  }, [preparedAgents, preparedSkills, visibleQuery])

  const effectiveHighlightedIndex = Math.min(
    highlightedIndex,
    Math.max(0, (menuState?.candidates.length ?? 0) - 1)
  )

  const updateInputCursor = useCallback(
    (inputElement: InputReferenceCursor | null): void => {
      setInputCursor(inputElement?.selectionStart ?? input.length)
    },
    [input.length]
  )

  const handleInputChanged = useCallback(
    (inputElement: InputReferenceCursor | null): void => {
      setDismissedReferenceKey(null)
      setHighlightedIndex(0)
      updateInputCursor(inputElement)
    },
    [updateInputCursor]
  )

  const selectCandidate = useCallback(
    (candidate: InputInvocationReferenceCandidate): void => {
      if (!activeQuery || candidate.available === false) return

      const replacement = removeInputInvocationReferenceRange(input, activeQuery)
      setDismissedReferenceKey(null)
      setHighlightedIndex(0)
      setInputCursor(replacement.cursor)
      onInsertReference(replacement.value, candidate.referenceText, replacement.cursor)
    },
    [activeQuery, input, onInsertReference]
  )

  const handleKeyDown = useCallback(
    (event: InputReferenceKeyboardEvent): boolean => {
      if (event.nativeEvent.isComposing) return false
      if (!visibleQuery || !menuState) return false

      const candidates = menuState.candidates

      if (event.key === 'Escape') {
        event.preventDefault()
        if (activeKey) {
          setDismissedReferenceKey(activeKey)
        }
        return true
      }

      if (candidates.length === 0) return false

      if (event.key === 'ArrowDown') {
        event.preventDefault()
        setHighlightedIndex(
          (index) => (Math.min(index, candidates.length - 1) + 1) % candidates.length
        )
        return true
      }

      if (event.key === 'ArrowUp') {
        event.preventDefault()
        setHighlightedIndex((index) =>
          index <= 0 ? candidates.length - 1 : Math.min(index, candidates.length - 1) - 1
        )
        return true
      }

      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault()
        const selectedCandidate = candidates[Math.min(highlightedIndex, candidates.length - 1)]
        if (selectedCandidate) {
          selectCandidate(selectedCandidate)
        }
        return true
      }

      return false
    },
    [activeKey, highlightedIndex, menuState, selectCandidate, visibleQuery]
  )

  return {
    menuState,
    highlightedIndex: effectiveHighlightedIndex,
    onHighlight: setHighlightedIndex,
    onInputChanged: handleInputChanged,
    onInputCursorChanged: updateInputCursor,
    onKeyDown: handleKeyDown,
    onSelect: selectCandidate
  }
}
