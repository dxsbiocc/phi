import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import { readAppSettings, updateAppSettings } from '../src/main/agent/app-settings'
import { PermissionSettingsSection } from '../src/renderer/src/components/PermissionView'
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
