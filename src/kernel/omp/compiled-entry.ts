import { declareWorkerHostEntry, isWorkerHostSelector } from '@oh-my-pi/pi-utils/worker-host'

import { PHI_COMPILED_WORKER_SELECTORS } from '../../shared/compiled-worker-selectors'

// The compiled kernel's entry. OMP starts its brokers and workers and Phi starts its desktop
// workers by re-entering the running executable with a selector, so each of those processes and
// threads arrives here first. Every branch loads lazily to keep a worker from evaluating a graph
// it doesn't use.
const selector = process.argv[2]

if (isWorkerHostSelector(selector)) {
  // In a compiled build OMP's CLI module dispatches the selector when it is imported. The top-level
  // await holds this entry open until a worker's inbox is installed, or its first messages are lost.
  await import('@oh-my-pi/pi-coding-agent/cli')
} else if (selector === PHI_COMPILED_WORKER_SELECTORS.ompWorker) {
  declareWorkerHostEntry()
  await import('../../main/agent/engine/in-process/main')
} else if (selector === PHI_COMPILED_WORKER_SELECTORS.memoryWorker) {
  await import('../../main/agent/engine/rpc/desktop-project-memory-sdk-worker')
} else if (selector === PHI_COMPILED_WORKER_SELECTORS.terminalWorker) {
  await import('../../main/terminal/terminal-worker')
} else if (selector === PHI_COMPILED_WORKER_SELECTORS.terminalSupervisor) {
  await import('../../main/terminal/terminal-supervisor')
} else {
  // OMP finds its worker threads through this declaration; their source files aren't in the binary.
  declareWorkerHostEntry()
  const { runKernelCommandLine } = await import('../main')
  runKernelCommandLine()
}
