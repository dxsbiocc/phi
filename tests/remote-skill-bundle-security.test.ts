import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

import {
  collectRemoteSkillBundleFiles,
  MAX_REMOTE_SKILL_FILES,
  prepareRemoteSkillBundle,
  prepareRemoteSkillBundleFiles,
  validateRemoteSkillBundleFiles
} from '../src/main/agent/remote-runtime/skill-bundle'
import { createRemoteRuntimeFixture, writeTestSkill } from './helpers/remoteRuntimeFixture'

test('remote skill bundle publishes a discovered server file snapshot', async () => {
  const fixture = createRemoteRuntimeFixture()
  const content = Buffer.from('server skill\n')
  try {
    const bundle = await prepareRemoteSkillBundleFiles(
      [
        {
          relativePath: 'SKILL.md',
          content,
          contentHash: '629e5d61a86594225feaffffb03cb38e3abec2e74d929ed0dc59b02b7dd02a2d',
          executable: false
        }
      ],
      fixture.workspace
    )

    assert.equal(
      Buffer.compare(
        Buffer.from('server skill\n'),
        readFileSync(join(fixture.runtimeRoot, bundle.relativeDir, 'SKILL.md'))
      ),
      0
    )
  } finally {
    fixture.cleanup()
  }
})

test('remote skill bundle rejects traversal in a discovered server file snapshot', async () => {
  const fixture = createRemoteRuntimeFixture()
  const content = Buffer.from('escape\n')
  const sentinel = join(fixture.runtimeRoot, 'escape.txt')
  writeFileSync(sentinel, 'keep')
  try {
    await assert.rejects(
      prepareRemoteSkillBundleFiles(
        [
          {
            relativePath: '../escape.txt',
            content,
            contentHash: '6471c588e03b49ae22dd3eae13bf88ef36a2b1a5eced7b9cfbeeb9af1d41522f',
            executable: false
          }
        ],
        fixture.workspace
      ),
      /path/u
    )
    assert.equal(readFileSync(sentinel, 'utf8'), 'keep')
  } finally {
    fixture.cleanup()
  }
})

test('remote skill bundle rejects a symlink destination without deleting its target', async () => {
  const fixture = createRemoteRuntimeFixture()
  try {
    const skill = writeTestSkill(fixture)
    const bundle = await prepareRemoteSkillBundle(skill.dir, fixture.workspace)
    const envs = join(fixture.runtimeRoot, 'envs')
    const sentinel = join(envs, 'sentinel.txt')
    mkdirSync(envs, { recursive: true })
    writeFileSync(sentinel, 'keep')
    const destination = join(fixture.runtimeRoot, bundle.relativeDir)
    rmSync(destination, { recursive: true, force: true })
    symlinkSync(envs, destination, 'dir')

    await assert.rejects(prepareRemoteSkillBundle(skill.dir, fixture.workspace), /symlink/u)
    assert.equal(existsSync(sentinel), true)
  } finally {
    fixture.cleanup()
  }
})

test('remote skill bundle cancellation interrupts a queued publication', async () => {
  const fixture = createRemoteRuntimeFixture()
  const skill = writeTestSkill(fixture)
  const originalRun = fixture.workspace.execWithInput
  let releaseFirst = (): void => undefined
  let markEntered = (): void => undefined
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  const entered = new Promise<void>((resolve) => {
    markEntered = resolve
  })
  let destinationChecks = 0
  fixture.workspace.execWithInput = async (...args) => {
    if (args[0].includes('phi_repair') && destinationChecks++ === 0) {
      markEntered()
      await firstGate
    }
    return originalRun(...args)
  }
  const first = prepareRemoteSkillBundle(skill.dir, fixture.workspace)
  await entered
  const controller = new AbortController()
  const second = prepareRemoteSkillBundle(skill.dir, fixture.workspace, controller.signal)
  controller.abort()
  try {
    await assert.rejects(
      Promise.race([
        second,
        delay(250).then(() => {
          throw new Error('cancellation waited for the bundle lock')
        })
      ]),
      /aborted/u
    )
  } finally {
    releaseFirst()
    await Promise.allSettled([first, second])
    fixture.cleanup()
  }
})

test('remote skill bundle repairs an extra file before reuse', async () => {
  const fixture = createRemoteRuntimeFixture()
  try {
    const skill = writeTestSkill(fixture)
    const first = await prepareRemoteSkillBundle(skill.dir, fixture.workspace)
    const extra = join(fixture.runtimeRoot, first.relativeDir, 'scripts', '.injected.txt')
    writeFileSync(extra, 'unexpected')

    const reused = await prepareRemoteSkillBundle(skill.dir, fixture.workspace)

    assert.equal(reused.hash, first.hash)
    assert.equal(existsSync(extra), false)
  } finally {
    fixture.cleanup()
  }
})

test('collectRemoteSkillBundleFiles excludes UI preview PNGs and cache artifacts while preserving runtime files', async () => {
  const fixture = createRemoteRuntimeFixture()
  try {
    const skill = writeTestSkill(fixture)
    mkdirSync(join(skill.dir, 'scripts', '__pycache__'), { recursive: true })
    mkdirSync(join(skill.dir, 'assets'), { recursive: true })
    writeFileSync(join(skill.dir, '.DS_Store'), 'mac-noise')
    writeFileSync(join(skill.dir, 'scripts', '__pycache__', 'mod.cpython-312.pyc'), 'pyc')
    writeFileSync(join(skill.dir, 'scripts', 'preview.png'), Buffer.alloc(1024 * 64, 5))
    writeFileSync(join(skill.dir, 'scripts', 'preview_volcano.png'), Buffer.alloc(1024 * 128, 7))
    writeFileSync(join(skill.dir, 'assets', 'legend_icon.png'), Buffer.from('real-asset'))

    const files = collectRemoteSkillBundleFiles(skill.dir)
    const paths = new Set(files.map((f) => f.relativePath))
    assert.equal(paths.has('.DS_Store'), false)
    assert.equal(paths.has('scripts/__pycache__/mod.cpython-312.pyc'), false)
    assert.equal(paths.has('scripts/preview.png'), false)
    assert.equal(paths.has('scripts/preview_volcano.png'), false)
    assert.equal(paths.has('assets/legend_icon.png'), true)

    const bundle = await prepareRemoteSkillBundle(skill.dir, fixture.workspace)
    assert.equal(
      existsSync(join(fixture.runtimeRoot, bundle.relativeDir, 'scripts', 'preview_volcano.png')),
      false
    )
    assert.equal(
      readFileSync(
        join(fixture.runtimeRoot, bundle.relativeDir, 'assets', 'legend_icon.png'),
        'utf8'
      ),
      'real-asset'
    )
  } finally {
    fixture.cleanup()
  }
})

test('remote skill bundle tar.gz transport handles >100-byte PAX paths and reuses cleanly', async () => {
  const fixture = createRemoteRuntimeFixture()
  try {
    const longPath =
      'scripts/templates/very_long_nested_omics_visualization_category_directory_name/' +
      'sub_directory_for_pax_header_validation_exceeding_100_bytes/render_chart.R'
    assert.ok(longPath.length > 100)
    const content = Buffer.from('cat("pax-ok\\n")\n')
    const contentHash = createHash('sha256').update(content).digest('hex')

    const first = await prepareRemoteSkillBundleFiles(
      [{ relativePath: longPath, content, contentHash, executable: true }],
      fixture.workspace
    )
    assert.equal(
      readFileSync(join(fixture.runtimeRoot, first.relativeDir, longPath), 'utf8'),
      'cat("pax-ok\\n")\n'
    )

    // Second call must hit the reusable validation path without re-uploading.
    let execCount = 0
    const origExec = fixture.workspace.execWithInput
    fixture.workspace.execWithInput = async (...args) => {
      execCount += 1
      return origExec(...args)
    }
    const second = await prepareRemoteSkillBundleFiles(
      [{ relativePath: longPath, content, contentHash, executable: true }],
      fixture.workspace
    )
    assert.equal(second.hash, first.hash)
    assert.equal(execCount, 1)
  } finally {
    fixture.cleanup()
  }
})

test('remote skill bundle rejects newline/CR in resource paths and supports spaces + UTF-8 PAX paths', async () => {
  const fixture = createRemoteRuntimeFixture()
  try {
    const payload = Buffer.from('svg-content')
    const hash = createHash('sha256').update(payload).digest('hex')
    await assert.rejects(
      prepareRemoteSkillBundleFiles(
        [
          {
            relativePath: 'scripts/bad\nname.py',
            content: payload,
            contentHash: hash,
            executable: false
          }
        ],
        fixture.workspace
      ),
      /Invalid Skill resource path/u
    )

    const utf8SpacedPath = 'assets/图表 template 1.svg'
    const first = await prepareRemoteSkillBundleFiles(
      [{ relativePath: utf8SpacedPath, content: payload, contentHash: hash, executable: false }],
      fixture.workspace
    )
    assert.equal(
      readFileSync(join(fixture.runtimeRoot, first.relativeDir, utf8SpacedPath), 'utf8'),
      'svg-content'
    )

    let execCount = 0
    const origExec = fixture.workspace.execWithInput
    fixture.workspace.execWithInput = async (...args) => {
      execCount += 1
      return origExec(...args)
    }
    const second = await prepareRemoteSkillBundleFiles(
      [{ relativePath: utf8SpacedPath, content: payload, contentHash: hash, executable: false }],
      fixture.workspace
    )
    assert.equal(second.hash, first.hash)
    assert.equal(execCount, 1)
  } finally {
    fixture.cleanup()
  }
})

test('validateRemoteSkillBundleFiles reports exact count, MiB, and path when exceeding limits', () => {
  const payload = Buffer.from('x')
  const hash = createHash('sha256').update(payload).digest('hex')
  const files = Array.from({ length: MAX_REMOTE_SKILL_FILES + 1 }, (_, i) => ({
    relativePath: `f_${i}.txt`,
    content: payload,
    contentHash: hash,
    executable: false
  }))
  assert.throws(
    () => validateRemoteSkillBundleFiles(files),
    /5000 files or 128 MiB.*reached 5001 files.*f_5000\.txt/u
  )
})
