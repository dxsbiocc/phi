import test from 'node:test'
import assert from 'node:assert/strict'
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, parse } from 'node:path'
import { execFileSync } from 'node:child_process'

import { isIsolatedAuditComputeAgent, isSystemReadOnlyPlanAgent } from '../src/shared/planRunTypes'
import { filterAgentDeclaredToolsForRole } from '../src/main/agent/agents/tool-resolution'
import { createAgentRunner, type AgentSessionLike } from '../src/main/agent/agents/runner'
import {
  createProcessOwnershipExtension,
  createSpecialistExtensions,
  projectToolBoundaryDecision,
  type PhiExtensionConfig,
  type PhiExtensionHost,
  type PhiExtensionToolApprovalRequest
} from '../src/main/agent/engine/phi-extension'
import {
  DEFAULT_AUDIT_SCRATCH_MAX_DIRS,
  DEFAULT_AUDIT_SCRATCH_TTL_MS,
  auditScratchBlockReason,
  buildAuditScratchEnv,
  captureWorkspaceDriftSnapshot,
  createAuditScratchDir,
  createAuditScratchGuardExtension,
  detectWorkspaceDrift,
  isPathInsideAuditScratch,
  pruneStaleAuditScratchDirs,
  pruneStaleAuditScratchDirsAsync
} from '../src/main/agent/engine/in-process/audit-scratch-guard'

test('ScientificAudit allows isolated compute tools while PlanInspect stays strictly read-only', () => {
  assert.equal(isSystemReadOnlyPlanAgent('ScientificAudit'), true)
  assert.equal(isSystemReadOnlyPlanAgent('PlanInspect'), true)
  assert.equal(isIsolatedAuditComputeAgent('ScientificAudit'), true)
  assert.equal(isIsolatedAuditComputeAgent('PlanInspect'), false)

  const requested = [
    'read',
    'glob',
    'grep',
    'find',
    'inspect_dataset',
    'write',
    'edit',
    'bash',
    'capability_install',
    'wrapper_run'
  ]
  assert.deepEqual(filterAgentDeclaredToolsForRole('ScientificAudit', requested), [
    'read',
    'glob',
    'grep',
    'find',
    'inspect_dataset',
    'write',
    'edit',
    'bash'
  ])
  assert.deepEqual(filterAgentDeclaredToolsForRole('PlanInspect', requested), [
    'read',
    'glob',
    'grep',
    'find',
    'inspect_dataset'
  ])
})

test('audit scratch guard allows scripts in scratchDir and blocks project writes, relative escapes, URLs, and symlinks', () => {
  const projectDir = mkdtempSync(join(tmpdir(), 'phi-audit-project-'))
  const scratchDir = createAuditScratchDir(`test-${Date.now()}`)
  try {
    writeFileSync(join(projectDir, 'results.csv'), 'gene,fc\nTP53,2.5\nEGFR,-1.5\n', 'utf8')
    const nestedDir = join(scratchDir, 'scripts')
    mkdirSync(nestedDir, { recursive: true })

    // Allowed: direct and nested paths inside scratchDir
    assert.equal(
      auditScratchBlockReason(
        'write',
        { path: join(scratchDir, 'verify.py') },
        { scratchDir, cwd: projectDir }
      ),
      undefined
    )
    assert.equal(
      auditScratchBlockReason(
        'edit',
        { path: join(nestedDir, 'recompute.R') },
        { scratchDir, cwd: projectDir }
      ),
      undefined
    )

    // Blocked: project workspace writes (relative and absolute)
    assert.ok(
      auditScratchBlockReason('write', { path: 'results.csv' }, { scratchDir, cwd: projectDir })
    )
    assert.ok(
      auditScratchBlockReason(
        'edit',
        { path: join(projectDir, 'results.csv') },
        { scratchDir, cwd: projectDir }
      )
    )

    // Blocked: parent traversal escape out of scratchDir
    assert.ok(
      auditScratchBlockReason(
        'write',
        { path: join(scratchDir, '..', 'escape.txt') },
        { scratchDir, cwd: projectDir }
      )
    )

    // Blocked: internal URL writes (e.g. xd://)
    assert.ok(
      auditScratchBlockReason(
        'write',
        { path: 'xd://capability_install' },
        { scratchDir, cwd: projectDir }
      )
    )

    // Blocked: symlink inside scratchDir pointing to projectDir
    const evilLink = join(scratchDir, 'link-to-project')
    symlinkSync(projectDir, evilLink)
    assert.equal(
      isPathInsideAuditScratch(join(evilLink, 'results.csv'), scratchDir, projectDir),
      false
    )
    assert.ok(
      auditScratchBlockReason(
        'write',
        { path: join(evilLink, 'results.csv') },
        { scratchDir, cwd: projectDir }
      )
    )

    // Allowed & practical: write a real verification script inside scratchDir and execute it against read-only project CSV
    const verifyScript = join(scratchDir, 'verify.mjs')
    writeFileSync(
      verifyScript,
      `import { readFileSync } from 'node:fs'\nconst lines = readFileSync(${JSON.stringify(join(projectDir, 'results.csv'))}, 'utf8').trim().split('\\n').slice(1)\nconst sum = lines.reduce((acc, line) => acc + Number(line.split(',')[1]), 0)\nconsole.log(JSON.stringify({ rows: lines.length, sum }))\n`,
      'utf8'
    )
    const stdout = execFileSync(process.execPath, [verifyScript], { encoding: 'utf8' }).trim()
    assert.deepEqual(JSON.parse(stdout), { rows: 2, sum: 1 })
  } finally {
    rmSync(projectDir, { recursive: true, force: true })
    rmSync(scratchDir, { recursive: true, force: true })
  }
})

test('buildAuditScratchEnv and createAuditScratchGuardExtension inject full pollution-suppression env on bash', () => {
  const scratchDir = createAuditScratchDir(`ext-${Date.now()}`)
  const projectDir = mkdtempSync(join(tmpdir(), 'phi-audit-ext-'))
  try {
    assert.deepEqual(buildAuditScratchEnv(scratchDir), {
      PHI_AUDIT_SCRATCH_DIR: scratchDir,
      TMPDIR: scratchDir,
      TEMP: scratchDir,
      TMP: scratchDir,
      PYTHONDONTWRITEBYTECODE: '1'
    })

    let toolCallHandler:
      ((event: { toolName: string; input: Record<string, unknown> }) => unknown) | undefined
    const ext = createAuditScratchGuardExtension({
      scratchDir,
      cwd: projectDir,
      injectBashEnv: true
    })
    ext({
      on: (_event: string, fn: typeof toolCallHandler) => {
        toolCallHandler = fn
      }
    } as never)

    const blocked = toolCallHandler!({
      toolName: 'write',
      input: { path: join(projectDir, 'report.md'), content: 'tampered' }
    }) as { block?: boolean; reason?: string } | undefined
    assert.equal(blocked?.block, true)
    assert.match(blocked?.reason ?? '', /strictly read-only/)

    const bashEvent = { toolName: 'bash', input: { command: 'echo "$PHI_AUDIT_SCRATCH_DIR"' } }
    const bashResult = toolCallHandler!(bashEvent)
    assert.equal(bashResult, undefined)
    const cmd = String(bashEvent.input.command)
    assert.match(cmd, /export PHI_AUDIT_SCRATCH_DIR=/)
    assert.match(cmd, /export TMPDIR=/)
    assert.match(cmd, /export TEMP=/)
    assert.match(cmd, /export TMP=/)
    assert.match(cmd, /export PYTHONDONTWRITEBYTECODE='1'/)

    // Skips re-injection if command already exports PHI_AUDIT_SCRATCH_DIR=
    const alreadyInjected = {
      toolName: 'bash',
      input: { command: `export PHI_AUDIT_SCRATCH_DIR='${scratchDir}'\npython3 -V` }
    }
    toolCallHandler!(alreadyInjected)
    assert.equal(
      alreadyInjected.input.command,
      `export PHI_AUDIT_SCRATCH_DIR='${scratchDir}'\npython3 -V`
    )
  } finally {
    rmSync(projectDir, { recursive: true, force: true })
    rmSync(scratchDir, { recursive: true, force: true })
  }
})

test('pruneStaleAuditScratchDirs enforces TTL and maxEntries while preserving fresh dirs and excludeDir', () => {
  assert.equal(DEFAULT_AUDIT_SCRATCH_TTL_MS, 24 * 60 * 60 * 1000)
  assert.equal(DEFAULT_AUDIT_SCRATCH_MAX_DIRS, 50)

  const rootDir = mkdtempSync(join(tmpdir(), 'phi-audit-prune-'))
  try {
    const nowMs = 1_700_000_000_000
    const hourMs = 60 * 60 * 1000
    const makeAgedDir = (name: string, ageMs: number): string => {
      const dir = join(rootDir, name)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'tmp.txt'), name, 'utf8')
      const mtime = new Date(nowMs - ageMs)
      utimesSync(dir, mtime, mtime)
      return dir
    }

    const expiredOld = makeAgedDir('expired-old', 30 * hourMs)
    const expiredExcluded = makeAgedDir('expired-excluded', 48 * hourMs)
    const freshOldest = makeAgedDir('fresh-1-oldest', 10 * hourMs)
    const freshMid = makeAgedDir('fresh-2-mid', 5 * hourMs)
    const freshNewest = makeAgedDir('fresh-3-newest', 1 * hourMs)
    const strayFile = join(rootDir, 'keep-file.txt')
    writeFileSync(strayFile, 'untouched', 'utf8')

    // TTL = 24h removes expiredOld; remaining dirs = 4 (expiredExcluded + 3 fresh);
    // maxEntries = 3 removes freshOldest (oldest non-excluded), preserving expiredExcluded & 2 newest.
    const deleted = pruneStaleAuditScratchDirs({
      rootDir,
      nowMs,
      maxAgeMs: 24 * hourMs,
      maxEntries: 3,
      excludeDir: expiredExcluded
    })

    assert.equal(deleted, 2)
    assert.equal(existsSync(expiredOld), false)
    assert.equal(existsSync(freshOldest), false)
    assert.equal(existsSync(expiredExcluded), true)
    assert.equal(existsSync(freshMid), true)
    assert.equal(existsSync(freshNewest), true)
    assert.equal(existsSync(strayFile), true)
  } finally {
    rmSync(rootDir, { recursive: true, force: true })
  }
})

test('captureWorkspaceDriftSnapshot and detectWorkspaceDrift track cwd mutations, ignore .git/node_modules, and ignore auditScratchDir writes', () => {
  const projectDir = mkdtempSync(join(tmpdir(), 'phi-audit-drift-proj-'))
  const scratchDir = createAuditScratchDir(`drift-${Date.now()}`)
  try {
    mkdirSync(join(projectDir, '.git', 'objects'), { recursive: true })
    mkdirSync(join(projectDir, 'node_modules', 'pkg'), { recursive: true })
    mkdirSync(join(projectDir, 'sub'), { recursive: true })
    writeFileSync(join(projectDir, 'keep.txt'), 'original\n', 'utf8')
    writeFileSync(join(projectDir, 'edit-me.txt'), 'v1\n', 'utf8')
    writeFileSync(join(projectDir, 'sub', 'remove-me.txt'), 'bye\n', 'utf8')
    writeFileSync(join(projectDir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8')
    writeFileSync(
      join(projectDir, 'node_modules', 'pkg', 'index.js'),
      'module.exports = 1\n',
      'utf8'
    )

    const before = captureWorkspaceDriftSnapshot(projectDir)
    assert.equal(before.truncated, false)

    // Writes only inside auditScratchDir + ignored dirs (.git / node_modules) must report no drift
    writeFileSync(join(scratchDir, 'verify.py'), 'print("ok")\n', 'utf8')
    writeFileSync(join(projectDir, '.git', 'index.lock'), 'lock\n', 'utf8')
    writeFileSync(
      join(projectDir, 'node_modules', 'pkg', 'extra.js'),
      'module.exports = 2\n',
      'utf8'
    )

    const cleanReport = detectWorkspaceDrift(before, projectDir)
    assert.deepEqual(cleanReport, {
      drifted: false,
      added: [],
      modified: [],
      removed: [],
      truncated: false
    })

    // Mutations inside projectDir are deterministically detected and sorted
    writeFileSync(join(projectDir, 'added-a.txt'), 'new a\n', 'utf8')
    writeFileSync(join(projectDir, 'sub', 'added-b.txt'), 'new b\n', 'utf8')
    writeFileSync(join(projectDir, 'edit-me.txt'), 'v2-longer-content\n', 'utf8')
    unlinkSync(join(projectDir, 'sub', 'remove-me.txt'))

    const dirtyReport = detectWorkspaceDrift(before, projectDir)
    assert.equal(dirtyReport.drifted, true)
    assert.deepEqual(dirtyReport.added, ['added-a.txt', 'sub/added-b.txt'])
    assert.deepEqual(dirtyReport.modified, ['edit-me.txt'])
    assert.deepEqual(dirtyReport.removed, ['sub/remove-me.txt'])
    assert.equal(dirtyReport.truncated, false)
  } finally {
    rmSync(projectDir, { recursive: true, force: true })
    rmSync(scratchDir, { recursive: true, force: true })
  }
})

type ToolCallHandler = (event: {
  toolCallId: string
  toolName: string
  input: Record<string, unknown>
}) => Promise<unknown> | unknown

async function runExtensionChain(
  factories: Array<(pi: never) => Promise<void> | void>,
  event: { toolCallId: string; toolName: string; input: Record<string, unknown> }
): Promise<unknown> {
  for (const factory of factories) {
    let handler: ToolCallHandler | undefined
    await factory({
      on(name: string, fn: ToolCallHandler) {
        if (name === 'tool_call') handler = fn
      }
    } as never)
    if (!handler) continue
    const result = await handler(event)
    if (result !== undefined) return result
  }
  return undefined
}

function makeApprovalHost(
  onRequest: (request: PhiExtensionToolApprovalRequest) => Promise<unknown>
): PhiExtensionHost {
  return {
    nextActionSuggestionsEnabled: async () => false,
    planModeActive: () => false,
    planExecuteModeActive: () => false,
    proposePlanSteps: async () => ({ content: [] }),
    requestToolApproval: onRequest,
    browserApprovalInput: (_id, input) => input,
    markBrowserTextDenied: () => undefined,
    fallbackReadiness: () => ({ allowed: true, failures: 0 }),
    environmentBinding: () => undefined,
    hostEnvironment: () => ({})
  }
}

test('projectToolBoundaryDecision + auditScratchBlockReason allow scratchDir write/edit/bash in projectBound sessions and block everything else', async () => {
  const projectDir = mkdtempSync(join(tmpdir(), 'phi-audit-pb-proj-'))
  const agentDir = mkdtempSync(join(tmpdir(), 'phi-audit-pb-agent-'))
  const sharedRoDir = mkdtempSync(join(tmpdir(), 'phi-audit-pb-ro-'))
  const scratchDir = createAuditScratchDir(`pb-${Date.now()}`)
  const unrelatedDir = join(parse(projectDir).root, 'phi-audit-pb-other')
  try {
    const verifyScript = join(scratchDir, 'verify.py')
    const outFile = join(scratchDir, 'out.json')
    const projectFile = join(projectDir, 'results.csv')
    const unrelatedFile = join(unrelatedDir, 'other-file.py')

    // 1. write / edit inside scratchDir: ALLOWED by both projectToolBoundaryDecision and auditScratchBlockReason
    for (const toolName of ['write', 'edit'] as const) {
      assert.deepEqual(
        projectToolBoundaryDecision(
          projectDir,
          toolName,
          { path: verifyScript },
          agentDir,
          undefined,
          [scratchDir]
        ),
        { allowed: true }
      )
      assert.equal(
        auditScratchBlockReason(toolName, { path: verifyScript }, { scratchDir, cwd: projectDir }),
        undefined
      )
    }

    // 2. write / edit inside cwd: BLOCKED by auditScratchBlockReason
    for (const toolName of ['write', 'edit'] as const) {
      assert.ok(
        auditScratchBlockReason(toolName, { path: projectFile }, { scratchDir, cwd: projectDir })
      )
    }

    // 3. write / edit outside both cwd and scratchDir: BLOCKED by both
    for (const toolName of ['write', 'edit'] as const) {
      const boundary = projectToolBoundaryDecision(
        projectDir,
        toolName,
        { path: unrelatedFile },
        agentDir,
        undefined,
        [scratchDir]
      )
      assert.equal(boundary.allowed, false)
      assert.equal(!boundary.allowed && boundary.approvable, false)
      assert.ok(
        auditScratchBlockReason(toolName, { path: unrelatedFile }, { scratchDir, cwd: projectDir })
      )
    }

    // 4. Protected home config paths are NEVER allowed even if passed in extraAllowedWriteRoots
    for (const dangerousRoot of [homedir(), join(homedir(), '.ssh'), join(homedir(), '.phi')]) {
      const target = join(dangerousRoot, 'test-target')
      const decision = projectToolBoundaryDecision(
        projectDir,
        'write',
        { path: target },
        agentDir,
        undefined,
        [dangerousRoot]
      )
      assert.equal(decision.allowed, false)
    }

    // 5. Shared reference root mutation stays hard-denied even if also in extraAllowedWriteRoots
    const sharedMutation = projectToolBoundaryDecision(
      projectDir,
      'write',
      { path: join(sharedRoDir, 'tamper.fa') },
      agentDir,
      [sharedRoDir],
      [sharedRoDir]
    )
    assert.equal(sharedMutation.allowed, false)
    assert.equal(!sharedMutation.allowed && sharedMutation.approvable, false)

    // 6. bash with injected PHI_AUDIT_SCRATCH_DIR + TMPDIR + verify script (plus cd/redirect/cwd inside scratchDir) is ALLOWED without approval
    const envExports = Object.entries(buildAuditScratchEnv(scratchDir))
      .map(([key, value]) => `export ${key}='${value}'`)
      .join('\n')
    const injectedCmd = `${envExports}\npython "$PHI_AUDIT_SCRATCH_DIR/verify.py" > ${outFile}`
    assert.deepEqual(
      projectToolBoundaryDecision(
        projectDir,
        'bash',
        { command: injectedCmd },
        agentDir,
        undefined,
        [scratchDir]
      ),
      { allowed: true }
    )
    assert.deepEqual(
      projectToolBoundaryDecision(
        projectDir,
        'bash',
        { command: `cd ${scratchDir} && python verify.py > ${outFile}` },
        agentDir,
        undefined,
        [scratchDir]
      ),
      { allowed: true }
    )
    assert.deepEqual(
      projectToolBoundaryDecision(
        projectDir,
        'bash',
        { cwd: scratchDir, command: 'python verify.py' },
        agentDir,
        undefined,
        [scratchDir]
      ),
      { allowed: true }
    )

    // 7. bash referencing an unrelated outside path still triggers outside-project gate
    for (const outsideCmd of [
      `${envExports}\ncat /etc/hosts`,
      `${envExports}\npython ${unrelatedFile}`
    ]) {
      const gated = projectToolBoundaryDecision(
        projectDir,
        'bash',
        { command: outsideCmd },
        agentDir,
        undefined,
        [scratchDir]
      )
      assert.equal(gated.allowed, false)
      assert.equal(!gated.allowed && gated.approvable, true)
    }

    // 8. End-to-end extension chain (createAuditScratchGuardExtension + createSpecialistExtensions with projectBound: true)
    const approvalRequests: PhiExtensionToolApprovalRequest[] = []
    const config: PhiExtensionConfig = {
      cwd: projectDir,
      agentDir,
      projectBound: true,
      enableToolApproval: false,
      sessionId: 'parent-session',
      agentRunId: 'audit-run-1',
      useBrowserTextVault: false,
      extraAllowedWriteRoots: [scratchDir],
      phiAgents: []
    }
    const factories = [
      createAuditScratchGuardExtension({
        scratchDir,
        cwd: projectDir,
        injectBashEnv: true
      }),
      ...createSpecialistExtensions(
        config,
        makeApprovalHost(async (req) => {
          approvalRequests.push(req)
          return { block: true, reason: 'User denied tool execution' }
        })
      )
    ]

    // write inside scratchDir succeeds with 0 approval prompts
    assert.equal(
      await runExtensionChain(factories, {
        toolCallId: 'w-scratch',
        toolName: 'write',
        input: { path: verifyScript, content: 'print(1)\n' }
      }),
      undefined
    )
    // write inside projectDir is blocked by scratch guard with 0 approval prompts
    const blockedProjectWrite = (await runExtensionChain(factories, {
      toolCallId: 'w-project',
      toolName: 'write',
      input: { path: projectFile, content: 'bad' }
    })) as { block?: boolean; reason?: string }
    assert.equal(blockedProjectWrite?.block, true)
    assert.match(blockedProjectWrite?.reason ?? '', /strictly read-only/)

    // bash inside scratchDir (after env injection) succeeds with 0 approval prompts
    const bashEvent = {
      toolCallId: 'b-scratch',
      toolName: 'bash',
      input: { command: 'python "$PHI_AUDIT_SCRATCH_DIR/verify.py"' } as Record<string, unknown>
    }
    assert.equal(await runExtensionChain(factories, bashEvent), undefined)
    assert.match(String(bashEvent.input.command), /export PHI_AUDIT_SCRATCH_DIR=/)
    assert.equal(approvalRequests.length, 0)

    // bash touching unrelated outside path still prompts for outside-project approval
    const outsideBash = (await runExtensionChain(factories, {
      toolCallId: 'b-outside',
      toolName: 'bash',
      input: { command: 'cat /etc/hosts' }
    })) as { block?: boolean }
    assert.equal(outsideBash?.block, true)
    assert.equal(approvalRequests.length, 1)
    assert.equal(approvalRequests[0]?.outsideProject, '/etc/hosts')
  } finally {
    rmSync(projectDir, { recursive: true, force: true })
    rmSync(agentDir, { recursive: true, force: true })
    rmSync(sharedRoDir, { recursive: true, force: true })
    rmSync(scratchDir, { recursive: true, force: true })
    rmSync(unrelatedDir, { recursive: true, force: true })
  }
})

test('pruneStaleAuditScratchDirsAsync cleans up expired and excess directories asynchronously while protecting excludeDir', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'phi-audit-prune-async-'))
  try {
    const nowMs = 1_700_000_000_000
    const hourMs = 60 * 60 * 1000
    const makeAgedDir = (name: string, ageMs: number): string => {
      const dir = join(rootDir, name)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'tmp.txt'), name, 'utf8')
      const mtime = new Date(nowMs - ageMs)
      utimesSync(dir, mtime, mtime)
      return dir
    }

    const expiredOld = makeAgedDir('expired-old', 30 * hourMs)
    const expiredExcluded = makeAgedDir('expired-excluded', 48 * hourMs)
    const freshOldest = makeAgedDir('fresh-1-oldest', 10 * hourMs)
    const freshMid = makeAgedDir('fresh-2-mid', 5 * hourMs)
    const freshNewest = makeAgedDir('fresh-3-newest', 1 * hourMs)
    const strayFile = join(rootDir, 'keep-file.txt')
    writeFileSync(strayFile, 'untouched', 'utf8')

    const deleted = await pruneStaleAuditScratchDirsAsync({
      rootDir,
      nowMs,
      maxAgeMs: 24 * hourMs,
      maxEntries: 3,
      excludeDir: expiredExcluded
    })

    assert.equal(deleted, 2)
    assert.equal(existsSync(expiredOld), false)
    assert.equal(existsSync(freshOldest), false)
    assert.equal(existsSync(expiredExcluded), true)
    assert.equal(existsSync(freshMid), true)
    assert.equal(existsSync(freshNewest), true)
    assert.equal(existsSync(strayFile), true)
  } finally {
    rmSync(rootDir, { recursive: true, force: true })
  }
})

test('createAgentRunner appends [Audit Boundary Warning] when session.getAuditWorkspaceDrift reports drift', async () => {
  const makeSession = (
    drift: ReturnType<NonNullable<AgentSessionLike['getAuditWorkspaceDrift']>>
  ): AgentSessionLike => ({
    subscribe: () => () => undefined,
    prompt: async () => undefined,
    abort: async () => undefined,
    dispose: async () => undefined,
    getAuditWorkspaceDrift: () => drift,
    getLastAssistantMessage: () => ({
      stopReason: 'stop',
      content: [{ type: 'text', text: 'Audit verdict: verified.' }]
    })
  })

  const driftedRunner = createAgentRunner({
    agent: 'ScientificAudit',
    createSession: async () =>
      makeSession({
        drifted: true,
        added: ['unexpected.tmp'],
        modified: ['results.csv'],
        removed: [],
        truncated: false
      })
  })
  const driftedResult = await driftedRunner({ task: 'Verify results.csv' })
  assert.match(driftedResult.text, /^Audit verdict: verified\./)
  assert.match(
    driftedResult.text,
    /\[Audit Boundary Warning\] Unexpected project workspace changes were detected during ScientificAudit \(added=1, modified=1, removed=0\): unexpected\.tmp, results\.csv\./
  )

  const cleanRunner = createAgentRunner({
    agent: 'ScientificAudit',
    createSession: async () =>
      makeSession({
        drifted: false,
        added: [],
        modified: [],
        removed: [],
        truncated: false
      })
  })
  const cleanResult = await cleanRunner({ task: 'Verify results.csv' })
  assert.equal(cleanResult.text, 'Audit verdict: verified.')
})

test('createAgentRunner steers ScientificAudit once when tool-call or time soft wrap-up budget is reached', async () => {
  // 1. Tool-call threshold triggers a single wrap-up steer
  const toolSteers: string[] = []
  let emitEvent: ((event: never) => void) | undefined
  const toolBudgetRunner = createAgentRunner({
    agent: 'ScientificAudit',
    softWrapUpToolCalls: 3,
    softWrapUpMs: 60_000,
    createSession: async () => ({
      subscribe: (listener) => {
        emitEvent = listener as (event: never) => void
        return () => {
          emitEvent = undefined
        }
      },
      prompt: async () => {
        for (let i = 1; i <= 5; i += 1) {
          emitEvent?.({
            type: 'tool_execution_start',
            toolCallId: `tc-${i}`,
            toolName: 'bash',
            args: { command: `echo ${i}` }
          } as never)
          emitEvent?.({
            type: 'tool_execution_end',
            toolCallId: `tc-${i}`,
            toolName: 'bash',
            result: { content: [{ type: 'text', text: `${i}` }] },
            isError: false
          } as never)
        }
      },
      steer: async (text) => {
        toolSteers.push(text)
      },
      abort: async () => undefined,
      dispose: async () => undefined,
      getLastAssistantMessage: () => ({
        stopReason: 'stop',
        content: [{ type: 'text', text: 'Final audit report.' }]
      })
    })
  })
  const toolResult = await toolBudgetRunner({ task: 'Audit analysis' })
  assert.equal(toolResult.toolCalls, 5)
  assert.equal(toolSteers.length, 1)
  assert.match(toolSteers[0]!, /Audit budget reached/)

  // 2. Time threshold triggers a single wrap-up steer
  const timeSteers: string[] = []
  const timeBudgetRunner = createAgentRunner({
    agent: 'ScientificAudit',
    softWrapUpMs: 15,
    softWrapUpToolCalls: 99,
    createSession: async () => ({
      subscribe: () => () => undefined,
      prompt: async () => {
        await new Promise((resolve) => setTimeout(resolve, 45))
      },
      steer: async (text) => {
        timeSteers.push(text)
      },
      abort: async () => undefined,
      dispose: async () => undefined,
      getLastAssistantMessage: () => ({
        stopReason: 'stop',
        content: [{ type: 'text', text: 'Final audit report.' }]
      })
    })
  })
  await timeBudgetRunner({ task: 'Audit analysis' })
  assert.equal(timeSteers.length, 1)
  assert.match(timeSteers[0]!, /Audit budget reached/)

  // 3. Non-audit agents do not receive the default audit wrap-up steer
  const wrapperSteers: string[] = []
  let wrapperEmit: ((event: never) => void) | undefined
  const wrapperRunner = createAgentRunner({
    agent: 'Wrapper',
    createSession: async () => ({
      subscribe: (listener) => {
        wrapperEmit = listener as (event: never) => void
        return () => {
          wrapperEmit = undefined
        }
      },
      prompt: async () => {
        for (let i = 1; i <= 20; i += 1) {
          wrapperEmit?.({
            type: 'tool_execution_start',
            toolCallId: `w-${i}`,
            toolName: 'bash',
            args: { command: `echo ${i}` }
          } as never)
        }
      },
      steer: async (text) => {
        wrapperSteers.push(text)
      },
      abort: async () => undefined,
      dispose: async () => undefined,
      getLastAssistantMessage: () => ({
        stopReason: 'stop',
        content: [{ type: 'text', text: 'Done.' }]
      })
    })
  })
  await wrapperRunner({ task: 'Run pipeline' })
  assert.equal(wrapperSteers.length, 0)
})

test('createProcessOwnershipExtension composes ScientificAudit scratch env into returned { input } without dropping ownership or scratch vars', async () => {
  const scratchDir = '/tmp/phi-audit-runs/run-env-compose'
  const extraEnv = buildAuditScratchEnv(scratchDir)
  const factory = createProcessOwnershipExtension(
    { sessionId: 'sess-123', agentRunId: 'run-456' },
    { extraEnv }
  )
  const handlers: Array<(event: { toolName: string; input: unknown }) => unknown> = []
  factory({
    on: (eventName: string, handler: (event: { toolName: string; input: unknown }) => unknown) => {
      if (eventName === 'tool_call') handlers.push(handler)
    }
  } as never)

  assert.equal(handlers.length, 1)
  const originalInput = { command: 'echo "$PHI_AUDIT_SCRATCH_DIR" && python3 -c "print(1)"' }
  const result = handlers[0]!({ toolName: 'bash', input: originalInput }) as {
    input?: { command?: string }
  }
  assert.ok(result?.input?.command, 'expected returned { input } with rewritten command')
  const cmd = result.input.command
  assert.match(cmd, /export PHI_AUDIT_SCRATCH_DIR='\/tmp\/phi-audit-runs\/run-env-compose'/)
  assert.match(cmd, /export TMPDIR='\/tmp\/phi-audit-runs\/run-env-compose'/)
  assert.match(cmd, /export PYTHONDONTWRITEBYTECODE='1'/)
  assert.match(cmd, /export PHI_OWNER_SESSION_ID='sess-123'/)
  assert.match(cmd, /export PHI_OWNER_AGENT_RUN_ID='run-456'/)
  assert.ok(cmd.endsWith(originalInput.command))
  // Original input must remain untouched (OMP emitToolCall keeps returned { input })
  assert.equal(originalInput.command, 'echo "$PHI_AUDIT_SCRATCH_DIR" && python3 -c "print(1)"')
})
