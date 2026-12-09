import {
  KERNEL_EVENT_SESSION_EVENT,
  STREAMING_DELTA_PROTOCOL_MINOR,
  StreamingMessageAccumulator,
  encodeFrame,
  type KernelEventFrame
} from '../../shared/kernel-protocol'

export interface LegacyStreamingConnection {
  protocolMinor?: number
  legacyStreamingAccumulators?: Map<string, StreamingMessageAccumulator>
}

const GLOBAL_STREAM_SESSION_KEY = '__global__'

function sessionKeyFor(sessionId: string | undefined): string {
  return sessionId ?? GLOBAL_STREAM_SESSION_KEY
}

function getOrCreateAccumulator(
  map: Map<string, StreamingMessageAccumulator>,
  sessionId: string | undefined
): StreamingMessageAccumulator {
  const key = sessionKeyFor(sessionId)
  let accumulator = map.get(key)
  if (!accumulator) {
    accumulator = new StreamingMessageAccumulator()
    map.set(key, accumulator)
  }
  return accumulator
}

/**
 * Maintains legacy (`protocolMinor < STREAMING_DELTA_PROTOCOL_MINOR`) streaming expansion state
 * for `KernelProtocolCore`, including an O(1)-ingested rolling baseline for events evicted from
 * the replay ring buffer so legacy clients reconnecting after evictions still reconstruct full
 * partial messages accurately.
 */
export class LegacyStreamingBridge {
  private readonly evictedBaselines = new Map<string, StreamingMessageAccumulator>()

  onReplayEvicted(event: KernelEventFrame): void {
    const key = sessionKeyFor(event.sessionId)
    if (event.type === 'run.completed') {
      this.evictedBaselines.delete(key)
      return
    }
    if (event.type !== KERNEL_EVENT_SESSION_EVENT) return
    const baseline = getOrCreateAccumulator(this.evictedBaselines, event.sessionId)
    baseline.ingestCompact(event.payload)
    if (baseline.isEmpty()) this.evictedBaselines.delete(key)
  }

  resetConnection(connection: LegacyStreamingConnection): void {
    connection.legacyStreamingAccumulators?.clear()
    connection.legacyStreamingAccumulators = undefined
  }

  /**
   * Clears live per-connection streaming accumulators for `sessionId` without deleting
   * `evictedBaselines`, which represent the prefix evicted before `replay[0]` and must remain
   * intact until `run.completed` / `message_end` itself rolls off the replay ring buffer.
   */
  clearConnectionSession(
    sessionId: string,
    connections: Iterable<LegacyStreamingConnection>
  ): void {
    for (const connection of connections) {
      connection.legacyStreamingAccumulators?.delete(sessionId)
    }
  }

  clearClosedSession(
    sessionId: string,
    connections: Iterable<LegacyStreamingConnection>,
    hasQueuedReplay: boolean
  ): void {
    if (!hasQueuedReplay) {
      this.evictedBaselines.delete(sessionId)
    }
    this.clearConnectionSession(sessionId, connections)
  }

  seedForSubscribe(
    connection: LegacyStreamingConnection,
    replay: readonly KernelEventFrame[],
    afterSeq: number
  ): void {
    this.resetConnection(connection)
    if ((connection.protocolMinor ?? 0) >= STREAMING_DELTA_PROTOCOL_MINOR) return

    const accumulators = new Map<string, StreamingMessageAccumulator>()
    for (const [sessionId, baseline] of this.evictedBaselines.entries()) {
      if (!baseline.isEmpty()) accumulators.set(sessionId, baseline.clone())
    }
    connection.legacyStreamingAccumulators = accumulators

    if (afterSeq <= 0) return
    for (const event of replay) {
      if (event.seq > afterSeq) break
      if (event.type === KERNEL_EVENT_SESSION_EVENT) {
        const accumulator = getOrCreateAccumulator(accumulators, event.sessionId)
        accumulator.ingestCompact(event.payload)
        if (accumulator.isEmpty()) accumulators.delete(sessionKeyFor(event.sessionId))
      } else if (event.type === 'run.completed' && event.sessionId) {
        accumulators.delete(event.sessionId)
      }
    }
  }

  encodeEventForConnection(
    connection: LegacyStreamingConnection,
    event: KernelEventFrame,
    preEncoded?: string
  ): string {
    if ((connection.protocolMinor ?? 0) >= STREAMING_DELTA_PROTOCOL_MINOR) {
      return preEncoded ?? encodeFrame(event)
    }
    if (event.type !== KERNEL_EVENT_SESSION_EVENT) {
      if (event.type === 'run.completed' && event.sessionId) {
        connection.legacyStreamingAccumulators?.delete(event.sessionId)
      }
      return preEncoded ?? encodeFrame(event)
    }
    let accumulators = connection.legacyStreamingAccumulators
    if (!accumulators) {
      accumulators = new Map()
      connection.legacyStreamingAccumulators = accumulators
    }
    const accumulator = getOrCreateAccumulator(accumulators, event.sessionId)
    const expandedPayload = accumulator.expandForLegacyWire(event.payload)
    if (expandedPayload === event.payload) {
      return preEncoded ?? encodeFrame(event)
    }
    return encodeFrame({ ...event, payload: expandedPayload })
  }
}
