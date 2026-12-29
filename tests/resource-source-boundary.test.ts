import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { packageContentRoot } from './helpers/packageContent'

test('retired bundled plugin and wrapper legacy installers are removed', () => {
  assert.equal(existsSync(join(process.cwd(), 'src/main/agent/plugins/bundled-install.ts')), false)
  assert.equal(
    existsSync(join(process.cwd(), 'src/main/agent/wrappers/legacy-pack-migration.ts')),
    false
  )
})

test('content integration reports a missing selected source instead of falling back to Phi', () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-missing-package-content-'))
  const previous = process.env.PHI_PACKAGES_ROOT
  try {
    process.env.PHI_PACKAGES_ROOT = join(root, 'absent')
    assert.throws(packageContentRoot, /Phi Packages checkout is missing.*test:packages/)
  } finally {
    if (previous === undefined) delete process.env.PHI_PACKAGES_ROOT
    else process.env.PHI_PACKAGES_ROOT = previous
    rmSync(root, { recursive: true, force: true })
  }
})
