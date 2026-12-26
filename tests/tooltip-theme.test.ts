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
