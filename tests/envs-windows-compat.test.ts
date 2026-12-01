import assert from 'node:assert/strict'
import test from 'node:test'

import { buildWindowsBiocondaGuidance } from '../src/main/agent/environment/diagnose'
import {
  adaptPackagesForWindowsNative,
  isBiocondaLinuxPackage,
  isSolverUnsatisfiableError,
  needsBiocondaChannel,
  splitCondaMatchSpec
} from '../src/main/agent/envs'

test('splitCondaMatchSpec separates package name and version bounds cleanly', () => {
  assert.deepEqual(splitCondaMatchSpec('Sklearn>=1.4,<2'), {
    name: 'sklearn',
    constraint: '>=1.4,<2'
  })
  assert.deepEqual(splitCondaMatchSpec('pysam=0.22'), { name: 'pysam', constraint: '=0.22' })
  assert.deepEqual(splitCondaMatchSpec('bioconductor-DESeq2'), {
    name: 'bioconductor-deseq2',
    constraint: ''
  })
})

test('isBiocondaLinuxPackage and needsBiocondaChannel classify bioconda vs native conda-forge packages', () => {
  assert.equal(isBiocondaLinuxPackage('pysam'), true)
  assert.equal(isBiocondaLinuxPackage('samtools'), true)
  assert.equal(isBiocondaLinuxPackage('bioconductor-deseq2'), true)
  assert.equal(isBiocondaLinuxPackage('r-biocmanager'), false)
  assert.equal(isBiocondaLinuxPackage('numpy'), false)

  assert.equal(needsBiocondaChannel(['pandas', 'pysam>=0.22']), true)
  assert.equal(needsBiocondaChannel(['r-base', 'bioconductor-limma']), true)
  assert.equal(needsBiocondaChannel(['pandas', 'scikit-learn']), false)
})

test('adaptPackagesForWindowsNative rewrites aliases, drops Linux shims, and identifies linux-only packages', () => {
  const mixed = adaptPackagesForWindowsNative([
    'Sklearn>=1.4',
    'opencv-python',
    'coreutils',
    'pandas',
    'pysam',
    'bioconductor-edger'
  ])

  assert.deepEqual(mixed.specs, [
    'scikit-learn>=1.4',
    'opencv',
    'pandas',
    'pysam',
    'bioconductor-edger'
  ])
  assert.deepEqual(mixed.droppedShims, ['coreutils'])
  assert.deepEqual(mixed.linuxOnly, ['pysam', 'bioconductor-edger'])
  assert.equal(mixed.rewrites.length, 2)
  assert.equal(mixed.rewrites[0]?.from, 'Sklearn>=1.4')
  assert.equal(mixed.rewrites[0]?.to, 'scikit-learn>=1.4')
  assert.equal(mixed.rewrites[1]?.to, 'opencv')
})

test('isSolverUnsatisfiableError detects common micromamba solve failures', () => {
  assert.equal(
    isSolverUnsatisfiableError('LibMambaUnsatisfiableError: nothing provides requested pysam'),
    true
  )
  assert.equal(isSolverUnsatisfiableError('Could not solve for environment specs'), true)
  assert.equal(isSolverUnsatisfiableError('solver blew up'), false)
})

test('buildWindowsBiocondaGuidance provides WSL2 and remote Linux remediation options', () => {
  const wslReady = buildWindowsBiocondaGuidance({
    packages: ['pysam'],
    targetRef: 'phi:python@1',
    wslFallbackRef: 'phi:python-wsl@1',
    wslProbe: { status: 'ready', executable: 'C:\\Windows\\System32\\wsl.exe', distro: 'Ubuntu' },
    remoteHosts: []
  })
  assert.equal(wslReady.code, 'windows_bioconda_unsupported')
  assert.equal(wslReady.options[0]?.id, 'use-wsl2-environment')
  assert.equal(wslReady.options[0]?.recommended, true)
  assert.equal(wslReady.options[1]?.id, 'configure-remote-host')

  const wslMissingWithRemote = buildWindowsBiocondaGuidance({
    packages: ['bioconductor-deseq2'],
    targetRef: 'phi:r@1',
    wslFallbackRef: 'phi:r-wsl@1',
    wslProbe: { status: 'missing' },
    remoteHosts: [{ label: 'Lab Slurm', hostAlias: 'slurm-01' }]
  })
  assert.equal(wslMissingWithRemote.options[0]?.id, 'setup-wsl2')
  assert.deepEqual(wslMissingWithRemote.options[0]?.commands, ['wsl --install'])
  assert.equal(wslMissingWithRemote.options[1]?.id, 'use-remote-host')
  assert.equal(wslMissingWithRemote.options[1]?.recommended, true)
})
