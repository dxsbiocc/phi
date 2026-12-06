import { defineCopy } from './lib/i18n'
import {
  THEME_PALETTE_IDS,
  THEME_PALETTE_TOKENS,
  isThemePaletteId,
  type ThemePaletteCoreTokens,
  type ThemePaletteId
} from '../../shared/themePaletteTypes'

export { THEME_PALETTE_IDS, isThemePaletteId, type ThemePaletteId }

const paletteCopy = defineCopy(
  { minimal: 'Minimal (default)', watercolor: 'Chinese Watercolor', yourName: 'Your Name' },
  { minimal: 'Minimal（默认）', watercolor: '中国水墨画', yourName: '你的名字' }
)

const STATIC_LABELS: Partial<Record<ThemePaletteId, string>> = {
  plotdb: 'PlotDB',
  aiesec: 'AIESEC',
  asana: 'Asana',
  wufoo: 'Wufoo',
  zendesk: 'Zendesk',
  'elastic-search': 'Elastic Search',
  'happiness-cyanide': 'Happiness & Cyanide'
}

function paletteLabel(id: ThemePaletteId): string {
  if (id === 'minimal') return paletteCopy.minimal
  if (id === 'chinese-watercolor') return paletteCopy.watercolor
  if (id === 'your-name') return paletteCopy.yourName
  return STATIC_LABELS[id] ?? id
}

export interface ThemePaletteDefinition extends ThemePaletteCoreTokens {
  label: string
}

export const THEME_PALETTES: readonly ThemePaletteDefinition[] = THEME_PALETTE_TOKENS.map(
  (tokens) => ({
    ...tokens,
    get label() {
      return paletteLabel(tokens.id)
    }
  })
)

const PALETTE_BY_ID = new Map(THEME_PALETTES.map((palette) => [palette.id, palette]))

export function themePaletteDefinition(id: ThemePaletteId): ThemePaletteDefinition {
  return PALETTE_BY_ID.get(id) ?? THEME_PALETTES[0]
}

export function themePalettePreviewColors(palette: ThemePaletteDefinition): readonly string[] {
  return [
    ...new Set([
      palette.primary,
      palette.secondary,
      palette.info,
      palette.success,
      palette.warning,
      palette.error
    ])
  ]
}
