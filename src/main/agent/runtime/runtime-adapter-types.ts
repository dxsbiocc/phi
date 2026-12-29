import type {
  PhiAgentEvent,
  RuntimeCredential,
  RuntimeModel,
  RuntimeProvider,
  RuntimeProviderAuthStatus
} from '../engine/types'

export type AuthPrompt =
  | {
      type: 'text'
      message: string
      placeholder?: string
      signal?: AbortSignal
    }
  | {
      type: 'secret'
      message: string
      placeholder?: string
      signal?: AbortSignal
    }
  | {
      type: 'select'
      message: string
      options: ReadonlyArray<{ id: string; label: string; description?: string }>
      signal?: AbortSignal
    }
  | {
      type: 'manual_code'
      message: string
      placeholder?: string
      signal?: AbortSignal
    }
  | {
      type: 'confirm'
      message: string
      signal?: AbortSignal
    }

export type AuthEvent =
  | {
      type: 'info'
      message: string
      links?: ReadonlyArray<{ url: string; label?: string }>
    }
  | {
      type: 'auth_url'
      url: string
      instructions?: string
    }
  | {
      type: 'device_code'
      userCode: string
      verificationUri: string
      intervalSeconds?: number
      expiresInSeconds?: number
    }
  | {
      type: 'progress'
      message: string
    }

export type AuthInteraction = {
  attemptId?: string
  signal?: AbortSignal
  prompt(prompt: AuthPrompt): Promise<string>
  notify(event: AuthEvent): void
}

export interface ModelRuntime {
  getProviders(): RuntimeProvider[]
  getModels(): RuntimeModel[]
  getModel(providerId: string, modelId: string): RuntimeModel | undefined
  getProviderAuthStatus(providerId: string): RuntimeProviderAuthStatus
  listCredentials(): Promise<RuntimeCredential[]>
  refresh?(): Promise<void>
  login(providerId: string, type: 'api_key' | 'oauth', interaction: AuthInteraction): Promise<void>
  logout(providerId: string): Promise<void>
}

export type AgentSessionEvent = PhiAgentEvent

export type RuntimePromptOptions = {
  preflightResult?: (accepted: boolean) => void
  onCancelled?: () => void
  hostRunId?: string
  streamingBehavior?: 'followUp'
  images?: Array<{ type: 'image'; data: string; mimeType: string }>
  expandPromptTemplates?: boolean
  synthetic?: boolean
  userInitiated?: boolean
  skipCompactionCheck?: boolean
}

export type ToolCallEvent = {
  type?: 'tool_call'
  toolCallId?: string
  toolName: string
  input: Record<string, unknown>
  agentRunId?: string
  outsideProject?: string
}

export type ToolCallContext = {
  signal?: AbortSignal
}

export type ToolCallHandler = (
  event: ToolCallEvent,
  context: ToolCallContext
) => Promise<unknown> | unknown

export type ExtensionApiLike = {
  on(eventName: string, handler: ToolCallHandler | ((...args: unknown[]) => unknown)): void
}

export type InlineExtension =
  | {
      name?: string
      hidden?: boolean
      factory(api: ExtensionApiLike): void | Promise<void>
    }
  | ((api: ExtensionApiLike) => void | Promise<void>)

export type RuntimeSettingsManager = {
  cwd?: string
  agentDir?: string
  projectTrusted?: boolean
}
