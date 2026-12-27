import { existsSync } from 'node:fs'
import { join } from 'node:path'

function windowsFileName(name: string): string {
  return /\.[A-Za-z0-9]+$/u.test(name) ? name : `${name}.exe`
}

/**
 * Managed prefix layout for an executable. Conda Unix prefixes keep everything
 * in `bin/`, while uv-backed prefixes store their virtual environment in `venv/bin/`
 * (`venv/Scripts/` on Windows). Windows conda prefixes put `python.exe` at the root
 * and console scripts such as `jupyter.exe` in `Scripts/`.
 */
export function prefixExecutable(
  prefix: string,
  name: string,
  platform: NodeJS.Platform = process.platform
): string {
  if (platform !== 'win32') {
    const condaCandidate = join(prefix, 'bin', name)
    if (existsSync(condaCandidate)) return condaCandidate
    const uvCandidate = join(prefix, 'venv', 'bin', name)
    if (existsSync(uvCandidate)) return uvCandidate
    return condaCandidate
  }
  const fileName = windowsFileName(name)
  const candidates = [
    join(prefix, fileName),
    join(prefix, 'Scripts', fileName),
    join(prefix, 'venv', 'Scripts', fileName),
    join(prefix, 'venv', fileName),
    join(prefix, 'Library', 'bin', fileName),
    join(prefix, 'bin', 'x64', fileName),
    join(prefix, 'bin', fileName),
    join(prefix, 'lib', 'R', 'bin', 'x64', fileName),
    join(prefix, 'lib', 'R', 'bin', fileName)
  ]
  const found = candidates.find((candidate) => existsSync(candidate))
  if (found) return found
  if (name === 'python' || name === 'python3') return candidates[0]
  return candidates[1]
}
