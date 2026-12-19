import { Menu } from 'electron'

import type { MenuBarAction } from '../shared/menuBarTypes'
import type { UiLanguage } from '../shared/uiLanguage'
import { buildApplicationMenuTemplate } from './application-menu-template'

export { buildApplicationMenuTemplate }

export interface ApplicationMenuController {
  rebuild: () => void
}

export interface InstallApplicationMenuOptions {
  isDev: boolean
  appName: string
  getUiLanguage: () => UiLanguage
  queueAction: (action: MenuBarAction) => void
}

export function installApplicationMenu(
  options: InstallApplicationMenuOptions
): ApplicationMenuController | null {
  if (process.platform !== 'darwin') return null

  const rebuild = (): void => {
    const template = buildApplicationMenuTemplate({
      platform: process.platform,
      isDev: options.isDev,
      language: options.getUiLanguage(),
      appName: options.appName,
      queueAction: options.queueAction
    })
    if (template) {
      Menu.setApplicationMenu(Menu.buildFromTemplate(template))
    }
  }

  rebuild()
  return { rebuild }
}
