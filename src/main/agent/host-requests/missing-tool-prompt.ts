import type {
  AgentUserInteractionResponse,
  MissingToolChoice,
  MissingToolPrompt
} from '../../../shared/agentInteractionTypes'

export type ResolvedMissingToolChoice =
  { action: 'path'; path: string } | { action: 'install'; location?: string } | { action: 'cancel' }

export function abortErrorFromSignal(signal: AbortSignal): Error {
  const reason = signal.reason
  if (reason instanceof Error) return reason
  const error = new Error(typeof reason === 'string' && reason ? reason : 'aborted')
  error.name = 'AbortError'
  return error
}

export async function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  onAbort?: () => void
): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) {
    onAbort?.()
    promise.catch(() => undefined)
    throw abortErrorFromSignal(signal)
  }
  return new Promise<T>((resolve, reject) => {
    const handleAbort = (): void => {
      onAbort?.()
      reject(abortErrorFromSignal(signal))
    }
    signal.addEventListener('abort', handleAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', handleAbort)
        if (signal.aborted) reject(abortErrorFromSignal(signal))
        else resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', handleAbort)
        if (signal.aborted) reject(abortErrorFromSignal(signal))
        else reject(error)
      }
    )
  })
}

interface MissingToolPromptDependencies {
  request(params: unknown, context?: { signal?: AbortSignal }): Promise<unknown>
}

function fallbackOptions(input: MissingToolPrompt): Array<{
  label: string
  description: string
}> {
  return [
    { label: 'Enter a path', description: 'Choose an executable or environment folder.' },
    ...(input.install
      ? [
          {
            label: 'Install',
            description: `Create the Phi-managed ${input.install.environment} environment.`
          }
        ]
      : []),
    { label: 'Cancel', description: 'Stop this call without changing the host.' }
  ]
}

function isValidInstallLocation(location: string): boolean {
  return (
    location.length <= 4096 &&
    !/[\r\n\0]/.test(location) &&
    (location.startsWith('/') || location.startsWith('~/'))
  )
}

function normalizedChoice(response: unknown): ResolvedMissingToolChoice {
  const value = response as AgentUserInteractionResponse | null | undefined
  if (value?.cancelled) return { action: 'cancel' }
  const choice: MissingToolChoice | undefined = value?.missingToolChoice
  if (!choice || choice.action === 'cancel') return { action: 'cancel' }
  if (choice.action === 'install') {
    const location = typeof choice.location === 'string' ? choice.location.trim() : ''
    if (!location) return { action: 'install' }
    return isValidInstallLocation(location) ? { action: 'install', location } : { action: 'cancel' }
  }
  const path = choice.path.trim()
  return path ? { action: 'path', path } : { action: 'cancel' }
}

export function createMissingToolPrompt(
  dependencies: MissingToolPromptDependencies
): (
  input: MissingToolPrompt,
  options?: { signal?: AbortSignal }
) => Promise<ResolvedMissingToolChoice> {
  return async (input, options) => {
    options?.signal?.throwIfAborted()
    const response = await dependencies.request(
      {
        runtimeSessionId: input.runtimeSessionId,
        questions: [
          {
            header: 'Tool',
            question: `${input.tool.label} is required before this call can continue.`,
            options: fallbackOptions(input)
          }
        ],
        missingTool: input
      },
      options?.signal ? { signal: options.signal } : undefined
    )
    options?.signal?.throwIfAborted()
    return normalizedChoice(response)
  }
}
