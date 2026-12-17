import assert from 'node:assert/strict'
import test from 'node:test'

import { RemoteNotebookRuntimeController } from '../src/main/agent/notebook/remote-analysis-notebook-backend'
import type {
  JupyterRuntimeBackend,
  JupyterRuntimeStatus
} from '../src/main/agent/notebook/jupyter-runtime-backend'
import {
  describeRemoteJupyterError,
  RemoteJupyterStartJobs
} from '../src/main/agent/notebook/remote-jupyter-start-jobs'
import { REMOTE_JUPYTER_JOB_MAX_ENTRIES } from '../src/shared/remoteJupyterJobTypes'

const project = { projectId: 'p1', projectName: 'GPU', serverLabel: 'gpu-login' }

test('a startup job records steps, server output and the failure with its causes', () => {
  const jobs = new RemoteJupyterStartJobs()
  const seen: string[] = []
  jobs.subscribe((job) => seen.push(job.state))
  const job = jobs.begin(project)
  job.step('正在检测服务器上已有的 Jupyter')
  job.state('starting_lease')
  job.output('ModuleNotFoundError: jupyter_server\n')
  job.state('preparing_environment')
  job.fail(new Error('远程 Jupyter 在 3 次尝试后仍未就绪', { cause: new Error('进程提前退出') }))
  job.output('late line is ignored')

  const [recorded] = jobs.list()
  assert.equal(recorded?.state, 'failed')
  assert.equal(recorded?.error, '远程 Jupyter 在 3 次尝试后仍未就绪: 进程提前退出')
  assert.equal(recorded?.phase, 'Startup failed')
  assert.equal(recorded?.phaseCode, 'failed')
  assert.deepEqual(
    recorded?.entries.map((entry) => [entry.kind, entry.text, entry.code, entry.params]),
    [
      ['step', '正在检测服务器上已有的 Jupyter', undefined, undefined],
      ['step', 'Starting Jupyter Server over SSH', 'starting_lease', undefined],
      ['output', 'ModuleNotFoundError: jupyter_server', undefined, undefined],
      ['error', '远程 Jupyter 在 3 次尝试后仍未就绪: 进程提前退出', undefined, undefined]
    ]
  )
  assert.ok(recorded?.finishedAt)
  assert.equal(seen.at(-1), 'failed')
})

test('job logs are capped and only the newest finished jobs are kept', () => {
  const jobs = new RemoteJupyterStartJobs()
  const chatty = jobs.begin(project)
  for (let index = 0; index < REMOTE_JUPYTER_JOB_MAX_ENTRIES + 50; index += 1) {
    chatty.output(`line ${index}`)
  }
  assert.equal(jobs.list()[0]?.entries.length, REMOTE_JUPYTER_JOB_MAX_ENTRIES)
  assert.equal(jobs.list()[0]?.entries.at(-1)?.text, `line ${REMOTE_JUPYTER_JOB_MAX_ENTRIES + 49}`)
  chatty.succeed()
  for (let index = 0; index < 30; index += 1) jobs.begin(project).cancel()
  assert.equal(jobs.list().length, 20)
})

test('error descriptions follow the cause chain without repeating messages', () => {
  const inner = new Error('probe timed out')
  assert.equal(
    describeRemoteJupyterError(
      new Error('start failed', { cause: new Error('retry', { cause: inner }) })
    ),
    'start failed: retry: probe timed out'
  )
  assert.equal(describeRemoteJupyterError(new Error('same', { cause: new Error('same') })), 'same')
  assert.equal(describeRemoteJupyterError(new Error('')), 'Unknown error')
})

test('coded job text keeps formatter parameters beside its English fallback', () => {
  const jobs = new RemoteJupyterStartJobs()
  const job = jobs.begin(project)
  assert.equal(jobs.list()[0]?.phaseCode, 'preparing')

  job.step('Connecting to gpu-login; preparing to start remote Jupyter', {
    code: 'connecting',
    params: { serverLabel: 'gpu-login' }
  })
  job.state('reconciling', '服务器返回的原始状态')

  const [recorded] = jobs.list()
  assert.equal(recorded?.phaseCode, 'reconciling')
  assert.deepEqual(recorded?.entries[0], {
    at: recorded?.entries[0]?.at,
    kind: 'step',
    text: 'Connecting to gpu-login; preparing to start remote Jupyter',
    code: 'connecting',
    params: { serverLabel: 'gpu-login' }
  })
  assert.equal(
    recorded?.entries[1]?.text,
    'Checking whether the old Jupyter has exited: 服务器返回的原始状态'
  )
  assert.equal(recorded?.entries[1]?.code, 'reconciling')
  assert.deepEqual(recorded?.entries[1]?.params, { detail: '服务器返回的原始状态' })
})

function failingRuntime(error: Error): JupyterRuntimeBackend {
  const status: JupyterRuntimeStatus = {
    kind: 'ssh',
    projectCwd: '/server/project',
    state: 'stopped',
    hasConnection: false
  }
  return {
    kind: 'ssh',
    status: () => status,
    start: async () => {
      throw error
    },
    stop: async () => undefined,
    connection: () => null
  } as unknown as JupyterRuntimeBackend
}

test('a failed start keeps the cause in the runtime status and finishes its job', async () => {
  const jobs = new RemoteJupyterStartJobs()
  const controller = new RemoteNotebookRuntimeController({
    projectCwd: '/server/project',
    serverLabel: 'gpu-login',
    runtime: failingRuntime(
      new Error('远程 Jupyter 在 3 次尝试后仍未就绪', { cause: new Error('进程提前退出') })
    ),
    beginJob: () => jobs.begin(project)
  })
  controller.start()
  await controller.waitForStart()
  assert.equal(controller.status().state, 'error')
  assert.equal(controller.status().message, '远程 Jupyter 在 3 次尝试后仍未就绪: 进程提前退出')
  const [job] = jobs.list()
  assert.equal(job?.state, 'failed')
  assert.equal(job?.entries[0]?.text, 'Connecting to gpu-login; preparing to start remote Jupyter')
  assert.equal(job?.entries[0]?.code, 'connecting')
  assert.deepEqual(job?.entries[0]?.params, { serverLabel: 'gpu-login' })
})

test('shared host controller updates startup job project metadata on promotion and sibling start', async () => {
  const jobs = new RemoteJupyterStartJobs()
  const controller = new RemoteNotebookRuntimeController({
    projectCwd: '/server/project-a',
    projectId: 'proj-a',
    projectName: 'Project A',
    serverLabel: 'gpu-login',
    runtime: failingRuntime(new Error('start failed')),
    beginJob: (active) =>
      jobs.begin({
        projectId: active.projectId ?? active.projectCwd,
        projectName: active.projectName ?? 'fallback',
        serverLabel: 'gpu-login'
      })
  })

  controller.setActiveProject({
    projectCwd: '/server/project-b',
    projectId: 'proj-b',
    projectName: 'Project B'
  })
  controller.start()
  await controller.waitForStart()
  assert.equal(jobs.list()[0]?.projectId, 'proj-b')
  assert.equal(jobs.list()[0]?.projectName, 'Project B')
  assert.equal(controller.status().projectCwd, '/server/project-b')

  controller.start(undefined, {
    projectCwd: '/server/project-c',
    projectId: 'proj-c',
    projectName: 'Project C'
  })
  await controller.waitForStart()
  assert.equal(jobs.list()[0]?.projectId, 'proj-c')
  assert.equal(jobs.list()[0]?.projectName, 'Project C')
  assert.equal(controller.status().projectCwd, '/server/project-c')

  await assert.rejects(
    controller.ensureReady(
      { approveRemoteJupyterStart: async () => true },
      { projectCwd: '/server/project-d', projectId: 'proj-d', projectName: 'Project D' }
    )
  )
  assert.equal(jobs.list()[0]?.projectId, 'proj-d')
  assert.equal(jobs.list()[0]?.projectName, 'Project D')
  assert.equal(controller.status().projectCwd, '/server/project-d')
})
