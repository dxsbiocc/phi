import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'

import { CORE_TOOLS } from '../src/main/agent/core-tools'
import { validateSkill } from '../src/main/agent/content/skill'
import { CORE_SKILL_NAMES, isCoreSkill } from '../src/main/agent/enablement/state'
import { coreBundledSkillFiles } from '../src/main/agent/engine/in-process/capability-refresh'
import { CORE_PLANNING_READ_ONLY_TOOLS } from '../src/main/agent/engine/phi-extension/lib/plan-mode'
import {
  buildCapabilityValidateTool,
  expandHomePath,
  isPathWithinPhiHome,
  validateCapabilityTarget
} from '../src/main/agent/packages/capability-validate-tool'
import { allowScopedAgentTool } from '../src/main/agent/agents/tool-resolution'
import { discoverPhiAgents } from '../src/main/agent/agents/discovery'
import { buildPromoteMemoryPrompt } from '../src/renderer/src/features/memory/lib/promoteMemoryPrompt'
import { expandLearnSlashCommand } from '../src/shared/learnSlashCommand'

function withTempWorkspace(run: (root: string) => Promise<void> | void): Promise<void> | void {
  const root = mkdtempSync(join(tmpdir(), 'phi-active-learning-'))
  const cleanup = (): void => rmSync(root, { recursive: true, force: true })
  try {
    const result = run(root)
    if (result && typeof (result as Promise<void>).finally === 'function') {
      return (result as Promise<void>).finally(cleanup)
    }
    cleanup()
    return undefined
  } catch (error) {
    cleanup()
    throw error
  }
}

test('all core authoring and learning skills pass validateSkill and load via coreBundledSkillFiles', async () => {
  const expected = [
    'create-agent',
    'create-plugin',
    'create-skill',
    'create-wrapper',
    'environment-setup',
    'learn'
  ]
  assert.deepEqual([...CORE_SKILL_NAMES], expected)

  for (const name of expected) {
    assert.equal(isCoreSkill(name), true, `${name} should be a core skill`)
    const dir = resolve('resources/skills', name)
    const validation = validateSkill(dir)
    assert.equal(
      validation.ok,
      true,
      `Bundled skill ${name} failed validation: ${JSON.stringify(validation.errors)}`
    )
    assert.equal(validation.errors.length, 0)
  }

  const bundledFiles = coreBundledSkillFiles()
  for (const name of expected) {
    assert.equal(
      bundledFiles.some((filePath) => filePath.endsWith(`/${name}/SKILL.md`)),
      true,
      `coreBundledSkillFiles() must include ${name}`
    )
  }
})

test('validateCapabilityTarget validates valid and invalid skills, agents, and plugins', () => {
  withTempWorkspace((root) => {
    // 1. Valid skill
    const validSkillDir = join(root, '.phi', 'skills', 'qc-check')
    mkdirSync(validSkillDir, { recursive: true })
    writeFileSync(
      join(validSkillDir, 'SKILL.md'),
      [
        '---',
        'name: qc-check',
        'description: Run QC verification steps on tabular outputs.',
        'metadata:',
        '  category: workflow',
        '---',
        '',
        '# QC Check',
        'Verify row counts and missing values.'
      ].join('\n'),
      'utf8'
    )
    const skillOk = validateCapabilityTarget({
      kind: 'skill',
      path: '.phi/skills/qc-check/SKILL.md',
      cwd: root
    })
    assert.equal(skillOk.ok, true)
    assert.equal(skillOk.errors.length, 0)
    assert.equal(skillOk.summary?.name, 'qc-check')

    // 2. Invalid skill (name mismatch)
    const badSkillDir = join(root, '.phi', 'skills', 'bad-skill')
    mkdirSync(badSkillDir, { recursive: true })
    writeFileSync(
      join(badSkillDir, 'SKILL.md'),
      '---\nname: wrong-name\ndescription: Mismatched folder.\n---\nBody\n',
      'utf8'
    )
    const skillBad = validateCapabilityTarget({
      kind: 'skill',
      path: badSkillDir,
      cwd: root
    })
    assert.equal(skillBad.ok, false)
    assert.ok(skillBad.errors.length > 0)

    // 3. Valid agent
    const validAgentPath = join(root, '.phi', 'agents', 'DataAuditor.md')
    mkdirSync(join(root, '.phi', 'agents'), { recursive: true })
    writeFileSync(
      validAgentPath,
      [
        '---',
        'name: DataAuditor',
        'description: Independent read-only auditor for statistical tables.',
        'tools:',
        '  - read',
        '  - glob',
        '  - grep',
        'skills: []',
        '---',
        '',
        'Audit results strictly from workspace files.'
      ].join('\n'),
      'utf8'
    )
    const agentOk = validateCapabilityTarget({
      kind: 'agent',
      path: '.phi/agents/DataAuditor.md',
      cwd: root
    })
    assert.equal(agentOk.ok, true)
    assert.equal(agentOk.summary?.name, 'DataAuditor')

    // Verify real Phi agent discovery picks up the newly authored agent
    const discovered = discoverPhiAgents({
      cwd: root,
      agentDir: join(root, '.phi-home'),
      scope: 'local'
    })
    assert.equal(
      discovered.agents.some((agent) => agent.name === 'DataAuditor'),
      true,
      'discoverPhiAgents should discover validated project agent'
    )

    // 4. Invalid agent (missing frontmatter)
    const badAgentPath = join(root, '.phi', 'agents', 'BrokenAgent.md')
    writeFileSync(badAgentPath, 'No frontmatter here', 'utf8')
    const agentBad = validateCapabilityTarget({
      kind: 'agent',
      path: badAgentPath,
      cwd: root
    })
    assert.equal(agentBad.ok, false)
    assert.ok(agentBad.errors.length > 0)

    // 5. Valid plugin
    const pluginDir = join(root, 'my-qc-plugin')
    mkdirSync(join(pluginDir, 'skills', 'qc-check'), { recursive: true })
    mkdirSync(join(pluginDir, 'agents'), { recursive: true })
    writeFileSync(
      join(pluginDir, 'phi-package.yaml'),
      [
        'schemaVersion: 1',
        'id: my-qc-plugin',
        'type: plugin',
        'version: 0.1.0',
        'title: My QC Plugin',
        'summary: Bundles QC skill and read-only auditor agent.',
        'toolPrefix: myqc',
        'components:',
        '  skills:',
        '    - skills/qc-check',
        '  agents:',
        '    - agents/DataAuditor.md'
      ].join('\n'),
      'utf8'
    )
    writeFileSync(
      join(pluginDir, 'skills', 'qc-check', 'SKILL.md'),
      [
        '---',
        'name: qc-check',
        'description: Run QC verification steps on tabular outputs.',
        '---',
        '',
        '# QC Check'
      ].join('\n'),
      'utf8'
    )
    writeFileSync(
      join(pluginDir, 'agents', 'DataAuditor.md'),
      [
        '---',
        'name: DataAuditor',
        'description: Read-only QC auditor.',
        'tools:',
        '  - read',
        'skills:',
        '  - qc-check',
        '---',
        '',
        'Audit QC outputs.'
      ].join('\n'),
      'utf8'
    )
    const pluginOk = validateCapabilityTarget({
      kind: 'plugin',
      path: pluginDir,
      cwd: root
    })
    assert.equal(
      pluginOk.ok,
      true,
      `Expected plugin valid, got errors: ${JSON.stringify(pluginOk.errors)}`
    )
    assert.equal(pluginOk.summary?.id, 'my-qc-plugin')
  })
})

test('capability_validate triggers onReload only on valid skill/agent when reload=true', async () => {
  await withTempWorkspace(async (root) => {
    const skillDir = join(root, '.phi', 'skills', 'demo-skill')
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '---\nname: demo-skill\ndescription: Demo skill for reload test.\n---\n# Demo\n',
      'utf8'
    )

    let reloadCount = 0
    const tool = buildCapabilityValidateTool({
      cwd: root,
      onReload: async () => {
        reloadCount += 1
      }
    })

    // reload=false -> does not call onReload
    await tool.execute(
      'call-1',
      { kind: 'skill', path: skillDir, reload: false },
      undefined,
      undefined
    )
    assert.equal(reloadCount, 0)

    // reload=true & valid -> calls onReload
    const res = await tool.execute(
      'call-2',
      { kind: 'skill', path: skillDir, reload: true },
      undefined,
      undefined
    )
    assert.equal(reloadCount, 1)
    assert.equal((res.details as { reloaded?: boolean }).reloaded, true)

    // reload=true & invalid -> does not call onReload
    await tool.execute(
      'call-3',
      { kind: 'agent', path: join(root, 'missing.md'), reload: true },
      undefined,
      undefined
    )
    assert.equal(reloadCount, 1)
  })
})

test('capability_validate and upgraded /learn routing are wired in core registries', () => {
  assert.equal(CORE_TOOLS.has('capability_validate'), true)
  assert.equal(
    (CORE_PLANNING_READ_ONLY_TOOLS as readonly string[]).includes('capability_validate'),
    true
  )
  assert.equal(
    allowScopedAgentTool('PlanStep', 'capability_validate', { allowPlanStepTools: true }),
    true
  )

  const expanded = expandLearnSlashCommand('/learn')
  assert.equal(expanded.matched, true)
  assert.match(expanded.prompt, /\$create-skill/)
  assert.match(expanded.prompt, /\$create-agent/)
  assert.match(expanded.prompt, /\$create-wrapper/)
  assert.match(expanded.prompt, /\$create-plugin/)
  assert.match(expanded.prompt, /capability_validate/)
})

test('buildPromoteMemoryPrompt creates a /learn draft that expands cleanly into $learn', () => {
  const proceduralPrompt = buildPromoteMemoryPrompt({
    projectName: 'scRNA-demo',
    kind: 'procedural',
    text: 'Always strip Ensembl version suffixes before joining gene annotations.'
  })
  assert.match(proceduralPrompt, /^\/learn /)
  assert.match(proceduralPrompt, /scRNA-demo/)
  assert.match(proceduralPrompt, /Ensembl version suffixes/)

  const expandedProcedural = expandLearnSlashCommand(proceduralPrompt)
  assert.equal(expandedProcedural.matched, true)
  assert.match(expandedProcedural.prompt, /^\$learn\n/)
  assert.match(expandedProcedural.prompt, /Ensembl version suffixes/)

  const empiricalPrompt = buildPromoteMemoryPrompt({
    projectName: 'bulk-rnaseq',
    kind: 'empirical',
    text: 'Sample B3 is an outlier due to low library complexity.',
    evidencePaths: ['results/qc.tsv', 'plots/pca.png'],
    stalePaths: ['results/qc.tsv']
  })
  assert.match(empiricalPrompt, /results\/qc\.tsv, plots\/pca\.png/)
  assert.match(empiricalPrompt, /已变更.*results\/qc\.tsv/)
  assert.equal(expandLearnSlashCommand(empiricalPrompt).matched, true)
})

test('capability_validate expands ~ paths, guards SSH remote sessions, and caps oversized agent files', async () => {
  assert.equal(expandHomePath('~'), homedir())
  assert.equal(expandHomePath('~/.phi/skills/foo'), join(homedir(), '.phi/skills/foo'))

  await withTempWorkspace(async (root) => {
    // Oversized agent file (> 512 KiB) is rejected cleanly without crashing
    const hugeAgent = join(root, 'HugeAgent.md')
    writeFileSync(hugeAgent, 'x'.repeat(600 * 1024), 'utf8')
    const hugeResult = validateCapabilityTarget({ kind: 'agent', path: hugeAgent, cwd: root })
    assert.equal(hugeResult.ok, false)
    assert.match(hugeResult.errors[0]?.message ?? '', /maximum supported size/)

    // SSH remote session rejects remote workspace relative paths honestly
    let reloadCalled = false
    const sshTool = buildCapabilityValidateTool({
      cwd: '/remote/server/project',
      executionHost: 'ssh',
      onReload: async () => {
        reloadCalled = true
      }
    })
    const remoteRes = await sshTool.execute(
      'call-ssh-1',
      { kind: 'skill', path: '.phi/skills/demo', reload: true },
      undefined,
      { cwd: '/remote/server/project', recentUserImages: () => [] }
    )
    const remoteDetails = remoteRes.details as { ok: boolean; errors: Array<{ message: string }> }
    assert.equal(remoteDetails.ok, false)
    assert.match(remoteDetails.errors[0]?.message ?? '', /remote SSH workspace paths/)
    assert.equal(reloadCalled, false)

    // SSH remote session blocks ~ path traversal outside ~/.phi
    const traversalRes = await sshTool.execute(
      'call-ssh-2',
      { kind: 'agent', path: '~/.phi/../../etc/hosts', reload: false },
      undefined,
      { cwd: '/remote/server/project', recentUserImages: () => [] }
    )
    assert.equal((traversalRes.details as { ok: boolean }).ok, false)

    // Non-SKILL.md file passed to kind='skill' returns clear contract error
    const randomFile = join(root, 'notes.txt')
    writeFileSync(randomFile, 'hello', 'utf8')
    const wrongFileRes = validateCapabilityTarget({ kind: 'skill', path: randomFile, cwd: root })
    assert.equal(wrongFileRes.ok, false)
    assert.match(wrongFileRes.errors[0]?.message ?? '', /expects a skill directory or a SKILL\.md/)

    // Symlink inside ~/.phi escaping outside fails isPathWithinPhiHome via realpathSync
    const fakePhiHome = join(root, '.phi')
    const outsideFile = join(root, 'outside.md')
    mkdirSync(fakePhiHome, { recursive: true })
    writeFileSync(outsideFile, 'secret', 'utf8')
    symlinkSync(outsideFile, join(fakePhiHome, 'escape.md'))
    assert.equal(isPathWithinPhiHome('~/.phi/escape.md', root), false)
    assert.equal(isPathWithinPhiHome('~/.phi/skills/qc-check', root), true)
  })
})
