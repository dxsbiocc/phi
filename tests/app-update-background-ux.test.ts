import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTheme, ThemeProvider } from '@mui/material'

import type { AppUpdateCheck, AppUpdateDownloadState } from '../src/shared/appUpdateTypes'
import { AppUpdateTopBarIndicator } from '../src/renderer/src/components/app-shell/AppUpdateTopBarIndicator'
import { TopRightControls } from '../src/renderer/src/components/app-shell/TopRightControls'
import { BackgroundJobsPanel } from '../src/renderer/src/features/jobs/BackgroundJobsPanel'
import { AppUpdateJobRow } from '../src/renderer/src/features/jobs/components/AppUpdateJobRow'
import { AppUpdateSection } from '../src/renderer/src/features/settings/components/AppUpdateSection'
import {
  DEFAULT_APP_UPDATE_RELEASES_URL,
  hasVisibleAppUpdateJob,
  isAppUpdateDownloadActive,
  requestOpenAppUpdateDialog,
  resetAppUpdateCheckStateForTests,
  resetAppUpdateDownloadStateForTests,
  resolveAppUpdateDialogData,
  setAppUpdateDownloadStateForTests,
  subscribeOpenAppUpdateDialog
} from '../src/renderer/src/lib/appUpdateStore'
import { setUiLanguage } from '../src/renderer/src/lib/i18n'
import { glassPrimaryButtonSx } from '../src/renderer/src/lib/minimalGlassStyles'

const IDLE_STATE: AppUpdateDownloadState = {
  stage: 'idle',
  downloadedBytes: 0,
  totalBytes: 0,
  percent: null
}

function renderWithTheme(element: React.ReactElement): string {
  return renderToStaticMarkup(createElement(ThemeProvider, { theme: createTheme() }, element))
}

beforeEach(() => {
  setUiLanguage('en')
  resetAppUpdateCheckStateForTests()
  resetAppUpdateDownloadStateForTests()
})

afterEach(() => {
  setUiLanguage('en')
  resetAppUpdateCheckStateForTests()
  resetAppUpdateDownloadStateForTests()
})

test('store helpers classify active/visible update stages and manage dialog open subscriptions', () => {
  assert.equal(isAppUpdateDownloadActive(IDLE_STATE), false)
  assert.equal(hasVisibleAppUpdateJob(IDLE_STATE), false)

  for (const stage of ['downloading', 'verifying', 'installing'] as const) {
    const state: AppUpdateDownloadState = { ...IDLE_STATE, stage }
    assert.equal(isAppUpdateDownloadActive(state), true)
    assert.equal(hasVisibleAppUpdateJob(state), true)
  }

  for (const stage of ['downloaded', 'error'] as const) {
    const state: AppUpdateDownloadState = { ...IDLE_STATE, stage }
    assert.equal(isAppUpdateDownloadActive(state), false)
    assert.equal(hasVisibleAppUpdateJob(state), true)
  }

  let calls = 0
  const unsubscribe = subscribeOpenAppUpdateDialog(() => {
    calls += 1
  })
  requestOpenAppUpdateDialog()
  assert.equal(calls, 1)
  unsubscribe()
  requestOpenAppUpdateDialog()
  assert.equal(calls, 1)
})

test('resolveAppUpdateDialogData prefers available checks and synthesizes fallback data from active downloads', () => {
  const availableCheck: AppUpdateCheck = {
    status: 'available',
    currentVersion: '0.2.3',
    latestVersion: '0.2.4',
    releaseTitle: 'Phi v0.2.4',
    releaseNotes: '- Background update progress',
    releasesUrl: 'https://github.com/dxsbiocc/phi/releases/tag/v0.2.4',
    checkedAt: '2026-12-01T00:00:00.000Z'
  }
  assert.equal(resolveAppUpdateDialogData(availableCheck, IDLE_STATE), availableCheck)
  assert.equal(resolveAppUpdateDialogData(null, IDLE_STATE), null)

  const downloadedState: AppUpdateDownloadState = {
    stage: 'downloaded',
    version: '0.2.4',
    assetName: 'phi-0.2.4.dmg',
    installMode: 'open-installer',
    downloadedBytes: 120 * 1024 * 1024,
    totalBytes: 120 * 1024 * 1024,
    percent: 100
  }
  const synthesized = resolveAppUpdateDialogData(null, downloadedState)
  assert.deepEqual(synthesized, {
    status: 'available',
    latestVersion: '0.2.4',
    currentVersion: '',
    releasesUrl: DEFAULT_APP_UPDATE_RELEASES_URL,
    checkedAt: '',
    asset: {
      name: 'phi-0.2.4.dmg',
      downloadUrl: '',
      size: 120 * 1024 * 1024,
      installMode: 'open-installer'
    }
  })

  // Missing version or idle stage cannot synthesize dialog data.
  assert.equal(
    resolveAppUpdateDialogData(
      { ...availableCheck, status: 'up-to-date' },
      { ...downloadedState, version: undefined }
    ),
    null
  )
})

test('AppUpdateSection shows direct install and live download controls even without a fresh check result', () => {
  const downloadedMac: AppUpdateDownloadState = {
    stage: 'downloaded',
    version: '0.2.4',
    assetName: 'phi-0.2.4.dmg',
    installMode: 'open-installer',
    downloadedBytes: 100 * 1024 * 1024,
    totalBytes: 100 * 1024 * 1024,
    percent: 100
  }
  const downloadedWin: AppUpdateDownloadState = {
    ...downloadedMac,
    assetName: 'phi-0.2.4-setup.exe',
    installMode: 'auto-replace'
  }
  const downloading: AppUpdateDownloadState = {
    stage: 'downloading',
    version: '0.2.4',
    assetName: 'phi-0.2.4.dmg',
    installMode: 'open-installer',
    downloadedBytes: 42 * 1024 * 1024,
    totalBytes: 100 * 1024 * 1024,
    percent: 42
  }

  const macEn = renderWithTheme(
    createElement(AppUpdateSection, { initialResult: null, downloadStateOverride: downloadedMac })
  )
  assert.match(macEn, /Open installer/)
  assert.match(macEn, /SHA-256 verified/)
  assert.match(macEn, /Details/)

  const winEn = renderWithTheme(
    createElement(AppUpdateSection, { initialResult: null, downloadStateOverride: downloadedWin })
  )
  assert.match(winEn, /Restart to update/)

  const downloadingEn = renderWithTheme(
    createElement(AppUpdateSection, { initialResult: null, downloadStateOverride: downloading })
  )
  assert.match(downloadingEn, /Downloading 42%/)
  assert.match(downloadingEn, /42\.0 MB \/ 100\.0 MB/)
  assert.match(downloadingEn, /Cancel/)

  setUiLanguage('zh-CN')
  const macZh = renderWithTheme(
    createElement(AppUpdateSection, { initialResult: null, downloadStateOverride: downloadedMac })
  )
  assert.match(macZh, /打开安装包/)
  assert.match(macZh, /SHA-256 校验通过/)

  const downloadingZh = renderWithTheme(
    createElement(AppUpdateSection, { initialResult: null, downloadStateOverride: downloading })
  )
  assert.match(downloadingZh, /下载中 42%/)
  assert.match(downloadingZh, /取消/)
})

test('AppUpdateJobRow renders all non-idle stages cleanly in EN and ZH-CN', () => {
  const noop = (): void => undefined
  const renderRow = (downloadState: AppUpdateDownloadState): string =>
    renderWithTheme(
      createElement(AppUpdateJobRow, {
        downloadState,
        onOpenDetails: noop,
        onCancel: noop,
        onInstall: noop,
        onRetry: noop
      })
    )

  assert.equal(renderRow(IDLE_STATE), '')

  const downloading: AppUpdateDownloadState = {
    stage: 'downloading',
    version: '0.2.4',
    assetName: 'phi-0.2.4.dmg',
    installMode: 'open-installer',
    downloadedBytes: 50 * 1024 * 1024,
    totalBytes: 100 * 1024 * 1024,
    percent: 50
  }
  const verifying: AppUpdateDownloadState = { ...downloading, stage: 'verifying', percent: 100 }
  const downloaded: AppUpdateDownloadState = { ...downloading, stage: 'downloaded', percent: 100 }
  const installing: AppUpdateDownloadState = { ...downloading, stage: 'installing', percent: 100 }
  const failed: AppUpdateDownloadState = {
    ...downloading,
    stage: 'error',
    error: 'Checksum mismatch'
  }

  setUiLanguage('en')
  const dlEn = renderRow(downloading)
  assert.match(dlEn, /Phi v0\.2\.4/)
  assert.match(dlEn, /phi-0\.2\.4\.dmg/)
  assert.match(dlEn, /Downloading 50%/)
  assert.match(dlEn, /50\.0 MB \/ 100\.0 MB/)
  assert.match(dlEn, /Cancel/)
  assert.match(dlEn, /Details/)

  const verEn = renderRow(verifying)
  assert.match(verEn, /Verifying SHA-256…/)
  assert.match(verEn, /Details/)

  const doneEn = renderRow(downloaded)
  assert.match(doneEn, /SHA-256 verified/)
  assert.match(doneEn, /Open installer/)
  assert.match(doneEn, /Details/)

  const instEn = renderRow(installing)
  assert.match(instEn, /Launching installer…/)

  const errEn = renderRow(failed)
  assert.match(errEn, /Checksum mismatch/)
  assert.match(errEn, /Retry/)
  assert.match(errEn, /Details/)

  setUiLanguage('zh-CN')
  assert.match(renderRow(downloading), /下载中 50%/)
  assert.match(renderRow(downloading), /取消/)
  assert.match(renderRow(verifying), /正在校验 SHA-256…/)
  assert.match(renderRow(downloaded), /SHA-256 校验通过/)
  assert.match(renderRow(downloaded), /打开安装包/)
  assert.match(renderRow(installing), /正在启动安装程序…/)
  assert.match(renderRow(failed), /重试/)
})

test('AppUpdateTopBarIndicator and TopRightControls expose live pill and running job count', () => {
  assert.equal(renderWithTheme(createElement(AppUpdateTopBarIndicator)), '')

  const downloading: AppUpdateDownloadState = {
    stage: 'downloading',
    version: '0.2.4',
    assetName: 'phi-0.2.4.dmg',
    installMode: 'open-installer',
    downloadedBytes: 42 * 1024 * 1024,
    totalBytes: 100 * 1024 * 1024,
    percent: 42
  }
  const downloaded: AppUpdateDownloadState = {
    ...downloading,
    stage: 'downloaded',
    downloadedBytes: 100 * 1024 * 1024,
    percent: 100
  }

  setUiLanguage('en')
  const dlPillEn = renderWithTheme(
    createElement(AppUpdateTopBarIndicator, { downloadStateOverride: downloading })
  )
  assert.match(dlPillEn, /data-phi-app-update-topbar-pill="downloading"/)
  assert.match(dlPillEn, /Downloading 42%/)

  const donePillEn = renderWithTheme(
    createElement(AppUpdateTopBarIndicator, { downloadStateOverride: downloaded })
  )
  assert.match(donePillEn, /data-phi-app-update-topbar-pill="downloaded"/)
  assert.match(donePillEn, /Install v0\.2\.4/)

  setUiLanguage('zh-CN')
  const dlPillZh = renderWithTheme(
    createElement(AppUpdateTopBarIndicator, { downloadStateOverride: downloading })
  )
  assert.match(dlPillZh, /更新 42%/)

  const donePillZh = renderWithTheme(
    createElement(AppUpdateTopBarIndicator, { downloadStateOverride: downloaded })
  )
  assert.match(donePillZh, /安装 v0\.2\.4/)

  // Live store integration with TopRightControls and BackgroundJobsPanel.
  setAppUpdateDownloadStateForTests(downloading)
  const controlsDuringDownload = renderWithTheme(
    createElement(TopRightControls, {
      showSidePanelRefresh: false,
      sidePanelRefreshDisabled: false,
      activePanels: [],
      showSidePanelButtons: true,
      onRefreshSidePanel: () => undefined,
      onTogglePanel: () => undefined
    })
  )
  assert.match(controlsDuringDownload, /data-phi-app-update-topbar-pill="downloading"/)
  assert.match(controlsDuringDownload, /data-phi-background-jobs-running-count="1"/)

  setAppUpdateDownloadStateForTests(downloaded)
  const controlsReady = renderWithTheme(
    createElement(TopRightControls, {
      showSidePanelRefresh: false,
      sidePanelRefreshDisabled: false,
      activePanels: [],
      showSidePanelButtons: true,
      onRefreshSidePanel: () => undefined,
      onTogglePanel: () => undefined
    })
  )
  assert.match(controlsReady, /data-phi-app-update-topbar-pill="downloaded"/)
  assert.match(controlsReady, /data-phi-background-jobs-running-count="0"/)

  const panelReady = renderWithTheme(
    createElement(BackgroundJobsPanel, { onOpenSession: () => undefined })
  )
  assert.match(panelReady, /data-phi-app-update-job-row="downloaded"/)
  assert.match(panelReady, /打开安装包/)
})

test('AppUpdateSection renders mirror selector, retry hint, and continue download CTA', () => {
  const retrying: AppUpdateDownloadState = {
    stage: 'downloading',
    version: '0.2.14',
    assetName: 'phi-0.2.14.dmg',
    installMode: 'open-installer',
    downloadedBytes: 40 * 1024 * 1024,
    totalBytes: 100 * 1024 * 1024,
    percent: 40,
    activeSource: 'github',
    retryAttempt: 2,
    maxRetries: 3,
    resumed: true
  }
  const resumableErr: AppUpdateDownloadState = {
    ...retrying,
    stage: 'error',
    canResume: true,
    error: 'net::ERR_HTTP2_PROTOCOL_ERROR'
  }
  const resumableIdle: AppUpdateDownloadState = {
    stage: 'idle',
    version: '0.2.14',
    downloadedBytes: 0,
    totalBytes: 0,
    percent: null,
    canResume: true
  }
  const available: AppUpdateCheck = {
    status: 'available',
    currentVersion: '0.2.13',
    latestVersion: '0.2.14',
    releasesUrl: DEFAULT_APP_UPDATE_RELEASES_URL,
    checkedAt: '2026-12-09T00:00:00.000Z'
  }

  setUiLanguage('en')
  const retryEn = renderWithTheme(
    createElement(AppUpdateSection, {
      initialResult: available,
      downloadStateOverride: retrying,
      initialUpdateSource: 'custom'
    })
  )
  assert.match(retryEn, /Download source/)
  assert.match(retryEn, /Connection interrupted, resuming \(2\/3\)…/)

  assert.match(
    renderWithTheme(
      createElement(AppUpdateSection, {
        initialResult: available,
        downloadStateOverride: resumableErr
      })
    ),
    /Continue download/
  )
  assert.match(
    renderWithTheme(
      createElement(AppUpdateSection, {
        initialResult: available,
        downloadStateOverride: resumableIdle
      })
    ),
    /Continue download/
  )

  setUiLanguage('zh-CN')
  assert.match(
    renderWithTheme(
      createElement(AppUpdateSection, {
        initialResult: available,
        downloadStateOverride: resumableErr
      })
    ),
    /继续下载/
  )
})

test('glassPrimaryButtonSx defers colors and hover contrast to the active MUI primary theme', () => {
  for (const mode of ['light', 'dark'] as const) {
    const style = glassPrimaryButtonSx(createTheme({ palette: { mode } })) as Record<
      string,
      unknown
    >
    assert.equal(style.bgcolor, undefined)
    assert.equal(style.backgroundColor, undefined)
    assert.equal(style.color, undefined)
    assert.equal(style['&:hover'], undefined)
  }
})
