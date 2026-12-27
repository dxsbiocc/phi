import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'

import Ajv from 'ajv'

import { type EnvMetadata } from './contract'
import type { EnvHandle } from './execution'
import { envMetadataSchema } from './schemas'
import { venvPythonPath } from './uv'
import { readWslRuntime, usesWslEnvironment, wslEnvironmentPrefix } from './wsl'

import { errorMessage } from '../../../shared/errorCodes'

const ajv = new Ajv({ allErrors: true, strict: false })
const validateEnvMetadata = ajv.compile(envMetadataSchema)

function validationErrors(): string {
  return (validateEnvMetadata.errors ?? [])
    .map((error) => `${error.instancePath || '(root)'} ${error.message ?? 'is invalid'}`.trim())
    .join('; ')
}

function loadMetadata(prefix: string, envId: string): EnvMetadata {
  const file = join(prefix, '.phi', 'env.json')
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') {
      throw new Error(`environment ${envId} metadata is missing: ${file}`)
    }
    throw error
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  } catch (error) {
    const message = errorMessage(error)
    throw new Error(`environment ${envId} metadata is invalid JSON: ${message}`)
  }
  if (!validateEnvMetadata(parsed)) {
    const detail = validationErrors()
    throw new Error(
      detail
        ? `environment ${envId} metadata is invalid: ${detail}`
        : `environment ${envId} metadata is invalid`
    )
  }
  const metadata = parsed as unknown as EnvMetadata
  if (metadata.envId !== envId) {
    throw new Error(`environment ${envId} metadata is for ${metadata.envId}`)
  }
  if (metadata.status !== 'ready') {
    throw new Error(`environment ${envId} is not ready (status: ${metadata.status})`)
  }
  return metadata
}

function verifyExecutable(prefix: string, envId: string, executable: string): void {
  const path = realpathSync(executable)
  const child = relative(realpathSync(prefix), path)
  if (isAbsolute(child) || child.startsWith('..') || !statSync(path).isFile()) {
    throw new Error(`environment ${envId} application executable is invalid or outside its prefix`)
  }
  accessSync(path, constants.X_OK)
}

export function loadEnvironment(root: string, envId: string): EnvHandle {
  const prefix = join(root, 'envs', envId)
  return loadEnvironmentAtPrefix(root, prefix, envId, false)
}

export function isCondaPrefixRelocatedOrBroken(prefix: string, metadata: EnvMetadata): boolean {
  if (
    metadata.runtimeEngine === 'native' ||
    metadata.runtimeEngine === 'uv' ||
    metadata.runtimeEngine === 'phi-r' ||
    metadata.installation
  ) {
    return false
  }
  const firstPath = metadata.activation.pathPrepend[0]
  if (firstPath) {
    const normalize = (target: string): string => {
      let resolved = resolve(target)
      try {
        if (existsSync(resolved)) resolved = realpathSync(resolved)
      } catch {
        // Keep lexical resolution when target path is absent.
      }
      return metadata.platform.startsWith('win32') ? resolved.toLowerCase() : resolved
    }
    const rel = relative(normalize(prefix), normalize(firstPath))
    if (rel !== '' && (rel.startsWith('..') || isAbsolute(rel))) {
      return true
    }
  }
  if (!metadata.platform.startsWith('win32') && existsSync(join(prefix, 'conda-meta'))) {
    const binDir = join(prefix, 'bin')
    if (existsSync(join(binDir, 'ipykernel_launcher')) || existsSync(join(binDir, 'pip'))) {
      if (!existsSync(join(binDir, 'python'))) return true
    }
  }
  return false
}

function validateAndNormalizeModernMetadata(
  prefix: string,
  envId: string,
  metadata: EnvMetadata
): EnvMetadata {
  if (isCondaPrefixRelocatedOrBroken(prefix, metadata)) {
    throw new Error(
      `environment ${envId} is not ready (status: relocated or incomplete conda prefix)`
    )
  }
  if (metadata.runtimeEngine === 'uv') {
    const venvDir = join(prefix, 'venv')
    const pythonBin = venvPythonPath(venvDir, metadata.platform)
    if (!existsSync(pythonBin)) {
      throw new Error(`environment ${envId} is not ready (status: uv python executable is missing)`)
    }
    const expectedBinDir = dirname(pythonBin)
    if (
      metadata.activation.pathPrepend[0] !== expectedBinDir ||
      metadata.activation.set.VIRTUAL_ENV !== venvDir
    ) {
      return {
        ...metadata,
        activation: {
          set: { ...metadata.activation.set, VIRTUAL_ENV: venvDir },
          pathPrepend: [expectedBinDir]
        }
      }
    }
    return metadata
  }
  if (metadata.runtimeEngine === 'phi-r') {
    if (!existsSync(join(prefix, 'lib'))) {
      throw new Error(`environment ${envId} is not ready (status: phi-r lib directory is missing)`)
    }
    const rscriptName = metadata.platform.startsWith('win32') ? 'Rscript.exe' : 'Rscript'
    const hasRscript =
      metadata.activation.pathPrepend.length > 0
        ? metadata.activation.pathPrepend.some((dir) => existsSync(join(dir, rscriptName)))
        : existsSync(join(prefix, 'bin', rscriptName))
    if (!hasRscript) {
      throw new Error(`environment ${envId} is not ready (status: phi-r runtime is missing)`)
    }
  }
  return metadata
}

function loadEnvironmentAtPrefix(
  sourceRoot: string,
  prefix: string,
  envId: string,
  shared: boolean
): EnvHandle {
  let metadata = loadMetadata(prefix, envId)
  if (metadata.installation) verifyExecutable(prefix, envId, metadata.installation.executable)
  if (usesWslEnvironment(process.platform, metadata.platform)) {
    const wsl = readWslRuntime(sourceRoot)
    if (!wsl) throw new Error(`environment ${envId} is not ready (status: WSL runtime is missing)`)
    const linuxPrefix = wslEnvironmentPrefix(wsl, envId)
    if (!existsSync(join(linuxPrefix, 'conda-meta'))) {
      throw new Error(`environment ${envId} is not ready (status: WSL prefix is missing)`)
    }
    return {
      envId,
      prefix: linuxPrefix,
      metadata,
      wsl,
      ...(shared ? { shared: true, sourceRoot } : { sourceRoot })
    }
  }
  metadata = validateAndNormalizeModernMetadata(prefix, envId, metadata)
  return { envId, prefix, metadata, ...(shared ? { shared: true, sourceRoot } : { sourceRoot }) }
}

/**
 * Loads `envId` from `primaryRoot` first; if absent or not ready, searches `sharedRoots`
 * (both `<sharedRoot>/envs/<envId>` and `<sharedRoot>/<envId>`) for a ready read-only environment.
 */
export function loadEnvironmentFromRoots(
  primaryRoot: string,
  sharedRoots: readonly string[],
  envId: string
): EnvHandle {
  let primaryError: unknown
  try {
    return loadEnvironment(primaryRoot, envId)
  } catch (error) {
    primaryError = error
  }

  for (const sharedRoot of sharedRoots) {
    if (!sharedRoot || sharedRoot === primaryRoot) continue
    for (const candidatePrefix of [join(sharedRoot, 'envs', envId), join(sharedRoot, envId)]) {
      if (!existsSync(join(candidatePrefix, '.phi', 'env.json'))) continue
      try {
        return loadEnvironmentAtPrefix(sharedRoot, candidatePrefix, envId, true)
      } catch {
        // Ignore broken or unready shared prefixes and keep searching.
      }
    }
  }

  throw primaryError
}
