import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'

import { installProcessOwnershipToolWrapper } from '../src/main/agent/engine/phi-extension/extensions/process-ownership'
import {
  OS_SANDBOX_DENIAL_HINT,
  appendSandboxDenialHint,
  buildBwrapArgs,
  buildOsSandboxPolicy,
  compileSeatbeltProfile,
  createOsSandboxRuntime,
  detectSandboxDenial,
  escapeSbplString,
  probeBwrap,
  probeOsSandbox,
  probeWindowsSandbox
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

describe('Linux bwrap backend compilation, masking, and HPC fallback', () => {
  test('builds mounts in safe override order with tmpfs for dirs and /dev/null for files', () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'phi-bwrap-unit-')))
    const projectDir = join(tmp, 'project')
    const fakeHome = join(tmp, 'home')
    const fakeSsh = join(fakeHome, '.ssh')
    const fakePhi = join(fakeHome, '.phi')
    const fakeAuthFile = join(fakePhi, 'auth.json')
    const fakeSessionsDir = join(fakePhi, 'sessions')
    const sharedRef = join(tmp, 'shared-ref')

    try {
      spawnSync('/bin/mkdir', ['-p', projectDir, fakeSsh, fakeSessionsDir, sharedRef])
      writeFileSync(fakeAuthFile, '{"token":"secret"}')

      const policy = buildOsSandboxPolicy(
        {
          cwd: projectDir,
          homeDir: fakeHome,
          agentDir: fakePhi,
          sharedRoots: [sharedRef]
        },
        { allowNetwork: false }
      )
      const args = buildBwrapArgs(policy)

      // 1. Base root read-only mount comes first
      assert.deepEqual(args.slice(0, 7), [
        '--ro-bind',
        '/',
        '/',
        '--dev',
        '/dev',
        '--proc',
        '/proc'
      ])

      // 2. Writable cwd bind comes BEFORE deniedWriteRoots ro-bind-try and sensitive masks
      const cwdBindIdx = args.indexOf('--bind')
      const roOverrideIdx = args.indexOf('--ro-bind-try')
      const tmpfsIdx = args.indexOf('--tmpfs')
      const devNullIdx = args.indexOf('/dev/null')
      assert.ok(cwdBindIdx > 0)
      assert.ok(roOverrideIdx > cwdBindIdx)
      assert.ok(tmpfsIdx > roOverrideIdx)
      assert.ok(devNullIdx > tmpfsIdx)

      // 3. Existing sensitive dir (~/.ssh, ~/.phi/sessions) masked with --tmpfs;
      //    existing sensitive file (~/.phi/auth.json) masked with --ro-bind /dev/null <file>
      assert.ok(args.includes(fakeSsh))
      assert.ok(args.includes(fakeSessionsDir))
      assert.equal(args[devNullIdx - 1], '--ro-bind')
      assert.equal(args[devNullIdx + 1], fakeAuthFile)

      // 4. Non-existent sensitive entries (e.g. ~/.aws) are NOT emitted (would break bwrap)
      assert.equal(args.includes(join(fakeHome, '.aws')), false)

      // 5. Network isolation & process cleanup flags
      assert.ok(args.includes('--unshare-net'))
      assert.ok(args.includes('--die-with-parent'))
      assert.ok(args.includes('--chdir'))

      // 6. Runtime wrapper embeds scientific cache redirect prelude
      const runtime = createOsSandboxRuntime(
        { cwd: projectDir, homeDir: fakeHome, agentDir: fakePhi, sharedRoots: [sharedRef] },
        { probeOverride: { backend: 'bwrap', available: true } }
      )
      assert.equal(runtime.backend, 'bwrap')
      assert.equal(runtime.available, true)
      const wrapped = runtime.wrapBashCommand('echo hi')
      assert.ok(wrapped?.command.includes("'bwrap'"))
      assert.ok(wrapped?.command.includes('MPLCONFIGDIR'))
      assert.ok(wrapped?.command.includes('echo hi'))
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('classifies symlinked directories as dir so bwrap masks symlinked ~/.ssh with --tmpfs', () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'phi-bwrap-symlink-')))
    const projectDir = join(tmp, 'project')
    const fakeHome = join(tmp, 'home')
    const realSsh = join(tmp, 'nfs-ssh')
    const symlinkSsh = join(fakeHome, '.ssh')
    try {
      spawnSync('/bin/mkdir', ['-p', projectDir, fakeHome, realSsh])
      symlinkSync(realSsh, symlinkSsh)
      const policy = buildOsSandboxPolicy({ cwd: projectDir, homeDir: fakeHome })
      const args = buildBwrapArgs(policy)
      const tmpfsIdx = args.indexOf('--tmpfs')
      assert.ok(tmpfsIdx >= 0)
      assert.equal(args[tmpfsIdx + 1], realSsh)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('forwards allowlisted Linux GPU device nodes with --dev-bind while excluding disks', () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'phi-bwrap-gpu-')))
    try {
      const policy = buildOsSandboxPolicy({ cwd: tmp })
      const args = buildBwrapArgs(policy, undefined, ['/dev/nvidiactl', '/dev/nvidia0', '/dev/dri'])
      const devIdx = args.indexOf('--dev')
      const procIdx = args.indexOf('--proc')
      const devBindIdx = args.indexOf('--dev-bind')
      assert.ok(devBindIdx > devIdx && devBindIdx < procIdx)
      assert.ok(args.includes('/dev/nvidiactl'))
      assert.ok(args.includes('/dev/nvidia0'))
      assert.ok(args.includes('/dev/dri'))
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('gracefully degrades when bwrap or userns is unavailable (e.g. HPC / non-Linux)', () => {
    const missingBinProbe = probeBwrap('linux', '/nonexistent/phi-missing-bwrap')
    assert.equal(missingBinProbe.available, false)
    assert.equal(missingBinProbe.backend, 'none')
    assert.equal(missingBinProbe.reason, 'bwrap-unavailable-or-no-userns')

    const nonLinuxProbe = probeBwrap('darwin')
    assert.equal(nonLinuxProbe.available, false)
    assert.equal(nonLinuxProbe.backend, 'none')
  })
})

describe('Windows zero-WSL2 Job Object backend (Phase 3a)', () => {
  test('gracefully degrades on non-Windows or missing phi-helper', () => {
    const nonWin = probeWindowsSandbox('darwin', 'C:\\phi\\phi-helper.exe')
    assert.equal(nonWin.available, false)
    assert.equal(nonWin.backend, 'none')

    const missingHelper = probeWindowsSandbox('win32', '/nonexistent/phi-helper.exe')
    assert.equal(missingHelper.available, false)
    assert.equal(missingHelper.backend, 'none')
    assert.equal(missingHelper.reason, 'windows-helper-missing')
  })

  test('wraps powershell and bash via phi-helper sandbox-exec without mutating caller args', async () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'phi-win-sb-')))
    try {
      const helperPath = 'C:\\Program Files\\Phi\\phi-helper.exe'
      const runtime = createOsSandboxRuntime(
        { cwd: tmp },
        {
          helperPath,
          probeOverride: { backend: 'win-restricted', available: true }
        }
      )
      assert.equal(runtime.backend, 'win-restricted')
      assert.equal(runtime.available, true)

      const psWrapped = runtime.wrapPowershellCommand?.('Write-Output "hi \'quoted\'"')
      assert.ok(psWrapped?.command.includes('sandbox-exec --shell powershell'))
      assert.ok(psWrapped?.command.includes('--command-b64 '))
      const psB64 = psWrapped!.command.split('--command-b64 ')[1]!
      const psDecoded = Buffer.from(psB64, 'base64').toString('utf8')
      assert.ok(psDecoded.includes('$env:MPLCONFIGDIR'))
      assert.ok(psDecoded.includes('Write-Output "hi \'quoted\'"'))

      const bashWrapped = runtime.wrapBashCommand('echo hi')
      assert.ok(bashWrapped?.command.includes('sandbox-exec --shell bash'))
      assert.ok(bashWrapped?.command.includes('--command-b64 '))
      const bashB64 = bashWrapped!.command.split('--command-b64 ')[1]!
      const bashDecoded = Buffer.from(bashB64, 'base64').toString('utf8')
      assert.ok(bashDecoded.includes('MPLCONFIGDIR'))
      assert.ok(bashDecoded.includes('echo hi'))

      const seen: string[] = []
      const fakePsTool = {
        name: 'powershell',
        execute: async (_id: string, args: { command: string }) => {
          seen.push(args.command)
          return { content: [{ type: 'text', text: 'Access is denied' }] }
        }
      }
      installProcessOwnershipToolWrapper(
        { getToolByName: (name) => (name === 'powershell' ? fakePsTool : undefined) },
        { sessionId: 'sess-win-1' },
        { osSandbox: runtime }
      )
      const originalArgs = { command: 'Get-ChildItem' }
      const res = (await fakePsTool.execute('call-ps-1', originalArgs)) as {
        content: Array<{ type: string; text: string }>
      }
      assert.equal(originalArgs.command, 'Get-ChildItem')
      assert.ok(seen[0]?.includes('sandbox-exec --shell powershell'))
      assert.equal(
        res.content.some((b) => b.text.includes(OS_SANDBOX_DENIAL_HINT)),
        true
      )
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})

describe('Phase 4 one-shot scoped override and bypass', () => {
  test('supports one-shot extraWritableRoots and bypass without polluting session defaults', async () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'phi-sb-p4-')))
    const projectDir = join(tmp, 'project')
    const exportDir = join(tmp, 'lab-export')
    const sharedRef = join(tmp, 'shared-ref')
    try {
      spawnSync('/bin/mkdir', ['-p', projectDir, exportDir, sharedRef])
      const runtime = createOsSandboxRuntime(
        { cwd: projectDir, sharedRoots: [sharedRef] },
        { probeOverride: { backend: 'seatbelt', available: true } }
      )

      // 1. Default call does NOT allow exportDir
      const defaultWrap = runtime.wrapBashCommand('echo a')!
      assert.equal(defaultWrap.command.includes(exportDir), false)

      // 2. One-shot extraWritableRoots allows exportDir, while deniedWriteRoots stays denied
      const scopedWrap = runtime.wrapBashCommand('echo a', {
        extraWritableRoots: [exportDir, sharedRef]
      })!
      assert.ok(scopedWrap.command.includes(exportDir))
      const denyWriteIdx = scopedWrap.command.indexOf('(deny file-write*')
      assert.ok(denyWriteIdx > 0)
      assert.ok(scopedWrap.command.slice(denyWriteIdx).includes(sharedRef))

      // 3. Subsequent default call remains clean (no session-level persistence)
      const afterWrap = runtime.wrapBashCommand('echo a')!
      assert.equal(afterWrap.command.includes(exportDir), false)

      // 4. One-shot bypass via consumeSandboxOverride(toolCallId)
      const pendingOverrides = new Map<string, { bypass?: boolean }>([
        ['call-bypass', { bypass: true }]
      ])
      const seen: string[] = []
      const fakeBash = {
        name: 'bash',
        execute: async (_id: string, args: { command: string }) => {
          seen.push(args.command)
          return { content: [{ type: 'text', text: 'ok' }] }
        }
      }
      installProcessOwnershipToolWrapper(
        { getToolByName: (name) => (name === 'bash' ? fakeBash : undefined) },
        { sessionId: 'sess-p4' },
        {
          osSandbox: runtime,
          consumeSandboxOverride: (id) => {
            const val = pendingOverrides.get(id)
            pendingOverrides.delete(id)
            return val
          }
        }
      )

      await fakeBash.execute('call-bypass', { command: 'echo once' })
      await fakeBash.execute('call-normal', { command: 'echo twice' })
      assert.equal(seen[0]?.includes('/usr/bin/sandbox-exec'), false)
      assert.ok(seen[1]?.includes('/usr/bin/sandbox-exec'))

      // 5. Linux bwrap also supports one-shot scoped extraWritableRoots (both dir and existing file) and bypass
      const exportFile = join(tmp, 'existing-report.tsv')
      writeFileSync(exportFile, 'col\n1\n')
      const bwrapRuntime = createOsSandboxRuntime(
        { cwd: projectDir, sharedRoots: [sharedRef] },
        { probeOverride: { backend: 'bwrap', available: true } }
      )
      const bwrapScoped = bwrapRuntime.wrapBashCommand('echo ok', {
        extraWritableRoots: [exportDir, exportFile]
      })!
      assert.ok(bwrapScoped.command.includes(exportDir))
      assert.ok(bwrapScoped.command.includes(exportFile))
      assert.equal(bwrapRuntime.wrapBashCommand('echo ok', { bypass: true }), undefined)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
