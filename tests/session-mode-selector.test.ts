import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTheme, ThemeProvider } from '@mui/material'

import { setUiLanguage } from '../src/renderer/src/lib/i18n'
import {
  PermissionModeSelector,
  SessionModeSelector,
  WorkModeSelector
} from '../src/renderer/src/features/plan/components/SessionModeSelector'
import {
  applyPermissionModeUpdate,
  applySessionModeUpdate,
  applyWorkModeUpdate,
  requestPermissionModeUpdate,
  requestSessionModeUpdate,
  requestWorkModeUpdate
} from '../src/renderer/src/features/plan/hooks/useSessionMode'
import {
  availablePermissionModes,
  availableSessionModes,
  availableWorkModes
} from '../src/renderer/src/features/plan/lib/sessionModeView'
import type { CurrentSession } from '../src/renderer/src/types'

test('session mode selector exposes all five modes for local and SSH sessions alike', () => {
  assert.deepEqual(availableSessionModes(), ['auto', 'ask', 'plan', 'plan_execute', 'full'])

  setUiLanguage('zh-CN')
  const markup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(SessionModeSelector, {
        mode: 'plan_execute',
        onSelectMode: () => undefined
      })
    )
  )
  assert.match(markup, /aria-label="选择工作模式：规划并执行"/)
  assert.match(markup, />规划并执行</)
})

test('session mode update forwards the selected mode and exact session target', async () => {
  const target = {
    sessionPath: 'phi-session:session-a',
    phiSessionId: 'session-a',
    sessionGeneration: 3
  }
  const current = {
    path: target.sessionPath,
    phiSessionId: target.phiSessionId,
    cwd: '/project',
    sessionGeneration: target.sessionGeneration,
    permissionMode: 'auto',
    workMode: 'plan_execute',
    status: 'idle',
    unreadKind: null
  } satisfies CurrentSession
  const calls: unknown[][] = []
  const result = await requestSessionModeUpdate(
    {
      updateCurrentSessionMode: async (...args) => {
        calls.push(args)
        return current
      }
    },
    'plan_execute',
    target
  )

  assert.equal(result, current)
  assert.deepEqual(calls, [['plan_execute', target]])
})

test('a rejected session mode update reports the error and keeps the selector value unchanged', async () => {
  const target = {
    sessionPath: 'phi-session:session-a',
    phiSessionId: 'session-a',
    sessionGeneration: 3
  }
  const confirmedMode = 'ask' as const
  const errors: unknown[] = []

  await applySessionModeUpdate({
    api: {
      updateCurrentSessionMode: async () => {
        throw new Error('计划或后台智能体仍在运行，请先暂停或等待结束后再切换模式')
      }
    },
    mode: 'plan_execute',
    target,
    isCurrentTarget: () => true,
    onUpdated: () => {
      assert.fail('a rejected update must not replace the confirmed renderer mode')
    },
    onError: (error) => errors.push(error)
  })

  assert.equal(confirmedMode, 'ask')
  assert.equal(
    (errors[0] as Error).message,
    '计划或后台智能体仍在运行，请先暂停或等待结束后再切换模式'
  )
  const markup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(SessionModeSelector, {
        mode: confirmedMode,
        onSelectMode: () => undefined
      })
    )
  )
  assert.match(markup, /aria-label="选择工作模式：询问"/)
  assert.match(markup, />询问</)
})

test('a rejected update from a replaced session does not show an error in the new session', async () => {
  let currentTarget = true
  const errors: unknown[] = []

  await applySessionModeUpdate({
    api: {
      updateCurrentSessionMode: async () => {
        currentTarget = false
        throw new Error('旧会话模式更新失败')
      }
    },
    mode: 'plan',
    target: {
      sessionPath: 'phi-session:session-a',
      phiSessionId: 'session-a',
      sessionGeneration: 3
    },
    isCurrentTarget: () => currentTarget,
    onUpdated: () => assert.fail('a rejected update must not be applied'),
    onError: (error) => errors.push(error)
  })

  assert.deepEqual(errors, [])
})

test('a late confirmed update from a replaced session is not applied to the new session', async () => {
  let currentTarget = true
  const applied: unknown[] = []

  await applySessionModeUpdate({
    api: {
      updateCurrentSessionMode: async () => {
        currentTarget = false
        return { permissionMode: 'full' } as never
      }
    },
    mode: 'full',
    target: {
      sessionPath: 'phi-session:session-a',
      phiSessionId: 'session-a',
      sessionGeneration: 3
    },
    isCurrentTarget: () => currentTarget,
    onUpdated: (current) => applied.push(current),
    onError: (error) => assert.fail(String(error))
  })

  assert.deepEqual(applied, [])
})

test('permission mode and work mode selectors expose independent orthogonal options', () => {
  assert.deepEqual(availablePermissionModes(), ['ask', 'auto', 'full'])
  assert.deepEqual(availableWorkModes(), ['auto', 'direct', 'plan', 'plan_execute'])

  setUiLanguage('zh-CN')
  const permissionMarkup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(PermissionModeSelector, {
        mode: 'ask',
        onSelectMode: () => undefined
      })
    )
  )
  assert.match(permissionMarkup, /data-testid="gui-e2e-permission-mode-trigger"/)
  assert.match(permissionMarkup, /aria-label="选择权限模式：询问"/)
  assert.match(permissionMarkup, />询问</)

  const workMarkup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(WorkModeSelector, {
        mode: 'plan_execute',
        onSelectMode: () => undefined
      })
    )
  )
  assert.match(workMarkup, /data-testid="gui-e2e-work-mode-trigger"/)
  assert.match(workMarkup, /aria-label="选择任务模式：规划并执行"/)
  assert.match(workMarkup, />规划并执行</)

  setUiLanguage('en')
  const directMarkup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(WorkModeSelector, {
        mode: 'direct',
        onSelectMode: () => undefined
      })
    )
  )
  assert.match(directMarkup, /aria-label="Choose task mode: Direct"/)
  assert.match(directMarkup, />Direct</)
})

test('permission mode and work mode updates call their independent APIs', async () => {
  const target = {
    sessionPath: 'phi-session:session-a',
    phiSessionId: 'session-a',
    sessionGeneration: 5
  }
  const current = {
    path: target.sessionPath,
    phiSessionId: target.phiSessionId,
    cwd: '/project',
    sessionGeneration: target.sessionGeneration,
    permissionMode: 'ask',
    workMode: 'plan_execute',
    status: 'idle',
    unreadKind: null
  } satisfies CurrentSession

  const permissionCalls: unknown[][] = []
  const workCalls: unknown[][] = []

  const permResult = await requestPermissionModeUpdate(
    {
      updateCurrentSessionPermissionMode: async (...args) => {
        permissionCalls.push(args)
        return current
      }
    },
    'ask',
    target
  )
  assert.equal(permResult, current)
  assert.deepEqual(permissionCalls, [['ask', target]])

  const workResult = await requestWorkModeUpdate(
    {
      updateCurrentSessionWorkMode: async (...args) => {
        workCalls.push(args)
        return current
      }
    },
    'plan_execute',
    target
  )
  assert.equal(workResult, current)
  assert.deepEqual(workCalls, [['plan_execute', target]])

  const updated: CurrentSession[] = []
  await applyPermissionModeUpdate({
    api: { updateCurrentSessionPermissionMode: async () => current },
    mode: 'ask',
    target,
    isCurrentTarget: () => true,
    onUpdated: (session) => updated.push(session),
    onError: (error) => assert.fail(String(error))
  })
  await applyWorkModeUpdate({
    api: { updateCurrentSessionWorkMode: async () => current },
    mode: 'plan_execute',
    target,
    isCurrentTarget: () => true,
    onUpdated: (session) => updated.push(session),
    onError: (error) => assert.fail(String(error))
  })
  assert.equal(updated.length, 2)
})

test('permission approval colors and icons stay unified across composer, new-project dialog, and settings', async () => {
  const { PERMISSION_MODE_ICON_META, PhiIcons } = await import('../src/renderer/src/icons')
  const { PERMISSION_MODE_TONE, permissionModeColors, permissionToggleButtonSx } =
    await import('../src/renderer/src/lib/permissionModeStyle')
  const { createAppTheme } = await import('../src/renderer/src/theme')

  assert.deepEqual(PERMISSION_MODE_TONE, {
    ask: 'warning',
    auto: 'success',
    full: 'error'
  })
  assert.equal(PERMISSION_MODE_ICON_META.ask.color, 'warning.main')
  assert.equal(PERMISSION_MODE_ICON_META.auto.color, 'success.main')
  assert.equal(PERMISSION_MODE_ICON_META.full.color, 'error.main')
  assert.equal(PERMISSION_MODE_ICON_META.ask.Icon, PhiIcons.state.ask)
  assert.equal(PERMISSION_MODE_ICON_META.auto.Icon, PhiIcons.settings.permissions)
  assert.equal(PERMISSION_MODE_ICON_META.full.Icon, PhiIcons.state.full)

  for (const mode of ['light', 'dark'] as const) {
    const theme = createAppTheme(mode)
    for (const perm of ['ask', 'auto', 'full'] as const) {
      const expected = permissionModeColors(theme, perm)
      const toggleFn = permissionToggleButtonSx(perm) as (
        t: typeof theme
      ) => Record<string, unknown>
      const toggleStyles = toggleFn(theme)
      const selectedStyles = toggleStyles['&.Mui-selected'] as Record<string, unknown>
      assert.equal(selectedStyles.color, expected.color)
      assert.equal(selectedStyles.bgcolor, expected.bgTint)
    }
  }

  const { getContrastRatio } = await import('@mui/material/styles')
  const { permissionOutlinedButtonSx, permissionOutlinedChipSx } =
    await import('../src/renderer/src/lib/permissionModeStyle')
  for (const mode of ['light', 'dark'] as const) {
    const theme = createAppTheme(mode)
    const paper = theme.palette.background.paper
    for (const perm of ['ask', 'auto', 'full'] as const) {
      const chipStyles = (
        permissionOutlinedChipSx(perm) as (t: typeof theme) => Record<string, unknown>
      )(theme)
      const btnStyles = (
        permissionOutlinedButtonSx(perm) as (t: typeof theme) => Record<string, unknown>
      )(theme)
      assert.ok(
        getContrastRatio(String(chipStyles.color), paper) >= 4.5,
        `${mode} ${perm} chip contrast must be >= 4.5:1`
      )
      assert.ok(
        getContrastRatio(String(btnStyles.color), paper) >= 4.5,
        `${mode} ${perm} button contrast must be >= 4.5:1`
      )
      const toggleStyles = (
        permissionToggleButtonSx(perm) as (t: typeof theme) => Record<string, unknown>
      )(theme)
      assert.ok(
        '&:not(.Mui-disabled) [data-phi-permission-icon="true"]' in toggleStyles,
        'disabled ToggleButtons must not bleed saturated icon colors'
      )
      const selectedDisabled = (toggleStyles['&.Mui-selected'] as Record<string, unknown>)[
        '&.Mui-disabled'
      ] as Record<string, unknown>
      assert.equal(selectedDisabled.color, 'action.disabled')
      const unselectedDisabled = toggleStyles['&.Mui-disabled'] as Record<string, unknown>
      assert.equal(unselectedDisabled.color, 'action.disabled')
      const btnDisabled = btnStyles['&.Mui-disabled'] as Record<string, unknown>
      assert.equal(btnDisabled.color, 'action.disabled')
      assert.equal(btnDisabled.borderColor, 'action.disabledBackground')
    }
  }

  for (const compact of [false, true]) {
    const disabledMarkup = renderToStaticMarkup(
      createElement(
        ThemeProvider,
        { theme: createAppTheme('light') },
        createElement(PermissionModeSelector, {
          mode: 'full',
          disabled: true,
          compact,
          onSelectMode: () => undefined
        })
      )
    )
    const activeColor = permissionModeColors(createAppTheme('light'), 'full').iconColor
    assert.doesNotMatch(
      disabledMarkup,
      new RegExp(`color="${activeColor.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`),
      'disabled PermissionModeSelector trigger icon must inherit action.disabled instead of active color'
    )
  }
})
