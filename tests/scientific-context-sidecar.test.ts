import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs, {
  closeSync,
  mkdtempSync,
  openSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  writeSync
} from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { mock } from 'node:test'

import { declaredValue, observedValue } from '../src/shared/scientificContextTypes'
import {
  computeArtifactSha256,
  readScientificContextSidecar,
  writeScientificContextSidecar
} from '../src/main/agent/scientific-context/sidecar'

function withTempDir<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'phi-sci-ctx-'))
  try {
    return fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('sidecar persists observed/declared/unknown provenance and real file SHA-256', () => {
  withTempDir((dir) => {
    const countsPath = join(dir, 'counts.tsv')
    writeFileSync(countsPath, 'gene_id\tS1\tS2\nENSG1\t10\t20\n', 'utf-8')
    const expectedHash = computeArtifactSha256(countsPath)
    assert.match(expectedHash ?? '', /^[0-9a-f]{64}$/)

    const written = writeScientificContextSidecar(countsPath, {
      producer: { kind: 'wrapper', id: 'nf-core/modules/salmon', runId: 'wrun_1' },
      location: 'local',
      path: countsPath,
      hashLocalBytes: true,
      organism: declaredValue('Homo sapiens', 'task_metadata'),
      reference: observedValue(
        { assembly: 'GRCh38.p14', annotation: 'GENCODE v44' },
        'wrapper:salmon:index'
      ),
      samples: observedValue(
        { sampleIds: ['S1', 'S2'], donorBySample: { S1: 'D1', S2: 'D1' } },
        'samplesheet'
      ),
      matrix: observedValue(
        { rowIdType: 'ensembl_gene_id', columnIds: ['S1', 'S2'], valueSemantics: 'raw_counts' },
        'wrapper:salmon:tximport'
      )
    })

    const loaded = readScientificContextSidecar(countsPath)
    assert.equal(loaded.found, true)
    assert.deepEqual(loaded.sidecar, written)
    assert.equal(loaded.sidecar.artifact.contentSha256, expectedHash)
    assert.equal(loaded.sidecar.matrix.status, 'observed')
  })
})

test('legacy artifact without sidecar reads as explicit unknown rather than guessing defaults', () => {
  withTempDir((dir) => {
    const legacyPath = join(dir, 'legacy.tsv')
    writeFileSync(legacyPath, 'gene_id\tS1\nG1\t5\n')

    const loaded = readScientificContextSidecar(legacyPath)
    assert.equal(loaded.found, false)
    assert.equal(loaded.sidecar.organism.status, 'unknown')
    assert.equal(loaded.sidecar.reference.status, 'unknown')
    assert.equal(loaded.sidecar.samples.status, 'unknown')
    assert.equal(loaded.sidecar.matrix.status, 'unknown')
    assert.equal(loaded.sidecar.artifact.contentSha256, undefined)
  })
})

test('remote artifact identity preserves host so local and remote identical paths never collide', () => {
  withTempDir((dir) => {
    const localMirror = join(dir, 'remote_counts.tsv')
    const written = writeScientificContextSidecar(localMirror, {
      producer: { kind: 'wrapper', id: 'nf-core/modules/salmon' },
      location: 'remote',
      host: 'hpc-login-01',
      path: '/scratch/results/counts.tsv'
    })
    assert.equal(written.artifact.location, 'remote')
    assert.equal(written.artifact.host, 'hpc-login-01')
    assert.equal(written.artifact.contentSha256, undefined)
  })
})

test('large artifact hashing is equivalent while each read uses a fixed-size buffer', () => {
  withTempDir((dir) => {
    const path = join(dir, 'large.bin')
    const expected = createHash('sha256')
    const chunk = Buffer.alloc(1024 * 1024, 0x5d)
    const fd = openSync(path, 'w')
    try {
      for (let i = 0; i < 32; i += 1) {
        chunk[0] = i
        writeSync(fd, chunk)
        expected.update(chunk)
      }
      writeSync(fd, Buffer.from('end'))
      expected.update('end')
    } finally {
      closeSync(fd)
    }
    const originalRead = fs.readSync
    let maxRead = 0
    let maxBuffer = 0
    let total = 0
    const readMock = mock.method(
      fs,
      'readSync',
      (fd: number, buffer: Buffer, offset: number, length: number, position: number | null) => {
        const read = originalRead(fd, buffer, offset, length, position)
        maxRead = Math.max(maxRead, length)
        maxBuffer = Math.max(maxBuffer, buffer.length)
        total += read
        return read
      }
    )
    syncBuiltinESMExports()
    try {
      assert.equal(computeArtifactSha256(path), expected.digest('hex'))
      assert.equal(total, 32 * 1024 * 1024 + 3)
      assert.ok(maxRead <= 256 * 1024 && maxBuffer <= 256 * 1024)
    } finally {
      readMock.mock.restore()
      syncBuiltinESMExports()
    }
  })
})

test('artifact hashing retains empty-file, missing, directory and symlink semantics', () => {
  withTempDir((dir) => {
    const path = join(dir, 'empty')
    writeFileSync(path, '')
    assert.equal(computeArtifactSha256(path), createHash('sha256').digest('hex'))
    assert.equal(computeArtifactSha256(dir), undefined)
    assert.equal(computeArtifactSha256(join(dir, 'missing')), undefined)
    const link = join(dir, 'link')
    try {
      symlinkSync(path, link)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EPERM') return
      throw error
    }
    assert.equal(computeArtifactSha256(link), undefined)
  })
})
