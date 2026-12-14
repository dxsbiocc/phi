import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

import { createRemoteRuntimeInputExec } from '../src/main/agent/remote-runtime/input-exec'
import {
  collectRemoteSkillBundleFiles,
  MAX_REMOTE_SKILL_FILES,
  prepareRemoteSkillBundle,
  prepareRemoteSkillBundleFiles,
  prepareRemoteSkillBundlesBatch,
  validateRemoteSkillBundleFiles
} from '../src/main/agent/remote-runtime/skill-bundle'
import {
  publishRemoteSkillBundle,
  validateRemoteSkillBundle
} from '../src/main/agent/remote-runtime/skill-bundle-transport'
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

test('collectRemoteSkillBundleFiles dereferences plugin-internal symlinks via allowedRoot and rejects escaping/dangling/cyclic symlinks', async () => {
  const fixture = createRemoteRuntimeFixture()
  try {
    const pluginDir = join(fixture.runtimeRoot, 'test-plugin')
    const sharedDir = join(pluginDir, 'shared')
    const skillDir = join(pluginDir, 'skills', 'omics-viz')
    mkdirSync(sharedDir, { recursive: true })
    mkdirSync(join(skillDir, 'scripts'), { recursive: true })
    writeFileSync(join(sharedDir, 'phikit.py'), 'print("phikit")\n')
    writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: omics-viz\ndescription: test\n---\n')
    // Symlink reaches outside skillDir into sibling shared/ inside the same pluginDir:
    symlinkSync('../../../shared/phikit.py', join(skillDir, 'scripts', 'phikit.py'))
    symlinkSync('../../shared', join(skillDir, 'shared_link'))

    // Without allowedRoot (standalone skill), escaping skillDir is rejected:
    assert.throws(() => collectRemoteSkillBundleFiles(skillDir), /unsafe symlink/u)

    // With allowedRoot = pluginDir, plugin-internal symlinks dereference into plain files and pass remote zero-symlink verification:
    const bundle = await prepareRemoteSkillBundle(skillDir, fixture.workspace, undefined, {
      allowedRoot: pluginDir
    })
    assert.equal(
      readFileSync(join(fixture.runtimeRoot, bundle.relativeDir, 'scripts', 'phikit.py'), 'utf8'),
      'print("phikit")\n'
    )
    assert.equal(
      readFileSync(
        join(fixture.runtimeRoot, bundle.relativeDir, 'shared_link', 'phikit.py'),
        'utf8'
      ),
      'print("phikit")\n'
    )

    // Escaping outside pluginDir must still be rejected:
    const outside = join(fixture.runtimeRoot, 'outside-secret.txt')
    writeFileSync(outside, 'secret')
    const escapeLink = join(skillDir, 'escape.txt')
    symlinkSync(outside, escapeLink)
    assert.throws(
      () => collectRemoteSkillBundleFiles(skillDir, { allowedRoot: pluginDir }),
      /unsafe symlink/u
    )
    rmSync(escapeLink)

    // Dangling symlink must be rejected:
    const danglingLink = join(skillDir, 'dangling.txt')
    symlinkSync('./does-not-exist.txt', danglingLink)
    assert.throws(
      () => collectRemoteSkillBundleFiles(skillDir, { allowedRoot: pluginDir }),
      /unsafe symlink/u
    )
    rmSync(danglingLink)

    // Cyclic directory symlink must be rejected:
    const cycleLink = join(skillDir, 'scripts', 'self_loop')
    symlinkSync('..', cycleLink)
    assert.throws(
      () => collectRemoteSkillBundleFiles(skillDir, { allowedRoot: pluginDir }),
      /unsafe symlink/u
    )
  } finally {
    fixture.cleanup()
  }
})

test('prepareRemoteSkillBundlesBatch syncs 5 skills over 1 SSH connection and 1 remote validation command on cache hit, and concurrent publishes never nest directories', async () => {
  const fixture = createRemoteRuntimeFixture()
  let connects = 0
  let execCommands = 0
  const rawExec = createRemoteRuntimeInputExec(async () => {
    connects += 1
    return fixture.connect()
  })
  const trackedWorkspace = {
    ...fixture.workspace,
    execWithInput: async (...args: Parameters<typeof rawExec>) => {
      execCommands += 1
      return rawExec(...args)
    }
  }
  try {
    const inputs = Array.from({ length: 5 }, (_, index) => {
      const dir = join(fixture.runtimeRoot, `local-skill-${index}`)
      mkdirSync(join(dir, 'scripts'), { recursive: true })
      writeFileSync(
        join(dir, 'SKILL.md'),
        `---\nname: skill-${index}\ndescription: test ${index}\n---\n`
      )
      writeFileSync(join(dir, 'scripts', 'run.sh'), `echo ${index}\n`)
      return { id: `skill-${index}`, skillDir: dir }
    })

    // Initial staging of 5 distinct skills: 1 batched validation + 5 publishes, all reusing 1 SSH session
    const firstOutcomes = await prepareRemoteSkillBundlesBatch(inputs, trackedWorkspace)
    assert.equal(
      firstOutcomes.every((item) => item.ok),
      true
    )
    assert.equal(connects, 1, 'must reuse 1 SSH connection across all 5 skills')

    // Second staging when all 5 skills hit remote CAS cache: must execute ONLY 1 remote validation command!
    execCommands = 0
    const cachedOutcomes = await prepareRemoteSkillBundlesBatch(inputs, trackedWorkspace)
    assert.equal(
      cachedOutcomes.every((item) => item.ok),
      true
    )
    assert.equal(connects, 1, 'still 1 SSH connection')
    assert.equal(execCommands, 1, '5 cached skills must validate in 1 batched remote command')

    // Two concurrent direct publishes of the exact same hash (simulating cross-session/cross-process race)
    // must both succeed with zero errors and zero nested `.phi-upload-*` directories inside target!
    const sampleOutcome = firstOutcomes[0]
    assert.ok(sampleOutcome.ok)
    const files = validateRemoteSkillBundleFiles(collectRemoteSkillBundleFiles(inputs[0].skillDir))
    rmSync(join(fixture.runtimeRoot, sampleOutcome.bundle.relativeDir), {
      recursive: true,
      force: true
    })
    await Promise.all([
      publishRemoteSkillBundle(trackedWorkspace, sampleOutcome.bundle, files),
      publishRemoteSkillBundle(trackedWorkspace, sampleOutcome.bundle, files)
    ])
    const postRaceValidation = await validateRemoteSkillBundle(
      trackedWorkspace,
      sampleOutcome.bundle,
      files
    )
    assert.equal(postRaceValidation.status, 'reusable', 'no nested upload dir pollution after race')
  } finally {
    await rawExec.close?.()
    fixture.cleanup()
  }
})

test('createRemoteRuntimeInputExec reuses a single SSH session and reconnects once on broken channel', async () => {
  const fixture = createRemoteRuntimeFixture()
  let connects = 0
  let closes = 0
  let failNextOpenStdio = false
  const execWithInput = createRemoteRuntimeInputExec(async () => {
    connects += 1
    const session = await fixture.connect()
    const open = session.openStdio!.bind(session)
    const close = session.close.bind(session)
    return {
      ...session,
      openStdio: async (command) => {
        if (failNextOpenStdio) {
          failNextOpenStdio = false
          throw new Error('Channel open failure')
        }
        return open(command)
      },
      close: async () => {
        closes += 1
        await close()
      }
    }
  })
  try {
    const [r1, r2] = await Promise.all([
      execWithInput('printf one\n', { timeoutMs: 5_000, maxOutputBytes: 1024 }),
      execWithInput('printf two\n', { timeoutMs: 5_000, maxOutputBytes: 1024 })
    ])
    assert.equal(r1.stdout.trim(), 'one')
    assert.equal(r2.stdout.trim(), 'two')
    assert.equal(connects, 1)
    assert.equal(closes, 0)

    // Simulate broken channel on cached session -> drops old session and reconnects once.
    failNextOpenStdio = true
    const r3 = await execWithInput('printf three\n', { timeoutMs: 5_000, maxOutputBytes: 1024 })
    assert.equal(r3.stdout.trim(), 'three')
    assert.equal(connects, 2)
    assert.equal(closes, 1)

    await execWithInput.close?.()
    assert.equal(closes, 2)
  } finally {
    await execWithInput.close?.()
    fixture.cleanup()
  }
})

test('publishRemoteSkillBundle automatically recovers a stale lock directory left by a crashed upload', async () => {
  const fixture = createRemoteRuntimeFixture()
  try {
    const skill = writeTestSkill(fixture)
    const bundle = await prepareRemoteSkillBundle(skill.dir, fixture.workspace)
    const files = validateRemoteSkillBundleFiles(collectRemoteSkillBundleFiles(skill.dir))
    const targetDir = join(fixture.runtimeRoot, bundle.relativeDir)
    const parentDir = join(targetDir, '..')
    const staleLockDir = join(parentDir, `.${bundle.hash}.phi-lock`)
    rmSync(targetDir, { recursive: true, force: true })
    mkdirSync(staleLockDir, { mode: 0o700 })
    const tenMinutesAgo = new Date(Date.now() - 10 * 60_000)
    utimesSync(staleLockDir, tenMinutesAgo, tenMinutesAgo)

    await publishRemoteSkillBundle(fixture.workspace, bundle, files)
    assert.equal(existsSync(staleLockDir), false)
    const check = await validateRemoteSkillBundle(fixture.workspace, bundle, files)
    assert.equal(check.status, 'reusable')
  } finally {
    fixture.cleanup()
  }
})

test('createRemoteRuntimeInputExec rejects after close without reconnecting and keeps shared session alive on single-caller abort', async () => {
  const fixture = createRemoteRuntimeFixture()
  let connects = 0
  let closes = 0
  const execWithInput = createRemoteRuntimeInputExec(async () => {
    connects += 1
    const session = await fixture.connect()
    const origClose = session.close.bind(session)
    return {
      ...session,
      close: async () => {
        closes += 1
        await origClose()
      }
    }
  })
  try {
    // Establish shared session
    const ok1 = await execWithInput('printf alive\n', { timeoutMs: 5_000, maxOutputBytes: 1024 })
    assert.equal(ok1.stdout.trim(), 'alive')
    assert.equal(connects, 1)
    assert.equal(closes, 0)

    // Caller aborts during beforeExec after openStdio: must NOT drop the healthy shared SSH session
    const controller = new AbortController()
    await assert.rejects(
      execWithInput('printf cancelled\n', {
        timeoutMs: 5_000,
        maxOutputBytes: 1024,
        signal: controller.signal,
        beforeExec: () => {
          controller.abort()
          throw new Error('aborted')
        }
      })
    )
    assert.equal(closes, 0, 'single-caller abort must not close the shared SSH session')

    // Non-abort beforeExec denial (e.g. stale binding / dispatch guard): must NOT drop session or retry
    let denialCalls = 0
    await assert.rejects(
      execWithInput('printf denied\n', {
        timeoutMs: 5_000,
        maxOutputBytes: 1024,
        beforeExec: () => {
          denialCalls += 1
          throw new Error('stale session binding')
        }
      }),
      /stale session binding/
    )
    assert.equal(denialCalls, 1, 'beforeExec denial must not trigger a retry')
    assert.equal(connects, 1, 'beforeExec denial must not reconnect SSH')
    assert.equal(closes, 0, 'beforeExec denial must not close the shared SSH session')

    // Subsequent call still reuses the same SSH session
    const ok2 = await execWithInput('printf still-alive\n', {
      timeoutMs: 5_000,
      maxOutputBytes: 1024
    })
    assert.equal(ok2.stdout.trim(), 'still-alive')
    assert.equal(connects, 1)

    // After close(), calling execWithInput must reject immediately without opening a new SSH connection
    await execWithInput.close?.()
    assert.equal(closes, 1)
    await assert.rejects(
      execWithInput('printf after-close\n', { timeoutMs: 5_000, maxOutputBytes: 1024 }),
      /closed/i
    )
    assert.equal(connects, 1, 'must not open a new SSH connection after executor is closed')
  } finally {
    await execWithInput.close?.()
    fixture.cleanup()
  }
})

test('validateRemoteSkillBundleFiles rejects reserved .phi-skill-bundle filename', () => {
  const content = Buffer.from('not-a-marker')
  const contentHash = createHash('sha256').update(content).digest('hex')
  assert.throws(
    () =>
      validateRemoteSkillBundleFiles([
        { relativePath: '.phi-skill-bundle', content, contentHash, executable: false }
      ]),
    /Reserved Skill resource path/
  )
})

test('createRemoteRuntimeInputExec defers closing broken shared session until concurrent callers finish', async () => {
  let connects = 0
  const closedIds: number[] = []
  const slowGate = Promise.withResolvers<void>()
  let callIndex = 0
  const execWithInput = createRemoteRuntimeInputExec(async () => {
    const id = ++connects
    return {
      openStdio: async () => {
        const currentCall = ++callIndex
        if (id === 1 && currentCall === 1) {
          return {
            stdin: {
              end: () => {},
              on: () => {},
              write: () => true
            },
            stdout: { on: () => {} },
            stderr: { on: () => {} },
            closed: slowGate.promise.then(() => ({ code: 0, signal: null })),
            close: async () => {}
          } as never
        }
        if (id === 1 && currentCall === 2) {
          throw new Error('transient channel failure')
        }
        return {
          stdin: {
            end: () => {},
            on: () => {},
            write: () => true
          },
          stdout: { on: () => {} },
          stderr: { on: () => {} },
          closed: Promise.resolve({ code: 0, signal: null }),
          close: async () => {}
        } as never
      },
      close: async () => {
        closedIds.push(id)
      }
    } as never
  })

  try {
    const callerA = execWithInput('echo a\n', { timeoutMs: 5_000, maxOutputBytes: 1024 })
    // Let callerA acquire session 1
    await new Promise((r) => setTimeout(r, 10))
    // Caller B hits channel error on session 1, detaches it, and retries on session 2
    const callerB = await execWithInput('echo b\n', { timeoutMs: 5_000, maxOutputBytes: 1024 })
    assert.equal(callerB.code, 0)
    assert.equal(connects, 2, 'caller B must reconnect to a fresh session')
    assert.deepEqual(
      closedIds,
      [],
      'session 1 must not be closed while caller A is still in flight'
    )

    slowGate.resolve()
    const resA = await callerA
    assert.equal(resA.code, 0)
    assert.deepEqual(closedIds, [1], 'session 1 closes once caller A completes')
  } finally {
    await execWithInput.close?.()
  }
})
