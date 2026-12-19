import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import type { MenuItemConstructorOptions } from 'electron'

import { buildApplicationMenuTemplate } from '../src/main/application-menu-template'
import type { MenuBarAction } from '../src/shared/menuBarTypes'

function getSubmenu(
  template: MenuItemConstructorOptions[],
  label: string
): MenuItemConstructorOptions[] {
  const entry = template.find((item) => item.label === label)
  assert.ok(entry && Array.isArray(entry.submenu), `missing submenu ${label}`)
  return entry.submenu
}

test('macOS application menu exposes Check for Updates, Settings, and New Chat actions', () => {
  const actions: MenuBarAction[] = []
  const template = buildApplicationMenuTemplate({
    platform: 'darwin',
    isDev: false,
    language: 'en',
    appName: 'Phi',
    queueAction: (action) => actions.push(action)
  })
  assert.ok(template)
  assert.deepEqual(
    template.map((item) => item.label),
    ['Phi', 'File', 'Edit', 'View', 'Window']
  )

  const phiMenu = getSubmenu(template, 'Phi')
  const checkUpdates = phiMenu.find((item) => item.label === 'Check for Updates…')
  const settings = phiMenu.find((item) => item.label === 'Settings…')
  assert.ok(checkUpdates?.click)
  assert.equal(settings?.accelerator, 'CommandOrControl+,')
  assert.ok(settings?.click)
  checkUpdates.click(undefined as never, undefined as never, undefined as never)
  settings.click(undefined as never, undefined as never, undefined as never)

  const fileMenu = getSubmenu(template, 'File')
  const newChat = fileMenu.find((item) => item.label === 'New Chat')
  assert.equal(newChat?.accelerator, 'CommandOrControl+N')
  assert.ok(newChat?.click)
  newChat.click(undefined as never, undefined as never, undefined as never)

  assert.deepEqual(actions, ['check-updates', 'open-settings', 'new-chat'])

  const viewMenu = getSubmenu(template, 'View')
  assert.equal(
    viewMenu.some((item) => item.role === 'toggleDevTools'),
    false
  )
  assert.equal(
    viewMenu.some((item) => item.role === 'reload'),
    false
  )
})

test('macOS application menu localizes to zh-CN and keeps DevTools in dev mode only', () => {
  const template = buildApplicationMenuTemplate({
    platform: 'darwin',
    isDev: true,
    language: 'zh-CN',
    appName: 'Phi',
    queueAction: () => undefined
  })
  assert.ok(template)
  assert.deepEqual(
    template.map((item) => item.label),
    ['Phi', '文件', '编辑', '视图', '窗口']
  )

  const phiMenu = getSubmenu(template, 'Phi')
  assert.ok(phiMenu.some((item) => item.label === '检查更新…'))
  assert.ok(phiMenu.some((item) => item.label === '设置…'))

  const fileMenu = getSubmenu(template, '文件')
  assert.ok(fileMenu.some((item) => item.label === '新建对话'))

  const viewMenu = getSubmenu(template, '视图')
  assert.ok(viewMenu.some((item) => item.role === 'toggleDevTools'))
  assert.ok(viewMenu.some((item) => item.role === 'reload'))
})

test('application menu template returns null outside macOS and is wired in production', () => {
  assert.equal(
    buildApplicationMenuTemplate({
      platform: 'win32',
      isDev: false,
      language: 'en',
      appName: 'Phi',
      queueAction: () => undefined
    }),
    null
  )

  const mainEntry = readFileSync('src/main/index.ts', 'utf8')
  const settingsIpc = readFileSync('src/main/ipc/settings-ipc.ts', 'utf8')
  const commands = readFileSync('src/renderer/src/lib/app-shell/useAppCommands.ts', 'utf8')
  const updateSection = readFileSync(
    'src/renderer/src/features/settings/components/AppUpdateSection.tsx',
    'utf8'
  )

  assert.match(mainEntry, /installApplicationMenu\(\{/)
  assert.match(mainEntry, /onUiLanguageChanged: \(\) => applicationMenu\?\.rebuild\(\)/)
  assert.match(mainEntry, /webContents\.send\(IPC\.menuBar\.action\)/)
  assert.match(settingsIpc, /onUiLanguageChanged\?\.\(settings\.uiLanguage\)/)
  assert.match(commands, /action === 'check-updates'/)
  assert.match(commands, /rendererApi\.onMenuBarAction\?\.\(/)
  assert.match(updateSection, /autoCheckRequestId/)
})
