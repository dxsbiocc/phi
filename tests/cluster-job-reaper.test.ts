import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createSession } from '../src/main/agent/engine/in-process/session-creation'
import {
  abortSession,
  cancelSessionShellJob,
  disposeSession,
  listSessionShellJobs
} from '../src/main/agent/engine/in-process/session-runtime'
import { sessions } from '../src/main/agent/engine/in-process/state'
import { readSessionClusterLedger } from '../src/main/agent/engine/in-process/cluster-job-reaper'
import { PHI_CLUSTER_LEDGER_DIR_ENV } from '../src/main/agent/engine/phi-extension'

interface FakeClusterState {
  nextId: number
  jobs: Array<{
    scheduler: 'slurm' | 'pbs' | 'lsf'
    id: string
    state: string
    argv: string[]
    cancelled: boolean
  }>
}

function createFakeClusterTools(root: string): { binDir: string; statePath: string } {
  const binDir = join(root, 'fake-hpc-bin')
  mkdirSync(binDir, { recursive: true })
  const statePath = join(root, 'hpc-state.json')
  writeFileSync(statePath, JSON.stringify({ nextId: 10001, jobs: [] } satisfies FakeClusterState))

  const driverJs = join(root, 'fake-hpc-driver.mjs')
  writeFileSync(
    driverJs,
    `
import { readFileSync, writeFileSync } from 'node:fs'
const statePath = ${JSON.stringify(statePath)}
const tool = process.argv[2]
const args = process.argv.slice(3)
const state = JSON.parse(readFileSync(statePath, 'utf8'))
const save = () => writeFileSync(statePath, JSON.stringify(state, null, 2))

if (tool === 'sbatch') {
  const id = String(state.nextId++)
  state.jobs.push({ scheduler: 'slurm', id, state: 'RUNNING', argv: args, cancelled: false })
  save()
  console.log('Submitted batch job ' + id)
} else if (tool === 'squeue') {
  const jIdx = args.indexOf('-j')
  const wanted = jIdx >= 0 ? new Set(String(args[jIdx + 1] || '').split(',')) : null
  for (const job of state.jobs) {
    if (job.scheduler !== 'slurm' || job.cancelled) continue
    if (wanted && !wanted.has(job.id)) continue
    console.log(job.id + '\\t' + job.state)
  }
} else if (tool === 'scancel') {
  const ids = new Set(args)
  for (const job of state.jobs) {
    if (job.scheduler === 'slurm' && ids.has(job.id)) job.cancelled = true
  }
  save()
} else if (tool === 'qsub') {
  const id = String(state.nextId++) + '.pbs'
  state.jobs.push({ scheduler: 'pbs', id, state: 'Q', argv: args, cancelled: false })
  save()
  console.log(id)
} else if (tool === 'qstat') {
  const wanted = new Set(args)
  for (const job of state.jobs) {
    if (job.scheduler !== 'pbs' || job.cancelled) continue
    if (wanted.size > 0 && !wanted.has(job.id)) continue
    console.log(job.id + ' jobname user 00:00:01 ' + job.state + ' batch')
  }
} else if (tool === 'qdel') {
  const ids = new Set(args)
  for (const job of state.jobs) {
    if (job.scheduler === 'pbs' && ids.has(job.id)) job.cancelled = true
  }
  save()
} else if (tool === 'bsub') {
  const id = String(state.nextId++)
  state.jobs.push({ scheduler: 'lsf', id, state: 'RUN', argv: args, cancelled: false })
  save()
  console.log('Job <' + id + '> is submitted to default queue <normal>.')
} else if (tool === 'bjobs') {
  const wanted = new Set(args.filter((a) => /^\\d+$/.test(a)))
  for (const job of state.jobs) {
    if (job.scheduler !== 'lsf' || job.cancelled) continue
    if (wanted.size > 0 && !wanted.has(job.id)) continue
    console.log(job.id + ' ' + job.state)
  }
} else if (tool === 'bkill') {
  const ids = new Set(args)
  for (const job of state.jobs) {
    if (job.scheduler === 'lsf' && ids.has(job.id)) job.cancelled = true
  }
  save()
}
`
  )

  for (const tool of [
    'sbatch',
    'squeue',
    'scancel',
    'qsub',
    'qstat',
    'qdel',
    'bsub',
    'bjobs',
    'bkill'
  ]) {
    writeFileSync(
      join(binDir, tool),
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(driverJs)} ${tool} "$@"\n`,
      { mode: 0o755 }
    )
  }
  return { binDir, statePath }
}

test(
  'RAII cluster job lifecycle: sbatch/qsub/bsub auto-register in ledger, surface in UI shellJobs, cancel individually, and reap completely on abort/dispose',
  { timeout: 20_000 },
  async (t) => {
    if (process.platform === 'win32') {
      t.skip('POSIX-only cluster reaper test')
      return
    }
    const root = mkdtempSync(join(tmpdir(), 'phi-cluster-reaper-'))
    const ledgerDir = join(root, 'ledger')
    const sessionId = `hpc-sess-${randomUUID()}`
    const origPath = process.env.PATH
    const origLedgerDir = process.env[PHI_CLUSTER_LEDGER_DIR_ENV]

    try {
      const fake = createFakeClusterTools(root)
      process.env.PATH = `${fake.binDir}:${origPath ?? '/usr/bin:/bin'}`
      process.env[PHI_CLUSTER_LEDGER_DIR_ENV] = ledgerDir

      await createSession({
        sessionId,
        cwd: root,
        agentDir: root,
        sessionManager: { kind: 'memory', cwd: root }
      })
      const entry = sessions.get(sessionId)!
      const bashTool = entry.result.session.getToolByName('bash') as {
        execute: (id: string, args: Record<string, unknown>) => Promise<unknown>
      }

      // Submit Slurm, PBS, and LSF jobs via regular bash calls (no async:true needed!)
      await bashTool.execute('tc-slurm', { command: 'sbatch run_star.slurm' })
      await bashTool.execute('tc-pbs', { command: 'qsub run_deseq2.pbs' })
      await bashTool.execute('tc-lsf', { command: 'bsub -q normal run_gatk.sh' })

      const ledgerBefore = readSessionClusterLedger(sessionId, { ledgerDir })
      assert.equal(ledgerBefore.length, 3, 'all 3 cluster jobs must be registered in RAII ledger')

      // Verify sbatch shim attached --comment=phi.owner.session=<sessionId>
      const stateAfterSubmit = JSON.parse(readFileSync(fake.statePath, 'utf8')) as FakeClusterState
      assert.ok(
        stateAfterSubmit.jobs[0]!.argv.includes(`--comment=phi.owner.session=${sessionId}`),
        'sbatch shim must inject phi.owner.session comment'
      )

      // All 3 jobs must surface in listSessionShellJobs with accurate live states
      const listed = (await listSessionShellJobs()) as Array<{
        agentSessionId: string
        jobId: string
        state: string
        command: string
      }>
      const slurmJob = listed.find(
        (j) => j.agentSessionId === sessionId && j.jobId === 'cluster:slurm:10001'
      )
      const pbsJob = listed.find(
        (j) => j.agentSessionId === sessionId && j.jobId === 'cluster:pbs:10002.pbs'
      )
      const lsfJob = listed.find(
        (j) => j.agentSessionId === sessionId && j.jobId === 'cluster:lsf:10003'
      )
      assert.ok(slurmJob && slurmJob.state === 'running', 'Slurm job must appear as running')
      assert.ok(pbsJob && pbsJob.state === 'queued', 'PBS job must appear as queued')
      assert.ok(lsfJob && lsfJob.state === 'running', 'LSF job must appear as running')

      // Cancel ONLY the Slurm job from UI -> scancel 10001, PBS & LSF remain active
      const cancelSlurm = await cancelSessionShellJob({
        sessionId,
        jobId: 'cluster:slurm:10001'
      })
      assert.equal(cancelSlurm.ok, true)
      const stateAfterSlurmCancel = JSON.parse(
        readFileSync(fake.statePath, 'utf8')
      ) as FakeClusterState
      assert.equal(stateAfterSlurmCancel.jobs[0]!.cancelled, true, 'Slurm job must be cancelled')
      assert.equal(stateAfterSlurmCancel.jobs[1]!.cancelled, false, 'PBS job must stay active')
      assert.equal(stateAfterSlurmCancel.jobs[2]!.cancelled, false, 'LSF job must stay active')

      // Abort session -> RAII reaper cancels remaining PBS + LSF jobs and clears ledger!
      await abortSession({ sessionId })
      const stateAfterAbort = JSON.parse(readFileSync(fake.statePath, 'utf8')) as FakeClusterState
      assert.equal(stateAfterAbort.jobs[1]!.cancelled, true, 'PBS job must be reaped on abort')
      assert.equal(stateAfterAbort.jobs[2]!.cancelled, true, 'LSF job must be reaped on abort')

      const listedAfterAbort = (await listSessionShellJobs()) as Array<{
        agentSessionId: string
      }>
      assert.equal(
        listedAfterAbort.filter((j) => j.agentSessionId === sessionId).length,
        0,
        '0 cluster jobs may remain visible after abort'
      )

      // Dispose session -> ledger file must be unlinked (RAII cleanup)
      await disposeSession({ sessionId })
      assert.equal(
        existsSync(join(ledgerDir, `${sessionId}.tsv`)),
        false,
        'session ledger file must be removed on dispose'
      )
    } finally {
      process.env.PATH = origPath
      if (origLedgerDir === undefined) delete process.env[PHI_CLUSTER_LEDGER_DIR_ENV]
      else process.env[PHI_CLUSTER_LEDGER_DIR_ENV] = origLedgerDir
      await disposeSession({ sessionId }).catch(() => undefined)
      rmSync(root, { recursive: true, force: true })
    }
  }
)
