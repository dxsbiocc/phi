import type { ExtensionFactory } from '@oh-my-pi/pi-coding-agent'
import {
  ExtensionRuntime,
  loadExtensionFromFactory
} from '@oh-my-pi/pi-coding-agent/extensibility/extensions/loader'
import { EventBus } from '@oh-my-pi/pi-coding-agent/utils/event-bus'

type LoadedExtension = Awaited<ReturnType<typeof loadExtensionFromFactory>>

type SpecialistSession = {
  extensionRunner?: {
    hasHandlers(eventType: string): boolean
    addExtensions?: (added: readonly LoadedExtension[]) => Promise<void>
  }
  getEnabledToolNames?: () => string[]
  getActiveToolNames?: () => string[]
  dispose(): Promise<void>
}

const installationError = (): Error => new Error('specialist tool guards could not be installed')

/**
 * Specialist sessions set `restrictToolNames`, and omp then loads none of the
 * caller's extensions: neither the resource loader's factories nor inline
 * `extensions` (verified against omp 18.1.10 — the session's runner is empty).
 * Without this, a specialist's bash, edit, and write would skip approval and the
 * guards, and a bound session would run bash on the host. Install the factories
 * on the live runner; if some future omp already loaded tool_call handlers, leave
 * ordinary factories rather than attach twice (the binding would rewrite the command
 * twice). Read-only role checks remain mandatory and are always attached.
 * On failure the session is disposed and the error rethrown, so a specialist
 * never runs unguarded.
 */
export async function installSpecialistToolCallExtensions(
  session: SpecialistSession,
  factories: readonly ExtensionFactory[],
  cwd: string,
  /** Explicit read-only role guards must be installed even if the SDK loaded other handlers. */
  mandatoryFactories: readonly ExtensionFactory[] = []
): Promise<void> {
  try {
    const runner = session.extensionRunner
    if (!runner) throw installationError()
    const alreadyHasHandlers = runner.hasHandlers('tool_call')
    const toInstall = alreadyHasHandlers
      ? mandatoryFactories
      : [...mandatoryFactories, ...factories]
    if (toInstall.length === 0 && alreadyHasHandlers) return
    const extensions = (runner as { extensions?: unknown }).extensions
    if (!Array.isArray(extensions)) throw installationError()
    const runtime = new ExtensionRuntime()
    if (typeof session.getEnabledToolNames === 'function') {
      runtime.getActiveTools = () => session.getEnabledToolNames!()
    } else if (typeof session.getActiveToolNames === 'function') {
      runtime.getActiveTools = () => session.getActiveToolNames!()
    }
    const eventBus = new EventBus()
    const loaded: LoadedExtension[] = []
    for (let index = 0; index < toInstall.length; index += 1) {
      const factory = toInstall[index]
      if (!factory) continue
      loaded.push(
        await loadExtensionFromFactory(factory, cwd, eventBus, runtime, `<phi-specialist-${index}>`)
      )
    }
    if (typeof runner.addExtensions === 'function') {
      await runner.addExtensions(loaded)
    } else {
      extensions.push(...loaded)
    }
    if (!runner.hasHandlers('tool_call')) throw installationError()
  } catch (error) {
    await session.dispose()
    throw error
  }
}
