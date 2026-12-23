import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

import { RemoteEnvironmentService } from '../src/main/agent/remote-runtime/environment-service'
import { RemoteSkillService } from '../src/main/agent/remote-runtime/skill-service'
import {
  createRemoteRuntimeFixture,
  installFakeMicromamba,
  writeTestSkill
} from './helpers/remoteRuntimeFixture'

test('remote skills accept package-local ./environment.yml and provision it on the remote host', async () => {
  const fixture = createRemoteRuntimeFixture()
  installFakeMicromamba(fixture)
  try {
    const skill = writeTestSkill(fixture)
    const markdown = readFileSync(skill.filePath, 'utf8').replace(
      'phi:python@1',
      './environment.yml'
    )
    writeFileSync(skill.filePath, markdown)
    writeLocalEnvironment(skill.dir)
    const environments = new RemoteEnvironmentService({
      micromambaVersion: 'test',
      openWorkspace: async () => fixture.workspace,
      confirm: async () => true
    })
    const service = new RemoteSkillService({
      openWorkspace: async () => fixture.workspace,
      environments,
      listSkills: async () => [{ ...skill, insidePlugin: false }]
    })

    const listed = await service.scriptTools()
    assert.deepEqual(listed.problems, [])
    assert.deepEqual(
      listed.tools.map((tool) => tool.name),
      ['remotedemo_json', 'remotedemo_write']
    )
    const result = await service.run({
      requestId: 'local-environment-skill',
      runtimeSessionId: 'runtime-1',
      skill: skill.name,
      script: 'run.sh',
      args: []
    })
    assert.equal(result.exitCode, 0)
  } finally {
    fixture.cleanup()
  }
})

function writeLocalEnvironment(skillDir: string): void {
  writeFileSync(
    join(skillDir, 'environment.yml'),
    'name: local-skill\nchannels: [conda-forge]\ndependencies: [python=3.12]\n'
  )
  const locks = join(skillDir, 'locks')
  mkdirSync(locks)
  for (const platform of ['darwin-arm64', 'darwin-x64', 'linux-x64']) {
    writeFileSync(join(locks, `${platform}.txt`), '')
  }
}
