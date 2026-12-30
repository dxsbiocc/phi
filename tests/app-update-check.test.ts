import { beforeEach, afterEach } from 'node:test'
import { getUiLanguage, setUiLanguage } from '../src/renderer/src/lib/i18n'

// Keep these behavioral assertions explicit about their presentation language.
beforeEach(() => setUiLanguage('zh-CN'))
afterEach(() => setUiLanguage('en'))

import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTheme, ThemeProvider } from '@mui/material'

import {
  checkForAppUpdate,
  isTrustedChecksumUrl,
  OFFICIAL_MIRROR_BASE_URL,
  RELEASE_DOWNLOAD_PREFIX,
  RELEASES_PAGE_URL,
  resolveUpdateChecksumCandidates,
  resolveUpdateDownloadCandidates,
  selectReleaseUpdateAsset,
  type FetchInitLike,
  type FetchResponseLike
} from '../src/main/app-update-check'
import { AppUpdateDialog } from '../src/renderer/src/components/AppUpdateDialog'
import { AppUpdateSection } from '../src/renderer/src/features/settings/components/AppUpdateSection'

const now = (): Date => new Date('2026-10-12T00:00:00.000Z')

type FakeResponse = { ok: boolean; status: number; json: () => Promise<unknown> }

function respond(
  status: number,
  body: unknown = {}
): {
  calls: Array<{ url: string; headers: Record<string, string> }>
  fetchImpl: (url: string, init: { headers: Record<string, string> }) => Promise<FakeResponse>
} {
  const calls: Array<{ url: string; headers: Record<string, string> }> = []
  const fetchImpl = async (
    url: string,
    init: { headers: Record<string, string> }
  ): Promise<FakeResponse> => {
    calls.push({ url, headers: init.headers })
    return { ok: status >= 200 && status < 300, status, json: async () => body }
  }
  return { calls, fetchImpl }
}

const SAMPLE_RELEASE_ASSETS = [
  {
    name: 'Phi-0.2.1-arm64-mac.zip',
    browser_download_url:
      'https://github.com/dxsbiocc/phi/releases/download/v0.2.1/Phi-0.2.1-arm64-mac.zip',
    size: 145_000_000
  },
  {
    name: 'phi-0.2.1.dmg',
    browser_download_url: 'https://github.com/dxsbiocc/phi/releases/download/v0.2.1/phi-0.2.1.dmg',
    size: 148_897_792
  },
  {
    name: 'phi-0.2.1-setup.exe',
    browser_download_url:
      'https://github.com/dxsbiocc/phi/releases/download/v0.2.1/phi-0.2.1-setup.exe',
    size: 132_120_576
  },
  {
    name: 'Phi-0.2.1-x86_64.AppImage',
    browser_download_url:
      'https://github.com/dxsbiocc/phi/releases/download/v0.2.1/Phi-0.2.1-x86_64.AppImage',
    size: 155_189_248
  },
  {
    name: 'phi_0.2.1_amd64.deb',
    browser_download_url:
      'https://github.com/dxsbiocc/phi/releases/download/v0.2.1/phi_0.2.1_amd64.deb',
    size: 118_489_088
  },
  {
    name: 'SHA256SUMS.txt',
    browser_download_url: 'https://github.com/dxsbiocc/phi/releases/download/v0.2.1/SHA256SUMS.txt',
    size: 612
  }
]

test('a newer published release is reported with its own release page', async () => {
  const { calls, fetchImpl } = respond(200, {
    tag_name: 'v0.2.0',
    html_url: 'https://github.com/dxsbiocc/phi/releases/tag/v0.2.0',
    published_at: '2026-10-11T00:00:00Z'
  })
  const result = await checkForAppUpdate('0.1.0', fetchImpl, now)
  assert.equal(calls[0]?.url, 'https://api.github.com/repos/dxsbiocc/phi/releases/latest')
  assert.equal(calls[0]?.headers['User-Agent'], 'Phi/0.1.0')
  assert.deepEqual(result, {
    currentVersion: '0.1.0',
    checkedAt: '2026-10-12T00:00:00.000Z',
    status: 'available',
    latestVersion: '0.2.0',
    releasesUrl: 'https://github.com/dxsbiocc/phi/releases/tag/v0.2.0',
    publishedAt: '2026-10-11T00:00:00Z'
  })
})

test('release notes and platform installer assets are attached when available', async () => {
  const { fetchImpl } = respond(200, {
    tag_name: 'v0.2.1',
    name: 'Phi v0.2.1',
    body: '## What is Changed\n- In-app update dialog with SHA-256 verification',
    html_url: 'https://github.com/dxsbiocc/phi/releases/tag/v0.2.1',
    published_at: '2026-11-28T00:00:00Z',
    assets: SAMPLE_RELEASE_ASSETS
  })
  const winResult = await checkForAppUpdate('0.2.0', fetchImpl, now, {
    platform: 'win32',
    arch: 'x64',
    env: {}
  })
  assert.equal(winResult.releaseTitle, 'Phi v0.2.1')
  assert.match(winResult.releaseNotes ?? '', /In-app update dialog/)
  assert.deepEqual(winResult.asset, {
    name: 'phi-0.2.1-setup.exe',
    downloadUrl: 'https://github.com/dxsbiocc/phi/releases/download/v0.2.1/phi-0.2.1-setup.exe',
    size: 132_120_576,
    checksumUrl: 'https://github.com/dxsbiocc/phi/releases/download/v0.2.1/SHA256SUMS.txt',
    installMode: 'auto-replace'
  })

  const macAsset = selectReleaseUpdateAsset(SAMPLE_RELEASE_ASSETS, {
    platform: 'darwin',
    arch: 'arm64',
    env: {}
  })
  assert.equal(macAsset?.name, 'phi-0.2.1.dmg')
  assert.equal(macAsset?.installMode, 'open-installer')

  const macAutoReplaceAsset = selectReleaseUpdateAsset(SAMPLE_RELEASE_ASSETS, {
    platform: 'darwin',
    arch: 'arm64',
    env: {},
    macAppBundlePath: '/Applications/Phi.app'
  })
  assert.equal(macAutoReplaceAsset?.name, 'Phi-0.2.1-arm64-mac.zip')
  assert.equal(macAutoReplaceAsset?.installMode, 'auto-replace')

  const macDmgOnlyFallback = selectReleaseUpdateAsset(
    SAMPLE_RELEASE_ASSETS.filter((item) => !item.name.endsWith('.zip')),
    {
      platform: 'darwin',
      arch: 'arm64',
      env: {},
      macAppBundlePath: '/Applications/Phi.app'
    }
  )
  assert.equal(macDmgOnlyFallback?.name, 'phi-0.2.1.dmg')
  assert.equal(macDmgOnlyFallback?.installMode, 'open-installer')

  const appImageAsset = selectReleaseUpdateAsset(SAMPLE_RELEASE_ASSETS, {
    platform: 'linux',
    arch: 'x64',
    env: { APPIMAGE: '/home/user/Applications/Phi.AppImage' }
  })
  assert.equal(appImageAsset?.name, 'Phi-0.2.1-x86_64.AppImage')
  assert.equal(appImageAsset?.installMode, 'auto-replace')

  const debAsset = selectReleaseUpdateAsset(SAMPLE_RELEASE_ASSETS, {
    platform: 'linux',
    arch: 'x64',
    env: {}
  })
  assert.equal(debAsset?.name, 'phi_0.2.1_amd64.deb')
  assert.equal(debAsset?.installMode, 'open-installer')

  // Untrusted download hosts are rejected.
  const untrusted = selectReleaseUpdateAsset(
    [
      {
        name: 'phi-0.2.1.dmg',
        browser_download_url: 'https://evil.example/phi-0.2.1.dmg',
        size: 1024
      }
    ],
    { platform: 'darwin', arch: 'arm64', env: {} }
  )
  assert.equal(untrusted, undefined)
})

test('the same or an older release is up to date, and no release yet is not an error', async () => {
  for (const tag of ['v0.1.0', 'v0.0.9']) {
    const result = await checkForAppUpdate('0.1.0', respond(200, { tag_name: tag }).fetchImpl, now)
    assert.equal(result.status, 'up-to-date')
  }
  const none = await checkForAppUpdate('0.1.0', respond(404).fetchImpl, now)
  assert.equal(none.status, 'up-to-date')
  assert.equal(none.releasesUrl, RELEASES_PAGE_URL)
})

test('failures and untrusted release links are reported safely', async () => {
  const failed = await checkForAppUpdate('0.1.0', respond(503).fetchImpl, now)
  assert.equal(failed.status, 'error')
  assert.match(failed.error ?? '', /503/)

  const invalid = await checkForAppUpdate(
    '0.1.0',
    respond(200, { tag_name: 'latest' }).fetchImpl,
    now
  )
  assert.equal(invalid.status, 'error')

  const foreign = await checkForAppUpdate(
    '0.1.0',
    respond(200, { tag_name: 'v9.0.0', html_url: 'https://evil.example/download' }).fetchImpl,
    now
  )
  assert.equal(foreign.status, 'available')
  assert.equal(foreign.releasesUrl, RELEASES_PAGE_URL)

  const offline = await checkForAppUpdate(
    '0.1.0',
    async () => {
      throw new Error('getaddrinfo ENOTFOUND api.github.com')
    },
    now
  )
  assert.equal(offline.status, 'error')
  assert.match(offline.error ?? '', /ENOTFOUND/)
})

test('the settings section offers a manual check and an in-app update trigger for a newer version', () => {
  const render = (initialResult: Parameters<typeof AppUpdateSection>[0]['initialResult']): string =>
    renderToStaticMarkup(
      createElement(
        ThemeProvider,
        { theme: createTheme() },
        createElement(AppUpdateSection, { initialResult })
      )
    )
  const idle = render(null)
  assert.match(idle, /检查更新/)
  assert.doesNotMatch(idle, /查看并更新/)
  const available = render({
    status: 'available',
    currentVersion: '0.1.0',
    latestVersion: '0.2.0',
    releasesUrl: RELEASES_PAGE_URL,
    checkedAt: '2026-10-12T00:00:00.000Z'
  })
  assert.match(available, /有新版本 0\.2\.0，当前 0\.1\.0/)
  assert.match(available, /查看并更新/)
})

test('AppUpdateDialog renders release notes, download progress, and localized install actions', () => {
  const sampleUpdate = {
    status: 'available' as const,
    currentVersion: '0.2.0',
    latestVersion: '0.2.1',
    releaseTitle: 'Phi v0.2.1',
    releaseNotes: '### Highlights\n- Added verified in-app installer progress',
    releasesUrl: 'https://github.com/dxsbiocc/phi/releases/tag/v0.2.1',
    checkedAt: '2026-11-28T00:00:00.000Z',
    asset: {
      name: 'phi-0.2.1-setup.exe',
      downloadUrl: 'https://github.com/dxsbiocc/phi/releases/download/v0.2.1/phi-0.2.1-setup.exe',
      size: 104_857_600,
      checksumUrl: 'https://github.com/dxsbiocc/phi/releases/download/v0.2.1/SHA256SUMS.txt',
      installMode: 'auto-replace' as const
    }
  }

  const renderDialog = (
    downloadStateOverride?: Parameters<typeof AppUpdateDialog>[0]['downloadStateOverride']
  ): string =>
    renderToStaticMarkup(
      createElement(
        ThemeProvider,
        {
          theme: createTheme({
            components: { MuiDialog: { defaultProps: { disablePortal: true } } }
          })
        },
        createElement(AppUpdateDialog, {
          open: true,
          update: sampleUpdate,
          downloadStateOverride,
          onClose: () => undefined
        })
      )
    )

  assert.equal(getUiLanguage(), 'zh-CN')
  const idleZh = renderDialog()
  assert.match(idleZh, /data-phi-app-update-footer="true"/)
  assert.match(idleZh, /data-phi-app-update-stage="idle"/)
  assert.match(idleZh, /下载更新/)

  const downloadingZh = renderDialog({
    stage: 'downloading',
    version: '0.2.1',
    assetName: 'phi-0.2.1-setup.exe',
    installMode: 'auto-replace',
    downloadedBytes: 52_428_800,
    totalBytes: 104_857_600,
    percent: 50
  })
  assert.match(downloadingZh, /data-phi-app-update-footer="true"/)
  assert.match(downloadingZh, /data-phi-app-update-stage="downloading"/)
  assert.match(downloadingZh, /取消/)

  const downloadedZh = renderDialog({
    stage: 'downloaded',
    version: '0.2.1',
    assetName: 'phi-0.2.1-setup.exe',
    installMode: 'auto-replace',
    downloadedBytes: 104_857_600,
    totalBytes: 104_857_600,
    percent: 100
  })
  assert.match(downloadedZh, /data-phi-app-update-stage="downloaded"/)
  assert.match(downloadedZh, /SHA-256 校验通过/)
  assert.match(downloadedZh, /重启并更新/)

  const installingZh = renderDialog({
    stage: 'installing',
    version: '0.2.1',
    assetName: 'phi-0.2.1-setup.exe',
    installMode: 'auto-replace',
    downloadedBytes: 104_857_600,
    totalBytes: 104_857_600,
    percent: 100
  })
  assert.match(installingZh, /data-phi-app-update-stage="installing"/)
  // Keeps the verified badge & install hint intact while transitioning to installing so footer height stays constant.
  assert.match(installingZh, /SHA-256 校验通过/)
  assert.match(installingZh, /正在启动安装程序…/)

  setUiLanguage('en')
  const downloadedEn = renderDialog({
    stage: 'downloaded',
    version: '0.2.1',
    assetName: 'phi-0.2.1-setup.exe',
    installMode: 'auto-replace',
    downloadedBytes: 104_857_600,
    totalBytes: 104_857_600,
    percent: 100
  })
  assert.match(downloadedEn, /SHA-256 verified/)
  assert.match(downloadedEn, /Restart to update/)
})

const SAMPLE_SUMS_026 = [
  `${'1'.repeat(64)}  phi-0.2.6.dmg`,
  `${'2'.repeat(64)}  phi-0.2.6-setup.exe`,
  `${'3'.repeat(64)}  Phi-0.2.6-x86_64.AppImage`,
  `${'4'.repeat(64)}  phi_0.2.6_amd64.deb`,
  `${'5'.repeat(64)}  latest-mac.yml`,
  `${'6'.repeat(64)}  latest.yml`,
  `${'7'.repeat(64)}  latest-linux.yml`
].join('\n')

test('HTTP 403/429 on api.github.com falls back to zero-quota GitHub web releases and omits credentials', async () => {
  const recorded: Array<{ url: string; init: FetchInitLike }> = []
  const headersMap = (entries: Record<string, string>): { get(name: string): string | null } => ({
    get: (name) => entries[name.toLowerCase()] ?? null
  })

  const webFallbackFetch = async (url: string, init: FetchInitLike): Promise<FetchResponseLike> => {
    recorded.push({ url, init })
    if (url === 'https://api.github.com/repos/dxsbiocc/phi/releases/latest') {
      return { ok: false, status: 403, json: async () => ({ message: 'API rate limit exceeded' }) }
    }
    if (url === 'https://github.com/dxsbiocc/phi/releases/latest') {
      return {
        ok: false,
        status: 302,
        headers: headersMap({ location: 'https://github.com/dxsbiocc/phi/releases/tag/v0.2.6' }),
        json: async () => ({})
      }
    }
    if (url === 'https://github.com/dxsbiocc/phi/releases/download/v0.2.6/SHA256SUMS.txt') {
      return { ok: true, status: 200, json: async () => ({}), text: async () => SAMPLE_SUMS_026 }
    }
    if (url === 'https://github.com/dxsbiocc/phi/releases/download/v0.2.6/latest-mac.yml') {
      return {
        ok: true,
        status: 200,
        json: async () => ({}),
        text: async () =>
          [
            'version: 0.2.6',
            'files:',
            '  - url: phi-0.2.6.dmg',
            '    size: 150994944',
            "releaseDate: '2026-12-01T12:00:00.000Z'"
          ].join('\n')
      }
    }
    if (url === 'https://github.com/dxsbiocc/phi/releases/download/v0.2.6/latest.yml') {
      return {
        ok: true,
        status: 200,
        json: async () => ({}),
        text: async () =>
          [
            'version: 0.2.6',
            'files:',
            '  - url: phi-0.2.6-setup.exe',
            '    size: 134217728',
            "releaseDate: '2026-12-01T12:00:00.000Z'"
          ].join('\n')
      }
    }
    if (url === 'https://github.com/dxsbiocc/phi/releases/download/v0.2.6/latest-linux.yml') {
      return {
        ok: true,
        status: 200,
        json: async () => ({}),
        text: async () =>
          [
            'version: 0.2.6',
            'files:',
            '  - url: Phi-0.2.6-x86_64.AppImage',
            '    size: 159383552',
            "releaseDate: '2026-12-01T12:00:00.000Z'"
          ].join('\n')
      }
    }
    return { ok: false, status: 404, json: async () => ({}) }
  }

  // 1. Up-to-date short-circuits after the 302 Location check without downloading SHA256SUMS.txt.
  const upToDate = await checkForAppUpdate('0.2.6', webFallbackFetch, now, {
    platform: 'darwin',
    arch: 'arm64',
    env: {}
  })
  assert.deepEqual(upToDate, {
    currentVersion: '0.2.6',
    checkedAt: '2026-10-12T00:00:00.000Z',
    status: 'up-to-date',
    latestVersion: '0.2.6',
    releasesUrl: 'https://github.com/dxsbiocc/phi/releases/tag/v0.2.6'
  })
  assert.equal(recorded.length, 2)
  assert.ok(recorded.every((call) => call.init.credentials === 'omit'))
  assert.equal(recorded[1]?.init.redirect, 'manual')

  // 2. macOS arm64 update available via fallback with size and releaseDate from latest-mac.yml.
  recorded.length = 0
  const macAvailable = await checkForAppUpdate('0.2.5', webFallbackFetch, now, {
    platform: 'darwin',
    arch: 'arm64',
    env: {}
  })
  assert.deepEqual(macAvailable, {
    currentVersion: '0.2.5',
    checkedAt: '2026-10-12T00:00:00.000Z',
    status: 'available',
    latestVersion: '0.2.6',
    releasesUrl: 'https://github.com/dxsbiocc/phi/releases/tag/v0.2.6',
    publishedAt: '2026-12-01T12:00:00.000Z',
    asset: {
      name: 'phi-0.2.6.dmg',
      downloadUrl: 'https://github.com/dxsbiocc/phi/releases/download/v0.2.6/phi-0.2.6.dmg',
      size: 150_994_944,
      checksumUrl: 'https://github.com/dxsbiocc/phi/releases/download/v0.2.6/SHA256SUMS.txt',
      installMode: 'open-installer'
    }
  })
  assert.ok(recorded.every((call) => call.init.credentials === 'omit'))

  // 3. Windows x64 and Linux x64 (AppImage and deb) resolve their verified assets on fallback too.
  const winAvailable = await checkForAppUpdate('0.2.5', webFallbackFetch, now, {
    platform: 'win32',
    arch: 'x64',
    env: {}
  })
  assert.deepEqual(winAvailable.asset, {
    name: 'phi-0.2.6-setup.exe',
    downloadUrl: 'https://github.com/dxsbiocc/phi/releases/download/v0.2.6/phi-0.2.6-setup.exe',
    size: 134_217_728,
    checksumUrl: 'https://github.com/dxsbiocc/phi/releases/download/v0.2.6/SHA256SUMS.txt',
    installMode: 'auto-replace'
  })

  const linuxAppImage = await checkForAppUpdate('0.2.5', webFallbackFetch, now, {
    platform: 'linux',
    arch: 'x64',
    env: { APPIMAGE: '/opt/Phi.AppImage' }
  })
  assert.deepEqual(linuxAppImage.asset, {
    name: 'Phi-0.2.6-x86_64.AppImage',
    downloadUrl:
      'https://github.com/dxsbiocc/phi/releases/download/v0.2.6/Phi-0.2.6-x86_64.AppImage',
    size: 159_383_552,
    checksumUrl: 'https://github.com/dxsbiocc/phi/releases/download/v0.2.6/SHA256SUMS.txt',
    installMode: 'auto-replace'
  })

  const linuxDeb = await checkForAppUpdate('0.2.5', webFallbackFetch, now, {
    platform: 'linux',
    arch: 'x64',
    env: {}
  })
  assert.deepEqual(linuxDeb.asset, {
    name: 'phi_0.2.6_amd64.deb',
    downloadUrl: 'https://github.com/dxsbiocc/phi/releases/download/v0.2.6/phi_0.2.6_amd64.deb',
    size: 0,
    checksumUrl: 'https://github.com/dxsbiocc/phi/releases/download/v0.2.6/SHA256SUMS.txt',
    installMode: 'open-installer'
  })
})

test('web release fallback also supports followed response.url and handles empty releases safely', async () => {
  // Followed redirect to /releases/tag/v0.2.6 (when a fetch implementation follows redirects).
  const followedTagFetch = async (url: string): Promise<FetchResponseLike> => {
    if (url.startsWith('https://api.github.com/')) {
      return { ok: false, status: 429, json: async () => ({}) }
    }
    if (url === 'https://github.com/dxsbiocc/phi/releases/latest') {
      return {
        ok: true,
        status: 200,
        url: 'https://github.com/dxsbiocc/phi/releases/tag/v0.2.6',
        json: async () => ({})
      }
    }
    if (url.endsWith('/SHA256SUMS.txt')) {
      return { ok: true, status: 200, json: async () => ({}), text: async () => SAMPLE_SUMS_026 }
    }
    return { ok: false, status: 404, json: async () => ({}) }
  }
  const followed = await checkForAppUpdate('0.2.0', followedTagFetch, now, {
    platform: 'darwin',
    arch: 'arm64',
    env: {}
  })
  assert.equal(followed.status, 'available')
  assert.equal(followed.latestVersion, '0.2.6')
  assert.equal(followed.asset?.name, 'phi-0.2.6.dmg')
  assert.equal(followed.asset?.size, 0)

  // Redirect to /releases (no published release yet) is treated as up-to-date, just like 404.
  const noReleasesFetch = async (url: string): Promise<FetchResponseLike> => {
    if (url.startsWith('https://api.github.com/')) {
      return { ok: false, status: 403, json: async () => ({}) }
    }
    return {
      ok: false,
      status: 302,
      headers: {
        get: (name) => (name.toLowerCase() === 'location' ? '/dxsbiocc/phi/releases' : null)
      },
      json: async () => ({})
    }
  }
  const noReleases = await checkForAppUpdate('0.1.0', noReleasesFetch, now)
  assert.equal(noReleases.status, 'up-to-date')

  // Foreign redirect on web fallback is rejected and falls back to localized error.
  const untrustedRedirectFetch = async (url: string): Promise<FetchResponseLike> => {
    if (url.startsWith('https://api.github.com/')) {
      return { ok: false, status: 403, json: async () => ({}) }
    }
    return {
      ok: false,
      status: 302,
      headers: {
        get: (name) =>
          name.toLowerCase() === 'location'
            ? 'https://evil.example/dxsbiocc/phi/releases/tag/v9.9.9'
            : null
      },
      json: async () => ({})
    }
  }
  const rejected = await checkForAppUpdate('0.1.0', untrustedRedirectFetch, now, {
    language: 'en'
  })
  assert.equal(rejected.status, 'error')
  assert.equal(rejected.error, 'Update service returned HTTP 403')
})

test('update check errors localize cleanly in English and Simplified Chinese, including live UI language switches', async () => {
  const en403 = await checkForAppUpdate('0.2.5', respond(403).fetchImpl, now, { language: 'en' })
  assert.equal(en403.status, 'error')
  assert.equal(en403.error, 'Update service returned HTTP 403')

  const zh403 = await checkForAppUpdate('0.2.5', respond(403).fetchImpl, now, {
    language: 'zh-CN'
  })
  assert.equal(zh403.status, 'error')
  assert.equal(zh403.error, '更新服务返回 HTTP 403')

  const enInvalid = await checkForAppUpdate(
    '0.2.5',
    respond(200, { tag_name: 'not-a-semver' }).fetchImpl,
    now,
    { language: 'en' }
  )
  assert.equal(enInvalid.error, 'Latest release version is invalid')

  const zhInvalid = await checkForAppUpdate(
    '0.2.5',
    respond(200, { tag_name: 'not-a-semver' }).fetchImpl,
    now,
    { language: 'zh-CN' }
  )
  assert.equal(zhInvalid.error, '最新发布的版本号无效')

  const renderSection = (
    initialResult: Parameters<typeof AppUpdateSection>[0]['initialResult']
  ): string =>
    renderToStaticMarkup(
      createElement(
        ThemeProvider,
        { theme: createTheme() },
        createElement(AppUpdateSection, { initialResult })
      )
    )

  // Even if an error was captured in Chinese, switching UI to English renders pure English.
  setUiLanguage('en')
  const renderedEn = renderSection(zh403)
  assert.match(renderedEn, /Unable to check for updates: Update service returned HTTP 403/)
  assert.doesNotMatch(renderedEn, /更新服务返回/)

  // Conversely, switching UI to Chinese renders pure Simplified Chinese.
  setUiLanguage('zh-CN')
  const renderedZh = renderSection(en403)
  assert.match(renderedZh, /检查更新失败：更新服务返回 HTTP 403/)
  assert.doesNotMatch(renderedZh, /Update service returned/)
})

test('resolveUpdateDownloadCandidates and resolveUpdateChecksumCandidates enforce source modes and checksum whitelist', () => {
  const dmgUrl = `${RELEASE_DOWNLOAD_PREFIX}v0.2.15/phi-0.2.15.dmg`
  const sumsUrl = `${RELEASE_DOWNLOAD_PREFIX}v0.2.15/SHA256SUMS.txt`
  const asset = {
    name: 'phi-0.2.15.dmg',
    downloadUrl: dmgUrl,
    size: 100_000,
    checksumUrl: sumsUrl,
    installMode: 'open-installer' as const
  }
  const customMirror = 'https://cdn.example.test/phi///'

  assert.deepEqual(
    resolveUpdateDownloadCandidates({ asset, version: '0.2.15', sourceMode: 'auto' }),
    [{ source: 'github', url: dmgUrl }]
  )
  assert.deepEqual(
    resolveUpdateChecksumCandidates({ asset, version: '0.2.15', sourceMode: 'auto' }),
    [{ source: 'github', url: sumsUrl }]
  )

  assert.deepEqual(
    resolveUpdateDownloadCandidates({
      asset,
      version: '0.2.15',
      sourceMode: 'auto',
      officialMirrorBaseUrl: OFFICIAL_MIRROR_BASE_URL
    }),
    [
      { source: 'official-mirror', url: `${OFFICIAL_MIRROR_BASE_URL}/v0.2.15/phi-0.2.15.dmg` },
      { source: 'github', url: dmgUrl }
    ]
  )
  assert.deepEqual(
    resolveUpdateChecksumCandidates({
      asset,
      version: '0.2.15',
      sourceMode: 'auto',
      officialMirrorBaseUrl: OFFICIAL_MIRROR_BASE_URL
    }),
    [
      { source: 'official-mirror', url: `${OFFICIAL_MIRROR_BASE_URL}/v0.2.15/SHA256SUMS.txt` },
      { source: 'github', url: sumsUrl }
    ]
  )

  assert.deepEqual(
    resolveUpdateDownloadCandidates({
      asset,
      version: '0.2.15',
      sourceMode: 'official-mirror',
      officialMirrorBaseUrl: OFFICIAL_MIRROR_BASE_URL
    }),
    [{ source: 'official-mirror', url: `${OFFICIAL_MIRROR_BASE_URL}/v0.2.15/phi-0.2.15.dmg` }]
  )
  assert.deepEqual(
    resolveUpdateChecksumCandidates({
      asset,
      version: '0.2.15',
      sourceMode: 'official-mirror',
      officialMirrorBaseUrl: OFFICIAL_MIRROR_BASE_URL
    }),
    [{ source: 'official-mirror', url: `${OFFICIAL_MIRROR_BASE_URL}/v0.2.15/SHA256SUMS.txt` }]
  )

  assert.deepEqual(
    resolveUpdateDownloadCandidates({
      asset,
      version: '0.2.15',
      sourceMode: 'github',
      customMirrorUrl: customMirror,
      officialMirrorBaseUrl: OFFICIAL_MIRROR_BASE_URL
    }),
    [{ source: 'github', url: dmgUrl }]
  )

  assert.deepEqual(
    resolveUpdateDownloadCandidates({
      asset,
      version: '0.2.15',
      sourceMode: 'custom',
      customMirrorUrl: customMirror
    }),
    [
      { source: 'custom', url: 'https://cdn.example.test/phi/v0.2.15/phi-0.2.15.dmg' },
      { source: 'github', url: dmgUrl }
    ]
  )
  const customChecksums = resolveUpdateChecksumCandidates({
    asset,
    version: '0.2.15',
    sourceMode: 'custom',
    officialMirrorBaseUrl: OFFICIAL_MIRROR_BASE_URL
  })
  assert.deepEqual(customChecksums, [{ source: 'github', url: sumsUrl }])
  assert.equal(isTrustedChecksumUrl('https://cdn.example.test/phi/v0.2.15/SHA256SUMS.txt'), false)
  assert.equal(
    isTrustedChecksumUrl(
      `${OFFICIAL_MIRROR_BASE_URL.replace('https:', 'http:')}/v0.2.15/SHA256SUMS.txt`
    ),
    false
  )
  assert.equal(isTrustedChecksumUrl(`${OFFICIAL_MIRROR_BASE_URL}/v0.2.15/SHA256SUMS.txt`), true)
  assert.equal(isTrustedChecksumUrl(sumsUrl), true)
})

test('checkForAppUpdate supports official-mirror latest.json and auto fallback to GitHub', async () => {
  const mirrorLatestUrl = `${OFFICIAL_MIRROR_BASE_URL}/latest.json`
  const mirrorDmgUrl = `${OFFICIAL_MIRROR_BASE_URL}/v0.2.15/phi-0.2.15.dmg`
  const mirrorSumsUrl = `${OFFICIAL_MIRROR_BASE_URL}/v0.2.15/SHA256SUMS.txt`
  const githubDmgUrl = `${RELEASE_DOWNLOAD_PREFIX}v0.2.15/phi-0.2.15.dmg`
  const githubSumsUrl = `${RELEASE_DOWNLOAD_PREFIX}v0.2.15/SHA256SUMS.txt`

  const mirrorOkFetch = async (url: string): Promise<FetchResponseLike> => {
    if (url === mirrorLatestUrl) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          tag: 'v0.2.15',
          releaseTitle: 'Phi v0.2.15',
          releaseNotes: '- Mirror support',
          publishedAt: '2026-12-10T00:00:00Z',
          checksumsUrl: mirrorSumsUrl,
          assets: [{ name: 'phi-0.2.15.dmg', url: mirrorDmgUrl, size: 120_000_000 }]
        })
      }
    }
    return { ok: false, status: 404, json: async () => ({}) }
  }
  const mirrorAvailable = await checkForAppUpdate('0.2.14', mirrorOkFetch, now, {
    platform: 'darwin',
    arch: 'arm64',
    env: {},
    sourceMode: 'official-mirror',
    officialMirrorBaseUrl: OFFICIAL_MIRROR_BASE_URL
  })
  assert.equal(mirrorAvailable.status, 'available')
  assert.equal(mirrorAvailable.latestVersion, '0.2.15')
  assert.deepEqual(mirrorAvailable.asset, {
    name: 'phi-0.2.15.dmg',
    downloadUrl: mirrorDmgUrl,
    size: 120_000_000,
    checksumUrl: mirrorSumsUrl,
    installMode: 'open-installer',
    releaseTag: 'v0.2.15'
  })

  const callsOfficialOnly: string[] = []
  const mirrorFailFetch = async (url: string): Promise<FetchResponseLike> => {
    callsOfficialOnly.push(url)
    return { ok: false, status: 502, json: async () => ({}) }
  }
  const mirrorErr = await checkForAppUpdate('0.2.14', mirrorFailFetch, now, {
    language: 'en',
    sourceMode: 'official-mirror',
    officialMirrorBaseUrl: OFFICIAL_MIRROR_BASE_URL
  })
  assert.equal(mirrorErr.status, 'error')
  assert.equal(mirrorErr.error, 'Update service returned HTTP 502')
  assert.deepEqual(callsOfficialOnly, [mirrorLatestUrl])

  const callsAuto: string[] = []
  const autoFallbackFetch = async (url: string): Promise<FetchResponseLike> => {
    callsAuto.push(url)
    if (url === mirrorLatestUrl) return { ok: false, status: 503, json: async () => ({}) }
    if (url.endsWith('/releases/latest')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          tag_name: 'v0.2.15',
          html_url: RELEASES_PAGE_URL.replace('/latest', '/tag/v0.2.15'),
          assets: [
            { name: 'phi-0.2.15.dmg', browser_download_url: githubDmgUrl, size: 120_000_000 },
            { name: 'SHA256SUMS.txt', browser_download_url: githubSumsUrl, size: 120 }
          ]
        })
      }
    }
    return { ok: false, status: 404, json: async () => ({}) }
  }
  const autoResult = await checkForAppUpdate('0.2.14', autoFallbackFetch, now, {
    platform: 'darwin',
    arch: 'arm64',
    env: {},
    sourceMode: 'auto',
    officialMirrorBaseUrl: OFFICIAL_MIRROR_BASE_URL
  })
  assert.equal(autoResult.status, 'available')
  assert.equal(autoResult.asset?.downloadUrl, githubDmgUrl)
  assert.equal(callsAuto.length, 2)
  assert.equal(callsAuto[0], mirrorLatestUrl)
  assert.ok(callsAuto[1]?.endsWith('/releases/latest'))
})

test('checkForAppUpdate falls back to GitHub in auto mode when official mirror returns invalid latest.json', async () => {
  const seenUrls: string[] = []
  const mirrorBase = OFFICIAL_MIRROR_BASE_URL
  const fetchImpl = async (
    url: string
  ): Promise<{ ok: boolean; status: number; url: string; json: () => Promise<unknown> }> => {
    seenUrls.push(url)
    if (url.startsWith(`${mirrorBase}/`)) {
      return {
        ok: true,
        status: 200,
        url,
        json: async () => ({ unexpected: true })
      }
    }
    return {
      ok: true,
      status: 200,
      url,
      json: async () => ({
        tag_name: 'v0.2.17',
        name: 'Phi v0.2.17',
        body: 'Fallback release',
        html_url: `${RELEASES_PAGE_URL.replace(/\/latest$/, '')}/tag/v0.2.17`,
        assets: []
      })
    }
  }

  const autoResult = await checkForAppUpdate('0.2.16', fetchImpl, () => new Date(), {
    sourceMode: 'auto',
    officialMirrorBaseUrl: mirrorBase
  })
  assert.equal(autoResult.status, 'available')
  assert.equal(autoResult.latestVersion, '0.2.17')
  assert.equal(seenUrls.length, 2)

  const strictMirrorResult = await checkForAppUpdate('0.2.16', fetchImpl, () => new Date(), {
    sourceMode: 'official-mirror',
    officialMirrorBaseUrl: mirrorBase
  })
  assert.equal(strictMirrorResult.status, 'error')
})

test('checkForAppUpdate auto mode uses bounded mirror sub-timeout so GitHub fallback still succeeds', async () => {
  const seenUrls: string[] = []
  const mirrorBase = OFFICIAL_MIRROR_BASE_URL
  const fetchImpl = async (
    url: string,
    init: { signal: AbortSignal }
  ): Promise<{ ok: boolean; status: number; url: string; json: () => Promise<unknown> }> => {
    seenUrls.push(url)
    if (url.startsWith(`${mirrorBase}/`)) {
      return await new Promise((_resolve, reject) => {
        init.signal.addEventListener(
          'abort',
          () => reject(new DOMException('The operation was aborted', 'AbortError')),
          { once: true }
        )
      })
    }
    assert.equal(init.signal.aborted, false)
    return {
      ok: true,
      status: 200,
      url,
      json: async () => ({
        tag_name: 'v0.2.18',
        name: 'Phi v0.2.18',
        body: 'Recovered via GitHub',
        html_url: `${RELEASES_PAGE_URL.replace(/\/latest$/, '')}/tag/v0.2.18`,
        assets: []
      })
    }
  }

  const result = await checkForAppUpdate('0.2.16', fetchImpl, () => new Date(), {
    sourceMode: 'auto',
    officialMirrorBaseUrl: mirrorBase,
    officialMirrorTimeoutMs: 60
  })
  assert.equal(result.status, 'available')
  assert.equal(result.latestVersion, '0.2.18')
  assert.equal(seenUrls.length, 2)
})

test('checkForAppUpdate returns invalid release version cleanly when official mirror returns null or array JSON', async () => {
  for (const body of [null, []]) {
    const result = await checkForAppUpdate(
      '0.2.16',
      async (url) => ({
        ok: true,
        status: 200,
        url,
        json: async () => body
      }),
      () => new Date(),
      {
        sourceMode: 'official-mirror',
        officialMirrorBaseUrl: OFFICIAL_MIRROR_BASE_URL
      }
    )
    assert.equal(result.status, 'error')
    assert.ok(result.error && !result.error.includes('Cannot read properties'))
  }
})

test('official mirror rejects path-traversal asset and checksum URLs and binds releaseTag on trusted assets', async () => {
  const dotDot = '.'.repeat(2)
  const traversalUrl = `${OFFICIAL_MIRROR_BASE_URL}/${dotDot}/${dotDot}/evil/phi-0.2.18-arm64.dmg`
  const traversalChecksum = `${OFFICIAL_MIRROR_BASE_URL}/${dotDot}/evil/SHA256SUMS.txt`
  const blocked = await checkForAppUpdate(
    '0.2.16',
    async (url) => ({
      ok: true,
      status: 200,
      url,
      json: async () => ({
        version: '0.2.18',
        tag: 'v0.2.18',
        checksumsUrl: traversalChecksum,
        assets: [
          { name: 'phi-0.2.18-arm64.dmg', url: traversalUrl, size: 1234 },
          { name: 'SHA256SUMS.txt', url: traversalChecksum, size: 64 }
        ]
      })
    }),
    () => new Date(),
    {
      platform: 'darwin',
      arch: 'arm64',
      sourceMode: 'official-mirror',
      officialMirrorBaseUrl: OFFICIAL_MIRROR_BASE_URL
    }
  )
  assert.equal(blocked.status, 'available')
  assert.equal(blocked.asset, undefined)

  // Percent-encoded traversal (%2e%2e) and credential-injected URLs must also be rejected.
  assert.equal(
    isTrustedChecksumUrl(`${OFFICIAL_MIRROR_BASE_URL}/%2e%2e/evil/SHA256SUMS.txt`),
    false
  )
  assert.equal(
    isTrustedChecksumUrl(`${OFFICIAL_MIRROR_BASE_URL}/v0.2.18/%2f..%2fSHA256SUMS.txt`),
    false
  )
  assert.equal(
    isTrustedChecksumUrl(
      OFFICIAL_MIRROR_BASE_URL.replace('https://', 'https://user:pass@') + '/v0.2.18/SHA256SUMS.txt'
    ),
    false
  )
  assert.equal(isTrustedChecksumUrl(`${OFFICIAL_MIRROR_BASE_URL}///`), false)
  assert.equal(isTrustedChecksumUrl(`${OFFICIAL_MIRROR_BASE_URL}/v0.2.18//SHA256SUMS.txt`), false)

  const trusted = await checkForAppUpdate(
    '0.2.16',
    async (url) => ({
      ok: true,
      status: 200,
      url,
      json: async () => ({
        version: '0.2.18',
        tag: 'v0.2.18',
        checksumsUrl: `${OFFICIAL_MIRROR_BASE_URL}/v0.2.18/SHA256SUMS.txt`,
        assets: [
          {
            name: 'phi-0.2.18-arm64.dmg',
            url: `${OFFICIAL_MIRROR_BASE_URL}/v0.2.18/phi-0.2.18-arm64.dmg`,
            size: 1234
          }
        ]
      })
    }),
    () => new Date(),
    {
      platform: 'darwin',
      arch: 'arm64',
      sourceMode: 'official-mirror',
      officialMirrorBaseUrl: OFFICIAL_MIRROR_BASE_URL
    }
  )
  assert.equal(trusted.status, 'available')
  assert.equal(trusted.asset?.releaseTag, 'v0.2.18')
})
