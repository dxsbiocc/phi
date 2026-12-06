import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import {
  inspectPrematureStop,
  inspectToolPreflight,
  resolveMainPromptActiveTools,
  type ToolPreflightKind
} from '../src/main/agent/engine/phi-extension'
import type { PrematureStopInput } from '../src/main/agent/engine/phi-extension/lib/execution-harness'
import {
  buildPhiMainSystemPrompt,
  buildPhiRemoteProjectSystemPrompt
} from '../src/main/agent/engine/phi-extension/lib/phi-main-system-prompt'
import {
  MAX_PENDING_CALL_ARGS,
  ToolLoopGuard
} from '../src/main/agent/engine/phi-extension/lib/tool-loop-guard'

interface PreflightCase {
  label: string
  tool: string
  input: unknown
  expected: ToolPreflightKind | undefined
  reasonPattern?: RegExp
}

const PREFLIGHT_BLOCK_CASES: readonly PreflightCase[] = [
  // 1. ssh_display_uri
  {
    label: 'read ssh:// URI',
    tool: 'read',
    input: { path: 'ssh://hpc/data/counts.tsv' },
    expected: 'ssh_display_uri',
    reasonPattern: /display-only/i
  },
  {
    label: 'grep ssh:// cwd',
    tool: 'grep',
    input: { pattern: 'TP53', cwd: 'ssh://hpc/project' },
    expected: 'ssh_display_uri'
  },
  // 2. xdev_edit_disallowed
  {
    label: 'edit xd:// device',
    tool: 'edit',
    input: { path: 'xd://mcp__pubmed_search', old_string: 'a', new_string: 'b' },
    expected: 'xdev_edit_disallowed',
    reasonPattern: /cannot invoke `xd:\/\//i
  },
  {
    label: 'multi_edit bracketed xd:// device',
    tool: 'multi_edit',
    input: { edits: [{ file_path: '[xd://wrapper_run#A1B2]', oldText: 'a', newText: 'b' }] },
    expected: 'xdev_edit_disallowed'
  },
  // 3. xdev_invalid_json
  {
    label: 'write xd:// with fenced JSON',
    tool: 'write',
    input: { path: 'xd://mcp__ncbi_search', content: '```json\n{"term":"TP53"}\n```' },
    expected: 'xdev_invalid_json',
    reasonPattern: /JSON/i
  },
  {
    label: 'write xd:// with JSON array',
    tool: 'write',
    input: { path: 'xd://mcp__ncbi_search', content: '["TP53"]' },
    expected: 'xdev_invalid_json'
  },
  // 4. empty_execution_payload
  {
    label: 'bash whitespace command',
    tool: 'bash',
    input: { command: '  \n\t ' },
    expected: 'empty_execution_payload'
  },
  {
    label: 'powershell missing command',
    tool: 'powershell',
    input: {},
    expected: 'empty_execution_payload'
  },
  {
    label: 'eval empty code',
    tool: 'eval',
    input: { language: 'py', code: '   ' },
    expected: 'empty_execution_payload'
  },
  // 5. noop_edit
  {
    label: 'edit identical old_string/new_string',
    tool: 'edit',
    input: { path: 'qc.py', old_string: 'x = 1', new_string: 'x = 1' },
    expected: 'noop_edit',
    reasonPattern: /no-op/i
  },
  {
    label: 'multi_edit containing identical entry',
    tool: 'multi_edit',
    input: {
      path: 'qc.py',
      edits: [
        { oldText: 'a', newText: 'b' },
        { oldText: 'same', newText: 'same' }
      ]
    },
    expected: 'noop_edit'
  },
  // 6. invalid_file_path
  {
    label: 'read empty path',
    tool: 'read',
    input: { path: '' },
    expected: 'invalid_file_path',
    reasonPattern: /empty or whitespace/i
  },
  {
    label: 'write whitespace file_path',
    tool: 'write',
    input: { file_path: '   \t ', content: 'data' },
    expected: 'invalid_file_path'
  },
  {
    label: 'edit NUL byte in filePath',
    tool: 'edit',
    input: { filePath: 'src/qc\0.py', old_string: 'a', new_string: 'b' },
    expected: 'invalid_file_path',
    reasonPattern: /NUL byte/i
  },
  {
    label: 'multi_edit NUL byte in batch entry',
    tool: 'multi_edit',
    input: { edits: [{ path: 'out/a\0b.tsv', old_string: '1', new_string: '2' }] },
    expected: 'invalid_file_path'
  },
  // 7. empty_edits_batch
  {
    label: 'edit with empty edits array',
    tool: 'edit',
    input: { path: 'qc.py', edits: [] },
    expected: 'empty_edits_batch',
    reasonPattern: /`edits` array is empty/i
  },
  {
    label: 'multi_edit with empty edits array',
    tool: 'multi_edit',
    input: { edits: [] },
    expected: 'empty_edits_batch'
  },
  // 8. interactive_shell_command
  {
    label: 'bash vim editor',
    tool: 'bash',
    input: { command: 'vim analysis.py' },
    expected: 'interactive_shell_command',
    reasonPattern: /read.*edit.*write/i
  },
  {
    label: 'bash prefixed env + sudo + nano',
    tool: 'bash',
    input: { command: 'TERM=xterm sudo -u alice env FOO=1 nano notes.md' },
    expected: 'interactive_shell_command'
  },
  {
    label: 'bash chained nvim after cd',
    tool: 'bash',
    input: { command: 'cd scripts && /opt/homebrew/bin/nvim plot.R' },
    expected: 'interactive_shell_command'
  },
  {
    label: 'bash interactive emacs without --batch',
    tool: 'bash',
    input: { command: 'emacs config.el' },
    expected: 'interactive_shell_command',
    reasonPattern: /--batch/i
  },
  {
    label: 'bash interactive monitors (htop, btop, watch, cfdisk, fdisk)',
    tool: 'bash',
    input: { command: 'htop' },
    expected: 'interactive_shell_command'
  },
  {
    label: 'bash interactive watch',
    tool: 'bash',
    input: { command: 'watch -n 2 squeue' },
    expected: 'interactive_shell_command'
  },
  {
    label: 'bash interactive fdisk without -l',
    tool: 'bash',
    input: { command: 'sudo fdisk /dev/sda' },
    expected: 'interactive_shell_command',
    reasonPattern: /-l/i
  },
  {
    label: 'bash interactive top without -b/-l',
    tool: 'bash',
    input: { command: 'top -o cpu' },
    expected: 'interactive_shell_command',
    reasonPattern: /top -l 1.*top -b -n 1/i
  },
  {
    label: 'bash standalone less pager',
    tool: 'bash',
    input: { command: 'less results.tsv' },
    expected: 'interactive_shell_command'
  },
  {
    label: 'bash standalone more pager',
    tool: 'bash',
    input: { command: 'more README.md' },
    expected: 'interactive_shell_command'
  },
  {
    label: 'bash bare man page without pager override or pipe',
    tool: 'bash',
    input: { command: 'man samtools 2>/dev/null' },
    expected: 'interactive_shell_command',
    reasonPattern: /PAGER=cat/i
  },
  {
    label: 'bash bare python3 REPL',
    tool: 'bash',
    input: { command: 'python3' },
    expected: 'interactive_shell_command',
    reasonPattern: /REPL/i
  },
  {
    label: 'bash chained bare R REPL',
    tool: 'bash',
    input: { command: 'cd results && R' },
    expected: 'interactive_shell_command'
  },
  {
    label: 'bash bare sqlite3 / psql / node REPLs',
    tool: 'bash',
    input: { command: 'sqlite3' },
    expected: 'interactive_shell_command'
  },
  {
    label: 'powershell interactive vim.exe',
    tool: 'powershell',
    input: { command: 'C:\\tools\\vim.exe notes.txt' },
    expected: 'interactive_shell_command'
  },
  {
    label: 'powershell bare python.exe REPL',
    tool: 'powershell',
    input: { command: 'python.exe' },
    expected: 'interactive_shell_command'
  }
]

const PREFLIGHT_ALLOW_CASES: readonly Omit<PreflightCase, 'expected' | 'reasonPattern'>[] = [
  // Quoted / search / lookup mentions of interactive tools
  { label: 'echo quoted vim', tool: 'bash', input: { command: 'echo "please don\'t run vim"' } },
  {
    label: 'git commit message mentioning vim',
    tool: 'bash',
    input: { command: 'git commit -m "fix vim config"' }
  },
  { label: 'rg searching for nano', tool: 'bash', input: { command: 'rg "nano" src/' } },
  { label: 'which vim', tool: 'bash', input: { command: 'which vim' } },
  { label: 'command -v vim', tool: 'bash', input: { command: 'command -v vim' } },
  { label: 'env -u vim ls', tool: 'bash', input: { command: 'env -u vim ls -la' } },
  { label: 'sudo -u nano ls', tool: 'bash', input: { command: 'sudo -u nano ls /tmp' } },
  // Non-interactive Python / R / Node / DB invocations
  { label: 'python3 -c', tool: 'bash', input: { command: 'python3 -c "print(1 + 1)"' } },
  { label: 'python3 script.py', tool: 'bash', input: { command: 'python3 analysis/qc.py' } },
  { label: 'python3 -m pytest', tool: 'bash', input: { command: 'python3 -m pytest tests/' } },
  { label: 'python3 --version', tool: 'bash', input: { command: 'python3 --version' } },
  { label: 'python3 -V', tool: 'bash', input: { command: 'python3 -V' } },
  {
    label: 'python3 heredoc',
    tool: 'bash',
    input: { command: "python3 <<'EOF'\nimport sys\nprint(sys.version)\nEOF" }
  },
  {
    label: 'piped stdin to python3',
    tool: 'bash',
    input: { command: 'echo "print(1)" | python3' }
  },
  { label: 'stdin redirect to python3', tool: 'bash', input: { command: 'python3 < script.py' } },
  {
    label: 'here-string to python3',
    tool: 'bash',
    input: { command: 'python3 <<< "print(42)"' }
  },
  {
    label: 'exec stdin redirect before python3',
    tool: 'bash',
    input: { command: 'exec < script.py; python3' }
  },
  {
    label: 'R --vanilla -e',
    tool: 'bash',
    input: { command: 'R --vanilla -e "sessionInfo()"' }
  },
  { label: 'Rscript file', tool: 'bash', input: { command: 'Rscript scripts/deseq2.R' } },
  { label: 'node -e', tool: 'bash', input: { command: 'node -e "console.log(1)"' } },
  {
    label: 'sqlite3 query',
    tool: 'bash',
    input: { command: 'sqlite3 study.db "SELECT COUNT(*) FROM samples;"' }
  },
  { label: 'psql -c', tool: 'bash', input: { command: 'psql -c "SELECT 1;"' } },
  { label: 'mysql -e', tool: 'bash', input: { command: 'mysql -e "SHOW TABLES;"' } },
  // Non-interactive flags on top / emacs / fdisk / editors / monitors
  { label: 'top -l 1 (macOS)', tool: 'bash', input: { command: 'top -l 1 -n 10' } },
  { label: 'top -b -n 1 (Linux)', tool: 'bash', input: { command: 'top -b -n 1' } },
  { label: 'top -bn1 combined', tool: 'bash', input: { command: 'top -bn1' } },
  {
    label: 'emacs --batch',
    tool: 'bash',
    input: { command: 'emacs --batch --eval "(message \\"ok\\")"' }
  },
  { label: 'fdisk -l', tool: 'bash', input: { command: 'fdisk -l' } },
  {
    label: 'piped fdisk script',
    tool: 'bash',
    input: { command: "printf 'p\\nq\\n' | fdisk disk.img" }
  },
  { label: 'nvim --headless', tool: 'bash', input: { command: 'nvim --headless -c "q"' } },
  { label: 'vim --version', tool: 'bash', input: { command: 'vim --version' } },
  { label: 'nano --version', tool: 'bash', input: { command: 'nano --version' } },
  { label: 'htop --version', tool: 'bash', input: { command: 'htop --version' } },
  // Non-interactive man and piped/redirected pagers
  { label: 'PAGER=cat man ls', tool: 'bash', input: { command: 'PAGER=cat man ls' } },
  {
    label: 'MANPAGER="col -b" man awk',
    tool: 'bash',
    input: { command: 'MANPAGER="col -b" man awk' }
  },
  {
    label: 'export PAGER=cat && man sed',
    tool: 'bash',
    input: { command: 'export PAGER=cat && man sed' }
  },
  { label: 'man -P cat grep', tool: 'bash', input: { command: 'man -P cat grep' } },
  { label: 'man ls | col -b', tool: 'bash', input: { command: 'man ls | col -b | head -n 40' } },
  { label: 'man ls > ls.man.txt', tool: 'bash', input: { command: 'man ls > ls.man.txt' } },
  { label: 'man -k regex', tool: 'bash', input: { command: 'man -k regex' } },
  { label: 'git log | less', tool: 'bash', input: { command: 'git log -n 5 | less' } },
  { label: 'less file | head', tool: 'bash', input: { command: 'less notes.txt | head -n 10' } },
  // Heredoc body containing interactive words & process substitution
  {
    label: 'heredoc text containing vim/python3/htop/top',
    tool: 'bash',
    input: { command: "cat <<'EOF' > guide.md\nvim notes.txt\npython3\nhtop\ntop\nEOF" }
  },
  {
    label: 'process substitution diff',
    tool: 'bash',
    input: { command: 'diff <(sort a.tsv) <(sort b.tsv)' }
  },
  // PowerShell legitimate commands with backslashes & history alias
  {
    label: 'powershell quoted path ending in backslash',
    tool: 'powershell',
    input: { command: 'Write-Host "vim C:\\temp\\"' }
  },
  {
    label: 'powershell python.exe with script arg',
    tool: 'powershell',
    input: { command: 'python.exe C:\\analysis\\qc.py' }
  },
  // Public REST URLs on read, omitted/empty path on glob/grep, eval reset, plain-text xd://
  {
    label: 'read https REST URL',
    tool: 'read',
    input: { path: 'https://rest.ensembl.org/lookup/symbol/homo_sapiens/TP53' }
  },
  {
    label: 'read http REST URL',
    tool: 'read',
    input: { path: 'http://api.example.org/dataset.tsv' }
  },
  { label: 'glob omitted path', tool: 'glob', input: { pattern: '**/*.tsv' } },
  { label: 'grep empty path defaults to cwd', tool: 'grep', input: { pattern: 'TP53', path: '' } },
  {
    label: 'eval reset without code',
    tool: 'eval',
    input: { language: 'py', code: '', reset: true }
  },
  {
    label: 'write plain-text xd://propose',
    tool: 'write',
    input: { path: 'xd://propose', content: 'cohort-qc-plan' }
  }
]

function prematureStopInput(overrides: Partial<PrematureStopInput> = {}): PrematureStopInput {
  return {
    text: 'Analysis completed with 42 differentially expressed genes (FDR < 0.05).',
    stopReason: 'stop',
    hasToolCalls: false,
    hasNonTextOutput: false,
    toolCallsInRun: 2,
    awaitingUserOrBackground: false,
    backgroundJobStarted: false,
    consecutiveContinuations: 0,
    totalContinuations: 0,
    signalAborted: false,
    ...overrides
  }
}

test('eval suite: inspectToolPreflight blocks all 8 deterministic failure classes accurately', () => {
  const observedKinds = new Set<ToolPreflightKind>()
  for (const tc of PREFLIGHT_BLOCK_CASES) {
    const decision = inspectToolPreflight(tc.tool, tc.input)
    assert.equal(decision?.kind, tc.expected, `expected block [${tc.expected}] for: ${tc.label}`)
    if (decision) observedKinds.add(decision.kind)
    if (tc.reasonPattern) {
      assert.match(decision?.reason ?? '', tc.reasonPattern, `actionable reason for: ${tc.label}`)
    }
  }
  assert.equal(observedKinds.size, 8, 'evaluation table must cover all 8 ToolPreflightKind values')
})

test('eval suite: inspectToolPreflight achieves 0% false positives across legitimate commands and URLs', () => {
  for (const tc of PREFLIGHT_ALLOW_CASES) {
    const decision = inspectToolPreflight(tc.tool, tc.input)
    assert.equal(
      decision,
      undefined,
      `false positive on "${tc.label}": blocked as ${decision?.kind} (${decision?.reason})`
    )
  }
})

test('eval suite: ToolLoopGuard enforces repeat blocking, same-error detection, state resets, and polling exemptions', () => {
  const guard = new ToolLoopGuard()
  const activeTools = new Set(['bash', 'read', 'edit', 'write', 'env_diagnose', 'wait'])
  const failingBash = { command: 'python3 qc.py --cohort A' }

  // 1. Identical repeat: 1st silent, 2nd warns, 3rd hard-blocked
  assert.equal(
    guard.checkBeforeToolCall({
      toolCallId: 'c1',
      toolName: 'bash',
      args: failingBash,
      activeTools
    }),
    undefined
  )
  assert.equal(
    guard.recordToolResult({
      toolCallId: 'c1',
      toolName: 'bash',
      args: failingBash,
      resultText: 'ValueError: missing sample column',
      isError: true,
      activeTools
    }),
    undefined
  )
  assert.equal(
    guard.checkBeforeToolCall({
      toolCallId: 'c2',
      toolName: 'bash',
      args: failingBash,
      activeTools
    }),
    undefined
  )
  const warn = guard.recordToolResult({
    toolCallId: 'c2',
    toolName: 'bash',
    args: failingBash,
    resultText: 'ValueError: missing sample column',
    isError: true,
    activeTools
  })
  assert.match(warn ?? '', /Loop guard warning[\s\S]*2 times/i)

  // Read-only bash does NOT reset loop block
  guard.recordToolResult({
    toolCallId: 'ro1',
    toolName: 'bash',
    args: { command: 'ls -la 2>/dev/null' },
    resultText: 'qc.py',
    isError: false,
    activeTools
  })
  const blocked = guard.checkBeforeToolCall({
    toolCallId: 'c3',
    toolName: 'bash',
    args: failingBash,
    activeTools
  })
  assert.match(blocked ?? '', /Phi loop guard blocked/i)

  // State-modifying edit clears prior failures
  guard.recordToolResult({
    toolCallId: 'fix1',
    toolName: 'edit',
    args: { path: 'qc.py', old_string: 'sample', new_string: 'sample_id' },
    resultText: 'Updated qc.py',
    isError: false,
    activeTools
  })
  assert.equal(
    guard.checkBeforeToolCall({
      toolCallId: 'c4',
      toolName: 'bash',
      args: failingBash,
      activeTools
    }),
    undefined
  )

  // 2. Same normalized error across varying args warns on 3rd consecutive failure
  const noisyErrors = [
    '\x1b[31m2026-12-01T10:00:01Z pid=111 File "qc.py", line 12\nKeyError: "donor_id"\x1b[0m',
    '2026-12-01T10:00:09Z pid=222 File "qc.py", line 18\nKeyError: "donor_id"',
    '2026-12-01T10:00:15Z pid=333 File "qc.py", line 25\nKeyError: "donor_id"'
  ]
  const streakResults = noisyErrors.map((resultText, idx) =>
    guard.recordToolResult({
      toolCallId: `s-${idx}`,
      toolName: 'bash',
      args: { command: `python3 qc.py --step ${idx}` },
      resultText,
      isError: true,
      activeTools
    })
  )
  assert.equal(streakResults[0], undefined)
  assert.equal(streakResults[1], undefined)
  assert.match(streakResults[2] ?? '', /3 consecutive times with the same error signature/i)

  // 3. Polling tools are never hard-blocked on identical repeat
  for (let i = 0; i < 4; i += 1) {
    assert.equal(
      guard.checkBeforeToolCall({
        toolCallId: `poll-${i}`,
        toolName: 'agent_status',
        args: { runId: 'run-1' },
        activeTools
      }),
      undefined
    )
    guard.recordToolResult({
      toolCallId: `poll-${i}`,
      toolName: 'agent_status',
      args: { runId: 'run-1' },
      resultText: 'transient timeout',
      isError: true,
      activeTools
    })
  }
})

test('eval suite: ToolLoopGuard isolates markCallBlocked and bounds pendingCallArgs with LRU eviction and reset', () => {
  const guard = new ToolLoopGuard()
  const activeTools = new Set(['bash', 'edit', 'env_diagnose'])

  // Preflight markCallBlocked entries must not count toward failure limits
  for (let i = 0; i < 4; i += 1) {
    guard.markCallBlocked(`pre-${i}`)
    const notice = guard.recordToolResult({
      toolCallId: `pre-${i}`,
      toolName: 'edit',
      args: { path: 'a.py', old_string: 'x', new_string: 'x' },
      resultText: 'Preflight blocked edit',
      isError: true,
      activeTools
    })
    assert.equal(notice, undefined)
  }
  assert.equal(
    guard.checkBeforeToolCall({
      toolCallId: 'real-edit',
      toolName: 'edit',
      args: { path: 'a.py', old_string: 'x', new_string: 'x' },
      activeTools
    }),
    undefined
  )

  // Register oldest call + MAX_PENDING_CALL_ARGS more uncompleted calls so call-0 is evicted
  assert.equal(MAX_PENDING_CALL_ARGS, 128)
  guard.checkBeforeToolCall({
    toolCallId: 'evict-0',
    toolName: 'bash',
    args: { command: 'orig-cmd-0' },
    activeTools
  })
  for (let i = 1; i <= MAX_PENDING_CALL_ARGS; i += 1) {
    guard.checkBeforeToolCall({
      toolCallId: `keep-${i}`,
      toolName: 'bash',
      args: { command: `orig-cmd-${i}` },
      activeTools
    })
  }

  // evict-0 fell out of pendingCallArgs, so result uses rewritten args (does not match orig-cmd-0)
  for (let attempt = 0; attempt < 2; attempt += 1) {
    guard.recordToolResult({
      toolCallId: attempt === 0 ? 'evict-0' : 'evict-0-b',
      toolName: 'bash',
      args: { command: 'rewritten-cmd-0' },
      resultText: 'failed',
      isError: true,
      activeTools
    })
  }
  // check-evicted registers a 129th pending call, also evicting keep-1 while keep-2 remains retained
  assert.equal(
    guard.checkBeforeToolCall({
      toolCallId: 'check-evicted',
      toolName: 'bash',
      args: { command: 'orig-cmd-0' },
      activeTools
    }),
    undefined,
    'evicted pendingCallArgs entry must not correlate back to orig-cmd-0'
  )

  // keep-2 is still retained in pendingCallArgs and correlates rewritten result back to orig-cmd-2
  guard.recordToolResult({
    toolCallId: 'keep-2',
    toolName: 'bash',
    args: { command: 'PATH=/env/bin orig-cmd-2' },
    resultText: 'distinct-error-a',
    isError: true,
    activeTools
  })
  guard.checkBeforeToolCall({
    toolCallId: 'keep-2-retry',
    toolName: 'bash',
    args: { command: 'orig-cmd-2' },
    activeTools
  })
  const correlatedWarn = guard.recordToolResult({
    toolCallId: 'keep-2-retry',
    toolName: 'bash',
    args: { command: 'PATH=/env/bin orig-cmd-2' },
    resultText: 'distinct-error-b',
    isError: true,
    activeTools
  })
  assert.match(correlatedWarn ?? '', /2 times with identical arguments/i)

  // reset() clears pendingCallArgs as well as failure history
  guard.checkBeforeToolCall({
    toolCallId: 'before-reset',
    toolName: 'bash',
    args: { command: 'orig-reset-cmd' },
    activeTools
  })
  guard.reset()
  guard.recordToolResult({
    toolCallId: 'before-reset',
    toolName: 'bash',
    args: { command: 'rewritten-reset-cmd' },
    resultText: 'failed',
    isError: true,
    activeTools
  })
  guard.recordToolResult({
    toolCallId: 'after-reset-2',
    toolName: 'bash',
    args: { command: 'orig-reset-cmd' },
    resultText: 'failed',
    isError: true,
    activeTools
  })
  assert.equal(
    guard.checkBeforeToolCall({
      toolCallId: 'after-reset-3',
      toolName: 'bash',
      args: { command: 'orig-reset-cmd' },
      activeTools
    }),
    undefined,
    'reset() must clear pendingCallArgs so pre-reset calls no longer correlate'
  )
})

test('eval suite: inspectPrematureStop detects truncation, empty turns, unbacked claims, and unfinished narration', () => {
  const continueCases: ReadonlyArray<{
    label: string
    input: PrematureStopInput
    kind: 'truncated_turn' | 'unfinished_narration' | 'unbacked_background_claim'
  }> = [
    {
      label: 'length stopReason truncation',
      input: prematureStopInput({ stopReason: 'length' }),
      kind: 'truncated_turn'
    },
    {
      label: 'max_tokens stopReason truncation',
      input: prematureStopInput({ stopReason: 'max_tokens' }),
      kind: 'truncated_turn'
    },
    {
      label: 'empty assistant reply without non-text output',
      input: prematureStopInput({ text: '   ' }),
      kind: 'truncated_turn'
    },
    {
      label: 'unclosed code fence',
      input: prematureStopInput({ text: 'Summary:\n```python\nprint(1)' }),
      kind: 'truncated_turn'
    },
    {
      label: 'English promise without action',
      input: prematureStopInput({
        text: 'I found the counts matrix. Next, I will inspect the QC metrics.'
      }),
      kind: 'unfinished_narration'
    },
    {
      label: 'Chinese promise without action',
      input: prematureStopInput({ text: '已找到样本表。我先核对每个批次的测序深度。' }),
      kind: 'unfinished_narration'
    },
    {
      label: 'unbacked background execution claim',
      input: prematureStopInput({
        text: 'The alignment pipeline is now running in the background.'
      }),
      kind: 'unbacked_background_claim'
    }
  ]

  for (const tc of continueCases) {
    const decision = inspectPrematureStop(tc.input)
    assert.equal(decision.continue, true, `expected continue=true for: ${tc.label}`)
    if (decision.continue) assert.equal(decision.kind, tc.kind, tc.label)
  }

  const stopCases: ReadonlyArray<{ label: string; input: PrematureStopInput }> = [
    { label: 'normal completed summary', input: prematureStopInput() },
    {
      label: 'question awaiting user confirmation',
      input: prematureStopInput({ text: 'Would you like me to run pathway enrichment next?' })
    },
    {
      label: 'image-only reply without text',
      input: prematureStopInput({ text: '', hasNonTextOutput: true })
    },
    {
      label: 'backed background job claim',
      input: prematureStopInput({
        text: 'The alignment pipeline is now running in the background.',
        backgroundJobStarted: true
      })
    },
    {
      label: 'aborted signal',
      input: prematureStopInput({ text: '', signalAborted: true })
    },
    {
      label: 'awaiting user gate',
      input: prematureStopInput({
        text: 'Let me check after approval.',
        awaitingUserOrBackground: true
      })
    }
  ]

  for (const tc of stopCases) {
    assert.deepEqual(inspectPrematureStop(tc.input), { continue: false }, tc.label)
  }
})

test('eval suite: main and remote system prompts prune inactive tool clauses accurately from activeTools', () => {
  const minimalTools = new Set(['bash', 'read', 'write', 'edit', 'glob', 'grep'])
  const fullMain = buildPhiMainSystemPrompt([]).join('\n\n')
  const prunedMain = buildPhiMainSystemPrompt([], { activeTools: minimalTools }).join('\n\n')
  assert.ok(prunedMain.length < fullMain.length)
  assert.doesNotMatch(
    prunedMain,
    /phi_decide|present_files|render_blocks|download_file|notebook_create|notebook_run_cell|1 MiB size limit/
  )
  assert.match(prunedMain, /§ Phi Role[\s\S]*Verifiable file handoff[\s\S]*read xd:\/\/<name>/)
  assert.match(fullMain, /notebook_create/)
  assert.match(fullMain, /Default to standalone scripts/)
  assert.match(fullMain, /1 MiB size limit/)
  assert.match(fullMain, /distill it into a standalone script run from scratch/)

  const selectiveMain = buildPhiMainSystemPrompt([], {
    activeTools: new Set(['bash', 'present_files', 'notebook_read'])
  }).join('\n\n')
  assert.match(selectiveMain, /present_files/)
  assert.match(selectiveMain, /notebook_create/)
  assert.match(selectiveMain, /notebook_run_cell/)
  assert.doesNotMatch(selectiveMain, /render_blocks|phi_decide|download_file/)

  const fullRemote = buildPhiRemoteProjectSystemPrompt([], '/local/anchor', '/hpc/study').join(
    '\n\n'
  )
  assert.match(fullRemote, /notebook_create/)
  const prunedRemote = buildPhiRemoteProjectSystemPrompt([], '/local/anchor', '/hpc/study', {
    activeTools: minimalTools
  }).join('\n\n')
  assert.doesNotMatch(
    prunedRemote,
    /operate server-side notebooks|notebook_list|notebook_create|phi_decide|present_files/
  )
  assert.match(prunedRemote, /SSH project at "\/hpc\/study"/)

  const liveTools = resolveMainPromptActiveTools({
    session: { getEnabledToolNames: () => ['read', 'glob', 'phi_decide'] },
    customTools: [{ name: 'present_files' }, { name: 'download_file' }]
  })
  assert.equal(liveTools.has('phi_decide'), true)
  assert.equal(liveTools.has('present_files'), false)
  assert.equal(liveTools.has('download_file'), false)
})

test('eval suite: shouldRegisterWslSetupTool gates Windows-only env_setup_wsl schema registration', () => {
  const registryPath = join(
    process.cwd(),
    'src',
    'main',
    'agent',
    'engine',
    'in-process',
    'tool-registry.ts'
  )
  const registrySource = readFileSync(registryPath, 'utf8')
  assert.match(
    registrySource,
    /shouldRegisterWslSetupTool\(\)[\s\S]*buildEnvSetupWslTool\(/,
    'tool-registry.ts must gate buildEnvSetupWslTool behind shouldRegisterWslSetupTool()'
  )
  assert.match(
    registrySource,
    /shouldRegisterEnvBuildTool\(executionHost\)[\s\S]*buildEnvBuildTool\(/,
    'tool-registry.ts must gate buildEnvBuildTool behind shouldRegisterEnvBuildTool(executionHost)'
  )

  const moduleUrl = pathToFileURL(registryPath).href
  const script = `
import assert from 'node:assert/strict'
import { shouldRegisterEnvBuildTool, shouldRegisterWslSetupTool } from ${JSON.stringify(moduleUrl)}

assert.equal(shouldRegisterWslSetupTool('win32'), true)
assert.equal(shouldRegisterWslSetupTool('darwin'), false)
assert.equal(shouldRegisterWslSetupTool('linux'), false)
assert.equal(shouldRegisterWslSetupTool('freebsd'), false)
assert.equal(shouldRegisterEnvBuildTool('local'), true)
assert.equal(shouldRegisterEnvBuildTool(undefined), true)
assert.equal(shouldRegisterEnvBuildTool('ssh'), false)
`
  const run = spawnSync('bun', ['-e', script], { cwd: process.cwd(), encoding: 'utf8' })
  assert.equal(run.status, 0, run.stderr || run.stdout)
})
