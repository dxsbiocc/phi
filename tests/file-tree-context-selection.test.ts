import assert from 'node:assert/strict'
import test, { beforeEach } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTheme, ThemeProvider } from '@mui/material'
import { setUiLanguage } from '../src/renderer/src/lib/i18n'
import { FileTreeRootRow } from '../src/renderer/src/features/file-preview/components/FileTreeRootRow'
import { FileTreeRow } from '../src/renderer/src/features/file-preview/components/FileTreeRow'
import { contextMenuAnchorPosition } from '../src/renderer/src/features/file-preview/hooks/useFileTreeActions'
import {
  fileTreeRowBgColor,
  fileTreeRowBoxShadow,
  fileTreeRowFontWeight,
  fileTreeRowTextColor,
  resolveFileTreeRowVisualState,
  sameFileTreePath
} from '../src/renderer/src/features/file-preview/lib/fileTreeSelection'
import type { FileTreeEntry } from '../src/renderer/src/types'

const rootPath = '/work/hb001'
const directoryEntry: FileTreeEntry = {
  path: '/work/hb001/results',
  name: 'results',
  displayPath: 'results',
  kind: 'directory'
}
const fileEntry: FileTreeEntry = {
  path: '/work/hb001/cells.tsv',
  name: 'cells.tsv',
  displayPath: 'cells.tsv',
  kind: 'file'
}

beforeEach(() => setUiLanguage('zh-CN'))

test('sameFileTreePath normalizes trailing slashes across local and remote paths', () => {
  assert.equal(sameFileTreePath('', ''), false)
  assert.equal(sameFileTreePath(null, '/work/hb001'), false)
  assert.equal(sameFileTreePath('/work/hb001/', '/work/hb001'), true)
  assert.equal(sameFileTreePath('/', '/'), true)
  assert.equal(
    sameFileTreePath('ssh://cluster/work/hb001/results/', 'ssh://cluster/work/hb001/results'),
    true
  )
  assert.equal(sameFileTreePath('ssh://cluster/', 'ssh://cluster/'), true)
  assert.equal(sameFileTreePath('/work/hb001/results', '/work/hb001/results_2'), false)
})

test('right-clicking a child folder or file highlights the target and clears root fallback highlight', () => {
  const rootBefore = resolveFileTreeRowVisualState({
    rowPath: rootPath,
    rootPath,
    activePath: rootPath,
    contextTargetPath: null
  })
  assert.deepEqual(rootBefore, {
    visualState: 'active',
    isActiveLocation: true,
    isSelected: true,
    isContextTarget: false
  })

  const rootDuringChildMenu = resolveFileTreeRowVisualState({
    rowPath: rootPath,
    rootPath,
    activePath: rootPath,
    contextTargetPath: directoryEntry.path
  })
  assert.deepEqual(rootDuringChildMenu, {
    visualState: 'idle',
    isActiveLocation: true,
    isSelected: false,
    isContextTarget: false
  })

  const targetDuringChildMenu = resolveFileTreeRowVisualState({
    rowPath: directoryEntry.path,
    rootPath,
    activePath: rootPath,
    contextTargetPath: directoryEntry.path
  })
  assert.deepEqual(targetDuringChildMenu, {
    visualState: 'context-target',
    isActiveLocation: false,
    isSelected: true,
    isContextTarget: true
  })

  const siblingDuringChildMenu = resolveFileTreeRowVisualState({
    rowPath: fileEntry.path,
    rootPath,
    activePath: rootPath,
    contextTargetPath: directoryEntry.path
  })
  assert.deepEqual(siblingDuringChildMenu, {
    visualState: 'idle',
    isActiveLocation: false,
    isSelected: false,
    isContextTarget: false
  })
})

test('right-clicking another item mutes an open non-root file while keeping its location marker', () => {
  const openFile = '/work/hb001/01_overview.py'
  const openFileState = resolveFileTreeRowVisualState({
    rowPath: openFile,
    rootPath,
    activePath: openFile,
    contextTargetPath: fileEntry.path
  })
  assert.deepEqual(openFileState, {
    visualState: 'active-muted',
    isActiveLocation: true,
    isSelected: false,
    isContextTarget: false
  })

  const rightClickedOpenFile = resolveFileTreeRowVisualState({
    rowPath: openFile,
    rootPath,
    activePath: openFile,
    contextTargetPath: openFile
  })
  assert.deepEqual(rightClickedOpenFile, {
    visualState: 'context-target',
    isActiveLocation: true,
    isSelected: true,
    isContextTarget: true
  })

  const rightClickedRoot = resolveFileTreeRowVisualState({
    rowPath: rootPath,
    rootPath,
    activePath: rootPath,
    contextTargetPath: rootPath
  })
  assert.deepEqual(rightClickedRoot, {
    visualState: 'context-target',
    isActiveLocation: true,
    isSelected: true,
    isContextTarget: true
  })
})

test('FileTreeRow and FileTreeRootRow render explicit context-target selection attributes and ring styles', () => {
  const lightTheme = createTheme({ palette: { mode: 'light' } })
  const darkTheme = createTheme({ palette: { mode: 'dark' } })

  assert.notEqual(fileTreeRowBgColor(lightTheme, 'context-target'), 'transparent')
  assert.match(fileTreeRowBoxShadow(lightTheme, 'context-target'), /^inset 0 0 0 1px /)
  assert.match(fileTreeRowBoxShadow(darkTheme, 'context-target'), /^inset 0 0 0 1px /)
  assert.equal(fileTreeRowBoxShadow(lightTheme, 'active'), 'none')
  assert.equal(fileTreeRowTextColor('context-target'), 'primary.main')
  assert.equal(fileTreeRowTextColor('active-muted'), 'text.primary')
  assert.equal(fileTreeRowFontWeight('context-target'), 600)
  assert.equal(fileTreeRowFontWeight('context-target', true), 700)
  assert.equal(fileTreeRowFontWeight('idle', true), 500)

  const targetRowMarkup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: lightTheme },
      createElement(FileTreeRow, {
        entry: directoryEntry,
        depth: 1,
        isExpanded: false,
        isActive: false,
        visualState: 'context-target',
        onClick: () => undefined
      })
    )
  )
  assert.match(targetRowMarkup, /data-phi-file-path="\/work\/hb001\/results"/)
  assert.match(targetRowMarkup, /data-phi-file-selected="true"/)
  assert.match(targetRowMarkup, /data-phi-file-context-target="true"/)
  assert.doesNotMatch(targetRowMarkup, /aria-current="location"/)
  assert.match(targetRowMarkup, /box-shadow:inset 0 0 0 1px/)

  const mutedOpenRowMarkup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: lightTheme },
      createElement(FileTreeRow, {
        entry: fileEntry,
        depth: 1,
        isExpanded: false,
        isActive: true,
        visualState: 'active-muted',
        onClick: () => undefined
      })
    )
  )
  assert.match(mutedOpenRowMarkup, /aria-current="location"/)
  assert.doesNotMatch(mutedOpenRowMarkup, /data-phi-file-selected="true"/)
  assert.doesNotMatch(mutedOpenRowMarkup, /data-phi-file-context-target="true"/)

  const idleRootMarkup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: lightTheme },
      createElement(FileTreeRootRow, {
        rootPath,
        rootName: 'hb001',
        isExpanded: true,
        isActive: true,
        visualState: 'idle',
        onToggle: () => undefined
      })
    )
  )
  assert.match(idleRootMarkup, /data-phi-file-tree-root="true"/)
  assert.match(idleRootMarkup, /aria-current="location"/)
  assert.doesNotMatch(idleRootMarkup, /data-phi-file-selected="true"/)
})

test('contextMenuAnchorPosition falls back to element bounds for synthetic zero-coordinate contextmenu events', () => {
  const fakeElement = {
    getBoundingClientRect: () => ({ left: 40, bottom: 180 })
  } as unknown as HTMLElement

  assert.deepEqual(
    contextMenuAnchorPosition({ clientX: 152, clientY: 244, currentTarget: fakeElement }),
    { left: 152, top: 244 }
  )
  assert.deepEqual(
    contextMenuAnchorPosition({ clientX: 0, clientY: 0, currentTarget: fakeElement }),
    { left: 64, top: 180 }
  )
})
