import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  CapabilityOrientationGate,
  isCodeExecutionOrScriptWriteBoundary,
  isExecutableScriptPath,
  isReadOnlyShellInspection
} from '../src/main/agent/engine/phi-extension/lib/capability-orientation-gate'
import { isReadOnlyBashProbe } from '../src/main/agent/engine/phi-extension/lib/polling-breaker'
import { createExecutionHarnessExtension } from '../src/main/agent/engine/phi-extension/extensions/execution-harness'

const FULL_ACTIVE_TOOLS = new Set([
  'read',
  'write',
  'edit',
  'bash',
  'eval',
  'notebook_exec',
  'env_request',
  'capability_search',
  'capability_install',
  'Wrapper',
  'Visualization',
  'General'
])

describe('CapabilityOrientationGate', () => {
  it('distinguishes executable scripts from data/config/doc writes', () => {
    assert.equal(isExecutableScriptPath('scripts/run_starsolo_sample.sh'), true)
    assert.equal(isExecutableScriptPath('analysis/quantify.py'), true)
    assert.equal(isExecutableScriptPath('plots/volcano.R'), true)
    assert.equal(isExecutableScriptPath('workflows/main.nf'), true)
    assert.equal(isExecutableScriptPath('Snakefile'), true)
    assert.equal(isExecutableScriptPath('Makefile'), true)

    assert.equal(isExecutableScriptPath('data/samplesheet.csv'), false)
    assert.equal(isExecutableScriptPath('params.json'), false)
    assert.equal(isExecutableScriptPath('nextflow.config'), false)
    assert.equal(isExecutableScriptPath('README.md'), false)
    assert.equal(isExecutableScriptPath('notes.txt'), false)
  })

  it('distinguishes read-only shell probes from mutating or compute commands (including quoted [S]TAR-avx2)', () => {
    assert.equal(isReadOnlyShellInspection('bash', { command: 'ls -la data/fastq' }), true)
    assert.equal(
      isReadOnlyShellInspection('bash', { command: 'zcat data/fastq/s1_R1.fastq.gz | head -n 8' }),
      true
    )
    assert.equal(isReadOnlyShellInspection('bash', { command: 'which STAR && nvidia-smi' }), true)
    assert.equal(
      isReadOnlyShellInspection('bash', { command: 'gzip -cd sample.fastq.gz | wc -l' }),
      true
    )
    assert.equal(
      isReadOnlyShellInspection('bash', { command: 'gzip -c -d sample.fastq.gz | head -4' }),
      true
    )
    assert.equal(
      isReadOnlyShellInspection('bash', {
        command: 'nice -n 10 timeout -k 5 30 gzip --test sample.fastq.gz'
      }),
      true
    )
    // gzip -d mutates in-place; gzip -t is allowed for shell inspection but NOT bash probe (zcat not in PROBE_BASH_BINARIES)
    assert.equal(isReadOnlyShellInspection('bash', { command: 'gzip -d sample.fastq.gz' }), false)
    assert.equal(isReadOnlyBashProbe('bash', { command: 'gzip -t sample.fastq.gz' }), false)
    assert.equal(
      isReadOnlyShellInspection('bash', {
        command:
          'for f in data/fastq/*/*.fastq.gz; do echo "== $f"; ls -l "$f" | awk \'{print $5}\'; timeout 30 gzip -t "$f" 2>&1 | head -2; echo "exit=$?"; done; which squeue sinfo sbatch 2>/dev/null; cat scripts/fastq_status.py | head -60'
      }),
      true
    )
    // Regression from session 649c09e6: quoted `[S]TAR-avx2` must NOT false-match `\btar\b`
    const statusCheckCommand =
      "cd /data2/dengxsh/phi-study/Fig2/Fig2A; date; echo '--- STAR progress ---'; tail -2 results/upstream/starsolo/Adult/Adult.Log.progress.out 2>/dev/null; pgrep -af '[f]asterq-dump' | head -4; ps -eo pid,etime,pcpu,pmem,cmd | grep -E '[S]TAR-avx2' | head -4"
    assert.equal(isReadOnlyShellInspection('bash', { command: statusCheckCommand }), true)
    assert.equal(
      isReadOnlyBashProbe('bash', {
        command: "ps -eo pid,etime,cmd | grep -E '[S]TAR-avx2' | head -4"
      }),
      true
    )
    assert.equal(isReadOnlyBashProbe('bash', { command: 'echo "t=$(date)" && ls -lh data/' }), true)

    // Real mutations and compute commands remain non-readonly
    assert.equal(
      isReadOnlyShellInspection('bash', { command: 'STAR --soloType CB_UMI_Simple' }),
      false
    )
    assert.equal(
      isReadOnlyShellInspection('bash', {
        command: 'docker run --rm quay.io/biocontainers/star STAR'
      }),
      false
    )
    assert.equal(
      isReadOnlyShellInspection('bash', { command: 'bash scripts/run_starsolo_sample.sh' }),
      false
    )
    assert.equal(
      isReadOnlyShellInspection('bash', { command: 'cat <<EOF > scripts/run.sh\necho hi\nEOF' }),
      false
    )
    assert.equal(isReadOnlyShellInspection('bash', { command: 'mkdir -p results/starsolo' }), false)
    assert.equal(
      isReadOnlyShellInspection('bash', { command: "sed -i 's/a/b/g' analysis.py" }),
      false
    )
    assert.equal(
      isReadOnlyShellInspection('bash', { command: "sed --in-place=.bak 's/a/b/g' analysis.py" }),
      false
    )
    assert.equal(
      isReadOnlyShellInspection('bash', { command: 'curl --output=out.tsv https://example.org' }),
      false
    )
    assert.equal(
      isReadOnlyShellInspection('bash', { command: 'curl -oout.tsv https://example.org' }),
      false
    )
    assert.equal(
      isReadOnlyShellInspection('bash', { command: 'find tmp/ -name "*.tmp" -delete' }),
      false
    )
    assert.equal(isReadOnlyShellInspection('bash', { command: 'echo $(rm -rf /tmp/foo)' }), false)
  })

  it('classifies eval, notebook_exec, non-readonly bash, and script writes as execution boundary', () => {
    assert.equal(isCodeExecutionOrScriptWriteBoundary('eval', { code: 'import scanpy' }), true)
    assert.equal(isCodeExecutionOrScriptWriteBoundary('notebook_exec', { code: 'x = 1' }), true)
    assert.equal(
      isCodeExecutionOrScriptWriteBoundary('bash', { command: 'python3 scripts/quant.py' }),
      true
    )
    assert.equal(
      isCodeExecutionOrScriptWriteBoundary('write', {
        path: 'scripts/run.sh',
        content: '#!/bin/sh'
      }),
      true
    )
    assert.equal(
      isCodeExecutionOrScriptWriteBoundary('write', { path: 'samplesheet.csv', content: 'a,b' }),
      false
    )
    assert.equal(isCodeExecutionOrScriptWriteBoundary('edit', { path: 'scripts/run.sh' }), false)
    assert.equal(isCodeExecutionOrScriptWriteBoundary('bash', { command: 'ls -la data/' }), false)
  })

  it('never hard-blocks bash, eval, write, or env_request (before or after capability_search)', () => {
    const gate = new CapabilityOrientationGate()
    assert.equal(gate.getState(), 'pending')

    assert.equal(
      gate.beforeToolCall({
        toolName: 'bash',
        args: { command: 'python3 -c "import pygam; print(pygam.__version__)"' },
        activeTools: FULL_ACTIVE_TOOLS,
        turnKey: 1
      }),
      undefined
    )
    assert.equal(
      gate.beforeToolCall({
        toolName: 'eval',
        args: { language: 'py', code: 'import pandas as pd; print(pd.__version__)' },
        activeTools: FULL_ACTIVE_TOOLS,
        turnKey: 1
      }),
      undefined
    )
    assert.equal(
      gate.beforeToolCall({
        toolName: 'write',
        args: { path: 'run_gam.py', content: 'from pygam import LinearGAM' },
        activeTools: FULL_ACTIVE_TOOLS,
        turnKey: 2
      }),
      undefined
    )

    // Even after capability_search returns installable plugins, env_request is never hard-blocked
    assert.equal(
      gate.beforeToolCall({
        toolName: 'capability_search',
        args: { query: 'Cox regression survival' },
        activeTools: FULL_ACTIVE_TOOLS,
        turnKey: 3
      }),
      undefined
    )
    assert.equal(gate.getState(), 'oriented')
    gate.observeToolResult('capability_search', { query: 'Cox regression survival' }, false)
    assert.equal(
      gate.beforeToolCall({
        toolName: 'env_request',
        args: { packages: ['lifelines'] },
        activeTools: FULL_ACTIVE_TOOLS,
        turnKey: 4
      }),
      undefined
    )
  })

  it('tracks session orientation across user_prompt retries without blocking', () => {
    type Handler = (event: unknown, ctx?: unknown) => unknown
    const handlers = new Map<string, Handler>()
    const pi = {
      on(eventName: string, handler: Handler) {
        handlers.set(eventName, handler)
      },
      getActiveTools() {
        return [...FULL_ACTIVE_TOOLS]
      }
    }

    createExecutionHarnessExtension()(pi as never)
    const beforeStart = handlers.get('before_agent_start')!
    const toolCall = handlers.get('tool_call')!

    beforeStart({ prompt: 'Read task.json and complete the task' })
    assert.equal(
      toolCall({
        toolCallId: 'c1',
        toolName: 'bash',
        input: { command: 'python3 -c "import pygam"' }
      }),
      undefined
    )
    beforeStart({ prompt: '继续' })
    assert.equal(
      toolCall({
        toolCallId: 'c2',
        toolName: 'bash',
        input: { command: "sed -i 's/, n_batches=1//g' cox_lasso_analysis.py" }
      }),
      undefined
    )
    assert.equal(
      toolCall({
        toolCallId: 'c3',
        toolName: 'env_request',
        input: { packages: ['xgboost', 'scikit-learn'] }
      }),
      undefined
    )
  })
})
