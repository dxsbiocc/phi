// Validates core skills, or package content selected with --packages/--source.
// Plugin skills are validated with insidePlugin. Exits 1 when any skill has errors.

import { join, relative } from 'node:path'

import { validateSkill } from '../../src/main/agent/content/skill'
import { discoverSkillSources } from '../../src/main/agent/content/skill-sources'
import { validatePlugin } from '../../src/main/agent/plugins/validate'
import {
  listPluginSourceIds,
  parseContentSourceArgs,
  requireSourceDirectory
} from './source-roots.mjs'

const args = process.argv.slice(2)
const root = parseContentSourceArgs(args)

interface SkillCheck {
  label: string
  dir: string
  insidePlugin: boolean
}

const skillsRoot = requireSourceDirectory(root, 'resources/skills')
const checks: SkillCheck[] = discoverSkillSources(skillsRoot).map(({ dir }) => ({
  label: relative(skillsRoot, dir).split('\\').join('/'),
  dir,
  insidePlugin: false
}))

for (const id of listPluginSourceIds(root, { allowAbsent: args.length === 0 })) {
  const pluginDir = join(root, 'resources', 'plugins', id)
  const result = validatePlugin(pluginDir)
  if (!result.plugin) continue
  for (const component of result.plugin.manifest.components.skills ?? []) {
    const name = component.slice('skills/'.length)
    checks.push({
      label: `${id}/${name}`,
      dir: join(pluginDir, component),
      insidePlugin: true
    })
  }
}

let errorTotal = 0
let warningTotal = 0
for (const check of checks) {
  const result = validateSkill(check.dir, { insidePlugin: check.insidePlugin })
  errorTotal += result.errors.length
  warningTotal += result.warnings.length
  console.log(
    `${check.label}: ${result.errors.length} error(s), ${result.warnings.length} warning(s)`
  )
  for (const problem of [...result.errors, ...result.warnings]) {
    console.log(`  ${problem.level} ${problem.path}: ${problem.message}`)
  }
}

console.log(`${checks.length} skills, ${errorTotal} errors, ${warningTotal} warnings`)
if (errorTotal > 0) process.exit(1)
