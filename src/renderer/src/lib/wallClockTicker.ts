import { useEffect, useState } from 'react'

const WALL_CLOCK_TICK_PADDING_MS = 12

export type WallClockListener = (nowMs: number) => void

export type WallClockSubscribeOptions = {
  syncImmediately?: boolean
}

export type WallClockTimerControls = {
  now?: () => number
  setTimeout?: (callback: () => void, delayMs: number) => ReturnType<typeof globalThis.setTimeout>
  clearTimeout?: (handle: ReturnType<typeof globalThis.setTimeout>) => void
}

export type WallClockTicker = {
  now: () => number
  subscribe: (listener: WallClockListener, options?: WallClockSubscribeOptions) => () => void
  subscriberCount: () => number
}

/**
 * Computes the delay until just past the next wall-clock second boundary (`+12ms`)
 * so 1-second timers stay phase-locked to real seconds without cumulative drift or
 * early-wakeup double ticks.
 */
export function nextWallClockTickDelayMs(nowMs: number): number {
  const remainder = ((nowMs % 1000) + 1000) % 1000
  return 1000 - remainder + WALL_CLOCK_TICK_PADDING_MS
}

export function createWallClockTicker(controls: WallClockTimerControls = {}): WallClockTicker {
  const nowFn = controls.now ?? (() => Date.now())
  const setTimeoutFn =
    controls.setTimeout ?? ((callback, delayMs) => globalThis.setTimeout(callback, delayMs))
  const clearTimeoutFn = controls.clearTimeout ?? ((handle) => globalThis.clearTimeout(handle))

  const listeners = new Set<WallClockListener>()
  let timer: ReturnType<typeof globalThis.setTimeout> | undefined

  const scheduleNext = (referenceNowMs: number): void => {
    if (timer !== undefined || listeners.size === 0) return
    timer = setTimeoutFn(tick, nextWallClockTickDelayMs(referenceNowMs))
  }

  const tick = (): void => {
    timer = undefined
    if (listeners.size === 0) return
    const tickNowMs = nowFn()
    scheduleNext(tickNowMs)
    for (const listener of [...listeners]) {
      if (listeners.has(listener)) {
        listener(tickNowMs)
      }
    }
  }

  return {
    now: () => nowFn(),
    subscriberCount: () => listeners.size,
    subscribe(listener, options) {
      listeners.add(listener)
      const currentNowMs = nowFn()
      scheduleNext(currentNowMs)
      if (options?.syncImmediately !== false && listeners.has(listener)) {
        listener(currentNowMs)
      }
      let unsubscribed = false
      return () => {
        if (unsubscribed) return
        unsubscribed = true
        listeners.delete(listener)
        if (listeners.size === 0 && timer !== undefined) {
          clearTimeoutFn(timer)
          timer = undefined
        }
      }
    }
  }
}

export const sharedWallClockTicker: WallClockTicker = createWallClockTicker()

/**
 * Returns a `nowMs` timestamp that ticks in lockstep on wall-clock second boundaries
 * while `active` is true, and stops immediately when `active` becomes false or unmounts.
 */
export function useWallClockNow(
  active: boolean,
  ticker: WallClockTicker = sharedWallClockTicker
): number {
  const [nowMs, setNowMs] = useState(() => ticker.now())

  useEffect(() => {
    if (!active) return undefined
    return ticker.subscribe(setNowMs)
  }, [active, ticker])

  return nowMs
}
