import type { MenuItemConstructorOptions } from 'electron'

import type { MenuBarAction } from '../shared/menuBarTypes'
import { normalizeUiLanguage, type UiLanguage } from '../shared/uiLanguage'

export interface BuildApplicationMenuTemplateOptions {
  platform: NodeJS.Platform
  isDev: boolean
  language: UiLanguage
  appName: string
  queueAction: (action: MenuBarAction) => void
}

function menuCopy(language: UiLanguage, appName: string): Record<string, string> {
  if (normalizeUiLanguage(language) === 'zh-CN') {
    return {
      about: `关于 ${appName}`,
      checkForUpdates: '检查更新…',
      settings: '设置…',
      services: '服务',
      hide: `隐藏 ${appName}`,
      hideOthers: '隐藏其他',
      unhide: '显示全部',
      quit: `退出 ${appName}`,
      file: '文件',
      newChat: '新建对话',
      closeWindow: '关闭窗口',
      edit: '编辑',
      undo: '撤销',
      redo: '重做',
      cut: '剪切',
      copy: '拷贝',
      paste: '粘贴',
      delete: '删除',
      selectAll: '全选',
      view: '视图',
      reload: '重新加载',
      forceReload: '强制重新加载',
      toggleDevTools: '切换开发者工具',
      actualSize: '实际大小',
      zoomIn: '放大',
      zoomOut: '缩小',
      toggleFullScreen: '进入全屏幕',
      window: '窗口',
      minimize: '最小化',
      zoom: '缩放',
      front: '前置全部窗口'
    }
  }
  return {
    about: `About ${appName}`,
    checkForUpdates: 'Check for Updates…',
    settings: 'Settings…',
    services: 'Services',
    hide: `Hide ${appName}`,
    hideOthers: 'Hide Others',
    unhide: 'Show All',
    quit: `Quit ${appName}`,
    file: 'File',
    newChat: 'New Chat',
    closeWindow: 'Close Window',
    edit: 'Edit',
    undo: 'Undo',
    redo: 'Redo',
    cut: 'Cut',
    copy: 'Copy',
    paste: 'Paste',
    delete: 'Delete',
    selectAll: 'Select All',
    view: 'View',
    reload: 'Reload',
    forceReload: 'Force Reload',
    toggleDevTools: 'Toggle Developer Tools',
    actualSize: 'Actual Size',
    zoomIn: 'Zoom In',
    zoomOut: 'Zoom Out',
    toggleFullScreen: 'Toggle Full Screen',
    window: 'Window',
    minimize: 'Minimize',
    zoom: 'Zoom',
    front: 'Bring All to Front'
  }
}

export function buildApplicationMenuTemplate(
  options: BuildApplicationMenuTemplateOptions
): MenuItemConstructorOptions[] | null {
  if (options.platform !== 'darwin') return null

  const copy = menuCopy(options.language, options.appName)
  const viewSubmenu: MenuItemConstructorOptions[] = [
    ...(options.isDev
      ? [
          { role: 'reload' as const, label: copy.reload },
          { role: 'forceReload' as const, label: copy.forceReload },
          { role: 'toggleDevTools' as const, label: copy.toggleDevTools },
          { type: 'separator' as const }
        ]
      : []),
    { role: 'resetZoom', label: copy.actualSize },
    { role: 'zoomIn', label: copy.zoomIn },
    { role: 'zoomOut', label: copy.zoomOut },
    { type: 'separator' },
    { role: 'togglefullscreen', label: copy.toggleFullScreen }
  ]

  return [
    {
      label: options.appName,
      submenu: [
        { role: 'about', label: copy.about },
        { type: 'separator' },
        {
          label: copy.checkForUpdates,
          click: () => options.queueAction('check-updates')
        },
        {
          label: copy.settings,
          accelerator: 'CommandOrControl+,',
          click: () => options.queueAction('open-settings')
        },
        { type: 'separator' },
        { role: 'services', label: copy.services },
        { type: 'separator' },
        { role: 'hide', label: copy.hide },
        { role: 'hideOthers', label: copy.hideOthers },
        { role: 'unhide', label: copy.unhide },
        { type: 'separator' },
        { role: 'quit', label: copy.quit }
      ]
    },
    {
      label: copy.file,
      submenu: [
        {
          label: copy.newChat,
          accelerator: 'CommandOrControl+N',
          click: () => options.queueAction('new-chat')
        },
        { type: 'separator' },
        { role: 'close', label: copy.closeWindow }
      ]
    },
    {
      label: copy.edit,
      submenu: [
        { role: 'undo', label: copy.undo },
        { role: 'redo', label: copy.redo },
        { type: 'separator' },
        { role: 'cut', label: copy.cut },
        { role: 'copy', label: copy.copy },
        { role: 'paste', label: copy.paste },
        { role: 'delete', label: copy.delete },
        { role: 'selectAll', label: copy.selectAll }
      ]
    },
    {
      label: copy.view,
      submenu: viewSubmenu
    },
    {
      label: copy.window,
      submenu: [
        { role: 'minimize', label: copy.minimize },
        { role: 'zoom', label: copy.zoom },
        { type: 'separator' },
        { role: 'front', label: copy.front }
      ]
    }
  ]
}
