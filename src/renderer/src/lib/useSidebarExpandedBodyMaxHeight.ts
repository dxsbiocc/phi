import { useLayoutEffect, useState, type RefObject } from 'react'

// Must match `SIDEBAR_GROUP_HEADER_HEIGHT` in `SidebarAccordionGroup.tsx`.
const SIDEBAR_GROUP_HEADER_HEIGHT = 40
const SIDEBAR_LIST_VERTICAL_PADDING = 16
const SIDEBAR_EXPANDED_BODY_MIN_HEIGHT = 80

/**
 * Shared zero-reflow expanded body height tracker for accordion sidebars
 * (SkillSidebar & WrapperSidebar). Reads ResizeObserver borderBoxSize so
 * resize frames avoid forcing synchronous `offsetHeight` layout.
 */
export function useSidebarExpandedBodyMaxHeight(
  listRef: RefObject<HTMLElement | null>,
  groupCount: number,
  visible: boolean
): number {
  const [listHeight, setListHeight] = useState(0)

  useLayoutEffect(() => {
    const node = listRef.current
    if (!node || !visible) return undefined
    const initialHeight = node.clientHeight || node.offsetHeight
    if (initialHeight > 0) {
      setListHeight((prev) => (prev === initialHeight ? prev : initialHeight))
    }
    if (typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0]
      if (!entry) return
      const rawHeight = entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height
      const height = Math.round(rawHeight)
      if (height > 0) {
        setListHeight((prev) => (prev === height ? prev : height))
      }
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [listRef, visible])

  return Math.max(
    SIDEBAR_EXPANDED_BODY_MIN_HEIGHT,
    listHeight - groupCount * SIDEBAR_GROUP_HEADER_HEIGHT - SIDEBAR_LIST_VERTICAL_PADDING
  )
}
