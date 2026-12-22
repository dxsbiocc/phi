import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ThemeProvider } from '@mui/material'

import { createAppTheme } from '../src/renderer/src/theme'
import {
  clearPendingAppSnackbars,
  registerAppSnackbarHandler,
  showAppSnackbar,
  type AppSnackbarSeverity
} from '../src/renderer/src/lib/appSnackbar'
import { ResultDownloadStatus } from '../src/renderer/src/features/file-preview/components/ResultDownloadStatus'

const rendererRoot = path.resolve(process.cwd(), 'src/renderer/src')

function collectSourceFiles(dir: string): string[] {
  const results: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry)
    if (statSync(full).isDirectory()) {
      results.push(...collectSourceFiles(full))
    } else if (full.endsWith('.ts') || full.endsWith('.tsx')) {
      results.push(full)
    }
  }
  return results
}

test('only AppDialogs.tsx renders a top-centered MUI Snackbar with modal-safe zIndex and modal centering', () => {
  const snackbarFiles = collectSourceFiles(rendererRoot)
    .filter((file) => /<Snackbar\b/.test(readFileSync(file, 'utf8')))
    .map((file) => path.relative(rendererRoot, file).split(path.sep).join('/'))

  assert.deepEqual(snackbarFiles, ['AppDialogs.tsx'])

  const appDialogsSource = readFileSync(path.join(rendererRoot, 'AppDialogs.tsx'), 'utf8')
  assert.match(
    appDialogsSource,
    /anchorOrigin=\{\{\s*vertical:\s*'top',\s*horizontal:\s*'center'\s*\}\}/
  )
  assert.match(appDialogsSource, /theme\.zIndex\.modal\s*\+\s*100/)
  assert.match(appDialogsSource, /isProviderDialogOpen/)
  assert.match(appDialogsSource, /isNewProjectDialogOpen/)
})

test('showAppSnackbar routes trimmed notices, flushes pre-mount queued notices, and cleans up on unregister', () => {
  clearPendingAppSnackbars()
  showAppSnackbar('queued before mount', 'info')

  const calls: Array<{ message: string; severity: AppSnackbarSeverity | undefined }> = []
  const unregister = registerAppSnackbarHandler((message, severity) => {
    calls.push({ message, severity })
  })

  try {
    showAppSnackbar('  已保存 861 B 到 /tmp/variants.vcf  ', 'success')
    showAppSnackbar('   ', 'info')
    assert.deepEqual(calls, [
      { message: 'queued before mount', severity: 'info' },
      { message: '已保存 861 B 到 /tmp/variants.vcf', severity: 'success' }
    ])
  } finally {
    unregister()
    clearPendingAppSnackbars()
  }

  showAppSnackbar('after unregister', 'error')
  assert.equal(calls.length, 2)
  clearPendingAppSnackbars()
})

test('PhiPluginCatalogDialog suppresses duplicate catalog toast while detail view is active', () => {
  const source = readFileSync(
    path.join(rendererRoot, 'features/phi-plugin/components/PhiPluginCatalogDialog.tsx'),
    'utf8'
  )
  assert.match(source, /useAppSnackbarMessage\(showingDetail \? null : error/)
  assert.match(source, /useAppSnackbarMessage\(showingDetail \? null : notice/)
})

test('ResultDownloadStatus does not render inline Alert banners for saved or error download states', () => {
  const theme = createAppTheme('light')

  const savedHtml = renderToStaticMarkup(
    React.createElement(
      ThemeProvider,
      { theme },
      React.createElement(ResultDownloadStatus, {
        state: {
          status: 'saved',
          sourcePath: 'remote://host/variants.vcf',
          path: '/tmp/variants.vcf',
          bytes: 861,
          remoteDigestVerified: true
        }
      })
    )
  )
  assert.equal(savedHtml, '')

  const errorHtml = renderToStaticMarkup(
    React.createElement(
      ThemeProvider,
      { theme },
      React.createElement(ResultDownloadStatus, {
        state: {
          status: 'error',
          sourcePath: 'remote://host/variants.vcf',
          message: 'Download failed'
        }
      })
    )
  )
  assert.equal(errorHtml, '')

  const runningHtml = renderToStaticMarkup(
    React.createElement(
      ThemeProvider,
      { theme },
      React.createElement(ResultDownloadStatus, {
        state: {
          status: 'running',
          requestId: 'req-1',
          sourcePath: 'remote://host/variants.vcf',
          phase: 'downloading',
          bytesDownloaded: 512,
          totalBytes: 1024
        }
      })
    )
  )
  assert.match(runningHtml, /progressbar/)
  assert.doesNotMatch(runningHtml, /MuiAlert/)
})

test('settings panels and dialogs do not render inline MUI Alert banners', () => {
  const settingsRoots = [
    path.join(rendererRoot, 'features/settings'),
    path.join(rendererRoot, 'features/memory'),
    path.join(rendererRoot, 'features/environment')
  ]
  const settingsFiles = [
    ...settingsRoots.flatMap((dir) => collectSourceFiles(dir)),
    path.join(rendererRoot, 'components/SettingsDialog.tsx'),
    path.join(rendererRoot, 'components/PermissionView.tsx'),
    path.join(rendererRoot, 'features/chat/components/AutoCompactionSettingsSection.tsx'),
    path.join(rendererRoot, 'features/wrapper/components/RemoteHostSettings.tsx'),
    path.join(rendererRoot, 'features/wrapper/components/RemoteHostProfilesPanel.tsx'),
    path.join(rendererRoot, 'features/wrapper/components/RemoteHostDialog.tsx'),
    path.join(rendererRoot, 'features/wrapper/components/RemoteHostPasswordBootstrapDialog.tsx')
  ]

  const offenders = settingsFiles
    .filter((file) => /<Alert\b/.test(readFileSync(file, 'utf8')))
    .map((file) => path.relative(rendererRoot, file).split(path.sep).join('/'))

  assert.deepEqual(offenders, [])
})
