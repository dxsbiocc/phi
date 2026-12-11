import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'

import { installProcessOwnershipToolWrapper } from '../src/main/agent/engine/phi-extension/extensions/process-ownership'
import {
  OS_SANDBOX_DENIAL_HINT,
  appendSandboxDenialHint,
  buildOsSandboxPolicy,
  compileSeatbeltProfile,
  createOsSandboxRuntime,
  detectSandboxDenial,
  escapeSbplString,
  probeOsSandbox
} from '../src/main/agent/engine/phi-extension/lib/os-sandbox'

describe('os-sandbox policy and SBPL compilation', () => {
  test('compiles policy from TrustZoneContext with escaped SBPL rules', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'phi-sb-policy-'))
    try {
      const fakeHome = join(tmp, 'home')
      const cwd = join(tmp, 'proj "quoted"')
      const policy = buildOsSandboxPolicy({
        cwd,
        agentDir: join(fakeHome, '.phi'),
        homeDir: fakeHome,
        sharedRoots: [join(tmp, 'shared-ref')]
      })

      assert.equal(
        policy.writableRoots.some((p) => p.endsWith('proj "quoted"')),
        true
      )
      assert.equal(
        policy.deniedReadDirs.some((p) => p.endsWith('.ssh')),
        true
      )
      assert.equal(
        policy.deniedReadFiles.some((p) => p.endsWith('auth.json')),
        true
      )
      assert.equal(
        policy.deniedWriteRoots.some((p) => p.endsWith('shared-ref')),
        true
      )

      const sbpl = compileSeatbeltProfile(policy)
      assert.ok(sbpl.includes('(version 1)'))
      assert.ok(sbpl.includes('(allow network*)'))
      assert.ok(sbpl.includes(escapeSbplString('proj "quoted"')))
      assert.ok(sbpl.includes('(deny file-read*'))
      assert.ok(sbpl.includes('(deny file-write*'))
      // Sensitive credentials must also be explicitly write-denied (defends cwd === $HOME).
      const denyWriteSection = sbpl.slice(sbpl.indexOf('(deny file-write*'))
      assert.ok(denyWriteSection.includes('.ssh'))
      assert.ok(denyWriteSection.includes('auth.json'))
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('appends diagnostic hint idempotently on OS sandbox denial', () => {
    assert.equal(detectSandboxDenial('bash: /outside/a.txt: Operation not permitted'), true)
    assert.equal(detectSandboxDenial('Read-only file system'), true)
    assert.equal(detectSandboxDenial('all good'), false)

    const once = appendSandboxDenialHint({
      content: [{ type: 'text', text: 'PermissionError: [Errno 1] Operation not permitted' }]
    }) as { content: Array<{ type: string; text: string }> }
    assert.equal(
      once.content.some((b) => b.text.includes(OS_SANDBOX_DENIAL_HINT)),
      true
    )

    const plainOnce = appendSandboxDenialHint('Operation not permitted') as string
    const plainTwice = appendSandboxDenialHint(plainOnce) as string
    assert.equal(plainTwice, plainOnce)
  })
})

describe('installProcessOwnershipToolWrapper + osSandbox integration', () => {
  test('wraps bash only at execution time without mutating caller args and respects live gate', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'phi-sb-wrap-'))
    try {
      const runtime = createOsSandboxRuntime(
        { cwd: tmp },
        { probeOverride: { backend: 'seatbelt', available: true } }
      )
      const seenCommands: string[] = []
      let enabled = true
      const fakeBashTool = {
        name: 'bash',
        execute: async (_id: string, args: { command: string }) => {
          seenCommands.push(args.command)
          return {
            content: [{ type: 'text', text: 'bash: /outside: Operation not permitted' }]
          }
        }
      }
      const fakeSession = {
        getToolByName: (name: string) => (name === 'bash' ? fakeBashTool : undefined)
      }

      installProcessOwnershipToolWrapper(
        fakeSession,
        { sessionId: 'sess-sb-1' },
        {
          osSandbox: runtime,
          isOsSandboxEnabled: () => enabled
        }
      )

      const originalArgs = { command: 'echo hello' }
      const res1 = (await fakeBashTool.execute('call-1', originalArgs)) as {
        content: Array<{ type: string; text: string }>
      }
      assert.equal(originalArgs.command, 'echo hello')
      assert.ok(seenCommands[0]?.includes('/usr/bin/sandbox-exec'))
      assert.ok(seenCommands[0]?.includes('MPLCONFIGDIR'))
      assert.equal(
        res1.content.some((b) => b.text.includes(OS_SANDBOX_DENIAL_HINT)),
        true
      )

      enabled = false
      const res2 = (await fakeBashTool.execute('call-2', originalArgs)) as {
        content: Array<{ type: string; text: string }>
      }
      assert.equal(seenCommands[1]?.includes('/usr/bin/sandbox-exec'), false)
      assert.equal(
        res2.content.some((b) => b.text.includes(OS_SANDBOX_DENIAL_HINT)),
        false
      )
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})

describe('macOS Seatbelt live subprocess acceptance', () => {
  test('enforces write boundary, blocks symlink escape, and overrides host cache env vars', () => {
    const probe = probeOsSandbox(process.platform)
    if (process.platform !== 'darwin' || !probe.available) {
      assert.equal(probe.backend, 'none')
      return
    }

    const base = mkdtempSync(join(tmpdir(), 'phi-sb-live-'))
    const projectDir = join(base, 'project')
    const fakeHome = join(base, 'home')
    const fakeSsh = join(fakeHome, '.ssh')
    const protectedOutside = join(base, 'shared-ref')

    try {
      spawnSync('/bin/mkdir', ['-p', projectDir, fakeSsh, protectedOutside])
      writeFileSync(join(fakeSsh, 'id_rsa'), 'SECRET_KEY')

      const runtime = createOsSandboxRuntime({
        cwd: projectDir,
        homeDir: fakeHome,
        agentDir: join(fakeHome, '.phi'),
        sharedRoots: [protectedOutside]
      })
      assert.equal(runtime.available, true)

      // 1. Allowed: write inside project, /dev/null redirect, and forced cache override
      //    even when the host environment pre-sets XDG_CACHE_HOME to an unwritable path.
      const okWrap = runtime.wrapBashCommand(
        'echo ok > inside.txt 2>/dev/null && printf "%s|%s" "$XDG_CACHE_HOME" "$MPLCONFIGDIR"'
      )!
      const okRun = spawnSync('/bin/bash', ['-c', okWrap.command], {
        cwd: projectDir,
        encoding: 'utf8',
        env: { ...process.env, XDG_CACHE_HOME: join(fakeHome, '.cache') }
      })
      assert.equal(okRun.status, 0)
      assert.equal(readFileSync(join(projectDir, 'inside.txt'), 'utf8').trim(), 'ok')
      assert.ok(okRun.stdout.includes('phi-sandbox-cache'))
      assert.equal(okRun.stdout.includes(join(fakeHome, '.cache')), false)

      // 2. Blocked: write to deniedWriteRoot (shared reference store)
      const blockWriteWrap = runtime.wrapBashCommand(
        `echo pwn > "${join(protectedOutside, 'pwn.txt')}"`
      )!
      const blockWriteRun = spawnSync('/bin/bash', ['-c', blockWriteWrap.command], {
        cwd: projectDir,
        encoding: 'utf8'
      })
      assert.notEqual(blockWriteRun.status, 0)
      assert.equal(existsSync(join(protectedOutside, 'pwn.txt')), false)

      // 3. Blocked: read sensitive credential (~/.ssh/id_rsa)
      const blockReadWrap = runtime.wrapBashCommand(`cat "${join(fakeSsh, 'id_rsa')}"`)!
      const blockReadRun = spawnSync('/bin/bash', ['-c', blockReadWrap.command], {
        cwd: projectDir,
        encoding: 'utf8'
      })
      assert.notEqual(blockReadRun.status, 0)
      assert.equal(blockReadRun.stdout.includes('SECRET_KEY'), false)

      // 4. Blocked: symlink escape from projectDir -> protectedOutside
      const escapeLink = join(projectDir, 'escape-link')
      symlinkSync(join(protectedOutside, 'escaped.txt'), escapeLink)
      const escapeWrap = runtime.wrapBashCommand(`echo pwn > "${escapeLink}"`)!
      const escapeRun = spawnSync('/bin/bash', ['-c', escapeWrap.command], {
        cwd: projectDir,
        encoding: 'utf8'
      })
      assert.notEqual(escapeRun.status, 0)
      assert.equal(existsSync(join(protectedOutside, 'escaped.txt')), false)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })
})
