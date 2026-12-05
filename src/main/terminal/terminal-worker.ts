import { PtySession } from '@oh-my-pi/pi-natives'
import { parseWorkerRequest, type WorkerRequest } from './terminal-protocol'
import { createProtocolRequestStream } from './terminal-protocol-stream'
import { createTerminalWorkerSessions } from './terminal-worker-sessions'

const protocol = createProtocolRequestStream<WorkerRequest>({
  name: 'terminal-worker',
  fallbackErrorMessage: 'Terminal operation failed',
  parseRequest: parseWorkerRequest
})
const worker = createTerminalWorkerSessions({
  createPty: () => new PtySession(),
  writeFrame: protocol.writeFrame,
  diagnostic: protocol.diagnostic,
  errorMessage: protocol.errorMessage
})

function shutdownAfterHostExit(): void {
  worker.dispose()
  process.exit(0)
}

protocol.start(worker.handleRequest)
process.stdin.once('end', shutdownAfterHostExit)
process.stdin.once('error', shutdownAfterHostExit)
process.stdout.once('error', shutdownAfterHostExit)
