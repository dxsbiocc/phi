import assert from 'node:assert/strict'
import test from 'node:test'

import { classifyRuntimeFailure } from '../src/main/agent/environment/failure-classifier'

test('classifyRuntimeFailure classifies all 6 runtime failure signatures and ignores generic strings', () => {
  const oomByCode = classifyRuntimeFailure({
    errorText: 'Process killed',
    exitCode: 137,
    platform: 'win32',
    remoteHosts: [{ label: 'Lab HPC', hostAlias: 'slurm-01' }]
  })
  assert.equal(oomByCode?.code, 'out_of_memory')
  assert.equal(oomByCode?.options[0]?.id, 'use-remote-host')
  assert.equal(oomByCode?.options[0]?.recommended, true)
  assert.match(oomByCode?.options[1]?.steps.join('\n') ?? '', /\.wslconfig/)

  const oomByText = classifyRuntimeFailure({
    errorText: 'java.lang.OutOfMemoryError: Java heap space'
  })
  assert.equal(oomByText?.code, 'out_of_memory')

  const diskFull = classifyRuntimeFailure({
    errorText: 'ENOSPC: no space left on device, write'
  })
  assert.equal(diskFull?.code, 'disk_full')
  assert.equal(diskFull?.options[0]?.id, 'clean-local-disk')

  const dockerDown = classifyRuntimeFailure({
    errorText: 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock'
  })
  assert.equal(dockerDown?.code, 'docker_daemon_unavailable')

  const wslError = classifyRuntimeFailure({
    errorText: 'WslRegisterDistribution failed with error: 0x80370102'
  })
  assert.equal(wslError?.code, 'wsl_runtime_failure')
  assert.match(wslError?.options[0]?.steps.join('\n') ?? '', /0x80370102/)

  const pathErr = classifyRuntimeFailure({
    errorText: 'EACCES: permission denied, open file'
  })
  assert.equal(pathErr?.code, 'windows_path_or_permission')

  const networkErr = classifyRuntimeFailure({
    errorText: 'HTTP 503 download failed: ETIMEDOUT'
  })
  assert.equal(networkErr?.code, 'network_or_mirror_failure')

  assert.equal(classifyRuntimeFailure({ errorText: 'solver exploded' }), undefined)
})
