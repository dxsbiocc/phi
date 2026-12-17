import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  CapabilityOrientationGate,
  isCodeExecutionOrScriptWriteBoundary,
  isExecutableScriptPath,
  isReadOnlyShellInspection
} from '../src/main/agent/engine/phi-extension/lib/capability-orientation-gate'
import { createExecutionHarnessExtension } from '../src/main/agent/engine/phi-extension/extensions/execution-harness'

const FULL_ACTIVE_TOOLS = new Set([
  'read',
  'write',
  'edit',
  'bash',
  'eval',
  'notebook_exec',
  'capability_search',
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

  it('distinguishes read-only shell probes from mutating or compute commands', () => {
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
      isReadOnlyShellInspection('bash', {
        command:
          'for f in data/fastq/*/*.fastq.gz; do echo "== $f"; ls -l "$f" | awk \'{print $5}\'; timeout 30 gzip -t "$f" 2>&1 | head -2; echo "exit=$?"; done; which squeue sinfo sbatch 2>/dev/null; cat scripts/fastq_status.py | head -60'
      }),
      true
    )

    assert.equal(
      isReadOnlyShellInspection('bash', { command: 'STAR --soloType CB_UMI_Simple' }),
      false
    )
    assert.equal(
      isReadOnlyShellInspection('bash', { command: 'docker run --rm quay.io/biocontainers/star STAR' }),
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
  })

  it('classifies eval, notebook_exec, non-readonly bash, and script writes as execution boundary', () => {
    assert.equal(isCodeExecutionOrScriptWriteBoundary('eval', { code: 'import scanpy' }), true)
    assert.equal(isCodeExecutionOrScriptWriteBoundary('notebook_exec', { code: 'x = 1' }), true)
    assert.equal(
      isCodeExecutionOrScriptWriteBoundary('bash', { command: 'python3 scripts/quant.py' }),
      true
    )
    assert.equal(
      isCodeExecutionOrScriptWriteBoundary('write', { path: 'scripts/run.sh', content: '#!/bin/sh' }),
      true
    )
    assert.equal(
      isCodeExecutionOrScriptWriteBoundary('write', { path: 'samplesheet.csv', content: 'a,b' }),
      false
    )
    assert.equal(
      isCodeExecutionOrScriptWriteBoundary('edit', { path: 'scripts/run.sh' }),
      false
    )
    assert.equal(
      isCodeExecutionOrScriptWriteBoundary('bash', { command: 'ls -la data/' }),
      false
    )
  })

  it('blocks once on first execution/script boundary (Option A) and unlocks on retry without looping', () => {
    const gate = new CapabilityOrientationGate()
    assert.equal(gate.getState(), 'pending')

    // Read-only and non-script writes pass through without unlocking
    assert.equal(
      gate.beforeToolCall({
        toolName: 'bash',
        args: { command: 'ls -la data/fastq' },
        activeTools: FULL_ACTIVE_TOOLS
      }),
      undefined
    )
    assert.equal(
      gate.beforeToolCall({
        toolName: 'write',
        args: { path: 'samplesheet.csv', content: 'sample,fastq_1\n' },
        activeTools: FULL_ACTIVE_TOOLS
      }),
      undefined
    )
    assert.equal(gate.getState(), 'pending')

    // First attempt to write an executable script is blocked once
    const firstBlock = gate.beforeToolCall({
      toolName: 'write',
      args: { path: 'scripts/run_starsolo_sample.sh', content: '#!/bin/bash\nSTAR ...' },
      activeTools: FULL_ACTIVE_TOOLS
    })
    assert.ok(firstBlock?.block)
    assert.match(firstBlock.reason, /capability_search/)
    assert.equal(gate.getState(), 'prompted')

    // Option A: retrying directly unlocks to oriented and never blocks again
    const retry = gate.beforeToolCall({
      toolName: 'write',
      args: { path: 'scripts/run_starsolo_sample.sh', content: '#!/bin/bash\nSTAR ...' },
      activeTools: FULL_ACTIVE_TOOLS
    })
    assert.equal(retry, undefined)
    assert.equal(gate.getState(), 'oriented')

    // Subsequent eval / bash / notebook_exec calls pass with zero overhead
    assert.equal(
      gate.beforeToolCall({
        toolName: 'eval',
        args: { code: 'print(1)' },
        activeTools: FULL_ACTIVE_TOOLS
      }),
      undefined
    )
  })

  it('unlocks immediately when agent checks official capabilities first', () => {
    const cases: Array<{ toolName: string; args: unknown; isOfficialScriptTool?: boolean }> = [
      { toolName: 'capability_search', args: { query: 'scrnaseq' } },
      { toolName: 'Wrapper', args: { wrapper: 'nf-core/workflows/scrnaseq' } },
      { toolName: 'read', args: { path: 'skill://single-cell-qc' } },
      { toolName: 'Visualization', args: { prompt: 'plot UMAP' } },
      { toolName: 'mcp__pubmed__search', args: { query: 'STARsolo' } },
      { toolName: 'custom_skill_tool', args: {}, isOfficialScriptTool: true }
    ]

    for (const tc of cases) {
      const gate = new CapabilityOrientationGate()
      assert.equal(
        gate.beforeToolCall({
          toolName: tc.toolName,
          args: tc.args,
          activeTools: FULL_ACTIVE_TOOLS,
          isOfficialScriptTool: tc.isOfficialScriptTool
        }),
        undefined
      )
      assert.equal(gate.getState(), 'oriented', `expected ${tc.toolName} to unlock gate`)
      assert.equal(
        gate.beforeToolCall({
          toolName: 'bash',
          args: { command: 'python3 postprocess.py' },
          activeTools: FULL_ACTIVE_TOOLS
        }),
        undefined
      )
    }

    // General subagent does NOT count as official specialized capability orientation
    const generalGate = new CapabilityOrientationGate()
    assert.equal(
      generalGate.beforeToolCall({
        toolName: 'General',
        args: { prompt: 'do it' },
        activeTools: FULL_ACTIVE_TOOLS
      }),
      undefined
    )
    assert.equal(generalGate.getState(), 'pending')
  })

  it('resets per user_prompt in createExecutionHarnessExtension but NOT on background wakeups or continuations', () => {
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

    // User turn 1: starts pending -> first non-readonly bash blocked once
    beforeStart({ prompt: '对 data/fastq 做 10x 单细胞定量' })
    const blocked1 = toolCall({
      toolCallId: 'c1',
      toolName: 'bash',
      input: { command: 'STAR --soloType CB_UMI_Simple' }
    }) as { block?: boolean; reason?: string } | undefined
    assert.equal(blocked1?.block, true)

    // Agent calls capability_search -> unlocks
    assert.equal(
      toolCall({
        toolCallId: 'c2',
        toolName: 'capability_search',
        input: { query: 'STARsolo' }
      }),
      undefined
    )

    // Background wakeup must NOT reset oriented state
    beforeStart({ prompt: '<phi_wrapper_run_finished>done</phi_wrapper_run_finished>' })
    assert.equal(
      toolCall({
        toolCallId: 'c3',
        toolName: 'eval',
        input: { code: 'import scanpy' }
      }),
      undefined
    )

    // Stop continuation must NOT reset oriented state
    beforeStart({ prompt: '<phi_execution_harness>\nContinue.\n</phi_execution_harness>' })
    assert.equal(
      toolCall({
        toolCallId: 'c4',
        toolName: 'write',
        input: { path: 'scripts/summary.py', content: 'print("ok")' }
      }),
      undefined
    )

    // User turn 2 (new user_prompt): resets to pending -> blocks once again before new script write
    beforeStart({ prompt: '现在对表达矩阵做差异分析并画火山图' })
    const blocked2 = toolCall({
      toolCallId: 'c5',
      toolName: 'write',
      input: { path: 'scripts/volcano.R', content: 'library(ggplot2)' }
    }) as { block?: boolean; reason?: string } | undefined
    assert.equal(blocked2?.block, true)
  })

  it('stays inactive when capability_search is not an active tool or planModeActive is true', () => {
    const gate = new CapabilityOrientationGate()
    assert.equal(
      gate.beforeToolCall({
        toolName: 'bash',
        args: { command: 'python3 run.py' },
        activeTools: new Set(['bash', 'read', 'write'])
      }),
      undefined
    )
    assert.equal(
      gate.beforeToolCall({
        toolName: 'bash',
        args: { command: 'python3 run.py' },
        activeTools: FULL_ACTIVE_TOOLS,
        planModeActive: true
      }),
      undefined
    )
  })

  it('keeps blocking parallel code-execution calls within the same turn and omits Wrapper on Windows Native', () => {
    const gate = new CapabilityOrientationGate()
    const block1 = gate.beforeToolCall({
      toolName: 'bash',
      args: { command: 'python3 step1.py' },
      activeTools: FULL_ACTIVE_TOOLS,
      turnKey: 1,
      wrapperSupported: false
    })
    assert.equal(block1?.block, true)
    assert.equal(block1?.reason.includes('Wrapper'), false)
    assert.equal(block1?.reason.includes('Workflows'), false)

    // Parallel tool call in the SAME turn (turnKey: 1) must remain blocked
    const blockParallel = gate.beforeToolCall({
      toolName: 'bash',
      args: { command: 'python3 step2.py' },
      activeTools: FULL_ACTIVE_TOOLS,
      turnKey: 1,
      wrapperSupported: false
    })
    assert.equal(blockParallel?.block, true)
    assert.equal(gate.getState(), 'prompted')

    // Retry on the NEXT assistant turn (turnKey: 2) unlocks cleanly
    const retryNextTurn = gate.beforeToolCall({
      toolName: 'bash',
      args: { command: 'python3 step1.py' },
      activeTools: FULL_ACTIVE_TOOLS,
      turnKey: 2,
      wrapperSupported: false
    })
    assert.equal(retryNextTurn, undefined)
    assert.equal(gate.getState(), 'oriented')
  })
})
