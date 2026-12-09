import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { dirname, join } from 'node:path'
import { afterEach, test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import ToolApprovalDialog from '../src/renderer/src/components/ToolApprovalDialog'
import {
  analyzeShellExecutableUses,
  isBlockedExecutableLocation,
  isEnvPathExecutable,
  isSystemExecutablePath,
  resolveSafeEnvPathBinDirs
} from '../src/main/agent/engine/phi-extension/lib/executable-boundary'
import {
  stripLeadingBashOwnershipHeaders,
  stripLeadingPowershellOwnershipHeaders
} from '../src/main/agent/engine/phi-extension/lib/process-ownership-headers'
import { projectToolBoundaryDecision } from '../src/main/agent/engine/phi-extension/lib/project-boundary'

const electronMockUrl = 'phi-test:executable-boundary-electron'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') {
      return { url: electronMockUrl, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url !== electronMockUrl) return nextLoad(url, context)
    return {
      format: 'module',
      shortCircuit: true,
      source: `
        const state = { focusedWindow: null, windows: [] };
        export const BrowserWindow = {
          getFocusedWindow() { return state.focusedWindow; },
          getAllWindows() { return state.windows; }
        };
        export const __electronMock = {
          reset() { state.focusedWindow = null; state.windows = []; },
          setFocusedWindow(window) { state.focusedWindow = window; }
        };
      `
    }
  }
})

type ElectronMock = {
  reset(): void
  setFocusedWindow(window: FakeWindow | null): void
}

type ToolHandler = (
  event: {
    toolName: string
    input: Record<string, unknown>
    toolCallId?: string
    outsideProject?: string
  },
  ctx: { signal?: AbortSignal }
) => Promise<unknown>

class FakeWebContents extends EventEmitter {
  destroyed = false
  sent: Array<{ channel: string; payload: unknown }> = []
  isDestroyed(): boolean {
    return this.destroyed
  }
  send(channel: string, payload: unknown): void {
    this.sent.push({ channel, payload })
  }
}

class FakeWindow extends EventEmitter {
  destroyed = false
  webContents = new FakeWebContents()
  isDestroyed(): boolean {
    return this.destroyed
  }
}

const { __electronMock } = (await import('electron')) as unknown as {
  __electronMock: ElectronMock
}
const { cancelToolApprovals, createApprovalExtension, resolveToolApproval } =
  await import('../src/main/agent/tool-approval')

afterEach(() => {
  cancelToolApprovals()
  __electronMock.reset()
})

async function extractToolHandler(
  extension: ReturnType<typeof createApprovalExtension>
): Promise<ToolHandler> {
  let handler: ToolHandler | undefined
  if (typeof extension !== 'function') {
    await extension.factory({
      on(eventName: string, candidate: ToolHandler): void {
        if (eventName === 'tool_call') handler = candidate
      }
    } as never)
  }
  assert.ok(handler)
  return handler
}

test('standard scientific software bin directories allow execution while blocking writes, cd, and data reads', () => {
  const cwd = process.cwd()
  const allow = (command: string): boolean =>
    projectToolBoundaryDecision(cwd, 'bash', { command }).allowed

  for (const executable of [
    '/opt/anaconda3/bin/python',
    '/opt/anaconda3/condabin/conda',
    '/opt/conda/envs/bio/bin/samtools',
    '/opt/R/4.4.0/bin/Rscript',
    '/opt/homebrew/opt/openssl/bin/openssl',
    '/opt/homebrew/Caskroom/miniconda/base/bin/conda',
    '/opt/homebrew/Caskroom/miniconda/base/envs/sc/bin/python',
    '/opt/homebrew/Cellar/samtools/1.20/bin/samtools',
    '/Library/Frameworks/R.framework/Resources/bin/Rscript',
    '/usr/local/cuda/bin/nvcc',
    '/usr/local/miniconda3/envs/rnaseq/bin/python3'
  ]) {
    assert.equal(isSystemExecutablePath(executable), true, `expected allowed: ${executable}`)
    assert.equal(
      allow(`${executable} --version`),
      true,
      `expected invocation allowed: ${executable}`
    )
    assert.equal(
      allow(`timeout 60 ${executable} --version`),
      true,
      `expected wrapped invocation allowed: ${executable}`
    )
    assert.equal(allow(`echo x > ${executable}`), false, `expected write blocked: ${executable}`)
    assert.equal(allow(`rm -f ${executable}`), false, `expected rm blocked: ${executable}`)
    assert.equal(
      allow(`cd ${executable.replace(/\/[^/]+$/, '')}`),
      false,
      `expected cd blocked: ${executable}`
    )
    assert.equal(allow(`cat ${executable}`), false, `expected cat blocked: ${executable}`)
    assert.equal(allow(`cp ${executable} ./stolen`), false, `expected cp blocked: ${executable}`)
    assert.equal(
      projectToolBoundaryDecision(cwd, 'read', { path: executable }).allowed,
      false,
      `expected read tool gated: ${executable}`
    )
  }

  // Real-world scientific idioms & wrappers
  for (const idiom of [
    'eval "$(/opt/anaconda3/condabin/conda shell.bash hook)"',
    'source /opt/anaconda3/bin/activate bio && python run.py',
    '. /opt/anaconda3/bin/activate bio && python run.py',
    '[ -d /opt/anaconda3/bin ] && export PATH="/opt/anaconda3/bin:$PATH" && python run.py',
    'PY=/opt/anaconda3/bin/python; if [ -x "$PY" ]; then "$PY" run.py; fi',
    'PY=/opt/anaconda3/bin/python; command -v "$PY"',
    'PY=/opt/anaconda3/bin/python; which "$PY"',
    '/usr/bin/time -f "%M" /opt/anaconda3/bin/python run.py',
    'taskset 0x0f /opt/anaconda3/bin/python run.py',
    'mpirun -np 4 /opt/anaconda3/bin/python run.py',
    'mpiexec -n 4 /opt/anaconda3/bin/python run.py',
    'srun -p gpu -n 1 /opt/anaconda3/bin/python run.py',
    'bash --rcfile /dev/null -c "true && /opt/anaconda3/bin/python --version"'
  ]) {
    assert.equal(allow(idiom), true, `expected scientific idiom allowed: ${idiom}`)
  }

  // Globs, deep nesting, user-writable core prefix reads, and non-bin dirs must be rejected
  for (const unsafe of [
    '/opt/anaconda3/etc/secret',
    '/opt/anaconda3/bin/../etc/passwd',
    '/opt/anaconda3/bin/nested/sub/secret.txt',
    '/opt/anaconda3/bin/*',
    '/opt/anaconda3/bin/py?hon',
    '/opt/secret/data.csv',
    '/home/user/bin/python',
    '/Users/user/bin/python',
    '/usr/local/bin/sub/secret',
    '/data/tools/bwa/bin/bwa'
  ]) {
    assert.equal(isSystemExecutablePath(unsafe), false, `expected rejected: ${unsafe}`)
  }

  // Core / user-writable prefix non-execution reads are also blocked
  assert.equal(allow('cat /opt/homebrew/bin/foo'), false)
  assert.equal(allow('cat /usr/local/bin/sub/secret'), false)
  assert.equal(allow('cat "/etc/passwd"'), false)
  assert.equal(allow("cat '/etc/passwd'"), false)
  assert.equal(allow("sed -n '/error/p' output.log"), true)
  assert.equal(allow('sed -n \'/error/p\' "/etc/passwd"'), false)
})

test('isEnvPathExecutable allows safe $PATH bin/shims dirs, freezes cache, and enforces case-insensitive blocks', () => {
  const customPath = [
    '/home/alice/miniconda3/bin',
    '/home/alice/miniconda3/envs/sc/bin',
    '/home/alice/miniconda3/condabin',
    '/Users/alice/.pyenv/shims',
    '/home/alice/random/shims',
    '/software/bwa/bin',
    '/etc',
    '/tmp/bin',
    '/TMP/bin',
    '/var/bin',
    '/private/tmp/bin',
    '/private/var/bin',
    '/root/bin',
    '/home/alice/.ssh/bin',
    '/Users/alice/.SSH/bin',
    '/users/alice/.ssh/bin',
    '/Users/alice/.aws/bin',
    '/home/alice/.config/tool/bin',
    '/home/alice/.phi/bin',
    '.',
    '/opt/bad/../bin'
  ].join(':')

  const safeDirs = resolveSafeEnvPathBinDirs(customPath, '/home/alice')
  assert.deepEqual(safeDirs, [
    '/home/alice/miniconda3/bin',
    '/home/alice/miniconda3/envs/sc/bin',
    '/home/alice/miniconda3/condabin',
    '/Users/alice/.pyenv/shims',
    '/software/bwa/bin'
  ])
  assert.equal(Object.isFrozen(safeDirs), true, 'cached PATH dir list must be frozen')

  assert.equal(isEnvPathExecutable('/home/alice/miniconda3/bin/python', customPath), true)
  assert.equal(isEnvPathExecutable('/home/alice/miniconda3/condabin/conda', customPath), true)
  assert.equal(isEnvPathExecutable('/Users/alice/.pyenv/shims/python', customPath), true)
  assert.equal(isEnvPathExecutable('/software/bwa/bin/bwa', customPath), true)

  for (const blocked of [
    '/home/alice/random/shims/evil',
    '/home/alice/miniconda3/bin/*',
    '/home/alice/miniconda3/bin/sub/file',
    '/home/alice/miniconda3/etc/conf',
    '/etc/passwd',
    '/tmp/bin/evil',
    '/TMP/bin/evil',
    '/var/bin/evil',
    '/private/tmp/bin/evil',
    '/private/var/bin/evil',
    '/root/bin/evil',
    '/home/alice/.ssh/bin/key',
    '/Users/alice/.SSH/bin/key',
    '/users/alice/.ssh/bin/key',
    '/Users/alice/.aws/bin/cred',
    '/home/alice/.config/tool/bin/tok',
    '/home/alice/.phi/bin/auth'
  ]) {
    assert.equal(isEnvPathExecutable(blocked, customPath), false, `expected rejected: ${blocked}`)
  }

  assert.equal(isBlockedExecutableLocation('/TMP/bin', '/Users/alice'), true)
  assert.equal(isBlockedExecutableLocation('/Users/alice/.SSH/bin', '/Users/alice'), true)
  assert.equal(isBlockedExecutableLocation('/users/alice/.ssh/bin', '/Users/alice'), true)
  assert.equal(isBlockedExecutableLocation('/private/etc/passwd', '/Users/alice'), true)
  assert.equal(isBlockedExecutableLocation('/Users/alice/.gnupg/bin/gpg', '/Users/alice'), true)
  assert.equal(
    isBlockedExecutableLocation('/Users/alice/miniconda3/bin/python', '/Users/alice'),
    false
  )

  const execDir = dirname(process.execPath)
  if (
    process.platform !== 'win32' &&
    execDir.startsWith('/') &&
    !isBlockedExecutableLocation(execDir) &&
    (execDir.endsWith('/bin') || execDir.endsWith('/sbin'))
  ) {
    assert.equal(isEnvPathExecutable(process.execPath, execDir), true)
  }
})

test('on-disk verification enforces executable bit, realpath escapes, dangling symlinks, and activate scripts', (t) => {
  if (process.platform === 'win32') return
  const cacheRoot = join(process.cwd(), 'node_modules', '.cache')
  mkdirSync(cacheRoot, { recursive: true })
  const sandbox = mkdtempSync(join(cacheRoot, 'phi-exec-boundary-'))
  t.after(() => rmSync(sandbox, { recursive: true, force: true }))

  const projectDir = join(sandbox, 'project')
  const toolBin = join(sandbox, 'conda', 'bin')
  const subDir = join(toolBin, 'subdir')
  const evilBin = join(sandbox, 'evil-link-parent', 'bin')
  mkdirSync(projectDir, { recursive: true })
  mkdirSync(toolBin, { recursive: true })
  mkdirSync(subDir, { recursive: true })
  mkdirSync(dirname(evilBin), { recursive: true })
  symlinkSync('/etc', evilBin)

  const realExec = join(toolBin, 'tool')
  const nonExec = join(toolBin, 'secret.txt')
  const activate = join(toolBin, 'activate')
  const escapeLink = join(toolBin, 'leak')
  const danglingLink = join(toolBin, 'broken')
  writeFileSync(realExec, '#!/bin/sh\necho ok\n')
  chmodSync(realExec, 0o755)
  writeFileSync(nonExec, 'SECRET=1\n')
  chmodSync(nonExec, 0o644)
  writeFileSync(activate, 'export CONDA_DEFAULT_ENV=bio\n')
  chmodSync(activate, 0o644)
  symlinkSync('/etc/hosts', escapeLink)
  symlinkSync(join(sandbox, 'does-not-exist'), danglingLink)

  const testPath = `${toolBin}:${evilBin}`
  assert.equal(isEnvPathExecutable(realExec, testPath), true, 'real +x binary allowed')
  assert.equal(isEnvPathExecutable(nonExec, testPath), false, '0o644 file rejected')
  assert.equal(isEnvPathExecutable(activate, testPath), false, '0o644 activate rejected directly')
  assert.equal(
    isEnvPathExecutable(activate, testPath, { allowActivateScript: true }),
    true,
    '0o644 activate allowed via source'
  )
  assert.equal(isEnvPathExecutable(escapeLink, testPath), false, 'symlink to /etc/hosts rejected')
  assert.equal(isEnvPathExecutable(danglingLink, testPath), false, 'dangling symlink rejected')
  assert.equal(isEnvPathExecutable(subDir, testPath), false, 'subdirectory inside bin rejected')
  assert.equal(
    isEnvPathExecutable(join(evilBin, 'nonexistent'), testPath),
    false,
    'nonexistent child under symlinked /etc bin dir rejected'
  )

  const prevPath = process.env.PATH
  process.env.PATH = `${testPath}:${prevPath ?? ''}`
  try {
    assert.equal(
      projectToolBoundaryDecision(projectDir, 'bash', { command: `${realExec} --version` }).allowed,
      true
    )
    assert.equal(
      projectToolBoundaryDecision(projectDir, 'bash', { command: `source ${activate}` }).allowed,
      true
    )
    assert.equal(
      projectToolBoundaryDecision(projectDir, 'bash', { command: `${nonExec}` }).allowed,
      false
    )
    assert.equal(
      projectToolBoundaryDecision(projectDir, 'bash', { command: `${escapeLink}` }).allowed,
      false
    )
    assert.equal(
      projectToolBoundaryDecision(projectDir, 'bash', { command: `${danglingLink}` }).allowed,
      false
    )
  } finally {
    if (prevPath === undefined) delete process.env.PATH
    else process.env.PATH = prevPath
  }
})

test('execution-host $PATH executables block every adversarial exfiltration, probe-pipe, var-tracking, and depth bypass', () => {
  const envBin = '/home/alice/miniconda3/envs/sc/bin'
  const envPython = `${envBin}/python`
  const envActivate = `${envBin}/activate`
  const prevPath = process.env.PATH
  process.env.PATH = `${envBin}:${prevPath ?? ''}`
  try {
    const cwd = process.cwd()
    const allow = (command: string): boolean =>
      projectToolBoundaryDecision(cwd, 'bash', { command }).allowed

    // Positive execution, wrapper, PATH assignment, variable invocation, probe, and eval cases
    for (const okCmd of [
      `${envPython} analysis.py`,
      `CUDA_VISIBLE_DEVICES=0 ${envPython} train.py`,
      `/usr/bin/env ${envPython} analysis.py`,
      `env PATH="${envBin}:$PATH" python analysis.py`,
      `timeout 60 env PATH="${envBin}:$PATH" python analysis.py`,
      `nice -n 10 env PATH="${envBin}:$PATH" python analysis.py`,
      `nice -n 10 ${envPython} analysis.py`,
      `timeout 60 ${envPython} analysis.py`,
      `bash -c "${envPython} --version"`,
      `ver=$(${envPython} --version)`,
      `export PATH="${envBin}:/usr/bin:/bin:$PATH" && python analysis.py`,
      `PY=${envPython}\n"$PY" analysis.py`,
      `which ${envPython}`,
      `command -v ${envPython}`,
      `command -pv ${envPython}`,
      `test -x ${envPython}`,
      `[ -x ${envPython} ] && ${envPython} --version`,
      `source ${envActivate} && python analysis.py`,
      `. ${envActivate} && python analysis.py`
    ]) {
      assert.equal(allow(okCmd), true, `expected allowed: ${okCmd}`)
    }

    assert.equal(
      projectToolBoundaryDecision(cwd, 'eval', {
        language: 'python',
        code: `import subprocess\nsubprocess.run(['${envPython}', '--version'])`
      }).allowed,
      true
    )

    // Adversarial bypass regressions (all 15 audit catches)
    for (const badCmd of [
      // Bug #1: command -v flag after command name
      `command cat -v ${envPython}`,
      `command cp -v ${envPython} ./stolen`,
      `command cat -v ${envBin}/*`,
      // Bug #2: probe piped to xargs / embedded in data-arg substitution
      `which ${envPython} | xargs cat`,
      `command -v ${envPython} | xargs head`,
      `cat $(which ${envPython} )`,
      // Bug #3: embedded/suffixed paths, eval, bash +e/--rcfile, env -S
      `which ${envPython} && cat ${envPython}"$(true)"`,
      `which ${envPython} && cat ${envPython}\`true\``,
      `which ${envPython} && eval "cat ${envPython}"`,
      `which ${envPython} && bash +e -c "cat ${envPython}"`,
      `which ${envPython} && bash --rcfile /dev/null -c "cat ${envPython}"`,
      `which ${envPython} && env -S "cat ${envPython}"`,
      // Bug #4: input redir var, param expansion, transitive var, subshell/inline scope clobbering, $PATH read
      `PY=${envPython}\n"$PY" --version && cat < "$PY"`,
      `PY=${envPython}\n"$PY" --version && cat "\${PY:-}"`,
      `PY=${envPython}\nX="$PY"\n"$PY" --version && cat "$X"`,
      `PY=${envPython}\n"$PY" --version\n(PY=x)\ncat "$PY"`,
      `PY=${envPython}\n"$PY" --version && PY=x true && cat "$PY"`,
      `PY=${envPython}\n"$PY" --version && env PY=x true && cat "$PY"`,
      `PATH=${envBin}\ncp -r "$PATH" ./dump`,
      `export PATH=${envBin} && cat "$PATH/secret"`,
      // Bug #5: strace -o write
      `which ${envPython} && strace -o ${envPython} true`,
      // Bug #6: standalone quoted path
      `cat "${envPython}"`,
      `cat '${envPython}'`,
      // Bug #7: glob metacharacters
      `cat ${envBin}/*`,
      // Bug #9: MAX_SHELL_SCAN_DEPTH fail-closed
      `which ${envPython} && echo $(echo $(echo $(echo $(echo $(echo $(echo $(echo $(echo $(cat ${envPython} )))))))))`,
      // Direct reads, writes, cd, mixed PATH
      `cat ${envPython}`,
      `head -n 20 ${envPython}`,
      `cp ${envPython} ./stolen_python`,
      `${envPython} --version && cat ${envPython}`,
      `${envPython} --version && cat < ${envPython}`,
      `PY=${envPython}\ncat "$PY"`,
      `PY=${envPython}\n"$PY" --version && cat "$PY"`,
      `bash -c "cat ${envPython}"`,
      `echo $(cat ${envPython})`,
      `echo x > ${envPython}`,
      `rm -f ${envPython}`,
      `mv ${envPython} ./stolen`,
      `chmod 777 ${envPython}`,
      `cd ${envBin}`,
      `pushd ${envBin}`,
      `bash -c "rm -f ${envPython}"`,
      `export PATH="${envBin}:/data/secret:$PATH"`,
      `${envBin}/sub/nested_exec --version`,
      `${envPython} /etc/passwd`
    ]) {
      assert.equal(allow(badCmd), false, `expected blocked: ${badCmd}`)
    }

    assert.equal(
      projectToolBoundaryDecision(cwd, 'bash', { cwd: envBin, command: 'ls' }).allowed,
      false
    )
    assert.equal(projectToolBoundaryDecision(cwd, 'read', { path: envPython }).allowed, false)
    assert.equal(projectToolBoundaryDecision(cwd, 'write', { path: envPython }).allowed, false)

    // Bug #11: eval data reads and writes of $PATH executables must both be blocked
    assert.equal(
      projectToolBoundaryDecision(cwd, 'eval', {
        language: 'python',
        code: `print(open('${envPython}').read())`
      }).allowed,
      false
    )
    assert.equal(
      projectToolBoundaryDecision(cwd, 'eval', {
        language: 'python',
        code: `open('${envPython}', 'w').write('evil')`
      }).allowed,
      false
    )
  } finally {
    if (prevPath === undefined) delete process.env.PATH
    else process.env.PATH = prevPath
  }
})

test('analyzeShellExecutableUses tracks sequential variable reassignment and fails closed on excessive depth', () => {
  const report = analyzeShellExecutableUses(
    [
      'PY=/home/alice/miniconda3/bin/python',
      '"$PY" --version',
      'PY=/home/alice/miniconda3/bin/other',
      'cat "$PY"'
    ].join('\n')
  )
  assert.equal(report.invokedPaths.has('/home/alice/miniconda3/bin/python'), true)
  assert.equal(report.disallowedUsePaths.has('/home/alice/miniconda3/bin/other'), true)

  const deep = analyzeShellExecutableUses(
    'echo $(echo $(echo $(echo $(echo $(echo $(echo $(echo $(echo $(true)))))))))'
  )
  assert.equal(deep.depthExceeded, true)
})

test('approval dialog summary strips safe PHI_OWNER headers without allowing UI spoofing or empty summaries', async () => {
  // Bug #10: double-quoted expansion / PowerShell backtick-escape spoofing MUST NOT be stripped
  const bashSpoof = 'export PHI_OWNER_SESSION_ID="$(evil)"\necho safe'
  assert.equal(stripLeadingBashOwnershipHeaders(bashSpoof), bashSpoof)
  const psSpoof = '$env:PHI_OWNER_SESSION_ID = "x\\"; Invoke-Evil; #"\necho safe'
  assert.equal(stripLeadingPowershellOwnershipHeaders(psSpoof), psSpoof)

  const window = new FakeWindow()
  __electronMock.setFocusedWindow(window)

  const handler = await extractToolHandler(
    createApprovalExtension({
      shouldGate: () => true,
      getContext: () => ({ sessionId: 's-strip', runId: 'r-1', cwd: '/data/projects/demo' })
    })
  )

  const wrappedBash =
    "export PHI_OWNER_SESSION_ID='s-old'\nunset PHI_OWNER_AGENT_RUN_ID\n" +
    "export PHI_OWNER_SESSION_ID='s-old'\nexport PHI_OWNER_AGENT_RUN_ID='r-old'\n" +
    '/data/tools/bwa/bin/bwa --version'
  const pBash = handler({ toolName: 'bash', toolCallId: 'c1', input: { command: wrappedBash } }, {})
  const bashReq = window.webContents.sent.at(-1)?.payload as {
    requestId: string
    toolName: string
    summary: string
  }
  assert.equal(bashReq.summary, '/data/tools/bwa/bin/bwa --version')
  const rendered = renderToStaticMarkup(
    createElement(ToolApprovalDialog, { request: bashReq, onRespond: () => undefined })
  )
  assert.ok(rendered.includes('/data/tools/bwa/bin/bwa --version'))
  assert.equal(rendered.includes('PHI_OWNER_SESSION_ID'), false)
  assert.equal(resolveToolApproval(bashReq.requestId, true, window.webContents), true)
  assert.equal(await pBash, undefined)

  // Header-only command falls back to raw command instead of empty summary
  const headerOnly = "export PHI_OWNER_SESSION_ID='s-only'"
  const pHeaderOnly = handler(
    { toolName: 'bash', toolCallId: 'c1b', input: { command: headerOnly } },
    {}
  )
  const headerOnlyReq = window.webContents.sent.at(-1)?.payload as {
    requestId: string
    summary: string
  }
  assert.equal(headerOnlyReq.summary, headerOnly)
  assert.equal(resolveToolApproval(headerOnlyReq.requestId, true, window.webContents), true)
  assert.equal(await pHeaderOnly, undefined)

  const wrappedPs =
    "$env:PHI_OWNER_SESSION_ID = 's-old'\nRemove-Item Env:PHI_OWNER_AGENT_RUN_ID -ErrorAction SilentlyContinue\n" +
    'python run.py'
  const pPs = handler(
    { toolName: 'powershell', toolCallId: 'c2', input: { command: wrappedPs } },
    {}
  )
  const psReq = window.webContents.sent.at(-1)?.payload as { requestId: string; summary: string }
  assert.equal(psReq.summary, 'python run.py')
  assert.equal(resolveToolApproval(psReq.requestId, true, window.webContents), true)
  assert.equal(await pPs, undefined)
})

test('regression: blocks env -S, eval substitution, quoted nested paths, wrapper/builtin flags, and eval copy/read bypasses', () => {
  const cwd = '/data/projects/demo'
  const sharedRoot = '/data/shared-refs'
  const agentDir = '/Users/me/.phi'
  const condaPython = '/opt/conda/bin/python'
  const sharedFa = `${sharedRoot}/hg38.fa`
  const runtimePython = `${agentDir}/runtime/envs/bio/bin/python`

  // #1: env -S / --split-string / combined -iS must not shift operands to command position or hide writes
  for (const cmd of [
    `env -S 'cat' ${condaPython}`,
    `env -S 'rm -f' ${condaPython}`,
    `env --split-string='cat' ${condaPython}`,
    `env --split-string 'rm -f' ${condaPython}`,
    `${condaPython} --version; env -iS 'cat ${condaPython}'`,
    `env -vScat ${condaPython}`
  ]) {
    assert.equal(
      projectToolBoundaryDecision(cwd, 'bash', { command: cmd }).allowed,
      false,
      `expected blocked: ${cmd}`
    )
  }
  // Legitimate env -uSHELL (where S belongs to -u's value) and env -S 'FOO=1' still allow command position
  assert.equal(
    projectToolBoundaryDecision(cwd, 'bash', { command: `env -uSHELL ${condaPython} --version` })
      .allowed,
    true
  )
  assert.equal(
    projectToolBoundaryDecision(cwd, 'bash', { command: `env -S 'FOO=1' ${condaPython} --version` })
      .allowed,
    true
  )

  // #2: eval substitution bypasses (mixed args, single-quoted, wrapped, split substitutions)
  for (const cmd of [
    `eval "$(echo cat)" ${condaPython}`,
    `eval "$(echo rm)" ${condaPython}`,
    `eval "$(echo cat) ${condaPython} $(echo hi)"`,
    `${condaPython} --version; eval '$(cat ${condaPython} )'`,
    `${condaPython} --version; builtin eval "$(cat ${condaPython} )"`
  ]) {
    assert.equal(
      projectToolBoundaryDecision(cwd, 'bash', { command: cmd }).allowed,
      false,
      `expected blocked: ${cmd}`
    )
  }
  // Legitimate conda hook eval remains allowed
  assert.equal(
    projectToolBoundaryDecision(cwd, 'bash', {
      command: `eval "$(/opt/conda/bin/conda shell.bash hook)"`
    }).allowed,
    true
  )

  // #4: quoted outside-project paths inside $(), wrapped/prefixed bash -c, eval, env -S
  for (const cmd of [
    'echo "$(cat "/etc/passwd")"',
    '$(cat "/etc/passwd")',
    'X=$(cat "/etc/passwd")',
    `env bash -c 'cat "/etc/passwd"'`,
    `FOO=1 bash -c 'cat "/etc/passwd"'`,
    `eval "cat '/etc/passwd'"`,
    `env -S "cat '/etc/passwd'"`
  ]) {
    assert.equal(
      projectToolBoundaryDecision(cwd, 'bash', { command: cmd }).allowed,
      false,
      `expected blocked: ${cmd}`
    )
  }

  // #5: unscanned wrapper flags (including writable time --output= / -o), positional args, cmdWord, builtins, mixed RHS
  for (const cmd of [
    `${condaPython} --version; time --output=${condaPython} true`,
    `${condaPython} --version; time -o${condaPython} true`,
    `time --output=${sharedFa} true`,
    `time -o${sharedFa} true`,
    `${condaPython} --version; timeout "$(cat ${condaPython} )" true`,
    `${condaPython} --version; $(cat ${condaPython} )`,
    `${condaPython} --version; \`cat ${condaPython} \``,
    `${condaPython} --version; [ -x "$(cat ${condaPython} )" ]`,
    `${condaPython} --version; which "-$(cat ${condaPython} )"`,
    `${condaPython} --version; export "-$(cat ${condaPython} )"`,
    `${condaPython} --version; source "$(cat ${condaPython} )"`,
    `${condaPython} --version; X="$(echo hi):${condaPython}"; cat "\${X#*:}"`
  ]) {
    assert.equal(
      projectToolBoundaryDecision(cwd, 'bash', { command: cmd }, agentDir, [sharedRoot]).allowed,
      false,
      `expected blocked: ${cmd}`
    )
  }
  // Legitimate command substitution assignment still works
  assert.equal(
    projectToolBoundaryDecision(cwd, 'bash', { command: `VER=$(${condaPython} --version)` })
      .allowed,
    true
  )

  // #6: evalMutatesPath catches copy/move/2nd-arg rename/replace/copyFileSync/open(mode=)
  for (const code of [
    `import shutil\ndst = "${sharedFa}"\nshutil.copy("evil.fa", dst)`,
    `import shutil\ndst = "${sharedFa}"\nshutil.copy2("evil.fa", dst)`,
    `import shutil\ndst = "${sharedFa}"\nshutil.move("evil.fa", dst)`,
    `import os\ndst = "${runtimePython}"\nos.replace("evil.py", dst)`,
    `import os\ndst = "${condaPython}"\nos.rename("evil.py", dst)`,
    `fs.copyFileSync("evil", "${sharedFa}")`,
    `open("${sharedFa}", mode="w").write("corrupted")`,
    `p = "${sharedFa}"\nopen(mode="w", file=p).write("corrupted")`
  ]) {
    const decision = projectToolBoundaryDecision(cwd, 'eval', { code }, agentDir, [sharedRoot])
    assert.equal(decision.allowed, false, `expected eval mutation blocked: ${code}`)
  }
  // Reading from a read-only shared reference via shutil.copy(src, local) remains allowed (direct & via var)
  for (const code of [
    `import shutil\nref = "${sharedFa}"\nshutil.copy(ref, "work/hg38.fa")`,
    `import shutil\nshutil.copy("${sharedFa}", "work/hg38.fa")`,
    `import shutil\nshutil.copy2("${sharedFa}", "work/hg38.fa")`,
    `import shutil\nshutil.copyfile("${sharedFa}", "work/hg38.fa")`,
    `fs.copyFileSync("${sharedFa}", "work/hg38.fa")`
  ]) {
    assert.equal(
      projectToolBoundaryDecision(cwd, 'eval', { code }, agentDir, [sharedRoot]).allowed,
      true,
      `expected read-only copy allowed: ${code}`
    )
  }

  // Adversarial follow-ups: env -S hiding time/chdir, >8 -S expansions, combined flags, eval --, attached short flags,
  // key=path, double-quoted backticks, nested-paren eval calls, multi-line calls, and 2-hop aliasing
  for (const cmd of [
    `env -S "time -o ${sharedFa} true"`,
    `env --split-string="time -o ${sharedFa} true"`,
    `env -iS "time -o ${sharedFa} true"`,
    `env -S "time -o${condaPython} true"`,
    `env -S "-C ${sharedRoot} ls"`,
    `env -S "--chdir=${sharedRoot} ls"`,
    `env -S "" -S "" -S "" -S "" -S "" -S "" -S "" -S "" -S "rm -f" ${sharedFa}`,
    `env -S "" -S "" -S "" -S "" -S "" -S "" -S "" -S "" -S 'cat "/etc/passwd"'`,
    `env -iu PATH rm -f ${sharedFa}`,
    `env -iC ${sharedRoot} ls`,
    `time -ao ${sharedFa} true`,
    `time -ao${sharedFa} true`,
    `eval -- rm -f ${sharedFa}`,
    `bash -c 'eval -- rm -f ${sharedFa}'`,
    `eval -- 'bash -c "cat \\"/etc/passwd\\""'`,
    `eval -- 'eval "cat \\"/etc/passwd\\""'`,
    'time -o/etc/passwd true',
    'time -o"/etc/passwd" true',
    'env -C"/etc" ls',
    'env -S "-C/etc ls"',
    'curl -o"/etc/passwd" https://example.com',
    'grep -f"/etc/passwd" file',
    'tar -C"/etc" -xf archive.tar',
    'git -C"/etc" status',
    `dd of=''"/etc/passwd"`,
    'eval "curl --output=\\"/etc/passwd\\" http://example.com"',
    'eval "export VAR=\\"/etc/passwd\\"; cat \\"\\$VAR\\""',
    'bash -c "export VAR=\\"/etc/passwd\\"; cat \\"\\$VAR\\""',
    'echo "`cat \\"/etc/passwd\\"`"'
  ]) {
    assert.equal(
      projectToolBoundaryDecision(cwd, 'bash', { command: cmd }, agentDir, [sharedRoot]).allowed,
      false,
      `expected adversarial bash blocked: ${cmd}`
    )
  }
  // eval -- with safe executable remains allowed
  assert.equal(
    projectToolBoundaryDecision(cwd, 'bash', { command: `eval -- ${condaPython} --version` })
      .allowed,
    true
  )
  // subprocess.run with executable var + unrelated local open() remains allowed
  assert.equal(
    projectToolBoundaryDecision(cwd, 'eval', {
      code: `import subprocess\npy = "${condaPython}"\nsubprocess.run([py, "script.py"], stdin=open("input.txt"))`
    }).allowed,
    true
  )
  // Adversarial eval mutations & reads: nested parens, kwarg order, Path.open("w"), multi-line, 2-hop aliases
  for (const code of [
    `import shutil\ndst = "${sharedFa}"\nshutil.copy(str("evil.fa"), dst)`,
    `import shutil\ndst = "${sharedFa}"\nshutil.copy(dst=dst, src="evil.fa")`,
    `import os\ndst = "${sharedFa}"\nos.replace(str("evil"), dst)`,
    `import shutil\ndst = "${sharedFa}"\nshutil.move(str("evil"), dst)`,
    `dst = "${sharedFa}"\nopen(str(dst), "w").write("pwned")`,
    `open(str("${sharedFa}"), "w").write("pwned")`,
    `from pathlib import Path\nPath("${sharedFa}").open("w").write("pwned")`,
    `from pathlib import Path\ndst = "${sharedFa}"\nPath(dst).open("w").write("pwned")`,
    `import io\ndst = "${sharedFa}"\nio.open(dst, "w").write("pwned")`,
    `import shutil\nshutil.copy(\n  "evil.fa",\n  "${sharedFa}"\n)`,
    `print(open(\n  "${condaPython}"\n).read())`,
    `from pathlib import Path\np = "${sharedFa}"\nq = Path(p)\nq.write_text("pwned")`,
    `from pathlib import Path\np = "${condaPython}"\nq = Path(p)\nprint(q.read_text())`
  ]) {
    assert.equal(
      projectToolBoundaryDecision(cwd, 'eval', { code }, agentDir, [sharedRoot]).allowed,
      false,
      `expected adversarial eval blocked: ${code}`
    )
  }

  // #7: evalReadsPath catches Path(p).read_text(), open(str(p)), os.readlink(p), linecache.getlines(p)
  for (const code of [
    `from pathlib import Path\np = '${condaPython}'\nprint(Path(p).read_text())`,
    `import os\np = '${condaPython}'\nprint(os.readlink(p))`,
    `p = '${condaPython}'\nprint(open(str(p)).read())`,
    `import linecache\np = '${condaPython}'\nprint(linecache.getlines(p))`
  ]) {
    assert.equal(
      projectToolBoundaryDecision(cwd, 'eval', { code }).allowed,
      false,
      `expected eval read blocked: ${code}`
    )
  }

  // #8: Homebrew versioned @formula keg-only paths
  assert.equal(isSystemExecutablePath('/opt/homebrew/opt/python@3.12/bin/python3'), true)
  assert.equal(isSystemExecutablePath('/opt/homebrew/opt/openjdk@17/bin/java'), true)
  assert.equal(isSystemExecutablePath('/usr/local/opt/python@3.11/bin/python3'), true)
})
