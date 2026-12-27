import type { Socket } from 'node:net'
import { StringDecoder } from 'node:string_decoder'

import type { FrameTransport } from '../protocol'

const MAX_UNIX_SOCKET_FRAME_CHARS = 32 * 1024 * 1024

export class UnixSocketFrameTransport implements FrameTransport {
  private readonly lineListeners = new Set<(line: string) => void>()
  private readonly closeListeners = new Set<() => void>()
  private readonly decoder = new StringDecoder('utf8')
  private buffer = ''
  private searchFrom = 0
  private closed = false

  constructor(private readonly socket: Socket) {
    socket.on('data', (chunk: Buffer | string) => {
      if (typeof chunk === 'string') this.receive(chunk)
      else this.receiveBytes(chunk)
    })
    socket.once('close', () => this.notifyClosed())
    socket.once('error', () => this.notifyClosed())
    // The protocol is not half-duplex: a peer FIN means the client is gone. Bun does
    // not always follow a peer FIN with 'close', which would leave the controller
    // attached and the grace period never started.
    socket.once('end', () => {
      const trailing = this.decoder.end()
      if (trailing) this.receive(trailing)
      this.notifyClosed()
      socket.destroy()
    })
  }

  send(line: string): void {
    if (this.closed || this.socket.destroyed) return
    this.socket.write(line)
  }

  onLine(callback: (line: string) => void): void {
    this.lineListeners.add(callback)
  }

  onClose(callback: () => void): void {
    if (this.closed) {
      queueMicrotask(callback)
      return
    }
    this.closeListeners.add(callback)
  }

  close(): void {
    if (this.socket.destroyed) return
    this.notifyClosed()
    this.socket.end()
    const force = setTimeout(() => {
      if (!this.socket.destroyed) this.socket.destroy()
    }, 50)
    force.unref()
  }

  receiveBytes(chunk: Buffer): void {
    if (this.closed || chunk.byteLength === 0) return
    const decoded = this.decoder.write(chunk)
    if (decoded) this.receive(decoded)
  }

  receive(chunk: string): void {
    if (this.closed || chunk.length === 0) return
    this.buffer += chunk
    let offset = 0
    let delimiter = this.buffer.indexOf('\n', this.searchFrom)
    while (delimiter !== -1) {
      const line = this.buffer.slice(offset, delimiter)
      offset = delimiter + 1
      for (const listener of this.lineListeners) listener(line)
      if (this.closed) return
      delimiter = this.buffer.indexOf('\n', offset)
    }
    if (offset > 0) {
      this.buffer = offset < this.buffer.length ? this.buffer.slice(offset) : ''
    }
    this.searchFrom = this.buffer.length
    if (this.buffer.length > MAX_UNIX_SOCKET_FRAME_CHARS) {
      this.buffer = ''
      this.searchFrom = 0
      this.close()
    }
  }

  private notifyClosed(): void {
    if (this.closed) return
    this.closed = true
    this.buffer = ''
    this.searchFrom = 0
    for (const listener of this.closeListeners) listener()
    this.closeListeners.clear()
  }
}
