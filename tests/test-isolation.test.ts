import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { isolatedTestEnvironment } from '../scripts/test-isolation.mjs'
import { runWithReportFile } from '../scripts/test-run-report.mjs'

test('test environment isolates profiles and does not evaluate unapproved inherited values', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'phi-isolation-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = {
    PATH: '/synthetic/bin',
    USER: 'fixture',
    LANG: 'en_US.UTF-8',
    HOME: '/synthetic/developer-home',
    XDG_CONFIG_HOME: '/synthetic/developer-config',
    PI_CODING_AGENT_DIR: '/synthetic/developer-agent',
    CODEX_HOME: '/synthetic/developer-codex',
    NODE_OPTIONS: '--require synthetic-user-file',
    BUN_OPTIONS: '--preload synthetic-user-file',
    OMP_AUTH_BROKER_URL: 'https://example.invalid',
    HTTPS_PROXY: 'https://example.invalid',
    PHI_RUNTIME_INTEGRATION: '1',
    PHI_TEST_MANAGED_PYTHON: '/synthetic/test-python',
    get COMMANDCODE_API_KEY(): string {
      throw new Error('an unapproved value must never be read')
    },
    get OMP_AUTH_BROKER_TOKEN(): string {
      throw new Error('an unapproved value must never be read')
    }
  }

  const environment = isolatedTestEnvironment(root, source)
  assert.equal(environment.PATH, source.PATH)
  assert.equal(environment.USER, 'fixture')
  assert.equal(environment.PHI_RUNTIME_INTEGRATION, '1')
  assert.equal(environment.PHI_TEST_MANAGED_PYTHON, '/synthetic/test-python')
  assert.equal(environment.PHI_OFFLINE, undefined)
  assert.equal(environment.HOME, join(root, 'home'))
  assert.equal(environment.USERPROFILE, environment.HOME)
  for (const key of ['XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'TMPDIR', 'APPDATA']) {
    assert.ok(environment[key].startsWith(root))
    assert.ok(existsSync(environment[key]))
  }
  for (const key of [
    'COMMANDCODE_API_KEY',
    'OMP_AUTH_BROKER_TOKEN',
    'OMP_AUTH_BROKER_URL',
    'HTTPS_PROXY',
    'PI_CODING_AGENT_DIR',
    'CODEX_HOME',
    'NODE_OPTIONS',
    'BUN_OPTIONS'
  ]) {
    assert.equal(environment[key], undefined, `${key} must not reach shared test children`)
  }
})

test('shared gate fails closed rather than forwarding an explicitly opted real OS password', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'phi-isolation-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  assert.throws(
    () =>
      isolatedTestEnvironment(root, {
        get PHI_SSH_BOOTSTRAP_E2E_PASSWORD(): string {
          throw new Error('password value read')
        }
      }),
    /shared test gate does not forward PHI_SSH_BOOTSTRAP_E2E_PASSWORD/
  )
})

test('gate subprocess receives a fresh home, no ambient synthetic key, and no provider binding', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'phi-isolation-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const fakeHome = join(root, 'synthetic-developer-home')
  mkdirSync(join(fakeHome, '.omp', 'agent'), { recursive: true })
  writeFileSync(join(fakeHome, '.omp', 'agent', 'synthetic-profile-marker'), 'fixture marker')
  const command = `
    const assert = require('node:assert/strict')
    const { existsSync } = require('node:fs')
    const { homedir } = require('node:os')
    const { join } = require('node:path')
    assert.equal(process.env.COMMANDCODE_API_KEY, undefined)
    assert.equal(process.env.OMP_AUTH_BROKER_URL, undefined)
    assert.equal(process.env.PI_CODING_AGENT_DIR, undefined)
    assert.equal(process.env.PHI_WIRE_EVIDENCE, '1')
    assert.equal(existsSync(join(homedir(), '.omp', 'agent', 'synthetic-profile-marker')), false)
    console.log('isolated fixture verified')
  `
  let output = ''
  const run = await runWithReportFile(['-e', command], {
    cwd: root,
    temporaryRoot: root,
    environment: {
      HOME: fakeHome,
      PI_CODING_AGENT_DIR: join(fakeHome, '.omp', 'agent'),
      COMMANDCODE_API_KEY: 'synthetic-secret-not-a-real-key',
      OMP_AUTH_BROKER_URL: 'https://example.invalid',
      PHI_WIRE_EVIDENCE: '1'
    },
    onOutput: (chunk: Buffer) => {
      output += chunk.toString('utf8')
    }
  })
  assert.equal(run.code, 0, output)
  assert.match(output, /isolated fixture verified/)
  assert.deepEqual(readdirSync(root), ['synthetic-developer-home'])
})

test('gate releases its isolated profile and report after synchronous and async spawn failures', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'phi-isolation-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const options = {
    cwd: root,
    temporaryRoot: root,
    environment: {},
    onOutput: () => undefined
  }
  await assert.rejects(runWithReportFile(['invalid\0argument'], options), /null bytes/)
  assert.deepEqual(readdirSync(root), [])
  const run = await runWithReportFile(['-e', 'process.exit(0)'], {
    ...options,
    cwd: join(root, 'missing-cwd')
  })
  assert.equal(run.code, 1)
  assert.deepEqual(readdirSync(root), [])
})
