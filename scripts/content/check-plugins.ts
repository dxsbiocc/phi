// Validates plugin content selected with --packages/--source; core has no plugin sources.

import { join } from 'node:path'

import { validatePlugin } from '../../src/main/agent/plugins/validate'
import { listPluginSourceIds, parseContentSourceArgs } from './source-roots.mjs'

const args = process.argv.slice(2)
const root = parseContentSourceArgs(args)
const ids = listPluginSourceIds(root, { allowAbsent: args.length === 0 })

let errorTotal = 0
let warningTotal = 0
for (const id of ids) {
  const result = validatePlugin(join(root, 'resources', 'plugins', id))
  errorTotal += result.errors.length
  warningTotal += result.warnings.length
  console.log(`${id}: ${result.errors.length} error(s), ${result.warnings.length} warning(s)`)
  for (const problem of [...result.errors, ...result.warnings]) {
    console.log(`  ${problem.level} ${problem.path}: ${problem.message}`)
  }
}

console.log(`${ids.length} plugins, ${errorTotal} errors, ${warningTotal} warnings`)
if (errorTotal > 0) process.exit(1)
