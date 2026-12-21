import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type {
  PersonaPresetActionResult,
  PersonaPresetItem,
  PersonaPresetsState,
  SavePersonaPresetInput
} from '../../shared/personaTypes'
import { getPhiAgentDir } from './runtime-paths'

/** Matches rpc-prompt-policy.ts 64 KiB cap so local and remote sessions enforce one contract. */
export const MAX_PERSONA_BYTES = 64 * 1024
export const MAX_PERSONA_PRESETS = 20
export const MAX_PERSONA_PRESET_NAME_CHARS = 48
export const MAX_PERSONA_DRAFT_DESCRIPTION_CHARS = 4000

interface OnboardingState {
  onboarded?: boolean
  personaStorageVersion?: number
}

function getPersonaPath(): string {
  return join(getPhiAgentDir(), 'persona.md')
}

function getPersonaPresetsPath(): string {
  return join(getPhiAgentDir(), 'persona-presets.json')
}

function getLegacyAgentsMdPath(): string {
  return join(getPhiAgentDir(), 'AGENTS.md')
}

function getOnboardingStatePath(): string {
  return join(getPhiAgentDir(), 'onboarding.json')
}

function ensureDir(): void {
  const dir = getPhiAgentDir()
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true })
  }
}

function writeFileAtomic(filePath: string, content: string): void {
  ensureDir()
  const tmpPath = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
  writeFileSync(tmpPath, content, 'utf-8')
  renameSync(tmpPath, filePath)
}

function assertPersonaByteLimit(markdown: string): string {
  const trimmed = markdown.trim()
  const byteLength = Buffer.byteLength(trimmed, 'utf-8')
  if (byteLength > MAX_PERSONA_BYTES) {
    throw new Error(
      `Persona markdown exceeds the ${Math.floor(MAX_PERSONA_BYTES / 1024)} KB limit (${byteLength} bytes).`
    )
  }
  return trimmed
}

function readOnboardingState(): OnboardingState {
  const statePath = getOnboardingStatePath()
  if (!existsSync(statePath)) return {}
  try {
    const raw = JSON.parse(readFileSync(statePath, 'utf-8')) as OnboardingState
    return raw && typeof raw === 'object' ? raw : {}
  } catch {
    return {}
  }
}

function writeOnboardingState(patch: Partial<OnboardingState>): void {
  const current = readOnboardingState()
  const next: OnboardingState = { ...current, ...patch }
  writeFileAtomic(getOnboardingStatePath(), JSON.stringify(next, null, 2))
}

function writePersonaPresetsState(state: PersonaPresetsState): void {
  writeFileAtomic(getPersonaPresetsPath(), JSON.stringify(state, null, 2))
}

function writeActivePersonaFile(trimmedMarkdown: string): void {
  const personaPath = getPersonaPath()
  if (!trimmedMarkdown) {
    // Clearing persona only removes Phi's dedicated persona.md, never a user's ~/.phi/AGENTS.md.
    if (existsSync(personaPath)) {
      unlinkSync(personaPath)
    }
  } else {
    writeFileAtomic(personaPath, `${trimmedMarkdown}\n`)
  }
  writeOnboardingState({ onboarded: true, personaStorageVersion: 2 })
}

/**
 * Returns true only for legacy installs that stored persona in ~/.phi/AGENTS.md
 * and have not yet saved to ~/.phi/persona.md.
 */
export function isUsingLegacyAgentsMdPersona(): boolean {
  if (existsSync(getPersonaPath())) return false
  const state = readOnboardingState()
  if (state.personaStorageVersion === 2) return false
  return existsSync(getLegacyAgentsMdPath())
}

export function getPersonaMarkdown(): string {
  const personaPath = getPersonaPath()
  if (existsSync(personaPath)) {
    try {
      return readFileSync(personaPath, 'utf-8')
    } catch {
      return ''
    }
  }
  if (isUsingLegacyAgentsMdPersona()) {
    try {
      return readFileSync(getLegacyAgentsMdPath(), 'utf-8')
    } catch {
      return ''
    }
  }
  return ''
}

export function setPersonaMarkdown(markdown: string): void {
  if (typeof markdown !== 'string') {
    throw new Error('Persona markdown must be a string.')
  }
  const trimmed = assertPersonaByteLimit(markdown)
  writeActivePersonaFile(trimmed)

  // If the manually saved content diverges from the active preset, detach activePresetId
  // so UI accurately reflects custom edits without mutating saved presets silently.
  const presetsState = getPersonaPresetsState()
  if (presetsState.activePresetId) {
    const active = presetsState.presets.find((item) => item.id === presetsState.activePresetId)
    if (!active || active.markdown.trim() !== trimmed) {
      writePersonaPresetsState({ ...presetsState, activePresetId: null })
    }
  }
}

export function getPersonaPresetsState(): PersonaPresetsState {
  const presetsPath = getPersonaPresetsPath()
  if (!existsSync(presetsPath)) {
    return { activePresetId: null, presets: [] }
  }
  try {
    const raw = JSON.parse(readFileSync(presetsPath, 'utf-8')) as Partial<PersonaPresetsState>
    const presets: PersonaPresetItem[] = Array.isArray(raw?.presets)
      ? raw.presets
          .filter(
            (item): item is PersonaPresetItem =>
              Boolean(item) &&
              typeof item.id === 'string' &&
              typeof item.name === 'string' &&
              typeof item.markdown === 'string'
          )
          .map((item) => ({
            id: item.id,
            name: item.name.trim(),
            markdown: item.markdown,
            updatedAt:
              typeof item.updatedAt === 'string' ? item.updatedAt : new Date(0).toISOString()
          }))
          .filter((item) => item.name.length > 0 && item.markdown.trim().length > 0)
      : []
    const activePresetId =
      typeof raw?.activePresetId === 'string' &&
      presets.some((item) => item.id === raw.activePresetId)
        ? raw.activePresetId
        : null
    return { activePresetId, presets }
  } catch {
    return { activePresetId: null, presets: [] }
  }
}

export function savePersonaPreset(
  input: SavePersonaPresetInput
): PersonaPresetActionResult & { activePersonaUpdated: boolean } {
  const name = typeof input?.name === 'string' ? input.name.trim() : ''
  if (!name) {
    throw new Error('Preset name is required.')
  }
  if (name.length > MAX_PERSONA_PRESET_NAME_CHARS) {
    throw new Error(`Preset name must be at most ${MAX_PERSONA_PRESET_NAME_CHARS} characters.`)
  }
  const rawMarkdown = typeof input?.markdown === 'string' ? input.markdown : ''
  const trimmedMarkdown = assertPersonaByteLimit(rawMarkdown)
  if (!trimmedMarkdown) {
    throw new Error('Preset markdown cannot be empty.')
  }

  const current = getPersonaPresetsState()
  const now = new Date().toISOString()
  const existingIndex =
    typeof input?.id === 'string'
      ? current.presets.findIndex((item) => item.id === input.id)
      : -1

  // Reject duplicate preset names (case-insensitive) across distinct presets.
  const normalizedName = name.toLowerCase()
  const hasDuplicateName = current.presets.some(
    (item, idx) => idx !== existingIndex && item.name.trim().toLowerCase() === normalizedName
  )
  if (hasDuplicateName) {
    throw new Error(`A persona preset named "${name}" already exists.`)
  }

  let targetId: string
  let nextPresets: PersonaPresetItem[]

  if (existingIndex >= 0) {
    targetId = current.presets[existingIndex].id
    nextPresets = current.presets.map((item, idx) =>
      idx === existingIndex ? { ...item, name, markdown: trimmedMarkdown, updatedAt: now } : item
    )
  } else {
    if (current.presets.length >= MAX_PERSONA_PRESETS) {
      throw new Error(`You can save at most ${MAX_PERSONA_PRESETS} custom persona presets.`)
    }
    targetId = `preset-${randomUUID().slice(0, 8)}`
    nextPresets = [
      { id: targetId, name, markdown: trimmedMarkdown, updatedAt: now },
      ...current.presets
    ]
  }

  const shouldActivate = input?.activate !== false || current.activePresetId === targetId
  const nextState: PersonaPresetsState = {
    activePresetId: shouldActivate ? targetId : current.activePresetId,
    presets: nextPresets
  }
  writePersonaPresetsState(nextState)

  if (shouldActivate) {
    writeActivePersonaFile(trimmedMarkdown)
  }

  return {
    state: nextState,
    markdown: getPersonaMarkdown(),
    activePersonaUpdated: shouldActivate
  }
}

export function activatePersonaPreset(presetId: string | null): PersonaPresetActionResult {
  if (presetId !== null && typeof presetId !== 'string') {
    throw new Error('Preset ID must be a string or null.')
  }
  const current = getPersonaPresetsState()
  if (presetId === null) {
    const nextState: PersonaPresetsState = { ...current, activePresetId: null }
    writePersonaPresetsState(nextState)
    writeActivePersonaFile('')
    return { state: nextState, markdown: '' }
  }

  const preset = current.presets.find((item) => item.id === presetId)
  if (!preset) {
    throw new Error(`Persona preset not found: ${presetId}`)
  }

  const trimmed = assertPersonaByteLimit(preset.markdown)
  const nextState: PersonaPresetsState = { ...current, activePresetId: preset.id }
  writePersonaPresetsState(nextState)
  writeActivePersonaFile(trimmed)
  return { state: nextState, markdown: getPersonaMarkdown() }
}

export function deletePersonaPreset(presetId: string): PersonaPresetActionResult {
  if (typeof presetId !== 'string' || !presetId.trim()) {
    throw new Error('Preset ID is required.')
  }
  const current = getPersonaPresetsState()
  const nextPresets = current.presets.filter((item) => item.id !== presetId)
  const nextActiveId = current.activePresetId === presetId ? null : current.activePresetId
  const nextState: PersonaPresetsState = {
    activePresetId: nextActiveId,
    presets: nextPresets
  }
  writePersonaPresetsState(nextState)
  return { state: nextState, markdown: getPersonaMarkdown() }
}

export function isOnboarded(): boolean {
  return Boolean(readOnboardingState().onboarded)
}

export function skipOnboarding(): void {
  writeOnboardingState({ onboarded: true })
}

/** Used when no model is configured yet to turn the description into config, or the
 * generation call itself fails — the description still ends up in the persona file. */
export function fallbackMarkdownFromDescription(description: string): string {
  return `# 助手人设\n\n${description.trim()}\n`
}
