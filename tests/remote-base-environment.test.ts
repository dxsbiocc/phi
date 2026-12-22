import assert from 'node:assert/strict'
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { resolveRemoteBaseEnvironment } from '../src/main/agent/remote-runtime/base-environment'

const linux = { platform: 'linux-x64' } as const

test('remote base environment keeps declared conda channels and dependencies', async () => {
  const resolved = await resolveRemoteBaseEnvironment(
    'phi:python@1',
    undefined,
    '/unused-agent',
    linux
  )
  assert.deepEqual(resolved.channels, ['conda-forge'])
  assert.ok(resolved.packages.includes('python=3.12'))
  assert.ok(resolved.packages.includes('pandas'))
  assert.ok(resolved.packages.includes('coreutils'))
  assert.ok(!resolved.packages.includes('nomkl'))

  const rResolved = await resolveRemoteBaseEnvironment('phi:r@1', undefined, '/unused-agent', linux)
  assert.deepEqual(rResolved.channels, ['conda-forge'])
  assert.ok(rResolved.packages.includes('r-base=4.4'))
  assert.ok(rResolved.packages.includes('r-tidyverse'))
})

test('remote base environment reads only the selected Linux lock', async () => {
  const environmentsDir = mkdtempSync(join(tmpdir(), 'phi-remote-linux-lock-'))
  try {
    const bundled = join(process.cwd(), 'resources', 'runtime', 'environments', 'phi-python')
    const target = join(environmentsDir, 'phi-python')
    mkdirSync(join(target, 'locks'), { recursive: true })
    copyFileSync(join(bundled, 'environment.yml'), join(target, 'environment.yml'))
    copyFileSync(join(bundled, 'locks', 'linux-x64.txt'), join(target, 'locks', 'linux-x64.txt'))

    const resolved = await resolveRemoteBaseEnvironment(
      'phi:python@1',
      undefined,
      '/unused-agent',
      {
        ...linux,
        environmentsDir
      }
    )
    assert.ok(resolved.packages.includes('python=3.12'))
    assert.ok(!resolved.packages.includes('nomkl'))
  } finally {
    rmSync(environmentsDir, { recursive: true, force: true })
  }
})

test('remote base environment forwards declared source packages for stage-2 installation', async () => {
  const environmentsDir = mkdtempSync(join(tmpdir(), 'phi-remote-base-env-'))
  try {
    cpSync(join(process.cwd(), 'tests/fixtures/envs/r-source'), join(environmentsDir, 'phi-r'), {
      recursive: true
    })
    const resolved = await resolveRemoteBaseEnvironment('phi:r@1', undefined, '/unused-agent', {
      ...linux,
      environmentsDir
    })
    assert.ok(resolved.packages.includes('r-base=4.4'))
    assert.equal(resolved.sourcePackages?.length, 2)
    assert.equal(resolved.sourcePackages?.[0]?.language, 'r')
    assert.equal(resolved.sourcePackages?.[0]?.name, 'praise')
    assert.equal(resolved.sourcePackages?.[0]?.source, 'cran')
    assert.equal(resolved.sourcePackages?.[1]?.name, 'testit')
    assert.equal(resolved.sourcePackages?.[1]?.source, 'github')
  } finally {
    rmSync(environmentsDir, { recursive: true, force: true })
  }
})

test('remote base environment rejects uv-only environments instead of creating an empty conda prefix', async () => {
  const environmentsDir = mkdtempSync(join(tmpdir(), 'phi-remote-uv-only-'))
  try {
    const envDir = join(environmentsDir, 'phi-python')
    mkdirSync(envDir, { recursive: true })
    writeFileSync(
      join(envDir, 'pyproject.toml'),
      '[project]\nname = "phi-env-single-cell"\nversion = "0.1.0"\ndependencies = ["scanpy"]\n'
    )
    writeFileSync(join(envDir, 'uv.lock'), 'version = 1\n')
    await assert.rejects(
      resolveRemoteBaseEnvironment('phi:python@1', undefined, '/unused-agent', {
        ...linux,
        environmentsDir
      }),
      /require a Linux conda environment\.yml|uv \(pyproject\.toml \/ uv\.lock\)|No local fallback was used/u
    )
  } finally {
    rmSync(environmentsDir, { recursive: true, force: true })
  }
})

test('remote base environment rejects unroutable project and unbound plugin references', async () => {
  await assert.rejects(
    resolveRemoteBaseEnvironment('project:analysis', undefined, '/local/anchor', linux),
    /cannot safely read local project environment declarations|No fallback to the local project directory/u
  )
  await assert.rejects(
    resolveRemoteBaseEnvironment('plugin:python', undefined, '/local/anchor', linux),
    /corresponding plugin specialist session|No local fallback was used/u
  )
})
