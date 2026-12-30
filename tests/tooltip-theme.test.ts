import assert from 'node:assert/strict'
import test from 'node:test'
import { getContrastRatio } from '@mui/material'

import {
  MOTION_TOOLTIP_ENTER_DELAY_MS,
  MOTION_TOOLTIP_LEAVE_DELAY_MS,
  MOTION_TOOLTIP_NEXT_DELAY_MS,
  MOTION_TOOLTIP_TRANSITION_TIMEOUT
} from '../src/renderer/src/lib/motionTokens'
import { createMinimalTheme } from '../src/renderer/src/minimalTheme'
import { createAppTheme, createPaletteTheme } from '../src/renderer/src/theme'

test('dark mode tooltip uses elevated charcoal surface instead of glaring white', () => {
  const theme = createMinimalTheme('dark')
  const tooltipOverrides = theme.components?.MuiTooltip?.styleOverrides
  const tooltipStyle = tooltipOverrides?.tooltip as Record<string, unknown>
  const arrowStyle = tooltipOverrides?.arrow as Record<string, unknown>

  assert.equal(tooltipStyle.backgroundColor, '#262F3A')
  assert.notEqual(tooltipStyle.backgroundColor, '#FFFFFF')
  assert.equal(tooltipStyle.color, '#F4F6F8')
  assert.equal(tooltipStyle.backdropFilter, undefined)
  assert.equal(arrowStyle.color, tooltipStyle.backgroundColor)
  assert.ok(
    getContrastRatio(String(tooltipStyle.backgroundColor), String(tooltipStyle.color)) >= 7,
    'Dark-mode tooltip text should achieve WCAG AAA contrast (>= 7:1)'
  )
})

test('light mode tooltip uses dark charcoal surface with white text and matching arrow', () => {
  const theme = createMinimalTheme('light')
  const tooltipOverrides = theme.components?.MuiTooltip?.styleOverrides
  const tooltipStyle = tooltipOverrides?.tooltip as Record<string, unknown>
  const arrowStyle = tooltipOverrides?.arrow as Record<string, unknown>

  assert.equal(tooltipStyle.color, '#FFFFFF')
  assert.equal(arrowStyle.color, tooltipStyle.backgroundColor)
  assert.match(String(tooltipStyle.backgroundColor), /^rgba\(28, 37, 46, 0\.94\)$/)
})

test('all theme factories inherit unified tooltip response timing defaults', () => {
  const themes = [
    createMinimalTheme('light'),
    createMinimalTheme('dark'),
    createAppTheme('light'),
    createAppTheme('dark'),
    createPaletteTheme('dark', 'minimal')
  ]

  for (const theme of themes) {
    const defaultProps = theme.components?.MuiTooltip?.defaultProps
    assert.ok(defaultProps, 'MuiTooltip defaultProps should be configured')
    assert.equal(defaultProps.enterDelay, MOTION_TOOLTIP_ENTER_DELAY_MS)
    assert.equal(defaultProps.enterNextDelay, MOTION_TOOLTIP_NEXT_DELAY_MS)
    assert.equal(defaultProps.leaveDelay, MOTION_TOOLTIP_LEAVE_DELAY_MS)
    assert.deepEqual(
      (defaultProps.slotProps as { transition?: { timeout?: unknown } })?.transition?.timeout,
      MOTION_TOOLTIP_TRANSITION_TIMEOUT
    )
  }
})

test('MuiSnackbarContent uses unified elevated overlay surface without dark-mode white glare', () => {
  const darkTheme = createMinimalTheme('dark')
  const darkRoot = darkTheme.components?.MuiSnackbarContent?.styleOverrides?.root as Record<
    string,
    unknown
  >
  assert.equal(darkRoot.backgroundColor, '#262F3A')
  assert.notEqual(darkRoot.backgroundColor, '#FFFFFF')
  assert.equal(darkRoot.color, '#F4F6F8')
  assert.ok(
    getContrastRatio(String(darkRoot.backgroundColor), String(darkRoot.color)) >= 7,
    'Dark-mode SnackbarContent should achieve WCAG AAA contrast (>= 7:1)'
  )

  const lightTheme = createMinimalTheme('light')
  const lightRoot = lightTheme.components?.MuiSnackbarContent?.styleOverrides?.root as Record<
    string,
    unknown
  >
  assert.equal(lightRoot.backgroundColor, '#1C252E')
  assert.equal(lightRoot.color, '#FFFFFF')
})

test('light mode warning.main and MuiInputLabel meet WCAG AA contrast across all palettes', async () => {
  const { THEME_PALETTE_IDS } = await import('../src/renderer/src/themePalettes')
  const lightMinimal = createMinimalTheme('light')
  assert.ok(
    getContrastRatio(lightMinimal.palette.warning.main, '#FFFFFF') >= 4.5,
    `Minimal light warning.main (${lightMinimal.palette.warning.main}) should be >= 4.5:1 on white`
  )
  const appLight = createAppTheme('light')
  assert.ok(
    getContrastRatio(appLight.palette.warning.main, '#FFFFFF') >= 4.5,
    `App light warning.main (${appLight.palette.warning.main}) should be >= 4.5:1 on white`
  )
  for (const paletteId of THEME_PALETTE_IDS) {
    const theme = createPaletteTheme('light', paletteId)
    assert.ok(
      getContrastRatio(theme.palette.warning.main, '#FFFFFF') >= 4.5,
      `Palette ${paletteId} light warning.main (${theme.palette.warning.main}) should be >= 4.5:1 on white`
    )
  }

  const inputLabelRoot = lightMinimal.components?.MuiInputLabel?.styleOverrides?.root as (args: {
    theme: typeof lightMinimal
  }) => { color?: string }
  assert.equal(typeof inputLabelRoot, 'function')
  const labelColor = String(inputLabelRoot({ theme: lightMinimal }).color)
  assert.ok(
    getContrastRatio(labelColor, '#FFFFFF') >= 4.5,
    `Light-mode MuiInputLabel (${labelColor}) should be >= 4.5:1 on white`
  )
})

test('thinkingLevelTextColor meets WCAG AA contrast in both light and dark modes', async () => {
  const { thinkingLevelTextColor } =
    await import('../src/renderer/src/components/chat/composerThinkingLevel')
  const levels = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
  for (const level of levels) {
    const lightColor = thinkingLevelTextColor(level, false)
    const darkColor = thinkingLevelTextColor(level, true)
    assert.ok(
      getContrastRatio(lightColor, '#FFFFFF') >= 4.5,
      `Thinking level ${level} light color (${lightColor}) should be >= 4.5:1 on white`
    )
    assert.ok(
      getContrastRatio(darkColor, '#22354D') >= 4.5,
      `Thinking level ${level} dark color (${darkColor}) should be >= 4.5:1 on dark composer surface`
    )
  }
})

test('MuiMenu and MuiPopover paper surfaces use unified atmospheric glass and sidebar rail keeps constant tint', async () => {
  const { GLASS_BACKDROP } = await import('../src/renderer/src/minimalTheme/tokens')
  const { workspaceSidebarRailBgColor } =
    await import('../src/renderer/src/lib/workspaceAtmosphere')

  for (const mode of ['dark', 'light'] as const) {
    const theme = createMinimalTheme(mode)
    const menuPaperFn = theme.components?.MuiMenu?.styleOverrides?.paper as (args: {
      theme: typeof theme
    }) => Record<string, unknown>
    const popoverPaperFn = theme.components?.MuiPopover?.styleOverrides?.paper as (args: {
      theme: typeof theme
    }) => Record<string, unknown>

    assert.equal(typeof menuPaperFn, 'function')
    assert.equal(typeof popoverPaperFn, 'function')

    const menuPaper = menuPaperFn({ theme })
    const popoverPaper = popoverPaperFn({ theme })
    assert.match(String(menuPaper.backgroundColor), /var\(--phi-workspace-bg-color/)
    assert.equal(menuPaper.backdropFilter, GLASS_BACKDROP.heavy)
    assert.equal(popoverPaper.backgroundColor, menuPaper.backgroundColor)
    assert.equal(popoverPaper.backdropFilter, GLASS_BACKDROP.heavy)

    assert.equal(GLASS_BACKDROP.sidebar, 'blur(16px) saturate(140%)')
    assert.equal(
      workspaceSidebarRailBgColor(theme, true),
      workspaceSidebarRailBgColor(theme, false)
    )
    assert.match(
      workspaceSidebarRailBgColor(theme, true),
      mode === 'dark' ? /0\.42\)$/ : /0\.48\)$/
    )
  }
})

test('outlined MuiPaper, MuiCard, MuiAccordion, and MuiTableCell.head avoid opaque charcoal fills inside glass dialogs', async () => {
  const { MINIMAL_GREY } = await import('../src/renderer/src/minimalTheme/tokens')

  for (const mode of ['dark', 'light'] as const) {
    const theme = createMinimalTheme(mode)
    const paperOutlinedFn = theme.components?.MuiPaper?.styleOverrides?.outlined as (args: {
      theme: typeof theme
    }) => Record<string, unknown>
    const cardRootFn = theme.components?.MuiCard?.styleOverrides?.root as (args: {
      theme: typeof theme
    }) => Record<string, unknown>
    const accordionRootFn = theme.components?.MuiAccordion?.styleOverrides?.root as (args: {
      theme: typeof theme
    }) => Record<string, unknown>
    const tableHeadFn = theme.components?.MuiTableCell?.styleOverrides?.head as (args: {
      theme: typeof theme
    }) => Record<string, unknown>

    const paperOutlined = paperOutlinedFn({ theme })
    const cardRoot = cardRootFn({ theme })
    const accordionRoot = accordionRootFn({ theme })
    const tableHead = tableHeadFn({ theme })

    assert.equal(paperOutlined.backgroundColor, 'transparent')
    assert.match(String(paperOutlined.borderColor), /--phi-workspace-border-color/)
    assert.equal(cardRoot.backgroundColor, 'transparent')
    assert.equal(cardRoot.boxShadow, 'none')
    assert.match(String(cardRoot.border), /--phi-workspace-border-color/)
    assert.equal(accordionRoot.backgroundColor, 'transparent')
    assert.notEqual(tableHead.backgroundColor, MINIMAL_GREY[800])
    assert.notEqual(tableHead.backgroundColor, MINIMAL_GREY[200])
  }
})
