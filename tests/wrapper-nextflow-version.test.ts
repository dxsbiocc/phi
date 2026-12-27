import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  MIN_NEXTFLOW_VERSION,
  isNextflowVersionSupported,
  parseNextflowVersion,
  readLocalNextflowVersion
} from '../src/main/agent/wrappers/composition/nextflow-version'

test('the Nextflow version is read from -version output and compared numerically', () => {
  assert.equal(
    parseNextflowVersion('      N E X T F L O W\n      version 26.04.6 build 12646'),
    '26.04.6'
  )
  assert.equal(parseNextflowVersion('Downloading nextflow dependencies'), undefined)
  assert.equal(isNextflowVersionSupported(MIN_NEXTFLOW_VERSION), true)
  assert.equal(isNextflowVersionSupported('25.10.0'), true)
  assert.equal(isNextflowVersionSupported('26.04.6'), true)
  assert.equal(isNextflowVersionSupported('24.10.5'), false)
  assert.equal(isNextflowVersionSupported('22.10.6'), false)
  assert.equal(isNextflowVersionSupported('25.3.9'), false)
})

test('readLocalNextflowVersion does not permanently cache transient failures', async () => {
  if (process.platform === 'win32') return
  const dir = mkdtempSync(join(tmpdir(), 'phi-nf-ver-cache-'))
  const bin = join(dir, 'nextflow')
  try {
    writeFileSync(bin, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    assert.equal(await readLocalNextflowVersion(bin), undefined)

    writeFileSync(bin, '#!/bin/sh\necho "version 26.04.3 build 12259"\n', { mode: 0o755 })
    assert.equal(await readLocalNextflowVersion(bin), '26.04.3')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
