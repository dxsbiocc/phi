import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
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

import {
  installOsSandboxToolWrapper,
  installProcessOwnershipToolWrapper
} from '../src/main/agent/engine/phi-extension/extensions/process-ownership'
import { createRpcToolApprovalExtension } from '../src/main/agent/engine/phi-extension/extensions/rpc-tool-approval'
import { describeApprovalSandboxScope } from '../src/renderer/src/features/chat/lib/approvalSandboxScope'
import {
  OS_SANDBOX_DENIAL_HINT,
  appendSandboxDenialHint,
  buildBwrapArgs,
  buildOsSandboxPolicy,
  compileSeatbeltProfile,
  createOsSandboxRuntime,
  createPendingSandboxOverrideStore,
  deriveSandboxOverrideFromApproval,
  extendOsSandboxPolicyWritableRoots,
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

describe('live subprocess OS sandbox acceptance (Seatbelt / bwrap)', () => {
  test('enforces write boundary, blocks symlink escape, and overrides host cache env vars', () => {
    const probe = probeOsSandbox(process.platform)
    if (!probe.available || (probe.backend !== 'seatbelt' && probe.backend !== 'bwrap')) {
      if (!probe.available) {
        assert.equal(probe.backend, 'none')
      }
      return
    }

    const base = realpathSync(mkdtempSync(join(tmpdir(), 'phi-sb-live-')))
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
      assert.equal(okRun.status, 0, okRun.stderr)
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

      // 5. Persistent outer-shell env sync: user exports survive across sandboxed calls
      //    literally (without eval) while reserved/hook variables never leak outward.
      const pwnMarker = join(projectDir, 'pwn-eval.txt')
      const call1 = runtime.wrapBashCommand(
        `export PHI_TEST_PERSIST='val $(touch "${pwnMarker}")' PATH='/evil/bin' BASH_ENV='/evil/rc'`
      )!
      const call2 = runtime.wrapBashCommand(
        'printf "persist=%s\\npath=%s\\nbashenv=%s\\n" "${PHI_TEST_PERSIST-missing}" "$PATH" "${BASH_ENV-missing}"'
      )!
      const persistRun = spawnSync('/bin/bash', ['-c', `${call1.command}\n${call2.command}`], {
        cwd: projectDir,
        encoding: 'utf8'
      })
      assert.equal(persistRun.status, 0, persistRun.stderr)
      assert.ok(persistRun.stdout.includes(`persist=val $(touch "${pwnMarker}")`))
      assert.equal(persistRun.stdout.includes('path=/evil/bin'), false)
      assert.ok(persistRun.stdout.includes('bashenv=missing'))
      assert.equal(existsSync(pwnMarker), false)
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
      const args = buildBwrapArgs(policy, undefined, [])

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
      //    existing sensitive file (~/.phi/auth.json) masked with --ro-bind-try /dev/null <file>
      assert.ok(args.includes(fakeSsh))
      assert.ok(args.includes(fakeSessionsDir))
      assert.equal(args[devNullIdx - 1], '--ro-bind-try')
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
      const args = buildBwrapArgs(policy, undefined, [])
      const tmpfsIdx = args.indexOf('--tmpfs')
      assert.ok(tmpfsIdx >= 0)
      assert.equal(args[tmpfsIdx + 1], realSsh)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('forwards allowlisted Linux GPU device nodes with --dev-bind-try while excluding disks', () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'phi-bwrap-gpu-')))
    try {
      const policy = buildOsSandboxPolicy({ cwd: tmp })
      const args = buildBwrapArgs(policy, undefined, ['/dev/nvidiactl', '/dev/nvidia0', '/dev/dri'])
      const devIdx = args.indexOf('--dev')
      const procIdx = args.indexOf('--proc')
      const devBindIdx = args.indexOf('--dev-bind-try')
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

describe('installOsSandboxToolWrapper (remote RPC execution boundary)', () => {
  test('wraps bash idempotently without ownership headers or arg mutation and appends denial hint', async () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'phi-sb-rpc-wrap-')))
    try {
      const runtime = createOsSandboxRuntime(
        { cwd: tmp },
        { probeOverride: { backend: 'bwrap', available: true } }
      )
      const seen: string[] = []
      const fakeBash = {
        name: 'bash',
        execute: async (_id: string, args: { command: string }) => {
          seen.push(args.command)
          return {
            content: [{ type: 'text', text: 'OSError: [Errno 30] Read-only file system' }]
          }
        }
      }
      const session = { getToolByName: (name: string) => (name === 'bash' ? fakeBash : undefined) }

      // Idempotent installation: installing twice must not double-wrap bwrap.
      assert.deepEqual(installOsSandboxToolWrapper(session, { osSandbox: runtime }), ['bash'])
      assert.deepEqual(installOsSandboxToolWrapper(session, { osSandbox: runtime }), ['bash'])

      const originalArgs = { command: 'echo hello' }
      const result = (await fakeBash.execute('call-rpc-1', originalArgs)) as {
        content: Array<{ type: string; text: string }>
      }
      assert.equal(originalArgs.command, 'echo hello')
      assert.equal(seen.length, 1)
      assert.equal(seen[0]?.includes('PHI_OWNER_SESSION_ID'), false)
      assert.equal((seen[0]?.match(/\bbwrap\b/g) ?? []).length, 1)
      assert.equal(
        result.content.some((b) => b.text.includes(OS_SANDBOX_DENIAL_HINT)),
        true
      )

      // Unavailable sandbox (e.g. HPC without userns) is a clean no-op.
      const unavailable = createOsSandboxRuntime(
        { cwd: tmp },
        { probeOverride: { backend: 'none', available: false, reason: 'no-userns' } }
      )
      const untouchedBash = {
        name: 'bash',
        execute: async (_id: string, args: { command: string }) => args.command
      }
      const originalFn = untouchedBash.execute
      assert.deepEqual(
        installOsSandboxToolWrapper(
          { getToolByName: (name: string) => (name === 'bash' ? untouchedBash : undefined) },
          { osSandbox: unavailable }
        ),
        []
      )
      assert.equal(untouchedBash.execute, originalFn)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})

describe('approval-to-sandbox one-shot override derivation and store', () => {
  test('derives narrowest override for approved shell calls and consumes once', () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'phi-sb-approval-override-')))
    const existingFile = join(tmp, 'report.tsv')
    const missingFile = join(tmp, 'new-output.tsv')
    try {
      writeFileSync(existingFile, 'a\n')

      // Existing file -> grants only that exact file
      assert.deepEqual(
        deriveSandboxOverrideFromApproval({
          toolName: 'bash',
          riskTargetPath: existingFile,
          riskReasons: ['external_user_write']
        }),
        { extraWritableRoots: [existingFile] }
      )

      // Non-existent file under existing dir -> grants parent dir for bwrap compatibility
      assert.deepEqual(
        deriveSandboxOverrideFromApproval({
          toolName: 'bash',
          outsideProject: missingFile
        }),
        { extraWritableRoots: [tmp] }
      )

      // Host package install / privilege escalation / protected read -> one-shot bypass
      assert.deepEqual(
        deriveSandboxOverrideFromApproval({
          toolName: 'bash',
          riskReasons: ['unmanaged_host_pkg_install']
        }),
        { bypass: true }
      )

      // Non-shell tool or in-project destructive op -> no sandbox override
      assert.equal(
        deriveSandboxOverrideFromApproval({ toolName: 'write', outsideProject: existingFile }),
        undefined
      )
      assert.equal(
        deriveSandboxOverrideFromApproval({
          toolName: 'bash',
          riskReasons: ['raw_data_destructive_op']
        }),
        undefined
      )

      // Store consumes each toolCallId at most once
      const store = createPendingSandboxOverrideStore()
      store.record('call-1', { extraWritableRoots: [existingFile] })
      assert.deepEqual(store.consume('call-1'), { extraWritableRoots: [existingFile] })
      assert.equal(store.consume('call-1'), undefined)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})

describe('audit regression guards (SBPL injection, diagnostics, filesystem boundary flag)', () => {
  test('strips control chars in SBPL, uses literal for single files, and protects isError=false results', () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'phi-sb-audit-')))
    const existingFile = join(tmp, 'single.tsv')
    try {
      writeFileSync(existingFile, 'col\n1\n')
      assert.equal(escapeSbplString('/tmp/a\n(allow default)\r\0"b'), '/tmp/a(allow default)\\"b')

      const policy = buildOsSandboxPolicy({ cwd: tmp })
      const profile = compileSeatbeltProfile({
        ...policy,
        writableRoots: [...policy.writableRoots, existingFile, '/tmp/evil\n(allow default)']
      })
      assert.ok(profile.includes(`(literal "${existingFile}")`))
      assert.equal(profile.includes('(allow default)'), false)

      // Detects Linux EACCES (Errno 13) and EROFS (Errno 30)
      assert.equal(detectSandboxDenial("PermissionError: [Errno 13] Permission denied: '/x'"), true)
      assert.equal(detectSandboxDenial('PermissionError: [Errno 30] Read-only file system'), true)

      // Never annotates successful (isError: false) tool results even if log text mentions EPERM
      const okResult = {
        isError: false,
        content: [{ type: 'text', text: 'grep matched: Operation not permitted in old.log' }]
      }
      assert.deepEqual(appendSandboxDenialHint(okResult), okResult)

      // Backend filesystem boundary enforcement accuracy
      const seatbeltRt = createOsSandboxRuntime(
        { cwd: tmp },
        { probeOverride: { backend: 'seatbelt', available: true } }
      )
      const bwrapRt = createOsSandboxRuntime(
        { cwd: tmp },
        { probeOverride: { backend: 'bwrap', available: true } }
      )
      const winRt = createOsSandboxRuntime(
        { cwd: tmp },
        {
          helperPath: '/fake/phi-helper.exe',
          probeOverride: { backend: 'win-restricted', available: true }
        }
      )
      assert.equal(seatbeltRt.enforcesFilesystemBoundary, true)
      assert.equal(bwrapRt.enforcesFilesystemBoundary, true)
      assert.equal(winRt.available, true)
      assert.equal(winRt.enforcesFilesystemBoundary, false)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})

describe('Phase 4 nested missing paths, $HOME guard, RPC approval hook, and UI scope', () => {
  test('walks nested missing dirs without widening to $HOME and supports bypassOnce', () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'phi-sb-p4-nested-')))
    const fakeHome = join(tmp, 'home')
    const labShare = join(tmp, 'lab-share')
    try {
      spawnSync('/bin/mkdir', ['-p', fakeHome, labShare])

      // Multi-level missing directory under an existing external parent -> grants nearest existing parent
      assert.deepEqual(
        deriveSandboxOverrideFromApproval({
          toolName: 'bash',
          riskTargetPath: join(labShare, 'exp1', 'sub', 'results.tsv'),
          riskReasons: ['external_user_write'],
          homeDir: fakeHome
        }),
        { extraWritableRoots: [labShare] }
      )

      // Missing child directly under $HOME -> scopes to first missing child, NEVER all of $HOME
      assert.deepEqual(
        deriveSandboxOverrideFromApproval({
          toolName: 'bash',
          riskTargetPath: join(fakeHome, 'new-export', 'sub', 'results.tsv'),
          riskReasons: ['external_user_write'],
          homeDir: fakeHome
        }),
        { extraWritableRoots: [join(fakeHome, 'new-export')] }
      )

      // Target equal to $HOME itself -> refused (never widens to entire home directory)
      assert.equal(
        deriveSandboxOverrideFromApproval({
          toolName: 'bash',
          riskTargetPath: fakeHome,
          riskReasons: ['external_user_write'],
          homeDir: fakeHome
        }),
        undefined
      )

      // Relative path resolves against session cwd, and leading ~ expands against homeDir
      const projectDir = join(tmp, 'project')
      spawnSync('/bin/mkdir', ['-p', projectDir])
      assert.deepEqual(
        deriveSandboxOverrideFromApproval({
          toolName: 'bash',
          cwd: projectDir,
          riskTargetPath: '../lab-share/exp2/out.tsv',
          riskReasons: ['external_user_write'],
          homeDir: fakeHome
        }),
        { extraWritableRoots: [labShare] }
      )
      assert.deepEqual(
        deriveSandboxOverrideFromApproval({
          toolName: 'bash',
          cwd: projectDir,
          riskTargetPath: '~/tilde-export/sub/out.tsv',
          riskReasons: ['external_user_write'],
          homeDir: fakeHome
        }),
        { extraWritableRoots: [join(fakeHome, 'tilde-export')] }
      )

      // Broad container parent (dirname($HOME) like /Users or /home) is never widened
      assert.deepEqual(
        deriveSandboxOverrideFromApproval({
          toolName: 'bash',
          riskTargetPath: join(tmp, 'other-user', 'sub', 'out.tsv'),
          riskReasons: ['external_user_write'],
          homeDir: fakeHome
        }),
        { extraWritableRoots: [join(tmp, 'other-user')] }
      )
      assert.equal(
        deriveSandboxOverrideFromApproval({
          toolName: 'bash',
          riskTargetPath: tmp,
          riskReasons: ['external_user_write'],
          homeDir: fakeHome
        }),
        undefined
      )

      // Whitespace-only targets never resolve to cwd, and hard_deny reasons never bypass sandbox
      assert.equal(
        deriveSandboxOverrideFromApproval({
          toolName: 'bash',
          cwd: projectDir,
          riskTargetPath: '   ',
          outsideProject: '  '
        }),
        undefined
      )
      assert.equal(
        deriveSandboxOverrideFromApproval({
          toolName: 'bash',
          riskReasons: ['protected_read', 'protected_write'],
          bypassOnce: true
        }),
        undefined
      )
      assert.equal(
        deriveSandboxOverrideFromApproval({
          toolName: 'bash',
          riskReasons: ['shared_reference_mutation'],
          riskTargetPath: labShare
        }),
        undefined
      )

      // Explicit one-shot bypass
      assert.deepEqual(
        deriveSandboxOverrideFromApproval({
          toolName: 'powershell',
          bypassOnce: true
        }),
        { bypass: true }
      )
      assert.equal(
        deriveSandboxOverrideFromApproval({
          toolName: 'write',
          bypassOnce: true
        }),
        undefined
      )
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('describeApprovalSandboxScope classifies one-shot bypass vs scoped write accurately', () => {
    assert.equal(
      describeApprovalSandboxScope({
        toolName: 'bash',
        policyReason: 'unmanaged_host_pkg_install'
      }),
      'bypass'
    )
    assert.equal(
      describeApprovalSandboxScope({
        toolName: 'powershell',
        policyReason: 'privilege_escalation'
      }),
      'bypass'
    )
    assert.equal(
      describeApprovalSandboxScope({
        toolName: 'bash',
        policyReason: 'external_user_write'
      }),
      'scoped_write'
    )
    assert.equal(
      describeApprovalSandboxScope({
        toolName: 'bash',
        outsideProject: { path: '/data/out.tsv', readOnly: false }
      }),
      'scoped_write'
    )
    assert.equal(
      describeApprovalSandboxScope({
        toolName: 'bash',
        outsideProject: { path: '/data/in.tsv', readOnly: true }
      }),
      undefined
    )
    assert.equal(
      describeApprovalSandboxScope({
        toolName: 'write',
        policyReason: 'external_user_write'
      }),
      undefined
    )
  })

  test('createRpcToolApprovalExtension fires onToolApprovalGranted only on verified approval and isolates throws', async () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'phi-sb-rpc-approve-')))
    try {
      const granted: Array<{ toolCallId: string; toolName: string }> = []
      let shouldThrow = false
      let handler: ((event: unknown, ctx: unknown) => Promise<unknown>) | undefined
      const controller = new AbortController()
      const readiness = {
        nonce: 'nonce-0123456789abcdef',
        phiSessionId: 'sess-1',
        projectId: 'proj-1',
        cwd: tmp,
        generation: 1,
        ompSessionId: 'omp-1',
        runId: 'run-1',
        signal: controller.signal
      }
      const extension = createRpcToolApprovalExtension({
        readiness: () => readiness,
        classifyTool: (name) => (name === 'bash' ? 'exec' : undefined),
        onToolApprovalGranted: (ev) => {
          if (shouldThrow) throw new Error('override derivation failed')
          granted.push({ toolCallId: ev.toolCallId, toolName: ev.toolName })
        }
      })
      await extension({
        on: (eventName: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) => {
          if (eventName === 'tool_call') handler = fn
        }
      } as never)
      assert.ok(handler)

      const makeCtx = (approve: boolean): Record<string, unknown> => ({
        cwd: tmp,
        agent: { kind: 'main' },
        sessionManager: { getSessionId: () => 'omp-1' },
        ui: { confirm: async () => approve }
      })

      const deniedRes = await handler!(
        { toolCallId: 'tc-deny', toolName: 'bash', input: { command: 'pip install numpy' } },
        makeCtx(false)
      )
      assert.deepEqual(deniedRes, {
        block: true,
        reason: 'Phi main RPC approval is unavailable or denied'
      })
      assert.equal(granted.length, 0)

      const approvedRes = await handler!(
        { toolCallId: 'tc-ok', toolName: 'bash', input: { command: 'pip install numpy' } },
        makeCtx(true)
      )
      assert.equal(approvedRes, undefined)
      assert.deepEqual(granted, [{ toolCallId: 'tc-ok', toolName: 'bash' }])

      // Throwing callback must not turn a verified approval into a block
      shouldThrow = true
      const approvedDespiteThrow = await handler!(
        { toolCallId: 'tc-throw', toolName: 'bash', input: { command: 'pip install scipy' } },
        makeCtx(true)
      )
      assert.equal(approvedDespiteThrow, undefined)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('fails closed when missing-target ancestor is an existing regular file or contains NUL', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'phi-os-sandbox-file-ancestor-'))
    try {
      const existingFile = join(tmp, 'existing.txt')
      writeFileSync(existingFile, 'keep')
      const bogusNested = join(existingFile, 'sub', 'out.tsv')
      assert.equal(
        deriveSandboxOverrideFromApproval({
          toolName: 'bash',
          riskReasons: ['external_user_write'],
          riskTargetPath: bogusNested
        }),
        undefined
      )
      assert.equal(
        deriveSandboxOverrideFromApproval({
          toolName: 'bash',
          riskReasons: ['external_user_write'],
          riskTargetPath: `${tmp}/bad\0path.tsv`
        }),
        undefined
      )
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('never advertises a one-shot sandbox grant for hard-deny reasons in approval UI', () => {
    for (const reason of [
      'protected_write',
      'shared_reference_mutation',
      'managed_runtime_mutation',
      'refused_xdev_call'
    ]) {
      assert.equal(
        describeApprovalSandboxScope({
          toolName: 'bash',
          policyReason: reason,
          outsideProject: { path: '/tmp/out.tsv', readOnly: false }
        }),
        undefined
      )
    }
  })

  test('handles NUL in cwd/homeDir, whitespace outsideProject in UI scope, and store LRU overwrite', () => {
    assert.equal(
      deriveSandboxOverrideFromApproval({
        toolName: 'bash',
        cwd: '/tmp/bad\0cwd',
        riskReasons: ['external_user_write'],
        riskTargetPath: 'out.tsv'
      }),
      undefined
    )
    assert.equal(
      describeApprovalSandboxScope({
        toolName: 'bash',
        outsideProject: { path: '   ', readOnly: false }
      }),
      undefined
    )
    const store = createPendingSandboxOverrideStore()
    for (let i = 0; i < 128; i += 1) {
      store.record(`call-${i}`, { bypass: true })
    }
    // Updating an existing callId must not evict call-0
    store.record('call-127', { extraWritableRoots: ['/tmp/a'] })
    assert.deepEqual(store.consume('call-0'), { bypass: true })
    assert.deepEqual(store.consume('call-127'), { extraWritableRoots: ['/tmp/a'] })
  })

  test('resolves relative riskTargetPath against explicit inputCwd and strips NUL in policy roots', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'phi-os-sandbox-input-cwd-'))
    try {
      const projectDir = join(tmp, 'project')
      const extDir = join(tmp, 'external-data')
      mkdirSync(projectDir, { recursive: true })
      mkdirSync(extDir, { recursive: true })
      const override = deriveSandboxOverrideFromApproval({
        toolName: 'bash',
        cwd: projectDir,
        inputCwd: extDir,
        riskReasons: ['external_user_write'],
        riskTargetPath: 'sub/out.tsv'
      })
      assert.deepEqual(override, { extraWritableRoots: [realpathSync(extDir)] })

      const policy = buildOsSandboxPolicy({ cwd: projectDir })
      const extended = extendOsSandboxPolicyWritableRoots(policy, [`${extDir}/bad\0path`])
      assert.equal(extended, policy)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
