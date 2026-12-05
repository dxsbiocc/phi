/**
 * Fixed synthetic data-QC workflow; runs on both Plan V1 and V2.
 * Real executor, inspect_dataset, artefacts and durable state; deterministic
 * injected runner, not a model/provider/network benchmark.
 * Run: node --import ./scripts/test-loader.mjs scripts/bench-plan-workflow.ts
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { createPlanExecutor } from '../src/main/agent/plan/execution/plan-executor'
import { parseAgentReport } from '../src/main/agent/agents/report'
import { runInspectDataset } from '../src/main/agent/engine/phi-extension/lib/inspect-dataset'
import { readPlanRun, writePlanRun } from '../src/main/agent/plan/persistence/plan-run-store'
import { PLAN_SPEC_VERSION, type PlanStep, type PlanSpec } from '../src/shared/planRunTypes'

const legacy = Number(PLAN_SPEC_VERSION) === 1
const rows = 2_048
const probes = 15
const groups = 3
type Summary = { rows: number; sum: number }

function step(
  id: string,
  instructions: string,
  dependsOn: string[],
  role: 'inspect' | 'write' | 'audit',
  output?: string
): PlanStep {
  return {
    id,
    title: id,
    instructions,
    acceptance: 'Verify the expected count and numeric sum.',
    dependsOn,
    ...(legacy
      ? {
          access: role === 'write' ? 'write' : 'read',
          capabilities: role === 'write' ? ['read', 'compute', 'write'] : ['read', 'compute']
        }
      : role === 'inspect'
        ? { agent: 'PlanInspect' }
        : {}),
    ...(role === 'audit' ? { agent: 'ScientificAudit' } : {}),
    ...(output ? { writes: [output], checks: [{ kind: 'non_empty_file', path: output }] } : {})
  }
}

function sum(items: Summary[]): Summary {
  return items.reduce(
    (total, item) => ({ rows: total.rows + item.rows, sum: total.sum + item.sum }),
    { rows: 0, sum: 0 }
  )
}

async function trial(): Promise<{
  elapsedMs: number
  outputSha256: string
  peakConcurrent: number
  persistences: number
}> {
  const root = await mkdtemp(join(tmpdir(), 'phi-plan-workflow-'))
  try {
    const stateRoot = join(root, 'state')
    await mkdir(stateRoot)
    const expected: Summary[] = []
    const observed = new Map<string, Summary>()
    const steps: PlanStep[] = []
    for (let index = 0; index < probes; index++) {
      const values = Array.from({ length: rows }, (_, row) => 1 + index + row)
      const path = `input-${index}.tsv`
      await writeFile(join(root, path), 'value\n' + values.join('\n') + '\n')
      expected.push({ rows, sum: values.reduce((total, value) => total + value, 0) })
      steps.push(step(`inspect-${index}`, `Inspect ${path} using inspect_dataset.`, [], 'inspect'))
    }
    for (let index = 0; index < groups; index++) {
      steps.push(
        step(
          `group-${index}`,
          `Compute group summary and write group-${index}.json.`,
          Array.from(
            { length: probes / groups },
            (_, member) => `inspect-${index * (probes / groups) + member}`
          ),
          'write',
          `group-${index}.json`
        )
      )
    }
    steps.push(
      step(
        'combine',
        'Combine group summaries and write result.json.',
        Array.from({ length: groups }, (_, index) => `group-${index}`),
        'write',
        'result.json'
      ),
      step('audit', 'Read and verify the completed numeric summary.', ['combine'], 'audit')
    )
    const spec: PlanSpec = { version: PLAN_SPEC_VERSION, goal: 'Synthetic numeric data QC', steps }
    const expectedTotal = sum(expected)
    let sequence = 0
    let active = 0
    let peakConcurrent = 0
    let persistences = 0
    let finish!: () => void
    let reject!: (reason: unknown) => void
    const finished = new Promise<void>((resolve, fail) => {
      finish = resolve
      reject = fail
    })
    const executor = createPlanExecutor({
      runner: {
        async start(input) {
          const id = /^## Current step: ([^:]+):/m.exec(input.task)?.[1]
          const step = steps.find((candidate) => candidate.id === id)
          assert.ok(step, 'step prompt should identify the scheduled task')
          const runId = `agent-${++sequence}`
          active++
          peakConcurrent = Math.max(peakConcurrent, active)
          if (step.writes?.length) assert.equal(active, 1, 'writers must be exclusive')
          const done = (async () => {
            try {
              if (step.id.startsWith('inspect-')) {
                const index = Number(step.id.slice(8))
                const result = await runInspectDataset({
                  cwd: root,
                  path: `input-${index}.tsv`,
                  mode: 'column_stats',
                  columns: ['value']
                })
                assert.equal(result.isError, false, result.text)
                assert.equal(result.details.scanComplete, true)
                const summary = {
                  rows: result.details.rowCount!,
                  sum: result.details.columnStats![0].sum!
                }
                assert.deepEqual(summary, expected[index])
                observed.set(step.id, summary)
              } else if (step.id.startsWith('group-')) {
                await writeFile(
                  join(root, step.writes![0]),
                  JSON.stringify(sum(step.dependsOn.map((id) => observed.get(id)!)))
                )
              } else if (step.id === 'combine') {
                const items = await Promise.all(
                  step.dependsOn.map(
                    async (id) =>
                      JSON.parse(await readFile(join(root, `${id}.json`), 'utf8')) as Summary
                  )
                )
                await writeFile(join(root, 'result.json'), JSON.stringify(sum(items)))
              } else {
                assert.deepEqual(
                  JSON.parse(await readFile(join(root, 'result.json'), 'utf8')),
                  expectedTotal
                )
              }
              return {
                ok: true as const,
                report: parseAgentReport(
                  '<phi_agent_result>{"status":"completed","missingInputs":[]}</phi_agent_result>'
                )
              }
            } finally {
              active--
            }
          })()
          return { runId, done }
        },
        stop() {
          throw new Error('Unexpected cancellation in a successful benchmark')
        }
      },
      store: {
        write(state) {
          writePlanRun(state, stateRoot)
          persistences++
        },
        read(sessionId, runId) {
          return readPlanRun(sessionId, runId, stateRoot)
        }
      },
      events: {
        emit(event) {
          if (event.type === 'run_finished') {
            if (event.state.status === 'completed') finish()
            else reject(new Error(`Unexpected terminal status: ${event.state.status}`))
          } else if (event.type === 'executor_error') {
            reject(new Error(event.error))
          } else if (event.state.status === 'paused') {
            reject(new Error(`Unexpected pause: ${JSON.stringify(event.state.pause)}`))
          }
        }
      },
      clock: () => new Date().toISOString(),
      ids: () => 'qc-plan',
      maxConcurrent: 3,
      async verifyStep({ step }) {
        for (const path of step.writes ?? [])
          assert.ok((await readFile(join(root, path))).length > 0)
        return { ok: true, failures: [] }
      }
    })
    const start = performance.now()
    const deadline = setTimeout(() => reject(new Error('Workflow timed out')), 30_000)
    try {
      await Promise.all([executor.start(spec, 'qc-session'), finished])
    } finally {
      clearTimeout(deadline)
    }
    const elapsedMs = performance.now() - start
    const data = await readFile(join(root, 'result.json'))
    assert.deepEqual(JSON.parse(data.toString()), expectedTotal)
    assert.equal(readPlanRun('qc-session', 'qc-plan', stateRoot)?.status, 'completed')
    assert.equal(peakConcurrent, 3)
    assert.equal(sequence, steps.length)
    return {
      elapsedMs,
      outputSha256: createHash('sha256').update(data).digest('hex'),
      peakConcurrent,
      persistences
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

async function main(): Promise<void> {
  await trial()
  const samples: Awaited<ReturnType<typeof trial>>[] = []
  for (let i = 0; i < 5; i++) samples.push(await trial())
  const times = samples.map((sample) => sample.elapsedMs).sort((a, b) => a - b)
  assert.equal(new Set(samples.map((sample) => sample.outputSha256)).size, 1)
  console.log(
    JSON.stringify({
      version: PLAN_SPEC_VERSION,
      steps: 20,
      inputRows: rows * probes,
      warmupRuns: 1,
      samples,
      medianMs: times[2]
    })
  )
}

void main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
