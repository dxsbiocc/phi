import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

import {
  createRemoteSkillSyncNotifier,
  stageRemoteKernelSkills
} from '../src/main/agent/remote-kernel-skills'
import { createRemoteRuntimeFixture } from './helpers/remoteRuntimeFixture'

function putSkill(agentDir: string, folder: string, name: string): string {
  const directory = join(agentDir, 'skills', folder)
  mkdirSync(directory, { recursive: true })
  writeFileSync(
    join(directory, 'SKILL.md'),
    `---\nname: ${JSON.stringify(name)}\ndescription: An enabled synthetic Skill.\n---\nRun the test.\n`
  )
  return directory
}

test('Skill upload warnings name only safe failed resources and preserve successful uploads', async () => {
  const fixture = createRemoteRuntimeFixture()
  try {
    const agentDir = join(fixture.root, 'agent')
    const secret = join(fixture.root, 'private-sentinel.txt')
    writeFileSync(secret, 'private')
    putSkill(agentDir, 'success', 'stage-success')
    for (const [folder, name] of [
      ['upload-failed', 'stage-failed'],
      ['invalid-name', '/private/skill']
    ]) {
      const dir = putSkill(agentDir, folder, name)
      symlinkSync(secret, join(dir, 'hidden-credential-link'))
    }

    const result = await stageRemoteKernelSkills({ agentDir, workspace: fixture.workspace })

    assert.ok(result.skillNames.includes('stage-success'))
    assert.ok(
      result.skillFiles.some((path) => readFileSync(path, 'utf8').includes('name: "stage-success"'))
    )
    assert.ok(!result.skillNames.includes('stage-failed'))
    assert.ok(!result.skillNames.includes('/private/skill'))
    assert.deepEqual(result.syncNotice, {
      failedSkillNames: ['stage-failed'],
      failureDetails: [
        {
          name: 'stage-failed',
          reason: 'Skill resource contains an unsafe symlink'
        }
      ],
      omittedSkillCount: 1,
      projectScanFailed: false
    })
    assert.doesNotMatch(JSON.stringify(result.syncNotice), /private|hidden-credential-link/)
  } finally {
    fixture.cleanup()
  }
})

test('abort during Skill staging propagates instead of reporting an upload failure', async () => {
  const fixture = createRemoteRuntimeFixture()
  try {
    const agentDir = join(fixture.root, 'agent')
    putSkill(agentDir, 'cancelled', 'stage-cancelled')
    const controller = new AbortController()
    const cancellation = new Error('aborted-test-staging')
    fixture.workspace.execWithInput = async () => {
      controller.abort(cancellation)
      throw new Error('an interrupted upload should not become a warning')
    }

    await assert.rejects(
      stageRemoteKernelSkills({
        agentDir,
        workspace: fixture.workspace,
        signal: controller.signal
      }),
      (error) => error === cancellation
    )
  } finally {
    fixture.cleanup()
  }
})

test('unchanged Skill refreshes stay quiet and notice failures do not interrupt syncing', () => {
  const sent: string[] = []
  const publish = createRemoteSkillSyncNotifier((sessionId) => {
    sent.push(sessionId)
    throw new Error('timeline unavailable')
  })
  const params = {}
  const notice = {
    failedSkillNames: ['stage-failed'],
    omittedSkillCount: 0,
    projectScanFailed: false
  }

  assert.doesNotThrow(() => publish(params, 'session-1', notice))
  publish(params, 'session-1', { ...notice })
  assert.deepEqual(sent, ['session-1'])
  publish(params, 'session-1')
  assert.doesNotThrow(() => publish(params, 'session-1', notice))
  assert.deepEqual(sent, ['session-1', 'session-1'])
})
