/**
 * Shared selector & environment contract for Phi's compiled-kernel desktop workers.
 *
 * Kept dependency-free so `src/kernel/`, `src/main/agent/engine/`, `src/main/terminal/`,
 * `scripts/`, and tests can share the exact same selector strings without crossing
 * kernel/Electron/renderer boundaries.
 */

export const PHI_COMPILED_WORKER_SELECTORS = Object.freeze({
  ompWorker: '__phi_omp_worker',
  memoryWorker: '__phi_memory_worker',
  terminalWorker: '__phi_terminal_worker',
  terminalSupervisor: '__phi_terminal_supervisor'
} as const)

export type PhiCompiledWorkerSelector =
  (typeof PHI_COMPILED_WORKER_SELECTORS)[keyof typeof PHI_COMPILED_WORKER_SELECTORS]

const SELECTOR_SET: ReadonlySet<string> = new Set(Object.values(PHI_COMPILED_WORKER_SELECTORS))

export const PHI_RESOURCES_PATH_ENV = 'PHI_RESOURCES_PATH'
export const PHI_COMPILED_KERNEL_PATH_ENV = 'PHI_COMPILED_KERNEL_PATH'

export function isPhiCompiledWorkerSelector(value: unknown): value is PhiCompiledWorkerSelector {
  return typeof value === 'string' && SELECTOR_SET.has(value)
}

/**
 * Matches `@oh-my-pi/pi-natives`'s compiled-binary detection (`$bunfs`, `~BUN`,
 * `%7EBUN`, or `PI_COMPILED=true`). Pure helper safe in Node, Electron, and Bun.
 */
export function isCompiledPhiKernelRuntime(
  importMetaUrl?: string | null,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (env.PI_COMPILED === 'true') return true
  if (typeof importMetaUrl === 'string') {
    if (
      importMetaUrl.includes('$bunfs') ||
      importMetaUrl.includes('~BUN') ||
      importMetaUrl.includes('%7EBUN')
    ) {
      return true
    }
  }
  return false
}

/**
 * Resolve Electron's `resourcesPath`, falling back to `PHI_RESOURCES_PATH` for
 * compiled/external worker processes that run outside Electron.
 */
export function resolvePhiResourcesPath(
  env: NodeJS.ProcessEnv = process.env,
  processResourcesPath: unknown = (process as NodeJS.Process & { resourcesPath?: unknown })
    .resourcesPath
): string | undefined {
  if (typeof processResourcesPath === 'string' && processResourcesPath.length > 0) {
    return processResourcesPath
  }
  const fromEnv = env[PHI_RESOURCES_PATH_ENV]
  if (typeof fromEnv === 'string' && fromEnv.length > 0) {
    return fromEnv
  }
  return undefined
}

/**
 * Returns a shallow copy of `env` with `BUN_BE_BUN` removed so an inherited
 * `BUN_BE_BUN=1` cannot hijack a compiled `phi-kernel` selector invocation into
 * acting as the raw Bun CLI.
 */
export function stripBunBeBunEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (!('BUN_BE_BUN' in env)) return { ...env }
  const copy: NodeJS.ProcessEnv = { ...env }
  delete copy.BUN_BE_BUN
  return copy
}
