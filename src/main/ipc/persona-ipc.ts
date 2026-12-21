import type { IpcMain } from 'electron'

import { IPC } from '../../shared/ipcChannels'
import type {
  GeneratePersonaDraftInput,
  SavePersonaPresetInput
} from '../../shared/personaTypes'
import type { PersonaDraftOptions } from '../agent/persona-generation'
import {
  activatePersonaPreset,
  deletePersonaPreset,
  fallbackMarkdownFromDescription,
  getPersonaMarkdown,
  getPersonaPresetsState,
  isOnboarded,
  MAX_PERSONA_BYTES,
  MAX_PERSONA_DRAFT_DESCRIPTION_CHARS,
  savePersonaPreset,
  setPersonaMarkdown,
  skipOnboarding
} from '../agent/persona-manager'

export type { GeneratePersonaDraftInput }

type RpcConfigurationTarget = {
  resolved: () => Promise<unknown>
  assertCurrent: () => void
}

export interface PersonaIpcOptions {
  ipcMain: Pick<IpcMain, 'handle'>
  appName: string
  lifecycle: {
    invalidateAgentSession: () => Promise<void>
    logUnexpectedError: (error: unknown) => void
  }
  generation: {
    generatePersonaMarkdown: (
      description: string,
      control?: { assertCurrent(): void },
      draftOptions?: PersonaDraftOptions
    ) => Promise<string>
  }
  rpc: {
    getCurrentSessionKey: () => string
    resolveSessionKeyAlias: (key: string) => string
    getPhiSessionIdForKey: (key: string) => string | null | undefined
    findPhiSessionById: (sessionId: string) => {
      runtimeRef?: unknown
      projectLocation?: { kind: string }
    } | null
    captureSessionControlTarget: (key: string, sessionId: string) => RpcConfigurationTarget
  }
}

function resolveCurrentRpcConfigurationTarget(
  options: PersonaIpcOptions
): RpcConfigurationTarget | null {
  const key = options.rpc.resolveSessionKeyAlias(options.rpc.getCurrentSessionKey())
  const phiSessionId = options.rpc.getPhiSessionIdForKey(key)
  const manifest = phiSessionId ? options.rpc.findPhiSessionById(phiSessionId) : null
  if (!phiSessionId || !(manifest?.runtimeRef || manifest?.projectLocation?.kind === 'ssh'))
    return null
  return options.rpc.captureSessionControlTarget(key, phiSessionId)
}

export function registerPersonaIpc(options: PersonaIpcOptions): void {
  const { ipcMain } = options
  const APP_NAME = options.appName
  const invalidateAgentSession = options.lifecycle.invalidateAgentSession
  const logUnexpectedError = options.lifecycle.logUnexpectedError
  const generatePersonaMarkdown = options.generation.generatePersonaMarkdown
  const captureCurrentRpcConfigurationTarget = (): RpcConfigurationTarget | null =>
    resolveCurrentRpcConfigurationTarget(options)

  ipcMain.handle(IPC.persona.getAppName, async () => APP_NAME)
  ipcMain.handle(IPC.persona.isOnboarded, async () => isOnboarded())
  ipcMain.handle(IPC.persona.getMarkdown, async () => getPersonaMarkdown())
  ipcMain.handle(IPC.persona.getPresets, async () => getPersonaPresetsState())
  ipcMain.handle(IPC.persona.setMarkdown, async (_, markdown: string) => {
    const target = captureCurrentRpcConfigurationTarget()
    if (target) await target.resolved()
    target?.assertCurrent()
    setPersonaMarkdown(markdown)
    await invalidateAgentSession()
    return getPersonaMarkdown()
  })
  ipcMain.handle(IPC.persona.savePreset, async (_, input: SavePersonaPresetInput) => {
    const target = captureCurrentRpcConfigurationTarget()
    if (target) await target.resolved()
    target?.assertCurrent()
    const { state, markdown, activePersonaUpdated } = savePersonaPreset(input)
    if (activePersonaUpdated) {
      await invalidateAgentSession()
    }
    return { state, markdown }
  })
  ipcMain.handle(IPC.persona.activatePreset, async (_, presetId: string | null) => {
    const target = captureCurrentRpcConfigurationTarget()
    if (target) await target.resolved()
    target?.assertCurrent()
    const result = activatePersonaPreset(presetId)
    await invalidateAgentSession()
    return result
  })
  ipcMain.handle(IPC.persona.deletePreset, async (_, presetId: string) => {
    return deletePersonaPreset(presetId)
  })
  ipcMain.handle(
    IPC.persona.generateDraft,
    async (_, input: GeneratePersonaDraftInput): Promise<string> => {
      const description = typeof input?.description === 'string' ? input.description.trim() : ''
      if (!description) {
        throw new Error('Description is required to generate a persona draft.')
      }
      if (description.length > MAX_PERSONA_DRAFT_DESCRIPTION_CHARS) {
        throw new Error(
          `Description must be at most ${MAX_PERSONA_DRAFT_DESCRIPTION_CHARS} characters.`
        )
      }
      const currentMarkdown =
        typeof input?.currentMarkdown === 'string' ? input.currentMarkdown : undefined
      if (currentMarkdown && Buffer.byteLength(currentMarkdown, 'utf-8') > MAX_PERSONA_BYTES) {
        throw new Error('Current persona exceeds the 64 KB limit.')
      }
      return generatePersonaMarkdown(description, undefined, {
        currentMarkdown,
        mode: input?.mode === 'refine' ? 'refine' : 'create',
        language: input?.language === 'en' ? 'en' : 'zh-CN'
      })
    }
  )
  ipcMain.handle(IPC.persona.skip, async () => {
    skipOnboarding()
  })
  ipcMain.handle(IPC.persona.completeOnboarding, async (_, description: string) => {
    const trimmedDescription = description.trim()
    if (!trimmedDescription) {
      skipOnboarding()
      return ''
    }

    const target = captureCurrentRpcConfigurationTarget()
    if (target) await target.resolved()
    target?.assertCurrent()
    let markdown: string
    try {
      markdown = await generatePersonaMarkdown(trimmedDescription, target ?? undefined)
    } catch (error) {
      target?.assertCurrent()
      logUnexpectedError(error)
      console.error('生成人设配置失败，回退为原始描述:', error)
      markdown = fallbackMarkdownFromDescription(trimmedDescription)
    }

    target?.assertCurrent()
    setPersonaMarkdown(markdown)
    await invalidateAgentSession()
    return markdown
  })
}
