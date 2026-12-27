import { untilAbort } from './abort-wait'

/**
 * FIFO per-key async mutex that honors `AbortSignal` while waiting in the queue
 * without breaking the chain for subsequent waiters.
 */
export class KeyedAbortableLock {
  private readonly locks = new Map<string, Promise<void>>()

  async run<T>(
    key: string,
    signal: AbortSignal | undefined,
    operation: () => Promise<T>
  ): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve()
    let release = (): void => undefined
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = previous.then(() => held)
    this.locks.set(key, tail)
    try {
      await untilAbort(previous, signal)
    } catch (error) {
      release()
      if (this.locks.get(key) === tail) this.locks.delete(key)
      throw error
    }
    try {
      signal?.throwIfAborted()
      return await operation()
    } finally {
      release()
      if (this.locks.get(key) === tail) this.locks.delete(key)
    }
  }
}
