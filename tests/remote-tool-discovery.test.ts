import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'

import { saveRemoteHostProfile } from '../src/main/agent/remote-hosts'
import {
  hasHostToolDiscoveryRun,
  readHostRemoteEnvironmentPaths,
  saveHostRemoteEnvironmentPaths
} from '../src/main/agent/remote-environment-store'
import {
  discoverAndSaveRemoteHostTools,
  selectAutoDetectedCandidate
} from '../src/main/agent/remote-tool-discovery'
import type { MissingToolCandidate } from '../src/main/agent/workspace-host/missing-tool-discovery'

const tempDirs: string[] = []

function makeTempAgentDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'phi-remote-tool-discovery-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('selectAutoDetectedCandidate', () => {
  it('prefers login-path even when conda candidates also exist', () => {
    const result = selectAutoDetectedCandidate([
      { path: '/opt/conda/envs/nf/bin/nextflow', source: 'conda-env' },
      { path: '/usr/local/bin/nextflow', source: 'login-path' }
    ])
    assert.deepEqual(result, { selected: '/usr/local/bin/nextflow' })
  })

  it('auto-selects a single unique candidate from conda/mamba/micromamba environments', () => {
    const result = selectAutoDetectedCandidate([
      { path: '/data/miniconda3/envs/nextflow/bin/nextflow', source: 'conda-env' },
      { path: '/data/miniconda3/envs/nextflow/bin/nextflow', source: 'micromamba-env' }
    ])
    assert.deepEqual(result, { selected: '/data/miniconda3/envs/nextflow/bin/nextflow' })
  })

  it('reports multiple non-login-path candidates as ambiguous without guessing', () => {
    const result = selectAutoDetectedCandidate([
      { path: '/data/miniconda3/envs/py310/bin/jupyter', source: 'conda-env' },
      { path: '/data/miniconda3/envs/py312/bin/jupyter', source: 'conda-env' }
    ])
    assert.equal(result.selected, undefined)
    assert.deepEqual(result.ambiguous, [
      '/data/miniconda3/envs/py310/bin/jupyter',
      '/data/miniconda3/envs/py312/bin/jupyter'
    ])
  })
})

describe('discoverAndSaveRemoteHostTools', () => {
  it('saves unambiguous discovered tools, preserves existing overrides, and skips repeat runs unless forced', async () => {
    const agentDir = makeTempAgentDir()
    const host = saveRemoteHostProfile(
      { label: 'cluster', hostAlias: 'cluster-alias' },
      agentDir
    )
    saveHostRemoteEnvironmentPaths(
      host.id,
      { nextflow: '/custom/manual/nextflow' },
      agentDir
    )

    let discoverCalls = 0
    const fakeExecution = {
      run: async () => ({ code: 0, signal: null, stdout: '', stderr: '', truncated: false })
    }
    const discover = async ({
      tool
    }: {
      tool: string
    }): Promise<MissingToolCandidate[]> => {
      discoverCalls += 1
      if (tool === 'apptainer') {
        return [{ path: '/data/apptainer-env/bin/apptainer', source: 'conda-env' }]
      }
      if (tool === 'docker') {
        return [{ path: '/usr/bin/docker', source: 'login-path' }]
      }
      if (tool === 'jupyter') {
        return [
          { path: '/data/miniconda3/envs/a/bin/jupyter', source: 'conda-env' },
          { path: '/data/miniconda3/envs/b/bin/jupyter', source: 'conda-env' }
        ]
      }
      return []
    }

    const first = await discoverAndSaveRemoteHostTools(host.id, {
      agentDir,
      execution: fakeExecution,
      discover
    })

    assert.equal(first.skipped, false)
    assert.equal(hasHostToolDiscoveryRun(host.id, agentDir), true)
    assert.deepEqual(first.added, {
      docker: '/usr/bin/docker',
      singularity: '/data/apptainer-env/bin/apptainer'
    })
    assert.deepEqual(first.saved, {
      nextflow: '/custom/manual/nextflow',
      docker: '/usr/bin/docker',
      singularity: '/data/apptainer-env/bin/apptainer'
    })
    assert.deepEqual(first.ambiguous, {
      jupyter: [
        '/data/miniconda3/envs/a/bin/jupyter',
        '/data/miniconda3/envs/b/bin/jupyter'
      ]
    })
    assert.deepEqual(readHostRemoteEnvironmentPaths(host.id, agentDir), first.saved)
    const callsAfterFirst = discoverCalls
    assert.ok(callsAfterFirst > 0)

    // Repeat without force should skip without invoking discovery again.
    const second = await discoverAndSaveRemoteHostTools(host.id, {
      agentDir,
      execution: fakeExecution,
      discover
    })
    assert.equal(second.skipped, true)
    assert.equal(discoverCalls, callsAfterFirst)

    // Force re-run should probe again and pick up newly unambiguous jupyter.
    const third = await discoverAndSaveRemoteHostTools(host.id, {
      agentDir,
      force: true,
      execution: fakeExecution,
      discover: async ({ tool }) =>
        tool === 'jupyter'
          ? [{ path: '/usr/local/bin/jupyter', source: 'login-path' }]
          : []
    })
    assert.equal(third.skipped, false)
    assert.deepEqual(third.added, { jupyter: '/usr/local/bin/jupyter' })
    assert.deepEqual(readHostRemoteEnvironmentPaths(host.id, agentDir), {
      nextflow: '/custom/manual/nextflow',
      docker: '/usr/bin/docker',
      singularity: '/data/apptainer-env/bin/apptainer',
      jupyter: '/usr/local/bin/jupyter'
    })
  })
})
