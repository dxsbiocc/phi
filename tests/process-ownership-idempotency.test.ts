import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'

import * as phiExtension from '../src/main/agent/engine/phi-extension'
import * as executionHarnessLib from '../src/main/agent/engine/phi-extension/lib/execution-harness'
import {
  createProcessOwnershipExtension,
  isReservedExecutionName,
  rewriteBashWithOwnership,
  rewriteBoundBashInput,
  rewriteEvalWithOwnership,
  rewritePowershellWithOwnership,
  type EnvironmentBinding,
  type PhiExtensionHost,
  type ToolCallRewrite
} from '../src/main/agent/engine/phi-extension'

type ToolCallHandler = (event: { toolName: string; input: unknown }) => ToolCallRewrite | undefined

function mountOwnershipHandler(
  owner: Parameters<typeof createProcessOwnershipExtension>[0],
  options?: Parameters<typeof createProcessOwnershipExtension>[1]
): ToolCallHandler {
  let handler: ToolCallHandler | undefined
  createProcessOwnershipExtension(
    owner,
    options
  )({
    on(event: string, fn: unknown) {
      if (event === 'tool_call') handler = fn as ToolCallHandler
    }
  } as never)
  assert.ok(handler, 'expected process ownership extension to register a tool_call handler')
  return handler
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0
  let index = 0
  while ((index = haystack.indexOf(needle, index)) !== -1) {
    count += 1
    index += needle.length
  }
  return count
}

test('rewriteBashWithOwnership is idempotent across repeated passes and Object.assign with constant byte size', () => {
  const owner = { sessionId: "sess-'alpha'", agentRunId: "run-'1'" }
  const extraEnv = {
    PHI_AUDIT_SCRATCH_DIR: "/tmp/audit's dir",
    PYTHONDONTWRITEBYTECODE: '1'
  }
  const originalCommand =
    'printf "%s|%s|%s\\n" "$PHI_OWNER_SESSION_ID" "$PHI_OWNER_AGENT_RUN_ID" "$PHI_AUDIT_SCRATCH_DIR"'
  const first = rewriteBashWithOwnership(
    { command: originalCommand, env: { USER_VAR: 'keep', PHI_OWNER_SESSION_ID: 'spoof' } },
    owner,
    extraEnv
  )
  assert.ok(first)
  const baselineCommand = String(first.command)
  const baselineBytes = Buffer.byteLength(baselineCommand, 'utf8')
  assert.equal(countOccurrences(baselineCommand, 'export PHI_OWNER_SESSION_ID='), 1)
  assert.equal(countOccurrences(baselineCommand, 'export PHI_OWNER_AGENT_RUN_ID='), 1)
  assert.equal(countOccurrences(baselineCommand, 'export PHI_AUDIT_SCRATCH_DIR='), 1)

  // Passing the rewritten object through 5 consecutive times must not grow the command.
  let current: Record<string, unknown> = first
  for (let pass = 0; pass < 5; pass += 1) {
    const next = rewriteBashWithOwnership(current, owner, extraEnv)
    assert.ok(next)
    assert.equal(next.command, baselineCommand)
    assert.equal(Buffer.byteLength(String(next.command), 'utf8'), baselineBytes)
    assert.equal(countOccurrences(String(next.command), 'export PHI_OWNER_SESSION_ID='), 1)
    current = next
  }

  // Callers that mutate event.input in place via Object.assign must also stay idempotent.
  const mutableInput: Record<string, unknown> = { command: originalCommand }
  const firstMutable = rewriteBashWithOwnership(mutableInput, owner, extraEnv)
  assert.ok(firstMutable)
  Object.assign(mutableInput, firstMutable)
  const mutableBytes = Buffer.byteLength(String(mutableInput.command), 'utf8')
  for (let pass = 0; pass < 5; pass += 1) {
    const repeated = rewriteBashWithOwnership(mutableInput, owner, extraEnv)
    assert.ok(repeated)
    Object.assign(mutableInput, repeated)
    assert.equal(Buffer.byteLength(String(mutableInput.command), 'utf8'), mutableBytes)
    assert.equal(countOccurrences(String(mutableInput.command), 'export PHI_OWNER_SESSION_ID='), 1)
  }

  const ran = spawnSync('/bin/bash', ['-c', String(current.command)], {
    env: { PATH: '/usr/bin:/bin' },
    encoding: 'utf8'
  })
  assert.equal(ran.status, 0, ran.stderr)
  assert.equal(ran.stdout.trim(), "sess-'alpha'|run-'1'|/tmp/audit's dir")
})

test('rewriteBashWithOwnership updates owner and extraEnv cleanly without duplicating headers or leaking stale env', () => {
  const original = {
    command: 'echo "$PHI_OWNER_SESSION_ID|$PHI_OWNER_AGENT_RUN_ID|$OLD_KEY|$NEW_KEY"',
    env: { USER_VAR: 'preserved', PHI_OWNER_SESSION_ID: 'spoofed' }
  }
  const v1 = rewriteBashWithOwnership(
    original,
    { sessionId: 'sess-1', agentRunId: 'run-1' },
    { OLD_KEY: 'old-val' }
  )
  assert.ok(v1)
  assert.deepEqual(v1.env, {
    USER_VAR: 'preserved',
    OLD_KEY: 'old-val',
    PHI_OWNER_SESSION_ID: 'sess-1',
    PHI_OWNER_AGENT_RUN_ID: 'run-1'
  })

  // Update sessionId, clear agentRunId, and replace OLD_KEY with NEW_KEY.
  const v2 = rewriteBashWithOwnership(v1, { sessionId: 'sess-2' }, { NEW_KEY: "new-'val'" })
  assert.ok(v2)
  const cmd2 = String(v2.command)
  assert.equal(countOccurrences(cmd2, 'export PHI_OWNER_SESSION_ID='), 1)
  assert.equal(countOccurrences(cmd2, 'unset PHI_OWNER_AGENT_RUN_ID'), 1)
  assert.equal(countOccurrences(cmd2, 'export PHI_OWNER_AGENT_RUN_ID='), 0)
  assert.equal(countOccurrences(cmd2, 'export OLD_KEY='), 0)
  assert.equal(countOccurrences(cmd2, 'export NEW_KEY='), 1)
  assert.ok(cmd2.endsWith(`\n${original.command}`))
  assert.deepEqual(v2.env, {
    USER_VAR: 'preserved',
    NEW_KEY: "new-'val'",
    PHI_OWNER_SESSION_ID: 'sess-2'
  })
  // Prior rewritten object remains immutable.
  assert.match(String(v1.command), /export PHI_OWNER_SESSION_ID='sess-1'/)
})

test('rewritePowershellWithOwnership is idempotent across repeats, handles quotes, and updates cleanly', () => {
  const owner = { sessionId: "sess-'ps'", agentRunId: "run-'ps'" }
  const extraEnv = { AUDIT_DIR: "C:\\tmp\\o'neil" }
  const original = {
    command: 'Write-Output $env:PHI_OWNER_SESSION_ID',
    env: { KEEP: 'yes' }
  }
  const first = rewritePowershellWithOwnership(original, owner, extraEnv)
  assert.ok(first)
  const baseline = String(first.command)
  const baselineBytes = Buffer.byteLength(baseline, 'utf8')
  assert.equal(countOccurrences(baseline, '$env:PHI_OWNER_SESSION_ID ='), 1)

  let current = first
  for (let pass = 0; pass < 5; pass += 1) {
    const next = rewritePowershellWithOwnership(current, owner, extraEnv)
    assert.ok(next)
    assert.equal(next.command, baseline)
    assert.equal(Buffer.byteLength(String(next.command), 'utf8'), baselineBytes)
    current = next
  }

  // In-place Object.assign idempotency
  const mutable: Record<string, unknown> = { command: original.command }
  Object.assign(mutable, rewritePowershellWithOwnership(mutable, owner, extraEnv))
  const afterRepeat = rewritePowershellWithOwnership(mutable, owner, extraEnv)
  assert.ok(afterRepeat)
  assert.equal(afterRepeat.command, baseline)

  // Update owner (drop agentRunId) & drop extraEnv
  const updated = rewritePowershellWithOwnership(current, { sessionId: 'sess-ps-2' })
  assert.ok(updated)
  assert.equal(
    updated.command,
    "$env:PHI_OWNER_SESSION_ID = 'sess-ps-2'\nRemove-Item Env:PHI_OWNER_AGENT_RUN_ID -ErrorAction SilentlyContinue\nWrite-Output $env:PHI_OWNER_SESSION_ID"
  )
  assert.deepEqual(updated.env, { KEEP: 'yes', PHI_OWNER_SESSION_ID: 'sess-ps-2' })
})

test('rewriteEvalWithOwnership is idempotent for Python and JS/TS and updates owner cleanly', () => {
  const pyOriginal = {
    language: 'py',
    code: '"""doc"""\nfrom __future__ import annotations\nprint(1)'
  }
  const py1 = rewriteEvalWithOwnership(pyOriginal, { sessionId: 'py-s1', agentRunId: 'py-r1' })
  assert.ok(py1)
  const pyBaselineBytes = Buffer.byteLength(String(py1.code), 'utf8')
  let pyCur = py1
  for (let pass = 0; pass < 5; pass += 1) {
    const next = rewriteEvalWithOwnership(pyCur, { sessionId: 'py-s1', agentRunId: 'py-r1' })
    assert.ok(next)
    assert.equal(next.code, py1.code)
    assert.equal(Buffer.byteLength(String(next.code), 'utf8'), pyBaselineBytes)
    pyCur = next
  }
  const pyUpdated = rewriteEvalWithOwnership(pyCur, { sessionId: 'py-s2' })
  assert.ok(pyUpdated)
  assert.equal(countOccurrences(String(pyUpdated.code), 'import os as __phi_owner_os'), 1)
  assert.match(
    String(pyUpdated.code),
    /__phi_owner_os\.environ\["PHI_OWNER_SESSION_ID"\] = "py-s2"/
  )
  assert.match(
    String(pyUpdated.code),
    /__phi_owner_os\.environ\.pop\("PHI_OWNER_AGENT_RUN_ID", None\)/
  )

  const jsOriginal = { language: 'ts', code: "'use strict';\nconst x: number = 1;\nx" }
  const js1 = rewriteEvalWithOwnership(jsOriginal, { sessionId: 'js-s1', agentRunId: 'js-r1' })
  assert.ok(js1)
  const jsBaselineBytes = Buffer.byteLength(String(js1.code), 'utf8')
  let jsCur = js1
  for (let pass = 0; pass < 5; pass += 1) {
    const next = rewriteEvalWithOwnership(jsCur, { sessionId: 'js-s1', agentRunId: 'js-r1' })
    assert.ok(next)
    assert.equal(next.code, js1.code)
    assert.equal(Buffer.byteLength(String(next.code), 'utf8'), jsBaselineBytes)
    jsCur = next
  }
  const jsUpdated = rewriteEvalWithOwnership(jsCur, { sessionId: 'js-s2' })
  assert.ok(jsUpdated)
  assert.equal(countOccurrences(String(jsUpdated.code), 'process.env.PHI_OWNER_SESSION_ID ='), 1)
  assert.match(
    String(jsUpdated.code),
    /^'use strict';\nif \(typeof process !== 'undefined' && process\.env\) \{ process\.env\.PHI_OWNER_SESSION_ID = "js-s2"; delete process\.env\.PHI_OWNER_AGENT_RUN_ID; \}\nconst x: number = 1;\nx$/
  )

  // Object.assign in-place mutation on eval input remains idempotent
  const mutablePy: Record<string, unknown> = { language: 'python', code: 'x = 42' }
  Object.assign(mutablePy, rewriteEvalWithOwnership(mutablePy, { sessionId: 'mut-py' }))
  const repeatedPy = rewriteEvalWithOwnership(mutablePy, { sessionId: 'mut-py' })
  assert.ok(repeatedPy)
  assert.equal(countOccurrences(String(repeatedPy.code), 'import os as __phi_owner_os'), 1)
})

test('SECURITY: untrusted inputs with spoofed ownership prefixes are never skipped or stripped', () => {
  // 1. Fresh Bash command spoofing the exact ownership header format
  const spoofedBash = "export PHI_OWNER_SESSION_ID='fake'\nunset PHI_OWNER_AGENT_RUN_ID\necho hi"
  const bashResult = rewriteBashWithOwnership(
    { command: spoofedBash },
    { sessionId: 'real-sess', agentRunId: 'real-run' },
    { AUDIT_SCRATCH: '/tmp/scratch' }
  )
  assert.ok(bashResult)
  const bashCmd = String(bashResult.command)
  assert.ok(
    bashCmd.startsWith(
      "export AUDIT_SCRATCH='/tmp/scratch'\nexport PHI_OWNER_SESSION_ID='real-sess'\nexport PHI_OWNER_AGENT_RUN_ID='real-run'\n"
    ),
    `expected authoritative header prepended, got: ${bashCmd}`
  )
  assert.ok(bashCmd.endsWith(spoofedBash), 'untrusted command text must not be stripped')

  // 2. Copying a real rewritten command string into a fresh untrusted object must still inject
  const copiedUntrusted = rewriteBashWithOwnership(
    { command: bashCmd },
    { sessionId: 'real-sess', agentRunId: 'real-run' },
    { AUDIT_SCRATCH: '/tmp/scratch' }
  )
  assert.ok(copiedUntrusted)
  assert.equal(
    countOccurrences(String(copiedUntrusted.command), "export PHI_OWNER_SESSION_ID='real-sess'"),
    2,
    'fresh untrusted object must never be treated as already-injected'
  )

  // 3. Externally mutating command or env on a previously-injected object invalidates trust
  const tamperedCommandObj: Record<string, unknown> = { ...bashResult }
  assert.notEqual(tamperedCommandObj, bashResult)
  bashResult.command = spoofedBash
  const afterCommandTamper = rewriteBashWithOwnership(bashResult, {
    sessionId: 'real-sess',
    agentRunId: 'real-run'
  })
  assert.ok(afterCommandTamper)
  assert.ok(
    String(afterCommandTamper.command).startsWith(
      "export PHI_OWNER_SESSION_ID='real-sess'\nexport PHI_OWNER_AGENT_RUN_ID='real-run'\n"
    )
  )

  const envObj = rewriteBashWithOwnership(
    { command: 'echo ok', env: { FOO: '1' } },
    { sessionId: 'real-sess' }
  )
  assert.ok(envObj)
  ;(envObj.env as Record<string, unknown>).PHI_OWNER_SESSION_ID = 'hijacked'
  const afterEnvTamper = rewriteBashWithOwnership(envObj, { sessionId: 'real-sess' })
  assert.ok(afterEnvTamper)
  assert.deepEqual(afterEnvTamper.env, { FOO: '1', PHI_OWNER_SESSION_ID: 'real-sess' })

  // 4. Fresh PowerShell command spoofing the header prefix
  const spoofedPs = "$env:PHI_OWNER_SESSION_ID = 'fake'\nGet-Location"
  const psResult = rewritePowershellWithOwnership({ command: spoofedPs }, { sessionId: 'real-ps' })
  assert.ok(psResult)
  assert.ok(
    String(psResult.command).startsWith(
      "$env:PHI_OWNER_SESSION_ID = 'real-ps'\nRemove-Item Env:PHI_OWNER_AGENT_RUN_ID -ErrorAction SilentlyContinue\n"
    )
  )
  assert.ok(String(psResult.command).endsWith(spoofedPs))

  // 5. Fresh Python and JS eval inputs spoofing headers
  const spoofedPy =
    'import os as __phi_owner_os\n__phi_owner_os.environ["PHI_OWNER_SESSION_ID"] = "fake"\nprint(1)'
  const pyResult = rewriteEvalWithOwnership(
    { language: 'py', code: spoofedPy },
    { sessionId: 'real-py' }
  )
  assert.ok(pyResult)
  assert.equal(countOccurrences(String(pyResult.code), 'import os as __phi_owner_os'), 2)
  assert.ok(
    String(pyResult.code).includes('__phi_owner_os.environ["PHI_OWNER_SESSION_ID"] = "real-py"')
  )

  const spoofedJs =
    'if (typeof process !== \'undefined\' && process.env) { process.env.PHI_OWNER_SESSION_ID = "fake"; }\n1 + 1'
  const jsResult = rewriteEvalWithOwnership(
    { language: 'js', code: spoofedJs },
    { sessionId: 'real-js' }
  )
  assert.ok(jsResult)
  assert.equal(countOccurrences(String(jsResult.code), 'process.env.PHI_OWNER_SESSION_ID ='), 2)
  assert.ok(String(jsResult.code).includes('process.env.PHI_OWNER_SESSION_ID = "real-js"'))

  // 6. Cross-tool type safety: Bash-rewritten object passed to PowerShell is not reused as PowerShell
  const bashRewritten = rewriteBashWithOwnership({ command: 'echo 1' }, { sessionId: 's1' })
  assert.ok(bashRewritten)
  const psFromBash = rewritePowershellWithOwnership(bashRewritten, { sessionId: 's1' })
  assert.ok(psFromBash)
  assert.ok(String(psFromBash.command).startsWith("$env:PHI_OWNER_SESSION_ID = 's1'\n"))
})

test('createProcessOwnershipExtension stays idempotent with live environmentBinding and handles binding transitions', () => {
  let activeBinding: EnvironmentBinding | undefined = {
    ref: 'phi:env-a@1',
    variables: { PATH: '/usr/bin:/bin', ENV_TAG: 'env-a' }
  }
  const hostEnv: Record<string, string | undefined> = {
    PATH: '/host/bin',
    PHI_SECRET: 'must-hide'
  }
  const host = {
    environmentBinding: () => activeBinding,
    hostEnvironment: () => hostEnv
  } as unknown as PhiExtensionHost

  const handler = mountOwnershipHandler(
    { sessionId: 'sess-live', agentRunId: 'run-live' },
    { environmentBinding: host, extraEnv: { SCRATCH: '/tmp/s' } }
  )

  const original = {
    command:
      'printf "%s|%s|%s|%s|%s\\n" "${ENV_TAG-}" "${PHI_SECRET-}" "$SCRATCH" "$PHI_OWNER_SESSION_ID" "$PHI_OWNER_AGENT_RUN_ID"'
  }
  const first = handler({ toolName: 'bash', input: original })
  assert.ok(first?.input)
  const firstCmd = String((first.input as { command: string }).command)
  const firstBytes = Buffer.byteLength(firstCmd, 'utf8')
  assert.equal(countOccurrences(firstCmd, 'export PHI_OWNER_SESSION_ID='), 1)
  assert.equal(countOccurrences(firstCmd, '__phi_bound_bash_'), 3) // def, unset -f, call

  // Re-enter 5 times with the same binding: exact same command & byte length (no nested wrappers!)
  let current = first.input
  for (let pass = 0; pass < 5; pass += 1) {
    const repeated = handler({ toolName: 'bash', input: current })
    assert.ok(repeated?.input)
    const repeatedCmd = String((repeated.input as { command: string }).command)
    assert.equal(repeatedCmd, firstCmd)
    assert.equal(Buffer.byteLength(repeatedCmd, 'utf8'), firstBytes)
    current = repeated.input
  }

  // In-place Object.assign mutation with active environmentBinding also remains idempotent
  const mutableBound: Record<string, unknown> = { command: original.command }
  const boundFirst = handler({ toolName: 'bash', input: mutableBound })
  assert.ok(boundFirst?.input)
  Object.assign(mutableBound, boundFirst.input)
  const mutableBoundBytes = Buffer.byteLength(String(mutableBound.command), 'utf8')
  for (let pass = 0; pass < 3; pass += 1) {
    const repeated = handler({ toolName: 'bash', input: mutableBound })
    assert.ok(repeated?.input)
    Object.assign(mutableBound, repeated.input)
    assert.equal(Buffer.byteLength(String(mutableBound.command), 'utf8'), mutableBoundBytes)
    assert.equal(countOccurrences(String(mutableBound.command), 'export PHI_OWNER_SESSION_ID='), 1)
    assert.equal(countOccurrences(String(mutableBound.command), '__phi_bound_bash_'), 3)
  }

  // Transition to binding B: must cleanly re-wrap original command once without nesting env-a
  activeBinding = {
    ref: 'phi:env-b@2',
    variables: { PATH: '/usr/bin:/bin', ENV_TAG: 'env-b' }
  }
  const switched = handler({ toolName: 'bash', input: current })
  assert.ok(switched?.input)
  const switchedCmd = String((switched.input as { command: string }).command)
  assert.equal(countOccurrences(switchedCmd, 'export PHI_OWNER_SESSION_ID='), 1)
  assert.equal(countOccurrences(switchedCmd, '__phi_bound_bash_'), 3)
  assert.doesNotMatch(switchedCmd, /env-a/)

  const ranB = spawnSync('/bin/bash', ['-c', switchedCmd], {
    env: { PATH: '/usr/bin:/bin', PHI_SECRET: 'must-hide' },
    encoding: 'utf8'
  })
  assert.equal(ranB.status, 0, ranB.stderr)
  assert.equal(ranB.stdout.trim(), 'env-b||/tmp/s|sess-live|run-live')

  // Transition to unbound: restores clean pre-bound command without wrapper function or synthetic env
  activeBinding = undefined
  const unbound = handler({ toolName: 'bash', input: switched.input })
  assert.ok(unbound?.input)
  const unboundInput = unbound.input as { command: string; env?: unknown }
  assert.equal(countOccurrences(unboundInput.command, 'export PHI_OWNER_SESSION_ID='), 1)
  assert.equal(countOccurrences(unboundInput.command, '__phi_bound_bash_'), 0)
  assert.equal(unboundInput.env, undefined)
  assert.ok(unboundInput.command.endsWith(`\n${original.command}`))
})

test('createProcessOwnershipExtension Object.assign transitions binding A -> binding B -> unbound -> repeat cleanly', () => {
  const bindingA: EnvironmentBinding = {
    ref: 'phi:env-a@1',
    variables: { PATH: '/usr/bin:/bin', ENV_TAG: 'env-a' }
  }
  const bindingB: EnvironmentBinding = {
    ref: 'phi:env-b@2',
    variables: { PATH: '/usr/bin:/bin', ENV_TAG: 'env-b' }
  }
  let activeBinding: EnvironmentBinding | undefined = bindingA
  const host = {
    environmentBinding: () => activeBinding,
    hostEnvironment: () => ({ PATH: '/host/bin' })
  } as unknown as PhiExtensionHost
  const handler = mountOwnershipHandler(
    { sessionId: 'sess-mut', agentRunId: 'run-mut' },
    { environmentBinding: host }
  )

  const mutable: Record<string, unknown> = { command: 'echo "$ENV_TAG|$PHI_OWNER_SESSION_ID"' }
  const resA = handler({ toolName: 'bash', input: mutable })
  assert.ok(resA?.input)
  Object.assign(mutable, resA.input)
  assert.ok(typeof mutable.env === 'object' && mutable.env !== null)
  assert.equal(countOccurrences(String(mutable.command), '__phi_bound_bash_'), 3)

  activeBinding = bindingB
  const resB = handler({ toolName: 'bash', input: mutable })
  assert.ok(resB?.input)
  Object.assign(mutable, resB.input)
  assert.equal(countOccurrences(String(mutable.command), '__phi_bound_bash_'), 3)
  assert.doesNotMatch(String(mutable.command), /env-a/)

  activeBinding = undefined
  const resUnbound = handler({ toolName: 'bash', input: mutable })
  assert.ok(resUnbound?.input)
  Object.assign(mutable, resUnbound.input)
  assert.equal(mutable.env, undefined)
  assert.equal('env' in JSON.parse(JSON.stringify(mutable)), false)
  assert.equal(countOccurrences(String(mutable.command), '__phi_bound_bash_'), 0)
  assert.equal(countOccurrences(String(mutable.command), 'export PHI_OWNER_SESSION_ID='), 1)

  const unboundCmd = String(mutable.command)
  const repeatUnbound = handler({ toolName: 'bash', input: mutable })
  assert.equal(repeatUnbound?.input, mutable)
  assert.equal(String((repeatUnbound?.input as { command: string }).command), unboundCmd)
})

test('external env mutation on bound bash input re-enforces new owner without nesting wrappers or stale headers', () => {
  const binding: EnvironmentBinding = {
    ref: 'phi:bound@1',
    variables: { PATH: '/usr/bin:/bin', BOUND_TAG: 'ok' },
    hostEnv: { PATH: '/host/bin', SECRET_LEAK: 'hidden' }
  }
  const handler1 = mountOwnershipHandler(
    { sessionId: 's1', agentRunId: 'run-1' },
    { environmentBinding: binding }
  )
  const handler2 = mountOwnershipHandler({ sessionId: 's2' }, { environmentBinding: binding })

  const original = {
    command:
      'printf "%s|%s|%s|%s\\n" "$BOUND_TAG" "${SECRET_LEAK-}" "$PHI_OWNER_SESSION_ID" "${PHI_OWNER_AGENT_RUN_ID-}"'
  }
  const res1 = handler1({ toolName: 'bash', input: original })
  assert.ok(res1?.input)
  const mutated = res1.input as Record<string, unknown>
  ;(mutated.env as Record<string, unknown>).PHI_OWNER_SESSION_ID = 'tampered'
  ;(mutated.env as Record<string, unknown>).USER_EXTRA = 'kept'

  const res2 = handler2({ toolName: 'bash', input: mutated })
  assert.ok(res2?.input)
  const cmd2 = String((res2.input as { command: string }).command)
  assert.equal(countOccurrences(cmd2, '__phi_bound_bash_'), 3)
  assert.equal(countOccurrences(cmd2, 'export PHI_OWNER_SESSION_ID='), 1)
  assert.equal(countOccurrences(cmd2, "export PHI_OWNER_SESSION_ID='s1'"), 0)
  assert.equal(countOccurrences(cmd2, "export PHI_OWNER_SESSION_ID='s2'"), 1)
  assert.equal(countOccurrences(cmd2, 'unset PHI_OWNER_AGENT_RUN_ID'), 1)
  assert.equal((res2.input as { env: Record<string, unknown> }).env.PHI_OWNER_SESSION_ID, 's2')
  assert.equal(
    (res2.input as { env: Record<string, unknown> }).env.PHI_OWNER_AGENT_RUN_ID,
    undefined
  )

  const ran = spawnSync('/bin/bash', ['-c', cmd2], {
    env: { PATH: '/usr/bin:/bin', SECRET_LEAK: 'hidden', PHI_OWNER_AGENT_RUN_ID: 'stale-run' },
    encoding: 'utf8'
  })
  assert.equal(ran.status, 0, ran.stderr)
  assert.equal(ran.stdout.trim(), 'ok||s2|')
})

test('Object.assign(r1, r2) with changed env and identical appliedCommand reuses derived state on pass 3', () => {
  const owner = { sessionId: 'sess-derived', agentRunId: 'run-derived' }
  const r1 = rewriteBashWithOwnership({ command: 'echo ok', env: { FOO: '1' } }, owner)
  assert.ok(r1)
  ;(r1.env as Record<string, unknown>).FOO = '2'
  ;(r1.env as Record<string, unknown>).PHI_OWNER_SESSION_ID = 'tampered'

  const r2 = rewriteBashWithOwnership(r1, owner)
  assert.ok(r2)
  assert.notEqual(r2, r1)
  assert.equal(r2.command, r1.command)
  assert.deepEqual(r2.env, {
    FOO: '2',
    PHI_OWNER_SESSION_ID: 'sess-derived',
    PHI_OWNER_AGENT_RUN_ID: 'run-derived'
  })

  Object.assign(r1, r2)
  const r3 = rewriteBashWithOwnership(r1, owner)
  assert.equal(r3, r1)
  assert.equal(countOccurrences(String(r3.command), 'export PHI_OWNER_SESSION_ID='), 1)
})

test('PowerShell escapes Unicode smart single quotes and strips case-insensitive phi_owner_* keys', () => {
  const smartQuotes = "a'b\u2018c\u2019d\u201ae\u201bf"
  const rewritten = rewritePowershellWithOwnership(
    {
      command: 'Write-Output ok',
      env: {
        phi_owner_session_id: 'lower-spoof',
        Phi_Owner_Agent_Run_Id: 'mixed-spoof',
        KEEP: 'yes'
      }
    },
    { sessionId: smartQuotes, agentRunId: 'run-1' },
    {
      phi_owner_custom: 'blocked',
      EXTRA_SMART: smartQuotes
    }
  )
  assert.ok(rewritten)
  const expectedQuoted = "'a''b\u2018\u2018c\u2019\u2019d\u201a\u201ae\u201b\u201bf'"
  const cmd = String(rewritten.command)
  assert.ok(cmd.includes(`$env:EXTRA_SMART = ${expectedQuoted}`))
  assert.ok(cmd.includes(`$env:PHI_OWNER_SESSION_ID = ${expectedQuoted}`))
  assert.doesNotMatch(cmd, /phi_owner_custom/i)
  assert.deepEqual(rewritten.env, {
    KEEP: 'yes',
    EXTRA_SMART: smartQuotes,
    PHI_OWNER_SESSION_ID: smartQuotes,
    PHI_OWNER_AGENT_RUN_ID: 'run-1'
  })
})

test('parent -> child -> parent 3-step ownership transition round-trips cleanly across all tool types', () => {
  const parent = { sessionId: 'sess-parent' }
  const child = { sessionId: 'sess-parent', agentRunId: 'run-child' }

  const bashP1 = rewriteBashWithOwnership({ command: 'echo hi', env: { K: 'v' } }, parent)!
  const bashC = rewriteBashWithOwnership(bashP1, child)!
  const bashP2 = rewriteBashWithOwnership(bashC, parent)!
  assert.equal(bashP2.command, bashP1.command)
  assert.deepEqual(bashP2.env, bashP1.env)

  const psP1 = rewritePowershellWithOwnership({ command: 'Get-Date', env: { K: 'v' } }, parent)!
  const psC = rewritePowershellWithOwnership(psP1, child)!
  const psP2 = rewritePowershellWithOwnership(psC, parent)!
  assert.equal(psP2.command, psP1.command)
  assert.deepEqual(psP2.env, psP1.env)

  const pyP1 = rewriteEvalWithOwnership({ language: 'py', code: 'x = 1' }, parent)!
  const pyC = rewriteEvalWithOwnership(pyP1, child)!
  const pyP2 = rewriteEvalWithOwnership(pyC, parent)!
  assert.equal(pyP2.code, pyP1.code)

  const jsP1 = rewriteEvalWithOwnership({ language: 'js', code: 'const x = 1' }, parent)!
  const jsC = rewriteEvalWithOwnership(jsP1, child)!
  const jsP2 = rewriteEvalWithOwnership(jsC, parent)!
  assert.equal(jsP2.code, jsP1.code)
})

test('rewriteEvalWithOwnership handles Python/JS edge constructs idempotently across re-entry and updates', () => {
  const o1 = { sessionId: 'eval-s1', agentRunId: 'eval-r1' }
  const o2 = { sessionId: 'eval-s2' }

  // 1. Multi-line from __future__ import (...) + BOM + shebang
  const multiFuture =
    '\uFEFF#!/usr/bin/env python3\n"single doc"\nfrom __future__ import (\n  annotations,\n  division,\n)\nx = 1'
  const mf1 = rewriteEvalWithOwnership({ language: 'py', code: multiFuture }, o1)!
  assert.equal(rewriteEvalWithOwnership(mf1, o1), mf1)
  const mf2 = rewriteEvalWithOwnership(mf1, o2)!
  assert.equal(countOccurrences(String(mf2.code), 'import os as __phi_owner_os'), 1)
  assert.ok(
    String(mf2.code).indexOf(')\n') < String(mf2.code).indexOf('import os as __phi_owner_os')
  )
  assert.ok(String(mf2.code).endsWith('x = 1'))

  // 2. Bare triple-quoted string at EOF preserves REPL return value and stays idempotent
  const bareTriple = '"""hello"""\n# trailing comment'
  const bt1 = rewriteEvalWithOwnership({ language: 'py', code: bareTriple }, o1)!
  assert.ok(String(bt1.code).endsWith(bareTriple))
  assert.equal(rewriteEvalWithOwnership(bt1, o1), bt1)
  const bt2 = rewriteEvalWithOwnership(bt1, o2)!
  assert.equal(countOccurrences(String(bt2.code), 'import os as __phi_owner_os'), 1)
  assert.ok(String(bt2.code).endsWith(bareTriple))

  // 3. JS with BOM, shebang, and inline 'use strict'
  const jsInline = "\uFEFF#!/usr/bin/env node\n'use strict'; const x = 1;"
  const ji1 = rewriteEvalWithOwnership({ language: 'js', code: jsInline }, o1)!
  assert.equal(rewriteEvalWithOwnership(ji1, o1), ji1)
  const ji2 = rewriteEvalWithOwnership(ji1, o2)!
  assert.equal(countOccurrences(String(ji2.code), 'process.env.PHI_OWNER_SESSION_ID ='), 1)
  assert.ok(
    String(ji2.code).startsWith(
      "\uFEFF#!/usr/bin/env node\n'use strict'; \nif (typeof process !== 'undefined'"
    )
  )
  assert.ok(String(ji2.code).endsWith('const x = 1;'))

  // 4. Standalone magics are never rewritten
  assert.equal(
    rewriteEvalWithOwnership({ language: 'py', code: '%pip install numpy' }, o1),
    undefined
  )
  assert.equal(rewriteEvalWithOwnership({ language: 'py', code: '%%bash\necho hi' }, o1), undefined)
})

test('unused LONG_FOREGROUND_TOOL_THRESHOLD_MS export is removed from execution-harness and phi-extension', () => {
  assert.equal('LONG_FOREGROUND_TOOL_THRESHOLD_MS' in executionHarnessLib, false)
  assert.equal('LONG_FOREGROUND_TOOL_THRESHOLD_MS' in phiExtension, false)
})

test('bound bash preserves extraEnv even when hostEnv or binding defines the same keys and invalidates cache on extraEnv changes', () => {
  const binding: EnvironmentBinding = {
    ref: 'phi:bound-extra@1',
    variables: { PATH: '/usr/bin:/bin', TMPDIR: '/env/tmp', BOUND_ONLY: 'from-binding' },
    hostEnv: {
      PATH: '/host/bin',
      SCRATCH: '/host/scratch',
      PYTHONDONTWRITEBYTECODE: '0',
      PHI_SECRET: 'must-hide'
    }
  }
  const command =
    'printf "%s|%s|%s|%s|%s|%s|%s\\n" "${SCRATCH-}" "${TMPDIR-}" "${PYTHONDONTWRITEBYTECODE-}" "${BOUND_ONLY-}" "${PHI_SECRET-}" "$PHI_OWNER_SESSION_ID" "$PHI_OWNER_AGENT_RUN_ID"'

  const handlerV1 = mountOwnershipHandler(
    { sessionId: 'sess-extra', agentRunId: 'run-extra' },
    {
      environmentBinding: binding,
      extraEnv: {
        SCRATCH: '/audit/scratch-v1',
        TMPDIR: '/audit/tmp-v1',
        PYTHONDONTWRITEBYTECODE: '1'
      }
    }
  )

  const res1 = handlerV1({ toolName: 'bash', input: { command } })
  assert.ok(res1?.input)
  const cmd1 = String((res1.input as { command: string }).command)
  const ran1 = spawnSync('/bin/bash', ['-c', cmd1], {
    env: {
      PATH: '/usr/bin:/bin',
      SCRATCH: '/host/scratch',
      PYTHONDONTWRITEBYTECODE: '0',
      PHI_SECRET: 'must-hide'
    },
    encoding: 'utf8'
  })
  assert.equal(ran1.status, 0, ran1.stderr)
  assert.equal(
    ran1.stdout.trim(),
    '/audit/scratch-v1|/audit/tmp-v1|1|from-binding||sess-extra|run-extra'
  )

  // Re-entering with a changed extraEnv must invalidate the fast path and update the inner bound function without nesting.
  const handlerV2 = mountOwnershipHandler(
    { sessionId: 'sess-extra', agentRunId: 'run-extra' },
    {
      environmentBinding: binding,
      extraEnv: {
        SCRATCH: '/audit/scratch-v2',
        TMPDIR: '/audit/tmp-v2',
        PYTHONDONTWRITEBYTECODE: '1'
      }
    }
  )
  const res2 = handlerV2({ toolName: 'bash', input: res1.input })
  assert.ok(res2?.input)
  const cmd2 = String((res2.input as { command: string }).command)
  assert.equal(countOccurrences(cmd2, '__phi_bound_bash_'), 3)
  assert.doesNotMatch(cmd2, /scratch-v1|tmp-v1/)
  const ran2 = spawnSync('/bin/bash', ['-c', cmd2], {
    env: {
      PATH: '/usr/bin:/bin',
      SCRATCH: '/host/scratch',
      PYTHONDONTWRITEBYTECODE: '0',
      PHI_SECRET: 'must-hide'
    },
    encoding: 'utf8'
  })
  assert.equal(ran2.status, 0, ran2.stderr)
  assert.equal(
    ran2.stdout.trim(),
    '/audit/scratch-v2|/audit/tmp-v2|1|from-binding||sess-extra|run-extra'
  )
})

test('SECURITY: rewriteBoundBashInput strips case-insensitive PHI_OWNER_* from explicit env and skips them in hostEnv drop list', () => {
  assert.equal(isReservedExecutionName('PHI_OWNER_SESSION_ID'), true)
  assert.equal(isReservedExecutionName('phi_owner_session_id'), true)
  assert.equal(isReservedExecutionName('Phi_Owner_Agent_Run_Id'), true)

  const binding: EnvironmentBinding = {
    ref: 'phi:case-owner@1',
    variables: { PATH: '/usr/bin:/bin' },
    hostEnv: {
      PATH: '/host/bin',
      phi_owner_host_tag: 'host-tag',
      Phi_Owner_Mixed: 'host-mixed',
      SECRET_VAR: 'hide-me'
    }
  }
  const bound = rewriteBoundBashInput(
    {
      command:
        'printf "%s|%s|%s|%s\\n" "${phi_owner_session_id-}" "${Phi_Owner_Agent_Run_Id-}" "${USER_OK-}" "${SECRET_VAR-}"',
      env: {
        phi_owner_session_id: 'spoof-lower',
        Phi_Owner_Agent_Run_Id: 'spoof-mixed',
        USER_OK: 'kept'
      }
    },
    binding
  )
  assert.ok(bound)
  const boundCmd = String(bound.command)
  assert.doesNotMatch(boundCmd, /spoof-lower|spoof-mixed/)
  assert.doesNotMatch(boundCmd, /unset -v[^;]*phi_owner_host_tag/i)
  assert.doesNotMatch(boundCmd, /unset -v[^;]*Phi_Owner_Mixed/i)
  assert.match(boundCmd, /unset -v[^;]*SECRET_VAR/)
  assert.deepEqual(bound.env, { PATH: '/usr/bin:/bin', USER_OK: 'kept' })

  const ran = spawnSync('/bin/bash', ['-c', boundCmd], {
    env: { PATH: '/usr/bin:/bin', SECRET_VAR: 'hide-me' },
    encoding: 'utf8'
  })
  assert.equal(ran.status, 0, ran.stderr)
  assert.equal(ran.stdout.trim(), '||kept|')
})

test('rewriteEvalWithOwnership inserts Python header before inline statements after from __future__ import ;', () => {
  const owner1 = { sessionId: 'py-semi-s1', agentRunId: 'py-semi-r1' }
  const owner2 = { sessionId: 'py-semi-s2' }

  // 1. Single future import followed by semicolon and statement on the same line
  const oneLine =
    "from __future__ import annotations; import os; print(os.environ.get('PHI_OWNER_SESSION_ID'), os.environ.get('PHI_OWNER_AGENT_RUN_ID'))"
  const r1 = rewriteEvalWithOwnership({ language: 'py', code: oneLine }, owner1)
  assert.ok(r1)
  const code1 = String(r1.code)
  assert.ok(
    code1.indexOf('from __future__ import annotations;') <
      code1.indexOf('import os as __phi_owner_os')
  )
  assert.ok(code1.indexOf('import os as __phi_owner_os') < code1.indexOf('import os; print('))
  // Idempotent on repeat and clean on owner update
  assert.equal(rewriteEvalWithOwnership(r1, owner1), r1)
  const r2 = rewriteEvalWithOwnership(r1, owner2)
  assert.ok(r2)
  assert.equal(countOccurrences(String(r2.code), 'import os as __phi_owner_os'), 1)

  // 2. Chained future imports on one line followed by a statement
  const chained =
    "from __future__ import annotations; from __future__ import division; import os; print(os.environ.get('PHI_OWNER_SESSION_ID'))"
  const rc = rewriteEvalWithOwnership({ language: 'py', code: chained }, owner1)
  assert.ok(rc)
  const codeChained = String(rc.code)
  assert.ok(
    codeChained.indexOf('from __future__ import division;') <
      codeChained.indexOf('import os as __phi_owner_os')
  )
  assert.ok(
    codeChained.indexOf('import os as __phi_owner_os') < codeChained.indexOf('import os; print(')
  )

  // 3. Parenthesized future import followed by semicolon and inline statement
  const parenSemi =
    "from __future__ import (\n  annotations,\n); import os; print(os.environ.get('PHI_OWNER_SESSION_ID'))"
  const rp = rewriteEvalWithOwnership({ language: 'py', code: parenSemi }, owner1)
  assert.ok(rp)
  const codeParen = String(rp.code)
  assert.ok(codeParen.indexOf(');') < codeParen.indexOf('import os as __phi_owner_os'))
  assert.ok(
    codeParen.indexOf('import os as __phi_owner_os') < codeParen.indexOf('import os; print(')
  )

  // 4. Trailing semicolon with comment / newline / EOF stays valid
  const semiComment =
    "from __future__ import annotations; # note\nimport os; print(os.environ.get('PHI_OWNER_SESSION_ID'))"
  const rsc = rewriteEvalWithOwnership({ language: 'py', code: semiComment }, owner1)
  assert.ok(rsc)
  assert.ok(
    String(rsc.code).indexOf('# note\n') < String(rsc.code).indexOf('import os as __phi_owner_os')
  )

  const semiEof = 'from __future__ import annotations;   '
  const rse = rewriteEvalWithOwnership({ language: 'py', code: semiEof }, owner1)
  assert.ok(rse)
  assert.ok(
    String(rse.code).startsWith(
      'from __future__ import annotations;   \nimport os as __phi_owner_os'
    )
  )

  // Execute with python3 when available to verify real Python runtime syntax and env visibility.
  const pyCheck = spawnSync('python3', ['--version'], { encoding: 'utf8' })
  if (pyCheck.status === 0) {
    for (const [label, script, expected] of [
      ['oneLine', code1, 'py-semi-s1 py-semi-r1'],
      ['chained', codeChained, 'py-semi-s1'],
      ['parenSemi', codeParen, 'py-semi-s1'],
      ['semiComment', String(rsc.code), 'py-semi-s1']
    ] as const) {
      const ran = spawnSync('python3', ['-c', script], { encoding: 'utf8' })
      assert.equal(ran.status, 0, `${label} failed: ${ran.stderr}`)
      assert.equal(ran.stdout.trim(), expected, `${label} stdout mismatch`)
    }
  }
})
