import assert from 'node:assert/strict'
import test from 'node:test'

import {
  buildNotebookEnvironmentProvenance,
  notebookMetadataWithEnvironmentProvenance,
  type JsonObject
} from '../src/shared/notebookDocument'
import packageJson from '../package.json' with { type: 'json' }
import {
  notebookCellMetadataWithExecutionDuration,
  notebookDocumentMetadataWithExecutionEnvironment
} from '../src/shared/notebookExecutionMetadata'
import { notebookExecutionEnvironmentForKernel } from '../src/main/agent/notebook/analysis-kernels'

const execution = {
  startedAt: '2026-10-15T02:03:04.000Z',
  completedAt: '2026-10-15T02:03:05.530Z'
}

test('execution metadata preserves notebook fields and replaces only previous execution timing', () => {
  const metadata: JsonObject = {
    tags: ['analysis'],
    collapsed: true,
    phi: {
      custom: { retained: true },
      executionStartedAt: '2026-10-14T02:03:04.000Z',
      executionCompletedAt: '2026-10-14T02:03:08.000Z',
      executionDurationMs: 4000
    }
  }
  const original = structuredClone(metadata)

  const result = notebookCellMetadataWithExecutionDuration(metadata, execution)

  assert.deepEqual(result, {
    tags: ['analysis'],
    collapsed: true,
    phi: {
      custom: { retained: true },
      executionStartedAt: execution.startedAt,
      executionCompletedAt: execution.completedAt,
      executionDurationMs: 1530
    }
  })
  assert.deepEqual(metadata, original)
  assert.notEqual(result, metadata)
  assert.notEqual(result.phi, metadata.phi)
})

test('execution metadata handles missing and non-object Phi metadata', () => {
  const metadataValues: JsonObject[] = [{}, { phi: null }, { phi: [] }, { phi: 'legacy' }]
  for (const metadata of metadataValues) {
    assert.deepEqual(notebookCellMetadataWithExecutionDuration(metadata, execution), {
      phi: {
        executionStartedAt: execution.startedAt,
        executionCompletedAt: execution.completedAt,
        executionDurationMs: 1530
      }
    })
  }
})

test('execution metadata clamps reversed timestamps to zero duration', () => {
  const result = notebookCellMetadataWithExecutionDuration(
    {},
    {
      startedAt: execution.completedAt,
      completedAt: execution.startedAt
    }
  )

  assert.equal((result.phi as JsonObject).executionDurationMs, 0)
})

test('execution metadata retains invalid timestamps with zero duration', () => {
  for (const timestamps of [
    { startedAt: 'invalid', completedAt: execution.completedAt },
    { startedAt: execution.startedAt, completedAt: 'invalid' },
    { startedAt: '', completedAt: '' }
  ]) {
    assert.deepEqual(notebookCellMetadataWithExecutionDuration({}, timestamps), {
      phi: {
        executionStartedAt: timestamps.startedAt,
        executionCompletedAt: timestamps.completedAt,
        executionDurationMs: 0
      }
    })
  }
})

test('execution metadata records managed kernel envId and lockSha256 on cell and document', () => {
  const diagnostics = {
    jupyterServer: { available: true, command: 'jupyter' as const, managed: true },
    kernels: [
      {
        name: 'phi-python',
        displayName: 'Python 3.12 (phi-python)',
        language: 'python' as const,
        rawLanguage: 'python',
        source: 'managed' as const,
        status: 'ready' as const,
        environment: {
          ref: 'phi:python@1',
          envId: 'env_abc123',
          lockSha256: 'a'.repeat(64)
        }
      },
      {
        name: 'host-python3',
        displayName: 'Python 3 · host (unmanaged)',
        language: 'python' as const,
        rawLanguage: 'python',
        source: 'host' as const,
        status: 'ready' as const
      }
    ],
    hasPythonKernel: true,
    hasRKernel: false,
    messages: []
  }

  const managedEnv = notebookExecutionEnvironmentForKernel('phi-python', diagnostics)
  assert.deepEqual(managedEnv, {
    kernelName: 'phi-python',
    source: 'managed',
    ref: 'phi:python@1',
    envId: 'env_abc123',
    lockSha256: 'a'.repeat(64)
  })

  const cellMeta = notebookCellMetadataWithExecutionDuration({}, execution, managedEnv)
  assert.deepEqual((cellMeta.phi as JsonObject).executionEnvironment, {
    kernelName: 'phi-python',
    source: 'managed',
    ref: 'phi:python@1',
    envId: 'env_abc123',
    lockSha256: 'a'.repeat(64)
  })

  const docMeta = notebookDocumentMetadataWithExecutionEnvironment(
    { phi: { created_by: 'Phi analysis workbench' } },
    managedEnv!,
    execution.completedAt
  )
  assert.deepEqual(docMeta, {
    phi: {
      created_by: 'Phi analysis workbench',
      executionEnvironment: {
        kernelName: 'phi-python',
        source: 'managed',
        ref: 'phi:python@1',
        envId: 'env_abc123',
        lockSha256: 'a'.repeat(64),
        recordedAt: execution.completedAt
      }
    }
  })

  const hostEnv = notebookExecutionEnvironmentForKernel('host-python3', diagnostics)
  assert.deepEqual(hostEnv, {
    kernelName: 'host-python3',
    source: 'host'
  })
})

test('notebook environment provenance records managed and unmanaged host kernels with phiVersion', () => {
  const managed = buildNotebookEnvironmentProvenance({
    kernelName: 'phi-python',
    kernels: [
      {
        name: 'phi-python',
        displayName: 'Python 3.12 (phi-python)',
        language: 'python',
        rawLanguage: 'python',
        source: 'managed',
        environment: {
          ref: 'phi:python@1',
          envId: 'env_abc123',
          lockSha256: 'a'.repeat(64)
        }
      }
    ]
  })
  assert.deepEqual(managed, {
    managed: true,
    envId: 'env_abc123',
    lockSha256: 'a'.repeat(64),
    ref: 'phi:python@1',
    interpreterVersion: 'Python 3.12',
    phiVersion: packageJson.version
  })

  const managedDocMeta = notebookMetadataWithEnvironmentProvenance(
    { phi: { created_by: 'Phi analysis workbench' } },
    managed!
  )
  assert.deepEqual(managedDocMeta, {
    phi: {
      created_by: 'Phi analysis workbench',
      environment: {
        managed: true,
        envId: 'env_abc123',
        lockSha256: 'a'.repeat(64),
        ref: 'phi:python@1',
        interpreterVersion: 'Python 3.12',
        phiVersion: packageJson.version
      }
    }
  })

  const host = buildNotebookEnvironmentProvenance({
    kernelName: 'host-python3',
    kernels: [
      {
        name: 'host-python3',
        displayName: 'Python 3 · host (unmanaged)',
        language: 'python',
        rawLanguage: 'python',
        source: 'host'
      }
    ]
  })
  assert.deepEqual(host, {
    managed: false,
    kernelName: 'host-python3',
    displayName: 'Python 3 · host (unmanaged)',
    interpreterVersion: 'Python 3',
    phiVersion: packageJson.version
  })

  // Switching from a managed kernel to an unmanaged host kernel replaces environment provenance cleanly.
  const hostDocMeta = notebookMetadataWithEnvironmentProvenance(managedDocMeta, host!)
  assert.deepEqual(hostDocMeta, {
    phi: {
      created_by: 'Phi analysis workbench',
      environment: {
        managed: false,
        kernelName: 'host-python3',
        displayName: 'Python 3 · host (unmanaged)',
        interpreterVersion: 'Python 3',
        phiVersion: packageJson.version
      }
    }
  })

  // Unknown interpreter falls back explicitly to 'unknown' rather than omitting the field.
  const unknownInterpreter = buildNotebookEnvironmentProvenance({
    kernelName: 'host-custom',
    kernels: [
      {
        name: 'host-custom',
        displayName: 'Custom Kernel',
        language: 'other',
        rawLanguage: 'custom',
        source: 'host'
      }
    ]
  })
  assert.deepEqual(unknownInterpreter, {
    managed: false,
    kernelName: 'host-custom',
    displayName: 'Custom Kernel',
    interpreterVersion: 'unknown',
    phiVersion: packageJson.version
  })
})

test('notebook metadata records remote SSH host identity and CRAN sourcePackages', () => {
  const remoteDiagnostics = {
    jupyterServer: { available: true, command: 'jupyter' as const, managed: true },
    kernels: [
      {
        name: 'phi-r',
        displayName: 'R 4.4 (phi-r)',
        language: 'r' as const,
        rawLanguage: 'R',
        source: 'managed' as const,
        status: 'ready' as const,
        host: { kind: 'remote' as const, hostId: 'ssh-config:GPU' },
        environment: {
          ref: 'project:remote-4c731ed9b8bdfa98',
          envId: '4c731ed9b8bdfa98',
          lockSha256: 'c'.repeat(64),
          sourcePackages: [
            {
              name: 'dadjoke',
              source: 'cran',
              ref: '1.0',
              sha256: 'd'.repeat(64)
            }
          ]
        }
      },
      {
        name: 'server-python',
        displayName: 'Python (服务器现有环境)',
        language: 'python' as const,
        rawLanguage: 'python',
        source: 'host' as const,
        status: 'ready' as const,
        host: { kind: 'remote' as const, hostId: 'ssh-config:GPU' }
      }
    ],
    hasPythonKernel: true,
    hasRKernel: true,
    messages: []
  }

  const execEnv = notebookExecutionEnvironmentForKernel('phi-r', remoteDiagnostics)
  assert.deepEqual(execEnv, {
    kernelName: 'phi-r',
    source: 'managed',
    ref: 'project:remote-4c731ed9b8bdfa98',
    envId: '4c731ed9b8bdfa98',
    lockSha256: 'c'.repeat(64),
    host: { kind: 'remote', hostId: 'ssh-config:GPU' },
    sourcePackages: [{ name: 'dadjoke', source: 'cran', ref: '1.0', sha256: 'd'.repeat(64) }]
  })

  const docExecMeta = notebookDocumentMetadataWithExecutionEnvironment(
    { phi: { created_by: 'Phi analysis workbench' } },
    execEnv!,
    execution.completedAt
  )
  assert.deepEqual((docExecMeta.phi as JsonObject).executionEnvironment, {
    kernelName: 'phi-r',
    source: 'managed',
    ref: 'project:remote-4c731ed9b8bdfa98',
    envId: '4c731ed9b8bdfa98',
    lockSha256: 'c'.repeat(64),
    host: { kind: 'remote', hostId: 'ssh-config:GPU' },
    sourcePackages: [{ name: 'dadjoke', source: 'cran', ref: '1.0', sha256: 'd'.repeat(64) }],
    recordedAt: execution.completedAt
  })

  const provenance = buildNotebookEnvironmentProvenance({
    kernelName: 'phi-r',
    kernels: remoteDiagnostics.kernels
  })
  assert.deepEqual(provenance, {
    managed: true,
    envId: '4c731ed9b8bdfa98',
    lockSha256: 'c'.repeat(64),
    ref: 'project:remote-4c731ed9b8bdfa98',
    interpreterVersion: 'R 4.4',
    phiVersion: packageJson.version,
    host: { kind: 'remote', hostId: 'ssh-config:GPU' },
    sourcePackages: [{ name: 'dadjoke', source: 'cran', ref: '1.0', sha256: 'd'.repeat(64) }]
  })

  const savedMeta = notebookMetadataWithEnvironmentProvenance(
    { phi: { created_by: 'Phi analysis workbench' } },
    provenance!
  )
  assert.deepEqual((savedMeta.phi as JsonObject).environment, {
    managed: true,
    envId: '4c731ed9b8bdfa98',
    lockSha256: 'c'.repeat(64),
    ref: 'project:remote-4c731ed9b8bdfa98',
    interpreterVersion: 'R 4.4',
    phiVersion: packageJson.version,
    host: { kind: 'remote', hostId: 'ssh-config:GPU' },
    sourcePackages: [{ name: 'dadjoke', source: 'cran', ref: '1.0', sha256: 'd'.repeat(64) }]
  })

  const remoteServerProvenance = buildNotebookEnvironmentProvenance({
    kernelName: 'server-python',
    kernels: remoteDiagnostics.kernels
  })
  assert.deepEqual(remoteServerProvenance, {
    managed: false,
    kernelName: 'server-python',
    displayName: 'Python (服务器现有环境)',
    interpreterVersion: 'unknown',
    phiVersion: packageJson.version,
    host: { kind: 'remote', hostId: 'ssh-config:GPU' }
  })
})
