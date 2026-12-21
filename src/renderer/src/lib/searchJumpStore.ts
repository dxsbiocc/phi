import { create } from 'zustand'

export interface PendingSearchJump {
  sessionPath: string
  eventId: string
  highlightQuery?: string
  requestedAt: number
}

interface SearchJumpState {
  pendingJump: PendingSearchJump | null
  highlightedEventId: string | null
  requestSearchJump: (jump: Omit<PendingSearchJump, 'requestedAt'>) => void
  clearSearchJump: () => void
  setHighlightedEventId: (eventId: string | null) => void
}

export const useSearchJumpStore = create<SearchJumpState>((set) => ({
  pendingJump: null,
  highlightedEventId: null,
  requestSearchJump: (jump) =>
    set({
      pendingJump: {
        ...jump,
        requestedAt: Date.now()
      }
    }),
  clearSearchJump: () => set({ pendingJump: null }),
  setHighlightedEventId: (eventId) => set({ highlightedEventId: eventId })
}))
