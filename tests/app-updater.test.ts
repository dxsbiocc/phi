import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

import type { AppUpdateDownloadState } from '../src/shared/appUpdateTypes'
import type { UiLanguage } from '../src/shared/uiLanguage'
import { OFFICIAL_MIRROR_BASE_URL, RELEASE_DOWNLOAD_PREFIX } from '../src/main/app-update-check'
import { createAppUpdateManager, parseSha256Sums } from '../src/main/app-updater'
import { fetchChecksumWithRetries } from '../src/main/app-updater-transfer'
import {
  buildMacAppReplaceCommand,
  prepareMacAppAutoReplace,
  resolveWritableMacAppBundlePath
} from '../src/main/app-updater-macos'
import { nativeUiCopy } from '../src/main/native-ui-copy'

const execFileAsync = promisify(execFile)

function sha256Hex(payload: Buffer | string): string {
  return createHash('sha256').update(payload).digest('hex').toLowerCase()
}

function makeChunkedStream(chunks: Buffer[]): ReadableStream<Uint8Array> {
  let index = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index >= chunks.length) {
        controller.close()
        return
      }
      controller.enqueue(new Uint8Array(chunks[index]))
      index += 1
    }
  })
}

test('parseSha256Sums parses standard and binary-prefixed sha256sum manifests', () => {
  const hashA = 'a'.repeat(64)
  const hashB = 'b'.repeat(64)
  const parsed = parseSha256Sums(`${hashA}  phi-0.2.1.dmg\n${hashB} *release/phi-0.2.1-setup.exe\n`)
  assert.equal(parsed.get('phi-0.2.1.dmg'), hashA)
  assert.equal(parsed.get('phi-0.2.1-setup.exe'), hashB)
})

test('createAppUpdateManager downloads with progress, verifies SHA-256, and opens macOS DMG installer on install', async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'phi-updater-mac-'))
  t.after(async () => {
    await rm(tempRoot, { recursive: true, force: true })
  })

  const payload = Buffer.concat([
    Buffer.from('mac-dmg-part-1-'),
    Buffer.alloc(32_768, 0x42),
    Buffer.from('-end')
  ])
  const expectedHash = sha256Hex(payload)
  const releaseApiUrl = 'https://api.github.com/repos/dxsbiocc/phi/releases/latest'
  const dmgUrl = 'https://github.com/dxsbiocc/phi/releases/download/v0.2.1/phi-0.2.1.dmg'
  const sumsUrl = 'https://github.com/dxsbiocc/phi/releases/download/v0.2.1/SHA256SUMS.txt'

  let binaryFetchCount = 0
  const states: AppUpdateDownloadState[] = []
  const openedPaths: string[] = []
  let quitCalls = 0

  const fetchImpl = (async (input: string | URL | Request): Promise<Response> => {
    const url = String(input)
    if (url === releaseApiUrl) {
      return new Response(
        JSON.stringify({
          tag_name: 'v0.2.1',
          name: 'Phi v0.2.1',
          body: '## Highlights\n- In-app updater',
          html_url: 'https://github.com/dxsbiocc/phi/releases/tag/v0.2.1',
          assets: [
            { name: 'phi-0.2.1.dmg', browser_download_url: dmgUrl, size: payload.byteLength },
            { name: 'SHA256SUMS.txt', browser_download_url: sumsUrl, size: 128 }
          ]
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }
    if (url === sumsUrl) {
      return new Response(`${expectedHash}  phi-0.2.1.dmg\n`, { status: 200 })
    }
    if (url === dmgUrl) {
      binaryFetchCount += 1
      return new Response(makeChunkedStream([payload.subarray(0, 1024), payload.subarray(1024)]), {
        status: 200,
        headers: { 'content-length': String(payload.byteLength) }
      })
    }
    return new Response('not found', { status: 404 })
  }) as typeof globalThis.fetch

  const manager = createAppUpdateManager({
    updatesDir: path.join(tempRoot, 'updates'),
    getVersion: () => '0.2.0',
    fetchImpl,
    platform: 'darwin',
    arch: 'arm64',
    env: {},
    openPath: async (filePath) => {
      openedPaths.push(filePath)
      return ''
    },
    quitApp: () => {
      quitCalls += 1
    },
    onWillQuit: () => undefined,
    scheduleQuit: (run) => run(),
    onStateChange: (next) => states.push({ ...next })
  })

  const checkResult = await manager.check()
  assert.equal(checkResult.status, 'available')
  assert.equal(checkResult.asset?.name, 'phi-0.2.1.dmg')

  const downloaded = await manager.download()
  assert.equal(downloaded.stage, 'downloaded')
  assert.equal(downloaded.percent, 100)
  assert.equal(downloaded.sha256, expectedHash)
  assert.equal(binaryFetchCount, 1)
  assert.ok(states.some((item) => item.stage === 'downloading'))
  assert.ok(states.some((item) => item.stage === 'verifying'))

  // Calling download again reuses the verified file without re-downloading.
  const reused = await manager.download()
  assert.equal(reused.stage, 'downloaded')
  assert.equal(binaryFetchCount, 1)

  await manager.install()
  assert.equal(openedPaths.length, 1)
  assert.match(openedPaths[0] ?? '', /phi-0\.2\.1\.dmg$/)
  assert.equal(quitCalls, 1)
})

test('createAppUpdateManager rejects corrupted downloads when SHA-256 does not match', async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'phi-updater-corrupt-'))
  t.after(async () => {
    await rm(tempRoot, { recursive: true, force: true })
  })

  const releaseApiUrl = 'https://api.github.com/repos/dxsbiocc/phi/releases/latest'
  const exeUrl = 'https://github.com/dxsbiocc/phi/releases/download/v0.2.1/phi-0.2.1-setup.exe'
  const sumsUrl = 'https://github.com/dxsbiocc/phi/releases/download/v0.2.1/SHA256SUMS.txt'

  const fetchImpl = (async (input: string | URL | Request): Promise<Response> => {
    const url = String(input)
    if (url === releaseApiUrl) {
      return new Response(
        JSON.stringify({
          tag_name: 'v0.2.1',
          assets: [
            { name: 'phi-0.2.1-setup.exe', browser_download_url: exeUrl, size: 16 },
            { name: 'SHA256SUMS.txt', browser_download_url: sumsUrl, size: 80 }
          ]
        }),
        { status: 200 }
      )
    }
    if (url === sumsUrl) {
      return new Response(`${'f'.repeat(64)}  phi-0.2.1-setup.exe\n`, { status: 200 })
    }
    if (url === exeUrl) {
      return new Response(makeChunkedStream([Buffer.from('tampered-bytes!!')]), { status: 200 })
    }
    return new Response('not found', { status: 404 })
  }) as typeof globalThis.fetch

  const updatesDir = path.join(tempRoot, 'updates')
  const manager = createAppUpdateManager({
    updatesDir,
    getVersion: () => '0.2.0',
    fetchImpl,
    platform: 'win32',
    arch: 'x64',
    env: {},
    openPath: async () => '',
    quitApp: () => undefined,
    onWillQuit: () => undefined
  })

  const finalState = await manager.download()
  assert.equal(finalState.stage, 'error')
  assert.match(finalState.error ?? '', /SHA-256/)
  const leftover = await stat(path.join(updatesDir, '0.2.1', 'phi-0.2.1-setup.exe')).catch(
    () => null
  )
  assert.equal(leftover, null)
})

test('Windows NSIS and Linux AppImage auto-replace modes spawn on will-quit after verified install', async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'phi-updater-replace-'))
  t.after(async () => {
    await rm(tempRoot, { recursive: true, force: true })
  })

  // 1. Windows NSIS silent replace + relaunch
  const winPayload = Buffer.from('nsis-installer-binary')
  const winHash = sha256Hex(winPayload)
  const spawnedWin: Array<{ command: string; args: string[] }> = []
  const winWillQuitListeners: Array<() => void> = []
  let winQuits = 0

  const winManager = createAppUpdateManager({
    updatesDir: path.join(tempRoot, 'win-updates'),
    getVersion: () => '0.2.0',
    platform: 'win32',
    arch: 'x64',
    env: {},
    fetchImpl: (async (input: string | URL | Request): Promise<Response> => {
      const url = String(input)
      if (url.endsWith('/releases/latest')) {
        return new Response(
          JSON.stringify({
            tag_name: 'v0.2.1',
            assets: [
              {
                name: 'phi-0.2.1-setup.exe',
                browser_download_url:
                  'https://github.com/dxsbiocc/phi/releases/download/v0.2.1/phi-0.2.1-setup.exe',
                size: winPayload.byteLength
              },
              {
                name: 'SHA256SUMS.txt',
                browser_download_url:
                  'https://github.com/dxsbiocc/phi/releases/download/v0.2.1/SHA256SUMS.txt',
                size: 80
              }
            ]
          }),
          { status: 200 }
        )
      }
      if (url.endsWith('/SHA256SUMS.txt')) {
        return new Response(`${winHash}  phi-0.2.1-setup.exe\n`, { status: 200 })
      }
      return new Response(makeChunkedStream([winPayload]), { status: 200 })
    }) as typeof globalThis.fetch,
    openPath: async () => '',
    quitApp: () => {
      winQuits += 1
    },
    onWillQuit: (listener) => winWillQuitListeners.push(listener),
    spawnDetached: (command, args) => spawnedWin.push({ command, args }),
    scheduleQuit: (run) => run()
  })

  await winManager.download()
  await winManager.install()
  assert.equal(winQuits, 1)
  assert.equal(spawnedWin.length, 0, 'installer waits for will-quit so child workers stop first')
  for (const listener of winWillQuitListeners) listener()
  assert.equal(spawnedWin.length, 1)
  assert.deepEqual(spawnedWin[0]?.args, ['--updated', '--force-run', '/S'])

  // 2. Linux AppImage atomic replace + relaunch
  const appImagePath = path.join(tempRoot, 'Phi.AppImage')
  await writeFile(appImagePath, 'old-appimage-v0.2.0')
  const linuxPayload = Buffer.from('new-appimage-v0.2.1')
  const linuxHash = sha256Hex(linuxPayload)
  const spawnedLinux: Array<{ command: string; args: string[] }> = []
  const linuxWillQuitListeners: Array<() => void> = []
  let linuxQuits = 0

  const linuxManager = createAppUpdateManager({
    updatesDir: path.join(tempRoot, 'linux-updates'),
    getVersion: () => '0.2.0',
    platform: 'linux',
    arch: 'x64',
    env: { APPIMAGE: appImagePath },
    fetchImpl: (async (input: string | URL | Request): Promise<Response> => {
      const url = String(input)
      if (url.endsWith('/releases/latest')) {
        return new Response(
          JSON.stringify({
            tag_name: 'v0.2.1',
            assets: [
              {
                name: 'Phi-0.2.1-x86_64.AppImage',
                browser_download_url:
                  'https://github.com/dxsbiocc/phi/releases/download/v0.2.1/Phi-0.2.1-x86_64.AppImage',
                size: linuxPayload.byteLength
              },
              {
                name: 'SHA256SUMS.txt',
                browser_download_url:
                  'https://github.com/dxsbiocc/phi/releases/download/v0.2.1/SHA256SUMS.txt',
                size: 80
              }
            ]
          }),
          { status: 200 }
        )
      }
      if (url.endsWith('/SHA256SUMS.txt')) {
        return new Response(`${linuxHash}  Phi-0.2.1-x86_64.AppImage\n`, { status: 200 })
      }
      return new Response(makeChunkedStream([linuxPayload]), { status: 200 })
    }) as typeof globalThis.fetch,
    openPath: async () => '',
    quitApp: () => {
      linuxQuits += 1
    },
    onWillQuit: (listener) => linuxWillQuitListeners.push(listener),
    spawnDetached: (command, args) => spawnedLinux.push({ command, args }),
    scheduleQuit: (run) => run()
  })

  await linuxManager.download()
  await linuxManager.install()
  assert.deepEqual(await readFile(appImagePath), linuxPayload)
  assert.equal(linuxQuits, 1)
  for (const listener of linuxWillQuitListeners) listener()
  assert.deepEqual(spawnedLinux, [{ command: appImagePath, args: [] }])
})

test('createAppUpdateManager recovers from API HTTP 403 via web fallback, omits credentials, and downloads with unknown asset size', async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'phi-updater-403-fallback-'))
  t.after(async () => {
    await rm(tempRoot, { recursive: true, force: true })
  })

  const payload = Buffer.concat([Buffer.from('dmg-fallback-start-'), Buffer.alloc(8192, 0x7a)])
  const expectedHash = sha256Hex(payload)
  const observedCredentials: Array<RequestCredentials | undefined> = []
  const openedPaths: string[] = []
  let quitCalls = 0

  const fetchImpl = (async (
    input: string | URL | Request,
    init?: RequestInit
  ): Promise<Response> => {
    const url = String(input)
    observedCredentials.push(init?.credentials)
    if (url === 'https://api.github.com/repos/dxsbiocc/phi/releases/latest') {
      return new Response('rate limit exceeded', { status: 403 })
    }
    if (url === 'https://github.com/dxsbiocc/phi/releases/latest') {
      return new Response(null, {
        status: 302,
        headers: { location: '/dxsbiocc/phi/releases/tag/v0.2.6' }
      })
    }
    if (url === 'https://github.com/dxsbiocc/phi/releases/download/v0.2.6/SHA256SUMS.txt') {
      return new Response(`${expectedHash}  phi-0.2.6.dmg\n`, { status: 200 })
    }
    if (url === 'https://github.com/dxsbiocc/phi/releases/download/v0.2.6/latest-mac.yml') {
      // Simulate missing builder metadata so asset.size === 0 is exercised end-to-end.
      return new Response('not found', { status: 404 })
    }
    if (url === 'https://github.com/dxsbiocc/phi/releases/download/v0.2.6/phi-0.2.6.dmg') {
      return new Response(makeChunkedStream([payload.subarray(0, 1024), payload.subarray(1024)]), {
        status: 200
      })
    }
    return new Response('not found', { status: 404 })
  }) as typeof globalThis.fetch

  const manager = createAppUpdateManager({
    updatesDir: path.join(tempRoot, 'updates'),
    getVersion: () => '0.2.5',
    fetchImpl,
    platform: 'darwin',
    arch: 'arm64',
    env: {},
    openPath: async (filePath) => {
      openedPaths.push(filePath)
      return ''
    },
    quitApp: () => {
      quitCalls += 1
    },
    onWillQuit: () => undefined,
    scheduleQuit: (run) => run()
  })

  const checkResult = await manager.check()
  assert.equal(checkResult.status, 'available')
  assert.equal(checkResult.latestVersion, '0.2.6')
  assert.equal(checkResult.asset?.name, 'phi-0.2.6.dmg')
  assert.equal(checkResult.asset?.size, 0)

  const downloaded = await manager.download()
  assert.equal(downloaded.stage, 'downloaded')
  assert.equal(downloaded.percent, 100)
  assert.equal(downloaded.downloadedBytes, payload.byteLength)
  assert.equal(downloaded.totalBytes, payload.byteLength)
  assert.equal(downloaded.sha256, expectedHash)
  assert.ok(
    observedCredentials.length >= 4 &&
      observedCredentials.every((credentials) => credentials === 'omit'),
    'every check, checksum, and installer fetch omits cookies/credentials'
  )

  await manager.install()
  assert.equal(openedPaths.length, 1)
  assert.match(openedPaths[0] ?? '', /phi-0\.2\.6\.dmg$/)
  assert.equal(quitCalls, 1)
})

test('createAppUpdateManager localizes check and download errors using getUiLanguage', async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'phi-updater-i18n-'))
  t.after(async () => {
    await rm(tempRoot, { recursive: true, force: true })
  })

  let currentLanguage: UiLanguage = 'en'
  let failCheck = true

  const fetchImpl = (async (input: string | URL | Request): Promise<Response> => {
    const url = String(input)
    if (failCheck) return new Response('forbidden', { status: 403 })
    if (url === 'https://api.github.com/repos/dxsbiocc/phi/releases/latest') {
      return new Response(
        JSON.stringify({
          tag_name: 'v0.2.6',
          assets: [
            {
              name: 'phi-0.2.6.dmg',
              browser_download_url:
                'https://github.com/dxsbiocc/phi/releases/download/v0.2.6/phi-0.2.6.dmg',
              size: 16
            },
            {
              name: 'SHA256SUMS.txt',
              browser_download_url:
                'https://github.com/dxsbiocc/phi/releases/download/v0.2.6/SHA256SUMS.txt',
              size: 80
            }
          ]
        }),
        { status: 200 }
      )
    }
    if (url.endsWith('/SHA256SUMS.txt')) {
      return new Response(`${'a'.repeat(64)}  phi-0.2.6.dmg\n`, { status: 200 })
    }
    return new Response(makeChunkedStream([Buffer.from('corrupt-payload!')]), { status: 200 })
  }) as typeof globalThis.fetch

  const manager = createAppUpdateManager({
    updatesDir: path.join(tempRoot, 'updates'),
    getVersion: () => '0.2.5',
    getUiLanguage: () => currentLanguage,
    fetchImpl,
    platform: 'darwin',
    arch: 'arm64',
    env: {},
    openPath: async () => '',
    quitApp: () => undefined,
    onWillQuit: () => undefined
  })

  const enCheck = await manager.check()
  assert.equal(enCheck.error, 'Update service returned HTTP 403')

  currentLanguage = 'zh-CN'
  const zhCheck = await manager.check()
  assert.equal(zhCheck.error, '更新服务返回 HTTP 403')

  failCheck = false
  currentLanguage = 'en'
  await manager.check()
  const enDownload = await manager.download()
  assert.equal(enDownload.error, 'Installer SHA-256 verification failed; corrupted file discarded')

  currentLanguage = 'zh-CN'
  const zhDownload = await manager.download()
  assert.equal(zhDownload.error, '安装包 SHA-256 校验失败，已丢弃损坏文件')
})

test('resolveWritableMacAppBundlePath allows writable packaged .app bundles and rejects unsafe locations', () => {
  assert.equal(
    resolveWritableMacAppBundlePath('/Applications/Phi.app/Contents/MacOS/Phi', {
      isPackaged: true,
      checkWritable: () => true
    }),
    '/Applications/Phi.app'
  )
  assert.equal(
    resolveWritableMacAppBundlePath('/Users/alice/Applications/Phi.app/Contents/MacOS/Phi', {
      isPackaged: true,
      checkWritable: () => true
    }),
    '/Users/alice/Applications/Phi.app'
  )
  assert.equal(
    resolveWritableMacAppBundlePath('/Applications/Phi.app/Contents/MacOS/Phi', {
      isPackaged: false,
      checkWritable: () => true
    }),
    undefined
  )
  assert.equal(
    resolveWritableMacAppBundlePath(
      '/Users/dev/project/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron',
      { isPackaged: true, checkWritable: () => true }
    ),
    undefined
  )
  assert.equal(
    resolveWritableMacAppBundlePath('/Volumes/Phi 0.2.10/Phi.app/Contents/MacOS/Phi', {
      isPackaged: true,
      checkWritable: () => true
    }),
    undefined
  )
  assert.equal(
    resolveWritableMacAppBundlePath(
      '/private/var/folders/xx/yy/T/AppTranslocation/1234/d/Phi.app/Contents/MacOS/Phi',
      { isPackaged: true, checkWritable: () => true }
    ),
    undefined
  )
  assert.equal(
    resolveWritableMacAppBundlePath('/Applications/Phi.app/Contents/MacOS/Phi', {
      isPackaged: true,
      checkWritable: () => false
    }),
    undefined
  )
})

test('macOS zip auto-replace stages verified Phi.app before quit and spawns swap helper on will-quit', async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'phi-updater-mac-replace-'))
  t.after(async () => {
    await rm(tempRoot, { recursive: true, force: true })
  })

  const installedApp = path.join(tempRoot, 'Applications', 'Phi.app')
  await mkdir(path.join(installedApp, 'Contents', 'MacOS'), { recursive: true })
  await writeFile(path.join(installedApp, 'Contents', 'Info.plist'), 'old-v0.2.10')

  const zipPayload = Buffer.from('fake-mac-zip-payload-v0.2.11')
  const zipHash = sha256Hex(zipPayload)
  const spawned: Array<{ command: string; args: string[] }> = []
  const willQuitListeners: Array<() => void> = []
  let quitCalls = 0

  const fetchImpl = (async (input: string | URL | Request): Promise<Response> => {
    const url = String(input)
    if (url.endsWith('/releases/latest')) {
      return new Response(
        JSON.stringify({
          tag_name: 'v0.2.11',
          assets: [
            {
              name: 'Phi-0.2.11-arm64-mac.zip',
              browser_download_url:
                'https://github.com/dxsbiocc/phi/releases/download/v0.2.11/Phi-0.2.11-arm64-mac.zip',
              size: zipPayload.byteLength
            },
            {
              name: 'phi-0.2.11.dmg',
              browser_download_url:
                'https://github.com/dxsbiocc/phi/releases/download/v0.2.11/phi-0.2.11.dmg',
              size: zipPayload.byteLength
            },
            {
              name: 'SHA256SUMS.txt',
              browser_download_url:
                'https://github.com/dxsbiocc/phi/releases/download/v0.2.11/SHA256SUMS.txt',
              size: 120
            }
          ]
        }),
        { status: 200 }
      )
    }
    if (url.endsWith('/SHA256SUMS.txt')) {
      return new Response(`${zipHash}  Phi-0.2.11-arm64-mac.zip\n`, { status: 200 })
    }
    return new Response(makeChunkedStream([zipPayload]), { status: 200 })
  }) as typeof globalThis.fetch

  const manager = createAppUpdateManager({
    updatesDir: path.join(tempRoot, 'updates'),
    getVersion: () => '0.2.10',
    platform: 'darwin',
    arch: 'arm64',
    env: {},
    macAppBundlePath: installedApp,
    extractMacZip: async (_zipPath, destinationDir) => {
      const stagedApp = path.join(destinationDir, 'Phi.app')
      await mkdir(path.join(stagedApp, 'Contents', 'MacOS'), { recursive: true })
      await writeFile(path.join(stagedApp, 'Contents', 'Info.plist'), 'new-v0.2.11')
    },
    fetchImpl,
    openPath: async () => '',
    quitApp: () => {
      quitCalls += 1
    },
    onWillQuit: (listener) => willQuitListeners.push(listener),
    spawnDetached: (command, args) => spawned.push({ command, args }),
    scheduleQuit: (run) => run()
  })

  const checkResult = await manager.check()
  assert.equal(checkResult.asset?.name, 'Phi-0.2.11-arm64-mac.zip')
  assert.equal(checkResult.asset?.installMode, 'auto-replace')

  const downloaded = await manager.download()
  assert.equal(downloaded.stage, 'downloaded')
  assert.equal(downloaded.installMode, 'auto-replace')

  await manager.install()
  assert.equal(quitCalls, 1)
  assert.equal(spawned.length, 0, 'macOS replace helper waits for will-quit')
  for (const listener of willQuitListeners) listener()
  assert.equal(spawned.length, 1)
  assert.equal(spawned[0]?.command, '/bin/sh')
  assert.equal(spawned[0]?.args[4], installedApp)
  assert.match(spawned[0]?.args[5] ?? '', /\.staging-mac-app\/Phi\.app$/)
})

test('macOS replace helper swaps real ditto-extracted bundle in place and cleans up staging', async (t) => {
  if (process.platform !== 'darwin') {
    t.skip('macOS ditto and /bin/sh swap test runs on darwin')
    return
  }
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'phi-updater-mac-real-'))
  t.after(async () => {
    await rm(tempRoot, { recursive: true, force: true })
  })

  const targetApp = path.join(tempRoot, 'Applications', 'Phi.app')
  await mkdir(path.join(targetApp, 'Contents', 'MacOS'), { recursive: true })
  await writeFile(path.join(targetApp, 'Contents', 'Info.plist'), 'v0.2.10')

  const sourceRoot = path.join(tempRoot, 'source')
  const newApp = path.join(sourceRoot, 'Phi.app')
  await mkdir(path.join(newApp, 'Contents', 'MacOS'), { recursive: true })
  await writeFile(path.join(newApp, 'Contents', 'Info.plist'), 'v0.2.11')

  const updatesVersionDir = path.join(tempRoot, 'updates', '0.2.11')
  await mkdir(updatesVersionDir, { recursive: true })
  const zipPath = path.join(updatesVersionDir, 'Phi-0.2.11-arm64-mac.zip')
  await execFileAsync('/usr/bin/ditto', ['-c', '-k', '--keepParent', newApp, zipPath])

  const prepared = await prepareMacAppAutoReplace({
    zipPath,
    targetAppPath: targetApp,
    pid: 999_999,
    copy: nativeUiCopy('en'),
    skipQuarantineClear: true
  })
  const helper = buildMacAppReplaceCommand(prepared, { pid: 999_999, skipRelaunch: true })
  await execFileAsync(helper.command, helper.args)

  assert.equal(await readFile(path.join(targetApp, 'Contents', 'Info.plist'), 'utf8'), 'v0.2.11')
  assert.equal(await stat(prepared.backupAppPath).catch(() => null), null)
  assert.equal(await stat(prepared.stagingDir).catch(() => null), null)
})

function readHeader(init: RequestInit | undefined, name: string): string | null {
  const headers = init?.headers
  if (!headers) return null
  if (headers instanceof Headers) return headers.get(name)
  if (Array.isArray(headers)) {
    const found = headers.find(([k]) => k.toLowerCase() === name.toLowerCase())
    return found ? found[1] : null
  }
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === name.toLowerCase()) return v
  }
  return null
}

function makeFailingStream(chunks: Buffer[], error: Error): ReadableStream<Uint8Array> {
  let index = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(new Uint8Array(chunks[index]))
        index += 1
        return
      }
      controller.error(error)
    }
  })
}

function makeStallingStream(
  chunks: Buffer[],
  signal?: AbortSignal | null
): ReadableStream<Uint8Array> {
  let index = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(new Uint8Array(chunks[index]))
        index += 1
        return
      }
      return new Promise<void>((_, reject) => {
        if (signal?.aborted) {
          reject(new Error('Aborted'))
          return
        }
        signal?.addEventListener('abort', () => reject(new Error('Aborted')), { once: true })
      })
    }
  })
}

function makeReleaseApiJson(version: string, assetName: string, size: number): string {
  const tag = `v${version}`
  return JSON.stringify({
    tag_name: tag,
    assets: [
      {
        name: assetName,
        browser_download_url: `${RELEASE_DOWNLOAD_PREFIX}${tag}/${assetName}`,
        size
      },
      {
        name: 'SHA256SUMS.txt',
        browser_download_url: `${RELEASE_DOWNLOAD_PREFIX}${tag}/SHA256SUMS.txt`,
        size: 120
      }
    ]
  })
}

test('resumes via HTTP 206 after ERR_HTTP2_PROTOCOL_ERROR, switches to fallbackFetchImpl, and never enters error stage', async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'phi-updater-resume-h2-'))
  t.after(async () => {
    await rm(tempRoot, { recursive: true, force: true })
  })

  const payload = Buffer.alloc(10_000)
  for (let i = 0; i < payload.length; i += 1) payload[i] = i % 251
  const splitAt = 4_000
  const expectedHash = sha256Hex(payload)
  const dmgName = 'phi-0.2.15.dmg'
  const dmgUrl = `${RELEASE_DOWNLOAD_PREFIX}v0.2.15/${dmgName}`
  const sumsUrl = `${RELEASE_DOWNLOAD_PREFIX}v0.2.15/SHA256SUMS.txt`
  const etag = '"etag-0215"'

  const states: AppUpdateDownloadState[] = []
  const observedRanges: Array<{
    transport: 'primary' | 'fallback'
    range: string | null
    ifRange: string | null
  }> = []
  let primaryBinaryCalls = 0
  let fallbackBinaryCalls = 0

  const fetchImpl = (async (
    input: string | URL | Request,
    init?: RequestInit
  ): Promise<Response> => {
    const url = String(input)
    if (url.endsWith('/releases/latest')) {
      return new Response(makeReleaseApiJson('0.2.15', dmgName, payload.byteLength), {
        status: 200
      })
    }
    if (url === sumsUrl) return new Response(`${expectedHash}  ${dmgName}\n`, { status: 200 })
    if (url === dmgUrl) {
      primaryBinaryCalls += 1
      observedRanges.push({
        transport: 'primary',
        range: readHeader(init, 'range'),
        ifRange: readHeader(init, 'if-range')
      })
      return new Response(
        makeFailingStream(
          [payload.subarray(0, splitAt)],
          new Error('net::ERR_HTTP2_PROTOCOL_ERROR')
        ),
        {
          status: 200,
          headers: { 'content-length': String(payload.byteLength), etag }
        }
      )
    }
    return new Response('not found', { status: 404 })
  }) as typeof globalThis.fetch

  const fallbackFetchImpl = (async (
    input: string | URL | Request,
    init?: RequestInit
  ): Promise<Response> => {
    const url = String(input)
    if (url === dmgUrl) {
      fallbackBinaryCalls += 1
      const range = readHeader(init, 'range')
      const ifRange = readHeader(init, 'if-range')
      observedRanges.push({ transport: 'fallback', range, ifRange })
      assert.equal(range, `bytes=${splitAt}-`)
      assert.equal(ifRange, etag)
      return new Response(makeChunkedStream([payload.subarray(splitAt)]), {
        status: 206,
        headers: {
          'content-length': String(payload.byteLength - splitAt),
          'content-range': `bytes ${splitAt}-${payload.byteLength - 1}/${payload.byteLength}`,
          etag
        }
      })
    }
    return new Response('not found', { status: 404 })
  }) as typeof globalThis.fetch

  const updatesDir = path.join(tempRoot, 'updates')
  const manager = createAppUpdateManager({
    updatesDir,
    getVersion: () => '0.2.14',
    fetchImpl,
    fallbackFetchImpl,
    retryDelaysMs: [0, 0, 0],
    platform: 'darwin',
    arch: 'arm64',
    env: {},
    openPath: async () => '',
    quitApp: () => undefined,
    onWillQuit: () => undefined,
    onStateChange: (next) => states.push({ ...next })
  })

  const finalState = await manager.download()
  assert.equal(finalState.stage, 'downloaded')
  assert.equal(finalState.sha256, expectedHash)
  assert.equal(finalState.downloadedBytes, payload.byteLength)
  assert.equal(primaryBinaryCalls, 1)
  assert.equal(fallbackBinaryCalls, 1)
  assert.deepEqual(observedRanges, [
    { transport: 'primary', range: null, ifRange: null },
    { transport: 'fallback', range: `bytes=${splitAt}-`, ifRange: etag }
  ])
  assert.equal(
    states.some((s) => s.stage === 'error'),
    false
  )
  assert.ok(states.some((s) => s.retryAttempt === 1 && s.maxRetries === 3 && s.resumed === true))
  assert.equal(
    await stat(path.join(updatesDir, '0.2.15', `${dmgName}.part`)).catch(() => null),
    null
  )
  assert.equal(
    await stat(path.join(updatesDir, '0.2.15', `${dmgName}.part.meta.json`)).catch(() => null),
    null
  )
})

test('handles 200 OK full rewrite when Range is unsupported and handles 416 both for complete and mismatched .part files', async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'phi-updater-range-codes-'))
  t.after(async () => {
    await rm(tempRoot, { recursive: true, force: true })
  })

  const payload = Buffer.from('0123456789abcdef'.repeat(256))
  const expectedHash = sha256Hex(payload)
  const dmgName = 'phi-0.2.15.dmg'
  const dmgUrl = `${RELEASE_DOWNLOAD_PREFIX}v0.2.15/${dmgName}`
  const sumsUrl = `${RELEASE_DOWNLOAD_PREFIX}v0.2.15/SHA256SUMS.txt`

  const dir200 = path.join(tempRoot, 'case-200')
  const part200 = path.join(dir200, '0.2.15', `${dmgName}.part`)
  await mkdir(path.dirname(part200), { recursive: true })
  await writeFile(part200, payload.subarray(0, 1024))
  await writeFile(
    `${part200}.meta.json`,
    JSON.stringify({
      version: '0.2.15',
      assetName: dmgName,
      expectedSha256: expectedHash,
      totalBytes: payload.byteLength
    })
  )
  const seenRanges200: Array<string | null> = []
  const mgr200 = createAppUpdateManager({
    updatesDir: dir200,
    getVersion: () => '0.2.14',
    retryDelaysMs: [0, 0],
    platform: 'darwin',
    arch: 'arm64',
    env: {},
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = String(input)
      if (url.endsWith('/releases/latest')) {
        return new Response(makeReleaseApiJson('0.2.15', dmgName, payload.byteLength), {
          status: 200
        })
      }
      if (url === sumsUrl) return new Response(`${expectedHash}  ${dmgName}\n`, { status: 200 })
      if (url === dmgUrl) {
        seenRanges200.push(readHeader(init, 'range'))
        return new Response(makeChunkedStream([payload]), {
          status: 200,
          headers: { 'content-length': String(payload.byteLength) }
        })
      }
      return new Response('not found', { status: 404 })
    }) as typeof globalThis.fetch,
    openPath: async () => '',
    quitApp: () => undefined,
    onWillQuit: () => undefined
  })
  const res200 = await mgr200.download()
  assert.equal(res200.stage, 'downloaded')
  assert.equal(res200.sha256, expectedHash)
  assert.deepEqual(seenRanges200, ['bytes=1024-'])

  const dir416Complete = path.join(tempRoot, 'case-416-complete')
  const part416Complete = path.join(dir416Complete, '0.2.15', `${dmgName}.part`)
  await mkdir(path.dirname(part416Complete), { recursive: true })
  await writeFile(part416Complete, payload)
  await writeFile(
    `${part416Complete}.meta.json`,
    JSON.stringify({
      version: '0.2.15',
      assetName: dmgName,
      expectedSha256: expectedHash,
      totalBytes: 0
    })
  )
  let binaryCalls416Complete = 0
  const mgr416Complete = createAppUpdateManager({
    updatesDir: dir416Complete,
    getVersion: () => '0.2.14',
    retryDelaysMs: [0],
    platform: 'darwin',
    arch: 'arm64',
    env: {},
    fetchImpl: (async (input: string | URL | Request): Promise<Response> => {
      const url = String(input)
      if (url.endsWith('/releases/latest')) {
        return new Response(makeReleaseApiJson('0.2.15', dmgName, 0), { status: 200 })
      }
      if (url === sumsUrl) return new Response(`${expectedHash}  ${dmgName}\n`, { status: 200 })
      if (url === dmgUrl) {
        binaryCalls416Complete += 1
        return new Response(null, { status: 416 })
      }
      return new Response('not found', { status: 404 })
    }) as typeof globalThis.fetch,
    openPath: async () => '',
    quitApp: () => undefined,
    onWillQuit: () => undefined
  })
  const res416Complete = await mgr416Complete.download()
  assert.equal(res416Complete.stage, 'downloaded')
  assert.equal(res416Complete.sha256, expectedHash)
  assert.equal(binaryCalls416Complete, 1)

  const dir416Restart = path.join(tempRoot, 'case-416-restart')
  const part416Restart = path.join(dir416Restart, '0.2.15', `${dmgName}.part`)
  await mkdir(path.dirname(part416Restart), { recursive: true })
  await writeFile(part416Restart, payload.subarray(0, 512))
  await writeFile(
    `${part416Restart}.meta.json`,
    JSON.stringify({
      version: '0.2.15',
      assetName: dmgName,
      expectedSha256: expectedHash,
      totalBytes: payload.byteLength
    })
  )
  const seenRanges416: Array<string | null> = []
  const mgr416Restart = createAppUpdateManager({
    updatesDir: dir416Restart,
    getVersion: () => '0.2.14',
    retryDelaysMs: [0],
    platform: 'darwin',
    arch: 'arm64',
    env: {},
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = String(input)
      if (url.endsWith('/releases/latest')) {
        return new Response(makeReleaseApiJson('0.2.15', dmgName, payload.byteLength), {
          status: 200
        })
      }
      if (url === sumsUrl) return new Response(`${expectedHash}  ${dmgName}\n`, { status: 200 })
      if (url === dmgUrl) {
        const range = readHeader(init, 'range')
        seenRanges416.push(range)
        if (range) return new Response(null, { status: 416 })
        return new Response(makeChunkedStream([payload]), {
          status: 200,
          headers: { 'content-length': String(payload.byteLength) }
        })
      }
      return new Response('not found', { status: 404 })
    }) as typeof globalThis.fetch,
    openPath: async () => '',
    quitApp: () => undefined,
    onWillQuit: () => undefined
  })
  const res416Restart = await mgr416Restart.download()
  assert.equal(res416Restart.stage, 'downloaded')
  assert.equal(res416Restart.sha256, expectedHash)
  assert.deepEqual(seenRanges416, ['bytes=512-', null])
})

test('cancelDownload preserves .part for resume, and stale or corrupted .part files are cleaned up safely', async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'phi-updater-cancel-corrupt-'))
  t.after(async () => {
    await rm(tempRoot, { recursive: true, force: true })
  })

  const payload = Buffer.alloc(8_000, 0x5a)
  const expectedHash = sha256Hex(payload)
  const dmgName = 'phi-0.2.15.dmg'
  const dmgUrl = `${RELEASE_DOWNLOAD_PREFIX}v0.2.15/${dmgName}`
  const sumsUrl = `${RELEASE_DOWNLOAD_PREFIX}v0.2.15/SHA256SUMS.txt`

  const cancelDir = path.join(tempRoot, 'cancel-case')
  const cancelPart = path.join(cancelDir, '0.2.15', `${dmgName}.part`)
  const cancelRanges: Array<string | null> = []
  let firstChunkDelivered!: () => void
  const firstChunkReady = new Promise<void>((resolve) => {
    firstChunkDelivered = resolve
  })

  const cancelManager = createAppUpdateManager({
    updatesDir: cancelDir,
    getVersion: () => '0.2.14',
    retryDelaysMs: [0],
    platform: 'darwin',
    arch: 'arm64',
    env: {},
    onStateChange: (next) => {
      if (next.stage === 'downloading' && next.downloadedBytes >= 3_000) {
        firstChunkDelivered()
      }
    },
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = String(input)
      if (url.endsWith('/releases/latest')) {
        return new Response(makeReleaseApiJson('0.2.15', dmgName, payload.byteLength), {
          status: 200
        })
      }
      if (url === sumsUrl) return new Response(`${expectedHash}  ${dmgName}\n`, { status: 200 })
      if (url === dmgUrl) {
        const range = readHeader(init, 'range')
        cancelRanges.push(range)
        if (!range) {
          return new Response(makeStallingStream([payload.subarray(0, 3_000)], init?.signal), {
            status: 200,
            headers: { 'content-length': String(payload.byteLength) }
          })
        }
        return new Response(makeChunkedStream([payload.subarray(3_000)]), {
          status: 206,
          headers: {
            'content-length': String(payload.byteLength - 3_000),
            'content-range': `bytes 3000-${payload.byteLength - 1}/${payload.byteLength}`
          }
        })
      }
      return new Response('not found', { status: 404 })
    }) as typeof globalThis.fetch,
    openPath: async () => '',
    quitApp: () => undefined,
    onWillQuit: () => undefined
  })

  const firstRun = cancelManager.download()
  await firstChunkReady
  cancelManager.cancelDownload()
  const cancelledState = await firstRun
  assert.equal(cancelledState.stage, 'idle')
  assert.equal(cancelledState.canResume, true)
  assert.equal((await stat(cancelPart)).size, 3_000)

  const resumedState = await cancelManager.download()
  assert.equal(resumedState.stage, 'downloaded')
  assert.equal(resumedState.sha256, expectedHash)
  assert.deepEqual(cancelRanges, [null, 'bytes=3000-'])

  const badDir = path.join(tempRoot, 'bad-resume')
  const badPart = path.join(badDir, '0.2.15', `${dmgName}.part`)
  await mkdir(path.dirname(badPart), { recursive: true })
  await writeFile(badPart, Buffer.alloc(3_000, 0x11))
  await writeFile(
    `${badPart}.meta.json`,
    JSON.stringify({
      version: '0.2.15',
      assetName: dmgName,
      expectedSha256: expectedHash,
      totalBytes: payload.byteLength
    })
  )
  const badManager = createAppUpdateManager({
    updatesDir: badDir,
    getVersion: () => '0.2.14',
    retryDelaysMs: [0],
    platform: 'darwin',
    arch: 'arm64',
    env: {},
    fetchImpl: (async (input: string | URL | Request): Promise<Response> => {
      const url = String(input)
      if (url.endsWith('/releases/latest')) {
        return new Response(makeReleaseApiJson('0.2.15', dmgName, payload.byteLength), {
          status: 200
        })
      }
      if (url === sumsUrl) return new Response(`${expectedHash}  ${dmgName}\n`, { status: 200 })
      if (url === dmgUrl) {
        return new Response(makeChunkedStream([payload.subarray(3_000)]), {
          status: 206,
          headers: {
            'content-length': String(payload.byteLength - 3_000),
            'content-range': `bytes 3000-${payload.byteLength - 1}/${payload.byteLength}`
          }
        })
      }
      return new Response('not found', { status: 404 })
    }) as typeof globalThis.fetch,
    openPath: async () => '',
    quitApp: () => undefined,
    onWillQuit: () => undefined
  })
  const badState = await badManager.download()
  assert.equal(badState.stage, 'error')
  assert.equal(badState.canResume, undefined)
  assert.equal(await stat(badPart).catch(() => null), null)
  assert.equal(await stat(`${badPart}.meta.json`).catch(() => null), null)

  const staleDir = path.join(tempRoot, 'stale-part')
  const stalePart = path.join(staleDir, '0.2.15', `${dmgName}.part`)
  await mkdir(path.dirname(stalePart), { recursive: true })
  await writeFile(stalePart, Buffer.alloc(2_000, 0x99))
  await writeFile(
    `${stalePart}.meta.json`,
    JSON.stringify({
      version: '0.2.15',
      assetName: dmgName,
      expectedSha256: '0'.repeat(64),
      totalBytes: payload.byteLength
    })
  )
  const staleRanges: Array<string | null> = []
  const staleManager = createAppUpdateManager({
    updatesDir: staleDir,
    getVersion: () => '0.2.14',
    retryDelaysMs: [0],
    platform: 'darwin',
    arch: 'arm64',
    env: {},
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = String(input)
      if (url.endsWith('/releases/latest')) {
        return new Response(makeReleaseApiJson('0.2.15', dmgName, payload.byteLength), {
          status: 200
        })
      }
      if (url === sumsUrl) return new Response(`${expectedHash}  ${dmgName}\n`, { status: 200 })
      if (url === dmgUrl) {
        staleRanges.push(readHeader(init, 'range'))
        return new Response(makeChunkedStream([payload]), {
          status: 200,
          headers: { 'content-length': String(payload.byteLength) }
        })
      }
      return new Response('not found', { status: 404 })
    }) as typeof globalThis.fetch,
    openPath: async () => '',
    quitApp: () => undefined,
    onWillQuit: () => undefined
  })
  const staleResult = await staleManager.download()
  assert.equal(staleResult.stage, 'downloaded')
  assert.deepEqual(staleRanges, [null])
})

test('retries across 2 transient errors, falls back cross-source with Range, handles 404/ENOSPC, and recovers from stream stall', async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'phi-updater-retry-cross-'))
  t.after(async () => {
    await rm(tempRoot, { recursive: true, force: true })
  })

  const payload = Buffer.alloc(10_000)
  for (let i = 0; i < payload.length; i += 1) payload[i] = (i * 7) % 256
  const expectedHash = sha256Hex(payload)
  const dmgName = 'phi-0.2.15.dmg'
  const mirrorBase = OFFICIAL_MIRROR_BASE_URL
  const mirrorDmgUrl = `${mirrorBase}/v0.2.15/${dmgName}`
  const mirrorSumsUrl = `${mirrorBase}/v0.2.15/SHA256SUMS.txt`
  const githubDmgUrl = `${RELEASE_DOWNLOAD_PREFIX}v0.2.15/${dmgName}`
  const githubSumsUrl = `${RELEASE_DOWNLOAD_PREFIX}v0.2.15/SHA256SUMS.txt`

  const retryStates: AppUpdateDownloadState[] = []
  let transientAttempt = 0
  const retryMgr = createAppUpdateManager({
    updatesDir: path.join(tempRoot, 'transient'),
    getVersion: () => '0.2.14',
    retryDelaysMs: [0, 0, 0],
    platform: 'darwin',
    arch: 'arm64',
    env: {},
    onStateChange: (next) => retryStates.push({ ...next }),
    fetchImpl: (async (input: string | URL | Request): Promise<Response> => {
      const url = String(input)
      if (url.endsWith('/releases/latest')) {
        return new Response(makeReleaseApiJson('0.2.15', dmgName, payload.byteLength), {
          status: 200
        })
      }
      if (url === githubSumsUrl) {
        return new Response(`${expectedHash}  ${dmgName}\n`, { status: 200 })
      }
      if (url === githubDmgUrl) {
        transientAttempt += 1
        if (transientAttempt === 1) {
          return new Response(
            makeFailingStream(
              [payload.subarray(0, 2_000)],
              new Error('net::ERR_HTTP2_PROTOCOL_ERROR')
            ),
            { status: 200, headers: { 'content-length': String(payload.byteLength) } }
          )
        }
        if (transientAttempt === 2) {
          const resetErr = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })
          return new Response(makeFailingStream([payload.subarray(2_000, 5_000)], resetErr), {
            status: 206,
            headers: {
              'content-length': String(payload.byteLength - 2_000),
              'content-range': `bytes 2000-${payload.byteLength - 1}/${payload.byteLength}`
            }
          })
        }
        return new Response(makeChunkedStream([payload.subarray(5_000)]), {
          status: 206,
          headers: {
            'content-length': String(payload.byteLength - 5_000),
            'content-range': `bytes 5000-${payload.byteLength - 1}/${payload.byteLength}`
          }
        })
      }
      return new Response('not found', { status: 404 })
    }) as typeof globalThis.fetch,
    openPath: async () => '',
    quitApp: () => undefined,
    onWillQuit: () => undefined
  })
  const retryResult = await retryMgr.download()
  assert.equal(retryResult.stage, 'downloaded')
  assert.equal(retryResult.sha256, expectedHash)
  assert.equal(
    retryStates.some((s) => s.stage === 'error'),
    false
  )
  assert.ok(retryStates.some((s) => s.retryAttempt === 1))
  assert.ok(retryStates.some((s) => s.retryAttempt === 2))

  let mirrorCalls = 0
  const githubCalls: Array<{ range: string | null; ifRange: string | null }> = []
  const crossMgr = createAppUpdateManager({
    updatesDir: path.join(tempRoot, 'cross-source'),
    getVersion: () => '0.2.14',
    officialMirrorBaseUrl: mirrorBase,
    retryDelaysMs: [0],
    platform: 'darwin',
    arch: 'arm64',
    env: {},
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = String(input)
      if (url === `${mirrorBase}/latest.json`) {
        return new Response(
          JSON.stringify({
            tag: 'v0.2.15',
            checksumsUrl: mirrorSumsUrl,
            assets: [{ name: dmgName, url: mirrorDmgUrl, size: payload.byteLength }]
          }),
          { status: 200 }
        )
      }
      if (url === mirrorSumsUrl) {
        return new Response(`${expectedHash}  ${dmgName}\n`, { status: 200 })
      }
      if (url === mirrorDmgUrl) {
        mirrorCalls += 1
        if (mirrorCalls === 1) {
          return new Response(
            makeFailingStream([payload.subarray(0, 3_000)], new Error('net::ERR_CONNECTION_RESET')),
            {
              status: 200,
              headers: { 'content-length': String(payload.byteLength), etag: '"mirror-etag"' }
            }
          )
        }
        return new Response('gateway timeout', { status: 503 })
      }
      if (url === githubDmgUrl) {
        githubCalls.push({
          range: readHeader(init, 'range'),
          ifRange: readHeader(init, 'if-range')
        })
        return new Response(makeChunkedStream([payload.subarray(3_000)]), {
          status: 206,
          headers: {
            'content-length': String(payload.byteLength - 3_000),
            'content-range': `bytes 3000-${payload.byteLength - 1}/${payload.byteLength}`
          }
        })
      }
      return new Response('not found', { status: 404 })
    }) as typeof globalThis.fetch,
    openPath: async () => '',
    quitApp: () => undefined,
    onWillQuit: () => undefined
  })
  const crossResult = await crossMgr.download()
  assert.equal(crossResult.stage, 'downloaded')
  assert.equal(crossResult.activeSource, 'github')
  assert.equal(mirrorCalls, 2)
  assert.deepEqual(githubCalls, [{ range: 'bytes=3000-', ifRange: null }])

  const customBase = 'https://cdn.example.test/phi'
  const customDmgUrl = `${customBase}/v0.2.15/${dmgName}`
  let custom404Calls = 0
  let githubAfter404Calls = 0
  const switch404Mgr = createAppUpdateManager({
    updatesDir: path.join(tempRoot, 'switch-404'),
    getVersion: () => '0.2.14',
    retryDelaysMs: [0, 0, 0],
    getUpdateSourceConfig: () => ({
      appUpdateSource: 'custom',
      appUpdateCustomMirrorUrl: customBase
    }),
    platform: 'darwin',
    arch: 'arm64',
    env: {},
    fetchImpl: (async (input: string | URL | Request): Promise<Response> => {
      const url = String(input)
      if (url.endsWith('/releases/latest')) {
        return new Response(makeReleaseApiJson('0.2.15', dmgName, payload.byteLength), {
          status: 200
        })
      }
      if (url === githubSumsUrl) {
        return new Response(`${expectedHash}  ${dmgName}\n`, { status: 200 })
      }
      if (url === customDmgUrl) {
        custom404Calls += 1
        return new Response('missing', { status: 404 })
      }
      if (url === githubDmgUrl) {
        githubAfter404Calls += 1
        return new Response(makeChunkedStream([payload]), {
          status: 200,
          headers: { 'content-length': String(payload.byteLength) }
        })
      }
      return new Response('not found', { status: 404 })
    }) as typeof globalThis.fetch,
    openPath: async () => '',
    quitApp: () => undefined,
    onWillQuit: () => undefined
  })
  const res404 = await switch404Mgr.download()
  assert.equal(res404.stage, 'downloaded')
  assert.equal(custom404Calls, 1, 'HTTP 404 switches source immediately without retrying custom')
  assert.equal(githubAfter404Calls, 1)

  let enospcCalls = 0
  const fatalMgr = createAppUpdateManager({
    updatesDir: path.join(tempRoot, 'fatal-enospc'),
    getVersion: () => '0.2.14',
    retryDelaysMs: [0, 0, 0],
    platform: 'darwin',
    arch: 'arm64',
    env: {},
    fetchImpl: (async (input: string | URL | Request): Promise<Response> => {
      const url = String(input)
      if (url.endsWith('/releases/latest')) {
        return new Response(makeReleaseApiJson('0.2.15', dmgName, payload.byteLength), {
          status: 200
        })
      }
      if (url === githubSumsUrl) {
        return new Response(`${expectedHash}  ${dmgName}\n`, { status: 200 })
      }
      if (url === githubDmgUrl) {
        enospcCalls += 1
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
      }
      return new Response('not found', { status: 404 })
    }) as typeof globalThis.fetch,
    openPath: async () => '',
    quitApp: () => undefined,
    onWillQuit: () => undefined
  })
  const fatalRes = await fatalMgr.download()
  assert.equal(fatalRes.stage, 'error')
  assert.match(fatalRes.error ?? '', /ENOSPC/)
  assert.equal(enospcCalls, 1, 'fatal filesystem errors abort immediately without retry')

  let stallAttempt = 0
  const stallRanges: Array<string | null> = []
  const stallMgr = createAppUpdateManager({
    updatesDir: path.join(tempRoot, 'stall-timeout'),
    getVersion: () => '0.2.14',
    retryDelaysMs: [0, 0],
    idleTimeoutMs: 40,
    platform: 'darwin',
    arch: 'arm64',
    env: {},
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = String(input)
      if (url.endsWith('/releases/latest')) {
        return new Response(makeReleaseApiJson('0.2.15', dmgName, payload.byteLength), {
          status: 200
        })
      }
      if (url === githubSumsUrl) {
        return new Response(`${expectedHash}  ${dmgName}\n`, { status: 200 })
      }
      if (url === githubDmgUrl) {
        stallAttempt += 1
        stallRanges.push(readHeader(init, 'range'))
        if (stallAttempt === 1) {
          return new Response(makeStallingStream([payload.subarray(0, 2_500)], init?.signal), {
            status: 200,
            headers: { 'content-length': String(payload.byteLength) }
          })
        }
        return new Response(makeChunkedStream([payload.subarray(2_500)]), {
          status: 206,
          headers: {
            'content-length': String(payload.byteLength - 2_500),
            'content-range': `bytes 2500-${payload.byteLength - 1}/${payload.byteLength}`
          }
        })
      }
      return new Response('not found', { status: 404 })
    }) as typeof globalThis.fetch,
    openPath: async () => '',
    quitApp: () => undefined,
    onWillQuit: () => undefined
  })
  const stallRes = await stallMgr.download()
  assert.equal(stallRes.stage, 'downloaded')
  assert.equal(stallRes.sha256, expectedHash)
  assert.deepEqual(stallRanges, [null, 'bytes=2500-'])
})

test('recovers from premature clean EOF truncation via Range resume instead of discarding .part', async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'phi-updater-eof-truncate-'))
  t.after(async () => {
    await rm(tempRoot, { recursive: true, force: true })
  })

  const payload = Buffer.alloc(10_000)
  for (let i = 0; i < payload.length; i += 1) payload[i] = (i * 13) % 256
  const expectedHash = sha256Hex(payload)
  const dmgName = 'phi-0.2.15.dmg'
  const dmgUrl = `${RELEASE_DOWNLOAD_PREFIX}v0.2.15/${dmgName}`
  const sumsUrl = `${RELEASE_DOWNLOAD_PREFIX}v0.2.15/SHA256SUMS.txt`

  const seenRanges: Array<string | null> = []
  let attempt = 0
  const manager = createAppUpdateManager({
    updatesDir: path.join(tempRoot, 'updates'),
    getVersion: () => '0.2.14',
    retryDelaysMs: [0, 0],
    platform: 'darwin',
    arch: 'arm64',
    env: {},
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = String(input)
      if (url.endsWith('/releases/latest')) {
        return new Response(makeReleaseApiJson('0.2.15', dmgName, payload.byteLength), {
          status: 200
        })
      }
      if (url === sumsUrl) return new Response(`${expectedHash}  ${dmgName}\n`, { status: 200 })
      if (url === dmgUrl) {
        attempt += 1
        seenRanges.push(readHeader(init, 'range'))
        if (attempt === 1) {
          return new Response(makeChunkedStream([payload.subarray(0, 4_000)]), {
            status: 200,
            headers: { 'content-length': String(payload.byteLength) }
          })
        }
        return new Response(makeChunkedStream([payload.subarray(4_000)]), {
          status: 206,
          headers: {
            'content-length': String(payload.byteLength - 4_000),
            'content-range': `bytes 4000-${payload.byteLength - 1}/${payload.byteLength}`
          }
        })
      }
      return new Response('not found', { status: 404 })
    }) as typeof globalThis.fetch,
    openPath: async () => '',
    quitApp: () => undefined,
    onWillQuit: () => undefined
  })

  const result = await manager.download()
  assert.equal(result.stage, 'downloaded')
  assert.equal(result.sha256, expectedHash)
  assert.deepEqual(seenRanges, [null, 'bytes=4000-'])
})

test('fetchChecksumWithRetries retries when an individual checksum fetch times out', async () => {
  const expectedHash = 'c'.repeat(64)
  const sumsUrl = `${RELEASE_DOWNLOAD_PREFIX}v0.2.15/SHA256SUMS.txt`
  let calls = 0
  const fetchImpl = (async (
    _input: string | URL | Request,
    init?: RequestInit
  ): Promise<Response> => {
    calls += 1
    if (calls === 1) {
      return await new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => reject(new DOMException('The operation was aborted', 'AbortError')),
          { once: true }
        )
      })
    }
    return new Response(`${expectedHash}  phi-0.2.15.dmg\n`, { status: 200 })
  }) as typeof globalThis.fetch

  const controller = new AbortController()
  const sha = await fetchChecksumWithRetries({
    fetchImpl,
    retryDelaysMs: [0, 0],
    url: sumsUrl,
    userAgent: 'Phi/0.2.14',
    assetName: 'phi-0.2.15.dmg',
    signal: controller.signal,
    copy: nativeUiCopy('en'),
    timeoutMs: 25
  })
  assert.equal(sha, expectedHash)
  assert.equal(calls, 2)
})
