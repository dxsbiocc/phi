// Real Electron GUI smoke test for per-plugin install isolation & concurrent downloads.
// Run after `npx electron-vite build`:
//   node --import ./scripts/test-loader.mjs scripts/smoke-plugin-install-isolation.ts
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { _electron } from 'playwright-core'

import { createDeterministicTarGz } from '../src/main/agent/packages/archive'

const repoRoot = resolve(import.meta.dirname, '..')
const electronBinary = join(repoRoot, 'node_modules', '.bin', 'electron')

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

function buildPluginArchive(options: {
  id: string
  title: string
  summary: string
  toolPrefix: string
  skillName: string
}): { archiveName: string; bytes: Buffer; sha256: string; size: number } {
  const manifestText =
    [
      'schemaVersion: 1',
      `id: ${options.id}`,
      'type: plugin',
      'version: 1.0.0',
      `title: ${options.title}`,
      `summary: ${options.summary}`,
      `toolPrefix: ${options.toolPrefix}`,
      'components:',
      '  skills:',
      `    - skills/${options.skillName}`
    ].join('\n') + '\n'

  const skillText =
    [
      '---',
      `name: ${options.skillName}`,
      `description: Skill provided by ${options.title}.`,
      '---',
      '# Instructions',
      `Execute ${options.title} workflow.`
    ].join('\n') + '\n'

  const manifestBytes = Buffer.from(manifestText, 'utf8')
  const skillBytes = Buffer.from(skillText, 'utf8')
  const skillPath = `skills/${options.skillName}/SKILL.md`

  const filesJsonBytes = Buffer.from(
    `${JSON.stringify(
      {
        version: 1,
        files: [
          {
            path: 'phi-package.yaml',
            sha256: sha256Hex(manifestBytes),
            size: manifestBytes.length
          },
          {
            path: skillPath,
            sha256: sha256Hex(skillBytes),
            size: skillBytes.length
          }
        ]
      },
      null,
      2
    )}\n`,
    'utf8'
  )

  const archiveBytes = createDeterministicTarGz([
    { path: 'files.json', data: filesJsonBytes, mode: 0o644 },
    { path: 'phi-package.yaml', data: manifestBytes, mode: 0o644 },
    { path: skillPath, data: skillBytes, mode: 0o644 }
  ])

  return {
    archiveName: `plugin-${options.id}-1.0.0.tar.gz`,
    bytes: archiveBytes,
    sha256: sha256Hex(archiveBytes),
    size: archiveBytes.length
  }
}

async function main(): Promise<void> {
  const sandboxRoot = mkdtempSync(join(tmpdir(), 'phi-plugin-ui-isolation-smoke-'))
  const shotDir = resolve(
    process.env.SHOT_DIR || mkdtempSync(join(tmpdir(), 'phi-plugin-ui-isolation-shots-'))
  )
  const homeDir = join(sandboxRoot, 'home')
  const agentDir = join(homeDir, '.phi')
  const userDataDir = join(sandboxRoot, 'user-data')
  mkdirSync(shotDir, { recursive: true })
  mkdirSync(agentDir, { recursive: true })
  mkdirSync(userDataDir, { recursive: true })
  writeFileSync(join(agentDir, 'onboarding.json'), '{"onboarded":true}\n')

  const alphaPkg = buildPluginArchive({
    id: 'alpha-slow',
    title: 'Alpha Slow Lab',
    summary: 'Simulates a large 3.2s network plugin download.',
    toolPrefix: 'alsl',
    skillName: 'alpha-slow-skill'
  })
  const betaPkg = buildPluginArchive({
    id: 'beta-fast',
    title: 'Beta Fast Kit',
    summary: 'Simulates a fast 0.7s plugin download that finishes first.',
    toolPrefix: 'btfs',
    skillName: 'beta-fast-skill'
  })

  const indexJson = JSON.stringify({
    schemaVersion: 1,
    generatedAt: '2026-12-09T00:00:00.000Z',
    packages: [
      {
        id: 'alpha-slow',
        type: 'plugin',
        version: '1.0.0',
        title: 'Alpha Slow Lab',
        summary: 'Simulates a large 3.2s network plugin download.',
        archive: alphaPkg.archiveName,
        sha256: alphaPkg.sha256,
        size: alphaPkg.size,
        dependsOn: [],
        category: '科研'
      },
      {
        id: 'beta-fast',
        type: 'plugin',
        version: '1.0.0',
        title: 'Beta Fast Kit',
        summary: 'Simulates a fast 0.7s plugin download that finishes first.',
        archive: betaPkg.archiveName,
        sha256: betaPkg.sha256,
        size: betaPkg.size,
        dependsOn: [],
        category: '科研'
      }
    ]
  })

  const inheritedEnv = Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)
  )
  delete inheritedEnv.ELECTRON_RUN_AS_NODE
  delete inheritedEnv.NODE_OPTIONS

  process.stdout.write('[UI-Smoke] Launching isolated Electron desktop window...\n')
  const electronApp = await _electron.launch({
    executablePath: electronBinary,
    cwd: repoRoot,
    args: ['.', `--user-data-dir=${userDataDir}`],
    env: {
      ...inheritedEnv,
      HOME: homeDir,
      USERPROFILE: homeDir,
      PI_CODING_AGENT_DIR: agentDir
    },
    timeout: 45_000
  })

  let succeeded = false
  try {
    await electronApp.evaluate(
      ({ net }, payload) => {
        const originalFetch = net.fetch.bind(net)
        const alphaBuf = Buffer.from(payload.alphaBase64, 'base64')
        const betaBuf = Buffer.from(payload.betaBase64, 'base64')
        net.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
          const url =
            typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
          if (url.endsWith('/api/registry/index.json')) {
            return new Response(payload.indexJson, {
              status: 200,
              headers: { 'content-type': 'application/json' }
            })
          }
          if (url.endsWith('/api/catalog')) {
            return new Response('{"groups":[]}', {
              status: 200,
              headers: { 'content-type': 'application/json' }
            })
          }
          if (url.endsWith(`/${payload.alphaArchive}`)) {
            await new Promise((r) => setTimeout(r, 3200))
            return new Response(alphaBuf, {
              status: 200,
              headers: {
                'content-type': 'application/octet-stream',
                'content-length': String(alphaBuf.length)
              }
            })
          }
          if (url.endsWith(`/${payload.betaArchive}`)) {
            await new Promise((r) => setTimeout(r, 700))
            return new Response(betaBuf, {
              status: 200,
              headers: {
                'content-type': 'application/octet-stream',
                'content-length': String(betaBuf.length)
              }
            })
          }
          if (url.includes('phi.omicsagent.cn/api/plugins/')) {
            return new Response('Not Found', { status: 404 })
          }
          return originalFetch(input as string, init)
        }) as typeof net.fetch
      },
      {
        indexJson,
        alphaArchive: alphaPkg.archiveName,
        alphaBase64: alphaPkg.bytes.toString('base64'),
        betaArchive: betaPkg.archiveName,
        betaBase64: betaPkg.bytes.toString('base64')
      }
    )

    let page = electronApp.windows()[0]
    const deadline = Date.now() + 30_000
    while (Date.now() < deadline) {
      for (const win of electronApp.windows()) {
        if (win.isClosed()) continue
        const count = await win
          .locator('button[aria-label="Plugins"], button[aria-label="插件"]')
          .count()
          .catch(() => 0)
        if (count > 0) {
          page = win
          break
        }
      }
      if (
        page &&
        (await page
          .locator('button[aria-label="Plugins"], button[aria-label="插件"]')
          .count()
          .catch(() => 0)) > 0
      ) {
        break
      }
      await delay(150)
    }
    assert.ok(page, 'Main Phi window did not become ready')
    await page.setViewportSize({ width: 1440, height: 900 })

    await delay(800)
    const dismissButtons = page.locator(
      '[role="dialog"] button:has-text("知道了"), [role="dialog"] button:has-text("Got it"), [role="dialog"] button:has-text("Dismiss")'
    )
    if ((await dismissButtons.count()) > 0) {
      await dismissButtons.first().click()
      await delay(300)
    }

    await page.locator('button[aria-label="Plugins"], button[aria-label="插件"]').first().click()
    await page.locator('[data-phi-catalog-sidebar="plugins"]').first().waitFor({ state: 'visible' })
    await page
      .locator(
        '[data-phi-catalog-sidebar="plugins"] button:has-text("Discover"), [data-phi-catalog-sidebar="plugins"] button:has-text("发现")'
      )
      .first()
      .click()

    const alphaInstallBtn = page.locator(
      'button[aria-label="Install Alpha Slow Lab"], button[aria-label="安装 Alpha Slow Lab"]'
    )
    const betaInstallBtn = page.locator(
      'button[aria-label="Install Beta Fast Kit"], button[aria-label="安装 Beta Fast Kit"]'
    )
    const localDirBtn = page.locator(
      'button[aria-label="Install from local directory"], button[aria-label="从本地目录安装"]'
    )

    await alphaInstallBtn.waitFor({ state: 'visible', timeout: 15_000 })
    await betaInstallBtn.waitFor({ state: 'visible', timeout: 15_000 })

    // 1. Click Install on Alpha Slow Lab -> verify Beta and Local Directory stay clickable.
    await alphaInstallBtn.click()
    const installingChips = page.locator(
      '[role="dialog"] .MuiChip-root:has-text("Installing…"), [role="dialog"] .MuiChip-root:has-text("安装中…")'
    )
    await installingChips.first().waitFor({ state: 'visible', timeout: 5_000 })
    assert.equal(await betaInstallBtn.isDisabled(), false, 'Beta install button must stay enabled')
    assert.equal(await localDirBtn.isDisabled(), false, 'Local directory button must stay enabled')
    await page.screenshot({ path: join(shotDir, '01-alpha-installing-beta-enabled.png') })

    // 2. Click Install on Beta Fast Kit while Alpha is still installing -> both spin concurrently.
    await betaInstallBtn.click()
    await delay(150)
    assert.equal(await installingChips.count(), 2, 'Both plugins must show Installing… at once')
    await page.screenshot({ path: join(shotDir, '02-both-installing-concurrently.png') })

    // 3. Beta Fast Kit (0.7s) overtakes Alpha Slow Lab (3.2s) without download head-of-line blocking.
    const betaAddedMark = page.locator(
      '[data-phi-plugin-state="added"][aria-label="Installed Beta Fast Kit"], [data-phi-plugin-state="added"][aria-label="已安装 Beta Fast Kit"]'
    )
    await betaAddedMark.waitFor({ state: 'visible', timeout: 2_200 })
    assert.equal(
      await installingChips.count(),
      1,
      'Alpha must still be installing after Beta finishes'
    )
    await page.screenshot({
      path: join(shotDir, '03-beta-finished-while-alpha-still-installing.png')
    })

    // 4. Close catalog dialog while Alpha is still running -> toggle Beta enable switch immediately.
    await page
      .locator('button[aria-label="Close plugin catalog"], button[aria-label="关闭插件目录"]')
      .click()
    const betaSidebarSwitch = page
      .locator(
        '[data-phi-catalog-sidebar="plugins"] [data-phi-catalog-row="beta-fast"] [role="switch"]'
      )
      .first()
    await betaSidebarSwitch.waitFor({ state: 'visible', timeout: 5_000 })
    assert.equal(await betaSidebarSwitch.isDisabled(), false)
    await betaSidebarSwitch.click()
    await delay(150)
    assert.equal(await betaSidebarSwitch.getAttribute('aria-checked'), 'false')
    await page.screenshot({
      path: join(shotDir, '04-sidebar-switch-toggled-while-alpha-running.png')
    })

    // 5. Wait for Alpha Slow Lab background install to finish and appear in sidebar.
    await page
      .locator('[data-phi-catalog-sidebar="plugins"] [data-phi-catalog-row="alpha-slow"]')
      .first()
      .waitFor({ state: 'visible', timeout: 8_000 })
    await page.screenshot({ path: join(shotDir, '05-both-plugins-installed-in-sidebar.png') })

    const registryOnDisk = JSON.parse(
      readFileSync(join(agentDir, 'packages', 'plugins.json'), 'utf8')
    ) as { plugins: Record<string, { version: string }> }
    assert.equal(registryOnDisk.plugins['alpha-slow']?.version, '1.0.0')
    assert.equal(registryOnDisk.plugins['beta-fast']?.version, '1.0.0')

    succeeded = true
    process.stdout.write(
      `${JSON.stringify({ ok: true, installed: ['alpha-slow', 'beta-fast'], shotDir }, null, 2)}\n`
    )
  } finally {
    await electronApp.close().catch(() => undefined)
    rmSync(sandboxRoot, { recursive: true, force: true })
    if (!succeeded && !process.env.SHOT_DIR) rmSync(shotDir, { recursive: true, force: true })
  }
}

await main()
