export interface ChatHistoryPagingControls {
  loading: boolean
  invalidated: boolean
  error: boolean
  blocked: boolean
  blockedOlder?: boolean
  onLoadOlder: () => void
  onLoadAll: () => void
}

/** Preserve the same visible row with the same pixel offset after prepending.
 * The virtual offset is used only if the old anchor is not currently mounted. */
export function historyAnchorScrollTop(input: {
  scrollTop: number
  desiredRowOffset: number
  mountedRowOffset?: number
  virtualListTop: number
  virtualRowOffset: number
}): number {
  const { scrollTop, desiredRowOffset, mountedRowOffset, virtualListTop, virtualRowOffset } = input
  return Math.max(
    0,
    mountedRowOffset === undefined
      ? virtualListTop + virtualRowOffset - desiredRowOffset
      : scrollTop + mountedRowOffset - desiredRowOffset
  )
}
