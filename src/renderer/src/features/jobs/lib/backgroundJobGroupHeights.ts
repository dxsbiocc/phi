import { useLayoutEffect, useState, type RefObject } from 'react'

import { BACKGROUND_JOB_GROUP_HEADER_HEIGHT } from '../../../components/BackgroundJobGroup'
import type {
  BackgroundJobCategoryId,
  BackgroundJobCategorySection
} from './backgroundJobCategories'

export const PANEL_VERTICAL_PADDING_PX = 16
export const GROUP_DIVIDER_PX = 1
export const GROUP_BODY_CHROME_PX = 8
export const COMPACT_JOB_ROW_HEIGHT_PX = 32
export const APP_UPDATE_ROW_ESTIMATE_PX = 132
export const MIN_EXPANDED_GROUP_MAX_HEIGHT_PX = 160
export const FALLBACK_EXPANDED_GROUP_MAX_HEIGHT_PX = 320

export function estimateBackgroundJobSectionBodyHeight(
  section: Pick<BackgroundJobCategorySection, 'items' | 'includeAppUpdate'>
): number {
  return (
    GROUP_BODY_CHROME_PX +
    section.items.length * COMPACT_JOB_ROW_HEIGHT_PX +
    (section.includeAppUpdate ? APP_UPDATE_ROW_ESTIMATE_PX : 0)
  )
}

function defaultGroupMaxHeights(): Record<BackgroundJobCategoryId, number> {
  return {
    subagents: FALLBACK_EXPANDED_GROUP_MAX_HEIGHT_PX,
    workflows: FALLBACK_EXPANDED_GROUP_MAX_HEIGHT_PX,
    shell: FALLBACK_EXPANDED_GROUP_MAX_HEIGHT_PX,
    compute: FALLBACK_EXPANDED_GROUP_MAX_HEIGHT_PX,
    system: FALLBACK_EXPANDED_GROUP_MAX_HEIGHT_PX
  }
}

function waterFillExpandedMaxHeights(
  expandedSections: readonly BackgroundJobCategorySection[],
  availableHeight: number,
  result: Record<BackgroundJobCategoryId, number>
): void {
  const count = expandedSections.length
  const naturalHeights = expandedSections.map(estimateBackgroundJobSectionBodyHeight)
  const locked = new Array<boolean>(count).fill(false)

  let remainingBudget = availableHeight
  let remainingCount = count
  while (remainingCount > 0) {
    const fairShare = remainingBudget / remainingCount
    let lockedAny = false
    for (let i = 0; i < count; i += 1) {
      if (!locked[i] && naturalHeights[i]! <= fairShare) {
        locked[i] = true
        remainingBudget = Math.max(0, remainingBudget - naturalHeights[i]!)
        remainingCount -= 1
        lockedAny = true
      }
    }
    if (!lockedAny) break
  }

  // Short groups (locked[i] === true, naturalHeight <= fairShare) keep a deterministic
  // content-derived ceiling independent of sibling expand/collapse state so toggling
  // another group never mutates their bodyMaxHeight prop or triggers sibling re-renders.
  const tallCap =
    remainingCount > 0
      ? Math.max(MIN_EXPANDED_GROUP_MAX_HEIGHT_PX, Math.floor(remainingBudget / remainingCount))
      : MIN_EXPANDED_GROUP_MAX_HEIGHT_PX
  for (let i = 0; i < count; i += 1) {
    result[expandedSections[i]!.id] = locked[i]
      ? Math.max(MIN_EXPANDED_GROUP_MAX_HEIGHT_PX, naturalHeights[i]!)
      : tallCap
  }
}

/**
 * Computes a positive per-group `bodyMaxHeight` for every category section so
 * each expanded `BackgroundJobGroup` always scrolls internally (`OverlayScroll`)
 * without pushing sibling group headers off-screen, leaving dead space below,
 * or thrashing short sibling groups' props when another section toggles.
 */
export function computeBackgroundJobGroupMaxHeights(
  sections: readonly BackgroundJobCategorySection[],
  expandedById: Partial<Record<BackgroundJobCategoryId, boolean>>,
  viewportHeight: number
): Record<BackgroundJobCategoryId, number> {
  const result = defaultGroupMaxHeights()
  if (sections.length === 0 || viewportHeight <= 0) return result

  for (let i = 0; i < sections.length; i += 1) {
    const section = sections[i]!
    const natural = estimateBackgroundJobSectionBodyHeight(section)
    if (natural <= MIN_EXPANDED_GROUP_MAX_HEIGHT_PX) {
      result[section.id] = MIN_EXPANDED_GROUP_MAX_HEIGHT_PX
    }
  }

  const expandedSections = sections.filter((section) => Boolean(expandedById[section.id]))
  if (expandedSections.length === 0) return result

  const chromeHeight =
    sections.length * BACKGROUND_JOB_GROUP_HEADER_HEIGHT +
    Math.max(0, sections.length - 1) * GROUP_DIVIDER_PX +
    PANEL_VERTICAL_PADDING_PX
  const availableHeight = Math.max(0, Math.floor(viewportHeight - chromeHeight))

  waterFillExpandedMaxHeights(expandedSections, availableHeight, result)
  return result
}

/**
 * Zero-reflow viewport height tracker for `BackgroundJobsPanel`. Reads
 * `ResizeObserver` `borderBoxSize` while the list view is visible and
 * disconnects cleanly when hidden or viewing a single job's detail.
 */
export function useBackgroundJobViewportHeight(
  viewportRef: RefObject<HTMLElement | null>,
  active: boolean
): number {
  const [viewportHeight, setViewportHeight] = useState(0)

  useLayoutEffect(() => {
    const node = viewportRef.current
    if (!node || !active) return undefined
    const initialHeight = Math.round(node.clientHeight || node.offsetHeight)
    if (initialHeight > 0) {
      setViewportHeight((prev) => (prev === initialHeight ? prev : initialHeight))
    }
    if (typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0]
      if (!entry) return
      const rawHeight = entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height
      const height = Math.round(rawHeight)
      if (height > 0) {
        setViewportHeight((prev) => (prev === height ? prev : height))
      }
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [viewportRef, active])

  return viewportHeight
}
