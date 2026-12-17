import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import { readAppSettings, updateAppSettings } from '../src/main/agent/app-settings'
import { formatToolPolicyDenyReason } from '../src/main/agent/engine/phi-extension/extensions/tool-approval'
import { decideToolPolicyWithRealPath } from '../src/main/agent/engine/phi-extension/lib/project-boundary'
import { buildSessionToolPolicySnapshot } from '../src/main/agent/session/session-policy-snapshot'
import { PermissionSettingsSection } from '../src/renderer/src/components/PermissionView'
import {
  sessionCreateParamsSchema,
  sessionPolicySetParamsSchema,
  toolPolicySnapshotSchema
} from '../src/shared/kernel-protocol/methods'
import {
  decideToolPolicy,
  isValidToolPolicySnapshot,
  type GlobalSecurityPolicy,
  type ToolPolicySnapshot
} from '../src/shared/tool-policy'

function makeSnapshot(
  permissionMode: 'ask' | 'auto' | 'full',
  globalRules?: GlobalSecurityPolicy
): ToolPolicySnapshot {
  return {
    version: 1,
    permissionMode,
    projectRoot: '/workspace/proj',
    toolClassifications: {},
    ...(globalRules ? { globalRules } : {})
  }
}

test('global commandDenylist denies matching commands in ask, auto, and full modes', () => {
  const rules: GlobalSecurityPolicy = {
    commandDenylist: ['rm -rf', 'git push *--force*'],
    commandAllowlist: ['rm -rf', 'git push'],
    protectedPaths: []
  }

  for (const mode of ['ask', 'auto', 'full'] as const) {
    const snapshot = makeSnapshot(mode, rules)
    const direct = decideToolPolicy(snapshot, {
      toolName: 'bash',
      input: { command: 'rm -rf ./build' }
    })
    assert.deepEqual(direct, { action: 'deny', reason: 'global_command_denylist' })

    const chained = decideToolPolicy(snapshot, {
      toolName: 'bash',
      input: { command: 'echo ok && sudo rm -rf /tmp/foo' }
    })
    assert.deepEqual(chained, { action: 'deny', reason: 'global_command_denylist' })

    const wildcard = decideToolPolicy(snapshot, {
      toolName: 'bash',
      input: { command: 'git push origin main --force-with-lease' }
    })
    assert.deepEqual(wildcard, { action: 'deny', reason: 'global_command_denylist' })
  }
})

test('global protectedPaths blocks writes/shell in all modes and asks on read in ask/auto', () => {
  const rules: GlobalSecurityPolicy = {
    commandDenylist: [],
    commandAllowlist: ['cat'],
    protectedPaths: ['~/.ssh', '/data/raw', '.env', '*.pem']
  }

  for (const mode of ['ask', 'auto', 'full'] as const) {
    const snapshot = makeSnapshot(mode, rules)
    assert.deepEqual(
      decideToolPolicy(snapshot, {
        toolName: 'write',
        input: { path: '/workspace/proj/.env', content: 'SECRET=1' },
        cwd: '/workspace/proj',
        homeDir: '/Users/alice'
      }),
      { action: 'deny', reason: 'global_protected_path' }
    )

    assert.deepEqual(
      decideToolPolicy(snapshot, {
        toolName: 'bash',
        input: { command: 'cat /data/raw/sample.fastq' },
        cwd: '/workspace/proj',
        homeDir: '/Users/alice'
      }),
      { action: 'deny', reason: 'global_protected_path' }
    )
  }

  // Read-only file tools ask in ask & auto, allowed in full
  for (const mode of ['ask', 'auto'] as const) {
    const snapshot = makeSnapshot(mode, rules)
    assert.deepEqual(
      decideToolPolicy(snapshot, {
        toolName: 'read',
        input: { path: '/Users/alice/.ssh/id_rsa' },
        cwd: '/workspace/proj',
        homeDir: '/Users/alice'
      }),
      { action: 'ask', kind: 'high_risk', reason: 'global_protected_path' }
    )

    assert.deepEqual(
      decideToolPolicy(snapshot, {
        toolName: 'read',
        input: { path: '/workspace/proj/keys/prod.pem' },
        cwd: '/workspace/proj',
        homeDir: '/Users/alice'
      }),
      { action: 'ask', kind: 'high_risk', reason: 'global_protected_path' }
    )
  }

  assert.equal(
    decideToolPolicy(makeSnapshot('full', rules), {
      toolName: 'read',
      input: { path: '/workspace/proj/.env' },
      cwd: '/workspace/proj',
      homeDir: '/Users/alice'
    }).action,
    'allow'
  )
})

test('global commandAllowlist auto-allows safe in-project commands in ask mode only and blocks escapes', () => {
  const rules: GlobalSecurityPolicy = {
    commandDenylist: [],
    commandAllowlist: ['git status', 'pytest'],
    protectedPaths: []
  }
  const snapshot = makeSnapshot('ask', rules)

  assert.deepEqual(
    decideToolPolicy(snapshot, {
      toolName: 'bash',
      input: { command: 'git status && pytest tests/unit' },
      risk: { level: 'safe', reasons: [] }
    }),
    { action: 'allow', reason: 'global_command_allowlist' }
  )

  // Unlisted second segment must NOT be auto-allowed
  assert.equal(
    decideToolPolicy(snapshot, {
      toolName: 'bash',
      input: { command: 'git status && curl https://evil.example' },
      risk: { level: 'moderate', reasons: [] }
    }).action,
    'ask'
  )

  // Command substitution, redirection, and sudo must NOT be auto-allowed
  for (const unsafe of [
    'git status $(whoami)',
    'git status `whoami`',
    'git status > out.txt',
    'sudo git status'
  ]) {
    assert.equal(
      decideToolPolicy(snapshot, {
        toolName: 'bash',
        input: { command: unsafe },
        risk: { level: 'moderate', reasons: [] }
      }).action,
      'ask',
      `Expected ask for unsafe command: ${unsafe}`
    )
  }

  // High risk or outside-project still requires approval
  assert.equal(
    decideToolPolicy(snapshot, {
      toolName: 'bash',
      input: { command: 'pytest' },
      risk: { level: 'high', reasons: ['destructive_delete'] }
    }).action,
    'ask'
  )

  assert.equal(
    decideToolPolicy(snapshot, {
      toolName: 'bash',
      input: { command: 'pytest' },
      outsideProject: '/other/dir',
      risk: { level: 'moderate', reasons: [] }
    }).action,
    'ask'
  )
})

test('isValidToolPolicySnapshot validates globalRules shape strictly', () => {
  assert.equal(
    isValidToolPolicySnapshot(
      makeSnapshot('ask', {
        commandDenylist: ['rm -rf'],
        commandAllowlist: ['git status'],
        protectedPaths: ['.env']
      })
    ),
    true
  )

  assert.equal(
    isValidToolPolicySnapshot({
      ...makeSnapshot('ask'),
      globalRules: { commandDenylist: [123], commandAllowlist: [], protectedPaths: [] }
    }),
    false
  )
})

test('app-settings persists and normalizes defaultProjectPermissionMode and globalSecurityPolicy', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phi-sec-policy-'))
  try {
    const initial = readAppSettings(dir)
    assert.equal(initial.defaultProjectPermissionMode, 'ask')
    assert.deepEqual(initial.globalSecurityPolicy, {
      commandDenylist: [],
      commandAllowlist: [],
      protectedPaths: []
    })

    const updated = updateAppSettings(
      {
        defaultProjectPermissionMode: 'auto',
        globalSecurityPolicy: {
          commandDenylist: ['  rm -rf  ', '', 'rm -rf', 'git push --force'],
          commandAllowlist: ['pytest', '  pytest  '],
          protectedPaths: ['~/.ssh', '/data/raw']
        }
      },
      dir
    )
    assert.equal(updated.defaultProjectPermissionMode, 'auto')
    assert.deepEqual(updated.globalSecurityPolicy, {
      commandDenylist: ['rm -rf', 'git push --force'],
      commandAllowlist: ['pytest'],
      protectedPaths: ['~/.ssh', '/data/raw']
    })

    const reloaded = readAppSettings(dir)
    assert.equal(reloaded.defaultProjectPermissionMode, 'auto')
    assert.deepEqual(reloaded.globalSecurityPolicy, updated.globalSecurityPolicy)

    assert.throws(() => updateAppSettings({ defaultProjectPermissionMode: 'invalid' }, dir))
    assert.throws(() =>
      updateAppSettings({ globalSecurityPolicy: { commandDenylist: 'not-array' } }, dir)
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('PermissionSettingsSection hides empty approval banner, drops model/thinking controls, and renders global policy sections', () => {
  const html = renderToStaticMarkup(
    React.createElement(PermissionSettingsSection, {
      projects: [
        {
          id: 'p1',
          name: 'proj-alpha',
          location: { kind: 'local', path: '/tmp/alpha', realPath: '/tmp/alpha' },
          workingDirectory: '/tmp/alpha',
          workingDirectoryRealPath: '/tmp/alpha',
          permissionMode: 'auto',
          pathAvailable: true,
          createdAt: '2026-01-01T00:00:00Z'
        }
      ],
      pendingApproval: null,
      updatingProjectId: null,
      onUpdateProjectPermissionMode: () => undefined,
      onOpenApprovalSession: () => undefined,
      onRespondApproval: () => undefined,
      defaultProjectPermissionMode: 'ask',
      globalSecurityPolicy: {
        commandDenylist: ['rm -rf'],
        commandAllowlist: ['git status'],
        protectedPaths: ['~/.ssh']
      },
      onUpdateAppSettings: () => undefined
    })
  )

  assert.ok(!html.includes('当前没有待审批操作'), 'empty pending approval banner should be removed')
  assert.ok(!html.includes('No actions awaiting approval'))
  assert.ok(!html.includes('跟随全局模型'), 'default model select should be removed')
  assert.ok(!html.includes('思考等级'), 'reasoning level select should be removed')
  assert.ok(html.includes('rm -rf'))
  assert.ok(html.includes('git status'))
  assert.ok(html.includes('~/.ssh'))
  assert.ok(html.includes('proj-alpha'))
})

test('kernel protocol strict schemas accept and validate globalRules end-to-end', () => {
  const snapshot = makeSnapshot('auto', {
    commandDenylist: ['rm -rf'],
    commandAllowlist: ['git status'],
    protectedPaths: ['~/.ssh', '/data/raw']
  })
  const parsedSnapshot = toolPolicySnapshotSchema.parse(snapshot)
  assert.deepEqual(parsedSnapshot.globalRules, snapshot.globalRules)

  const parsedSet = sessionPolicySetParamsSchema.parse({ snapshot })
  assert.deepEqual(parsedSet.snapshot.globalRules, snapshot.globalRules)

  const parsedCreate = sessionCreateParamsSchema.parse({
    cwd: '/workspace/proj',
    model: { provider: 'openai', id: 'gpt-5' },
    sessionManager: { kind: 'memory' },
    policySnapshot: snapshot
  })
  assert.deepEqual(parsedCreate.policySnapshot?.globalRules, snapshot.globalRules)

  assert.throws(() =>
    toolPolicySnapshotSchema.parse({
      ...snapshot,
      globalRules: { commandDenylist: [''], commandAllowlist: [], protectedPaths: [] }
    })
  )
})

test('adversarial denylist anti-bypass: absolute paths, quotes, spaces, subshells, and nested shells', () => {
  const snapshot = makeSnapshot('full', {
    commandDenylist: ['rm -rf', 'git push --force'],
    commandAllowlist: [],
    protectedPaths: []
  })

  const bypassAttempts = [
    '/bin/rm -rf /tmp/x',
    '\\rm -rf /tmp/x',
    '"rm" -rf /tmp/x',
    "'rm' -rf /tmp/x",
    'rm   -rf /tmp/x',
    'rm\t-rf /tmp/x',
    '(rm -rf /tmp/x)',
    '{ rm -rf /tmp/x; }',
    'sudo -- rm -rf /tmp/x',
    'env -i FOO=1 /usr/bin/sudo -u root rm -rf /tmp/x',
    'bash -c "rm -rf /tmp/x"',
    'bash -e -c "rm -rf /tmp/x"',
    'sh --login -c "sh -c \'rm -rf /tmp/x\'"',
    'eval "rm -rf /tmp/x"',
    'echo $(rm -rf /tmp/x)',
    'echo `rm -rf /tmp/x`',
    'git   push   --force origin main'
  ]

  for (const command of bypassAttempts) {
    assert.deepEqual(
      decideToolPolicy(snapshot, { toolName: 'bash', input: { command } }),
      { action: 'deny', reason: 'global_command_denylist' },
      `Denylist must block bypass attempt: ${command}`
    )
  }
})

test('adversarial allowlist anti-bypass: input redirection, subshells, braces, and CR', () => {
  const snapshot = makeSnapshot('ask', {
    commandDenylist: [],
    commandAllowlist: ['git status', 'cat'],
    protectedPaths: []
  })

  for (const unsafe of [
    'cat < /etc/passwd',
    'cat <<EOF',
    'cat <<<secret',
    'cat <(cat /etc/passwd)',
    '(git status)',
    '{ git status; }',
    'git status\rrm -rf /'
  ]) {
    assert.equal(
      decideToolPolicy(snapshot, {
        toolName: 'bash',
        input: { command: unsafe },
        risk: { level: 'moderate', reasons: [] }
      }).action,
      'ask',
      `Allowlist must NOT auto-allow unsafe shell construct: ${unsafe}`
    )
  }
})

test('adversarial protectedPaths anti-bypass: cd-relative, bare filenames, read suffix, eval, and symlinks', () => {
  const rules: GlobalSecurityPolicy = {
    commandDenylist: [],
    commandAllowlist: [],
    protectedPaths: ['/data/raw', 'secrets.json', '~/.ssh']
  }
  const snapshot = makeSnapshot('full', rules)

  assert.deepEqual(
    decideToolPolicy(snapshot, {
      toolName: 'bash',
      input: { command: 'cd /data/raw && rm patient_ids.csv' },
      cwd: '/workspace/proj',
      homeDir: '/Users/alice'
    }),
    { action: 'deny', reason: 'global_protected_path' }
  )

  assert.deepEqual(
    decideToolPolicy(snapshot, {
      toolName: 'bash',
      input: { command: 'rm secrets.json' },
      cwd: '/workspace/proj',
      homeDir: '/Users/alice'
    }),
    { action: 'deny', reason: 'global_protected_path' }
  )

  assert.deepEqual(
    decideToolPolicy(makeSnapshot('auto', { ...rules, protectedPaths: ['id_rsa'] }), {
      toolName: 'read',
      input: { path: '/Users/alice/.ssh/id_rsa:1-20' },
      cwd: '/workspace/proj',
      homeDir: '/Users/alice'
    }),
    { action: 'ask', kind: 'high_risk', reason: 'global_protected_path' }
  )

  assert.deepEqual(
    decideToolPolicy(snapshot, {
      toolName: 'eval',
      input: { language: 'python', code: "open('/data/raw/patient.csv', 'w').write('x')" },
      cwd: '/workspace/proj',
      homeDir: '/Users/alice'
    }),
    { action: 'deny', reason: 'global_protected_path' }
  )

  const sandbox = mkdtempSync(join(tmpdir(), 'phi-global-symlink-'))
  try {
    const projectDir = join(sandbox, 'proj')
    const protectedDir = join(sandbox, 'vault')
    mkdirSync(projectDir, { recursive: true })
    mkdirSync(protectedDir, { recursive: true })
    writeFileSync(join(protectedDir, 'token.txt'), 'secret', 'utf8')
    const linkPath = join(projectDir, 'alias.txt')
    symlinkSync(join(protectedDir, 'token.txt'), linkPath)

    const realSnapshot: ToolPolicySnapshot = {
      version: 1,
      permissionMode: 'full',
      projectRoot: projectDir,
      toolClassifications: {},
      globalRules: {
        commandDenylist: [],
        commandAllowlist: [],
        protectedPaths: [protectedDir]
      }
    }
    assert.deepEqual(
      decideToolPolicyWithRealPath(realSnapshot, {
        toolName: 'write',
        input: { path: linkPath, content: 'pwned' },
        cwd: projectDir
      }),
      { action: 'deny', reason: 'global_protected_path' }
    )
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }
})

test('live globalRules update overrides stale params snapshot and formats clear deny guidance', () => {
  const staleSnapshot = makeSnapshot('auto', {
    commandDenylist: ['rm -rf'],
    commandAllowlist: [],
    protectedPaths: []
  })
  const cleared = buildSessionToolPolicySnapshot({
    logicalSessionId: 'sess-clear-test',
    params: {
      cwd: '/workspace/proj',
      policySnapshot: staleSnapshot
    },
    globalRules: {
      commandDenylist: [],
      commandAllowlist: [],
      protectedPaths: []
    }
  })
  assert.equal(cleared.globalRules, undefined)

  const denyMsg = formatToolPolicyDenyReason({
    decision: { action: 'deny', reason: 'global_command_denylist' },
    call: {
      toolName: 'bash',
      input: { command: 'rm -rf ./tmp' },
      risk: { level: 'moderate', reasons: [], summary: 'In-project bash command' }
    }
  })
  assert.match(denyMsg, /Global Command Denylist/)
  assert.doesNotMatch(denyMsg, /In-project bash command/)
})
