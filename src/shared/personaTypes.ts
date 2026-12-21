export interface PersonaPresetItem {
  id: string
  name: string
  markdown: string
  updatedAt: string
}

export interface PersonaPresetsState {
  activePresetId: string | null
  presets: PersonaPresetItem[]
}

export interface SavePersonaPresetInput {
  id?: string
  name: string
  markdown: string
  activate?: boolean
}

export interface GeneratePersonaDraftInput {
  description: string
  currentMarkdown?: string
  mode?: 'create' | 'refine'
  language?: 'en' | 'zh-CN'
}

export interface PersonaPresetActionResult {
  state: PersonaPresetsState
  markdown: string
}
