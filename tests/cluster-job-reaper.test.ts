import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import nodeTest from 'node:test'
import { fileURLToPath } from 'node:url'

import { resolveBunExecutable } from '../src/main/agent/engine/bun-executable'

const bunRuntime = 'Bun' in globalThis
if (!bunRuntime) {
  nodeTest('cluster job reaper suite (via Bun runtime)', () => {
    const result = spawnSync(resolveBunExecutable(), ['test', fileURLToPath(import.meta.url)], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 180_000
    })
    assert.equal(
      result.status,
      0,
      `Bun test failed (status=${result.status}):\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`
    )
  })
}
const test: typeof nodeTest = bunRuntime
  ? nodeTest
  : ((() => undefined) as unknown as typeof nodeTest)

const { createSession } = bunRuntime
  ? await import('../src/main/agent/engine/in-process/session-creation')
  : ({} as typeof import('../src/main/agent/engine/in-process/session-creation'))
const { abortSession, cancelSessionShellJob, disposeSession, listSessionShellJobs } = bunRuntime
  ? await import('../src/main/agent/engine/in-process/session-runtime')
  : ({} as typeof import('../src/main/agent/engine/in-process/session-runtime'))
const { sessions } = bunRuntime
  ? await import('../src/main/agent/engine/in-process/state')
  : ({} as typeof import('../src/main/agent/engine/in-process/state'))
const { readSessionClusterLedger } = bunRuntime
  ? await import('../src/main/agent/engine/in-process/cluster-job-reaper')
  : ({} as typeof import('../src/main/agent/engine/in-process/cluster-job-reaper'))
const { PHI_CLUSTER_LEDGER_DIR_ENV } = bunRuntime
  ? await import('../src/main/agent/engine/phi-extension')
  : ({} as typeof import('../src/main/agent/engine/phi-extension'))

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
import { mkdirSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs'
const statePath = ${JSON.stringify(statePath)}
const lockDir = statePath + '.lock'
const tool = process.argv[2]
const args = process.argv.slice(3)
const deadline = Date.now() + 3000
while (true) {
  try {
    mkdirSync(lockDir)
    break
  } catch {
    if (Date.now() > deadline) throw new Error('lock timeout')
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5)
  }
}
try {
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
} finally {
  try { rmdirSync(lockDir) } catch {}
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

      // Abort session -> RAII reaper cancels remaining PBS + LSF jobs asynchronously and clears ledger!
      await abortSession({ sessionId })
      const reapDeadline = Date.now() + 5_000
      let stateAfterAbort = JSON.parse(readFileSync(fake.statePath, 'utf8')) as FakeClusterState
      while (
        (!stateAfterAbort.jobs[1]!.cancelled || !stateAfterAbort.jobs[2]!.cancelled) &&
        Date.now() < reapDeadline
      ) {
        await new Promise((r) => setTimeout(r, 25))
        stateAfterAbort = JSON.parse(readFileSync(fake.statePath, 'utf8')) as FakeClusterState
      }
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

test(
  'cluster reaper preserves ledger on transient squeue errors, tracks Slurm array jobs, and avoids clobbering concurrent appends',
  { skip: process.platform === 'win32' },
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'phi-cluster-edge-'))
    const binDir = join(root, 'bin')
    const ledgerDir = join(root, 'ledger')
    mkdirSync(binDir, { recursive: true })
    mkdirSync(ledgerDir, { recursive: true })
    const sessionId = `sess-edge-${Date.now()}`
    const ledgerFile = join(ledgerDir, `${sessionId}.tsv`)

    try {
      const { listOwnedClusterJobs } =
        await import('../src/main/agent/engine/in-process/cluster-job-reaper')

      // 1) Transient squeue failure (e.g. controller timeout) must NOT prune the ledger!
      writeFileSync(
        join(binDir, 'squeue'),
        '#!/bin/sh\necho "slurm_load_jobs error: Socket timed out" >&2\nexit 1\n',
        { mode: 0o755 }
      )
      writeFileSync(ledgerFile, `slurm\t220001\t\ttc-1\t${Date.now()}\tsbatch run.sh\n`, {
        mode: 0o600
      })
      const env = { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ''}` }
      const duringOutage = await listOwnedClusterJobs({ sessionId, ledgerDir, env })
      assert.equal(duringOutage.length, 0)
      assert.equal(
        readSessionClusterLedger(sessionId, { ledgerDir }).length,
        1,
        'transient squeue timeout must NOT prune live ledger entries'
      )

      // 2) Slurm array job task IDs (`220001_1`, `220001_[2-10]`) map back to base job ID `220001`,
      //    and a concurrent append while squeue is running is NOT clobbered when another job finishes.
      writeFileSync(
        ledgerFile,
        [
          `slurm\t220001\t\ttc-1\t${Date.now()}\tsbatch --array=1-10 arr.sh`,
          `slurm\t220002\t\ttc-2\t${Date.now()}\tsbatch finished.sh`
        ].join('\n') + '\n',
        { mode: 0o600 }
      )
      writeFileSync(
        join(binDir, 'squeue'),
        [
          '#!/bin/sh',
          // Simulate a concurrent sbatch appending 220003 while squeue is executing.
          `printf "slurm\\t220003\\t\\ttc-3\\t%s\\tsbatch concurrent.sh\\n" "${Date.now()}" >> "${ledgerFile}"`,
          'printf "220001_[2-10]\\tPENDING\\n"',
          'printf "220001_1\\tRUNNING\\n"'
        ].join('\n') + '\n',
        { mode: 0o755 }
      )
      const active = await listOwnedClusterJobs({ sessionId, ledgerDir, env })
      assert.equal(active.length, 1)
      assert.equal(active[0]!.jobId, 'cluster:slurm:220001')
      assert.equal(active[0]!.state, 'running', 'array job with running task must report running')

      const ledgerAfter = readSessionClusterLedger(sessionId, { ledgerDir })
      assert.deepEqual(
        ledgerAfter.map((e) => e.jobId).sort(),
        ['220001', '220003'],
        'finished 220002 must be pruned while concurrently appended 220003 is preserved'
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
)
