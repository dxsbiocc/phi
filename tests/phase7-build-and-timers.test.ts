import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import test from 'node:test'

import { stripLegacyKatexFontSources } from '../electron.vite.config'
import {
  TeamSourceScheduler,
  type TeamSourceSchedulerService
} from '../src/main/agent/team-pack/team-source-scheduler'
import type { TeamSource } from '../src/main/agent/team-pack/team-source'
import { createMainWindowStartup } from '../src/main/window-startup'

test('stripLegacyKatexFontSources removes .woff and .ttf fallbacks while keeping .woff2 and non-KaTeX fonts intact', () => {
  const input = [
    '@font-face{font-display:block;font-family:KaTeX_AMS;font-style:normal;font-weight:400;src:url(./KaTeX_AMS-Regular-BQhdFMY1.woff2) format("woff2"),url(./KaTeX_AMS-Regular-DMm9YOAa.woff) format("woff"),url(./KaTeX_AMS-Regular-DRggAlZN.ttf) format("truetype")}',
    '@font-face { font-family: "KaTeX_Main"; src: url("./KaTeX_Main-Regular.ttf") format("truetype"), url("./KaTeX_Main-Regular.woff2") format("woff2"), url("./KaTeX_Main-Regular.woff?v=1") format("woff"); }',
    '@font-face{font-family:KaTeX_Size3;src:url(data:font/woff2;base64,AAAA,BBBB) format("woff2"),url(./KaTeX_Size3-Regular.woff) format("woff"),url(./KaTeX_Size3-Regular.ttf) format("truetype")}',
    '@font-face{font-family:AppCustom;src:url(./AppCustom.woff) format("woff"),url(./AppCustom.ttf) format("truetype")}',
    '@font-face{font-family:KaTeX_LegacyOnly;src:url(./KaTeX_LegacyOnly.ttf) format("truetype")}'
  ].join('\n')

  const output = stripLegacyKatexFontSources(input)

  assert.equal(
    output,
    [
      '@font-face{font-display:block;font-family:KaTeX_AMS;font-style:normal;font-weight:400;src:url(./KaTeX_AMS-Regular-BQhdFMY1.woff2) format("woff2")}',
      '@font-face { font-family: "KaTeX_Main"; src: url("./KaTeX_Main-Regular.woff2") format("woff2"); }',
      '@font-face{font-family:KaTeX_Size3;src:url(data:font/woff2;base64,AAAA,BBBB) format("woff2")}',
      '@font-face{font-family:AppCustom;src:url(./AppCustom.woff) format("woff"),url(./AppCustom.ttf) format("truetype")}',
      '@font-face{font-family:KaTeX_LegacyOnly;src:url(./KaTeX_LegacyOnly.ttf) format("truetype")}'
    ].join('\n')
  )
})

test('built renderer assets ship all 20 KaTeX .woff2 fonts, zero .woff/.ttf KaTeX fonts, and valid CSS', (t) => {
  const assetsDir = resolve('out/renderer/assets')
  if (!existsSync(assetsDir)) {
    t.skip('out/renderer/assets not built yet')
    return
  }

  const files = readdirSync(assetsDir)
  const woff2Fonts = files.filter((file) => /^KaTeX_.*\.woff2$/i.test(file))
  const legacyFonts = files.filter((file) => /^KaTeX_.*\.(?:woff|ttf)$/i.test(file))

  assert.equal(woff2Fonts.length, 20, 'all 20 KaTeX .woff2 fonts should be preserved')
  assert.deepEqual(legacyFonts, [], 'zero KaTeX .woff or .ttf fonts should remain')

  const cssFiles = files.filter((file) => file.endsWith('.css'))
  const katexCssFiles = cssFiles.filter((file) =>
    readFileSync(join(assetsDir, file), 'utf8').includes('KaTeX_')
  )
  assert.ok(katexCssFiles.length > 0, 'expected emitted KaTeX CSS asset')

  const referencedWoff2 = new Set<string>()
  for (const cssFile of katexCssFiles) {
    const css = readFileSync(join(assetsDir, cssFile), 'utf8')
    const blocks = css.match(/@font-face\s*\{[^}]*KaTeX_[^}]*\}/gi) ?? []
    assert.equal(blocks.length, 20, `${cssFile} should contain all 20 KaTeX @font-face rules`)

    for (const block of blocks) {
      assert.doesNotMatch(
        block,
        /url\([^)]*KaTeX_[^)]*\.(?:woff|ttf)(?:[?#][^)]*)?['"]?\s*\)/i,
        'KaTeX @font-face rule must not reference stripped .woff or .ttf files'
      )
      assert.doesNotMatch(
        block,
        /src\s*:\s*,|,\s*[;}]|,,/,
        'CSS src list must not have stray commas'
      )
      const woff2Match = block.match(/url\(\.\/(KaTeX_[^)]+\.woff2)\)\s*format\(["']woff2["']\)/i)
      assert.ok(woff2Match, `expected .woff2 src entry in ${block}`)
      const fontFile = woff2Match[1]!
      assert.equal(
        existsSync(join(assetsDir, fontFile)),
        true,
        `referenced KaTeX font ${fontFile} must exist on disk`
      )
      referencedWoff2.add(fontFile)
    }
  }

  assert.equal(referencedWoff2.size, 20, 'every emitted KaTeX .woff2 font should be referenced')
})

test('TeamSourceScheduler calls .unref() on its periodic interval handle', async () => {
  let unrefCalls = 0
  let clearedHandle: unknown = null
  const fakeHandle = {
    unref() {
      unrefCalls += 1
      return this
    }
  } as unknown as ReturnType<typeof setInterval>

  const fakeSource: TeamSource = {
    id: 'source-phase7',
    teamId: 'team-phase7',
    teamName: 'Phase 7 Team',
    teamKeyId: 'a'.repeat(16),
    location: { kind: 'directory', path: '/tmp/phase7-team' },
    addedAt: '2026-12-01T00:00:00.000Z',
    status: {
      lastSuccessfulRelease: null,
      lastCheckedAt: null,
      lastErrorCode: null,
      withdrawnReleases: [],
      announcements: [],
      resources: {},
      credentialConflicts: [],
      skippedProviders: [],
      submissionRecipient: null
    }
  }

  const service: TeamSourceSchedulerService = {
    listSources: () => [fakeSource],
    pullAllSources: async () => []
  }

  const scheduler = new TeamSourceScheduler({
    service,
    intervalMs: 60_000,
    setInterval: () => fakeHandle,
    clearInterval: (handle) => {
      clearedHandle = handle
    }
  })

  await scheduler.start()
  assert.equal(unrefCalls, 1, 'TeamSourceScheduler must call .unref() on its interval timer')
  scheduler.stop()
  assert.equal(clearedHandle, fakeHandle)
})

test('createMainWindowStartup calls .unref() on its initial and retry timeout handles', () => {
  const originalSetTimeout = globalThis.setTimeout
  const originalClearTimeout = globalThis.clearTimeout
  let unrefCalls = 0
  const callbacks: Array<() => void> = []

  globalThis.setTimeout = ((callback: (...args: unknown[]) => void) => {
    callbacks.push(() => callback())
    return {
      unref() {
        unrefCalls += 1
        return this
      }
    } as unknown as ReturnType<typeof setTimeout>
  }) as unknown as typeof setTimeout
  globalThis.clearTimeout = (() => undefined) as unknown as typeof clearTimeout

  try {
    const startup = createMainWindowStartup(
      {
        isDestroyed: () => false,
        setBackgroundColor: () => undefined,
        show: () => undefined
      },
      () => undefined,
      15_000
    )
    assert.equal(unrefCalls, 1, 'initial startup timeout must call .unref()')

    callbacks[0]?.()
    assert.equal(startup.retry(), true)
    assert.equal(unrefCalls, 2, 'retry startup timeout must call .unref()')

    startup.dispose()
  } finally {
    globalThis.setTimeout = originalSetTimeout
    globalThis.clearTimeout = originalClearTimeout
  }
})

test('build config minifies main and preload and background timers call .unref()', () => {
  const viteConfig = readFileSync(resolve('electron.vite.config.ts'), 'utf8')
  const mainSection = viteConfig.slice(
    viteConfig.indexOf('main: {'),
    viteConfig.indexOf('preload: {')
  )
  const preloadSection = viteConfig.slice(
    viteConfig.indexOf('preload: {'),
    viteConfig.indexOf('renderer: {')
  )
  assert.match(mainSection, /minify:\s*['"]esbuild['"]/)
  assert.match(preloadSection, /minify:\s*['"]esbuild['"]/)

  const remoteBundle = readFileSync(
    resolve('src/main/agent/wrappers/composition/remote-bundle.ts'),
    'utf8'
  )
  assert.match(remoteBundle, /heartbeat\.unref\?\.\(\)/)

  const supervisor = readFileSync(resolve('src/main/terminal/terminal-supervisor.ts'), 'utf8')
  assert.match(supervisor, /forceExit\.unref\?\.\(\)/)
  assert.match(supervisor, /refreshTimer\.unref\?\.\(\)/)

  const worker = readFileSync(resolve('src/main/terminal/terminal-worker-sessions.ts'), 'utf8')
  assert.match(worker, /timer\.unref\?\.\(\)/)
})
