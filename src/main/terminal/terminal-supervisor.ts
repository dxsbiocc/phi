import { Process, ProcessStatus } from '@oh-my-pi/pi-natives'

import { parseSupervisorRequest, type SupervisorRequest } from './terminal-protocol'
import { createProtocolRequestStream } from './terminal-protocol-stream'
import { TerminalSupervisorProcesses } from './terminal-supervisor-processes'

const REFRESH_INTERVAL_MS = 1_000
const QUIT_EXIT_DEADLINE_MS = 1_500
let shuttingDown = false

const protocol = createProtocolRequestStream<SupervisorRequest>({
  name: 'terminal-supervisor',
  fallbackErrorMessage: 'Supervisor operation failed',
  parseRequest: parseSupervisorRequest
})
const supervisor = new TerminalSupervisorProcesses({
  fromPid: (pid) => Process.fromPid(pid),
  isRunning: (processRef) => processRef.status() === ProcessStatus.Running,
  diagnostic: protocol.diagnostic
})

async function shutdownAfterHostExit(): Promise<void> {
  if (shuttingDown) return
  shuttingDown = true
  // A lost native acknowledgement may not keep the event loop alive. Default
  // even a natural exit during teardown to unconfirmed, not success.
  process.exitCode = 1
  clearInterval(refreshTimer)
  const forceExit = setTimeout(() => process.exit(1), QUIT_EXIT_DEADLINE_MS)
  forceExit.unref?.()
  let allExited = false
  try {
    allExited = (await supervisor.terminateAll('quit')).allExited
  } finally {
    clearTimeout(forceExit)
    // A time-bounded observation is not proof that all registered processes exited.
    process.exit(allExited ? 0 : 1)
  }
}

const refreshTimer = setInterval(() => supervisor.refresh(), REFRESH_INTERVAL_MS)
refreshTimer.unref?.()

protocol.start((request) => supervisor.handleRequest(request))
process.stdin.once('end', () => void shutdownAfterHostExit())
process.stdin.once('error', () => void shutdownAfterHostExit())
process.stdout.once('error', () => void shutdownAfterHostExit())
