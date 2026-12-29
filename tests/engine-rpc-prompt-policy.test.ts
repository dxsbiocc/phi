import assert from 'node:assert/strict'
import test from 'node:test'
import { rpcPromptPolicy } from '../src/main/agent/engine/phi-extension/lib/rpc-prompt-policy'
const base = {
  schema: 1,
  nonce: 'owned',
  phiSessionId: 'phi',
  projectId: 'project',
  projectRoot: '/remote/work',
  contextRoot: '/remote/work',
  hostAlias: 'fixture-host',
  generation: 1,
  contextFiles: [
    { path: 'ssh://fixture-host/remote/work/AGENTS.md', content: 'Project instructions' }
  ]
}
test('trusted prompt policy is bounded and keeps remote paths distinct from a local anchor', () => {
  const policy = rpcPromptPolicy(base)
  assert.ok(Object.isFrozen(policy.contextFiles[0]))
  for (const path of [
    'ssh://peer/remote/work/AGENTS.md',
    'ssh://fixture-host/remote/work/../peer/AGENTS.md',
    '/remote/work/AGENTS.md',
    'ssh://fixture-host/remote/work-other/AGENTS.md'
  ])
    assert.throws(() => rpcPromptPolicy({ ...base, contextFiles: [{ path, content: 'spoof' }] }))
  assert.throws(() =>
    rpcPromptPolicy({ ...base, contextFiles: [...base.contextFiles, ...base.contextFiles] })
  )
  assert.throws(() => rpcPromptPolicy({ ...base, personaMarkdown: 'x'.repeat(65537) }))
  assert.throws(() => rpcPromptPolicy({ ...base, permissionMode: 'auto' }))
  for (const workMode of ['auto', 'direct', 'plan', 'plan_execute'] as const) {
    assert.equal(rpcPromptPolicy({ ...base, workMode }).workMode, workMode)
  }
  assert.throws(() => rpcPromptPolicy({ ...base, workMode: 'full' }))
  assert.throws(() => rpcPromptPolicy({ ...base, workMode: { value: 'plan' } }))
})

test('instruction display roots may retain the registered SSH symlink while tool cwd is canonical', () => {
  const policy = rpcPromptPolicy({
    ...base,
    projectRoot: '/canonical/work',
    contextRoot: '/remote/work'
  })
  assert.equal(policy.projectRoot, '/canonical/work')
  assert.equal(policy.contextFiles[0].path, 'ssh://fixture-host/remote/work/AGENTS.md')
})
