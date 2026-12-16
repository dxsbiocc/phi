import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import test from 'node:test'

import { resolveBunExecutable } from '../src/main/agent/engine/bun-executable'

test('SSH capability refresh preserves desktop-synced installedWrappers and staged skill files (via Bun runtime)', () => {
  const bun = resolveBunExecutable()
  const script = `
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { AgentRunRegistry } from './src/main/agent/agents/registry.ts'
import { createSessionCapabilityRefreshHandler } from './src/main/agent/engine/in-process/session-capability-refresh.ts'
import { setWorkerOutbound } from './src/main/agent/engine/in-process/ipc.ts'
import { sessions } from './src/main/agent/engine/in-process/state.ts'

const root = mkdtempSync(join(tmpdir(), 'phi-remote-cap-refresh-'))
const remoteAgentDir = join(root, 'remote-agent')
const remoteCwd = join(root, 'remote-project')
mkdirSync(remoteAgentDir, { recursive: true })
mkdirSync(remoteCwd, { recursive: true })

const sessionId = 'ssh-refresh-preservation-test'
const stagedSkillPath = '/home/user/.phi/runtime/staged-skills/omics-visualization/SKILL.md'
let sessionResourceOptions = {
  cwd: remoteCwd,
  additionalSkillFiles: [stagedSkillPath]
}
let reloadCount = 0
let refreshSkillsCount = 0
let markChangedCount = 0

const resourceSnapshot = {
  personaMarkdown: '',
  phiAgents: [],
  capabilityCatalog: {
    generation: 'desktop-gen-1',
    installedWrappers: [
      {
        id: 'nf-core/workflows/scrnaseq',
        title: 'nf-core/scrnaseq',
        summary: 'Pipeline for processing 10x Genomics single cell rnaseq data',
        packageId: 'workflow-nf-core-scrnaseq'
      }
    ],
    installedPluginIds: ['single-cell'],
    catalogPackages: [
      {
        type: 'wrapper',
        id: 'module-nf-core-star-starsolo',
        title: 'STARsolo',
        summary: 'STARsolo single-cell quantification'
      }
    ]
  }
}

sessions.set(sessionId, { id: sessionId, executionHost: 'ssh', disposing: false })
setWorkerOutbound({
  send: () => undefined,
  event: () => undefined,
  hostRequest: async (method) => {
    if (method === 'skills.scriptTools') return { tools: [], problems: [] }
    return {}
  }
})

try {
  const refresh = createSessionCapabilityRefreshHandler({
    record: { executionHost: 'ssh', remoteProject: { projectId: 'proj-1' } },
    sessionId,
    cwd: remoteCwd,
    agentDir: remoteAgentDir,
    resources: { reload: async () => { reloadCount += 1 } },
    parentRef: { current: { session: { refreshSkills: async () => { refreshSkillsCount += 1 } } } },
    getSessionResourceOptions: () => sessionResourceOptions,
    setSessionResourceOptions: (next) => { sessionResourceOptions = next },
    liveSkills: { allowedSkills: ['omics-visualization'] },
    phiAgents: [],
    agentRunners: new Map(),
    runnerFor: () => async () => ({ status: 'completed', text: '' }),
    agentRuns: new AgentRunRegistry(),
    capabilityRegistrar: { register: async (tools) => tools.map((t) => t.name) },
    customTools: [],
    setSkillTools: () => undefined,
    resourceSnapshot,
    capabilityController: { markChanged: () => { markChangedCount += 1 } }
  })

  await refresh({
    ok: true,
    installed: true,
    root: { type: 'plugin', id: 'visualization', version: '1.5.0' },
    packages: [{ type: 'wrapper', id: 'nf-core/workflows/scrnaseq', version: '1.0.0' }]
  })

  assert.equal(reloadCount, 1)
  assert.equal(refreshSkillsCount, 1)
  assert.equal(markChangedCount, 1)
  assert.deepEqual(sessionResourceOptions.additionalSkillFiles, [stagedSkillPath])
  assert.deepEqual(
    resourceSnapshot.capabilityCatalog.installedWrappers.map((w) => w.id),
    ['nf-core/workflows/scrnaseq']
  )
  assert.deepEqual(resourceSnapshot.capabilityCatalog.installedPluginIds, [
    'single-cell',
    'visualization'
  ])
  assert.equal(resourceSnapshot.capabilityCatalog.catalogPackages.length, 1)
  console.log('SSH_REFRESH_OK')
} finally {
  setWorkerOutbound(undefined)
  sessions.delete(sessionId)
  rmSync(root, { recursive: true, force: true })
}
`
  const out = execFileSync(bun, ['-e', script], {
    cwd: process.cwd(),
    encoding: 'utf8',
    timeout: 30_000
  })
  assert.match(out, /SSH_REFRESH_OK/)
})
