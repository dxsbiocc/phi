import { createHash, randomBytes } from 'node:crypto'
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { basename, dirname, join } from 'node:path'

import { stringify } from 'yaml'

import {
  PHI_PLATFORMS,
  parseEnvironmentRef,
  parseEnvironmentSpec,
  parseExplicitLock,
  type EnvironmentSpec,
  type PhiPlatform
} from './contract'

import { isRecord } from '../../../shared/guards'
import { errorMessage, systemErrorCode as errorCode } from '../../../shared/errorCodes'
export type ExternalBindingEcosystem = 'python' | 'r'

export interface ExternalEnvironmentBinding {
  /** Absolute path to an existing conda/mamba/venv/HPC environment prefix. */
  readonly prefix: string
  /** Optional display label (defaults to the prefix directory name). */
  readonly name?: string
  /**
   * Preserves the host/module LD_LIBRARY_PATH inside this ecosystem's shim
   * (for GPU/HPC nodes using `module load cuda/...`). Defaults to false.
   */
  readonly preserveLdLibraryPath?: boolean
}

export type ProjectExternalBindings = Partial<
  Record<ExternalBindingEcosystem, ExternalEnvironmentBinding>
>

export interface ProjectOverrides {
  overrides: Record<string, string>
  externalBindings?: ProjectExternalBindings
  /** Set when the file is missing or not a valid overrides document. */
  problem?: string
}

export interface ProjectEnvironmentFiles {
  name: string
  spec: EnvironmentSpec
  lockText: string
  platform: PhiPlatform
}

const ENVIRONMENTS_JSON = 'environments.json'

/** `p` plus the first 10 hex digits of SHA-256 over the project's real path. */
export function projectOwner(projectDir: string): string {
  const real = realpathSync(projectDir)
  return `p${createHash('sha256').update(real).digest('hex').slice(0, 10)}`
}

/** Missing or invalid `environments.json` yields `{}` and a problem string. */
export function readOverrides(projectDir: string): ProjectOverrides {
  const file = overridesPath(projectDir)
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    const code = errorCode(error)
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') {
      return { overrides: {}, problem: 'environments.json is missing' }
    }
    const message = errorMessage(error)
    return { overrides: {}, problem: `environments.json is invalid: ${message}` }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  } catch (error) {
    const message = errorMessage(error)
    return { overrides: {}, problem: `environments.json is invalid: ${message}` }
  }
  const parsedDoc = validProjectEnvironmentsDoc(parsed)
  if (!parsedDoc) {
    return { overrides: {}, problem: 'environments.json is invalid' }
  }
  return parsedDoc.externalBindings
    ? { overrides: parsedDoc.overrides, externalBindings: parsedDoc.externalBindings }
    : { overrides: parsedDoc.overrides }
}

/** Read explicit external environment bindings (e.g., pre-existing HPC/CUDA conda envs). */
export function readExternalBindings(projectDir: string): {
  externalBindings: ProjectExternalBindings
  problem?: string
} {
  const result = readOverrides(projectDir)
  return result.problem
    ? { externalBindings: {}, problem: result.problem }
    : { externalBindings: result.externalBindings ?? {} }
}

/** `<base>-x<n>`, with `n` one more than the highest existing environment of that base. */
export function nextProjectEnvironmentName(projectDir: string, baseName: string): string {
  assertEnvironmentName(baseName)
  const directory = environmentsDir(projectDir)
  let highest = 0
  let names: string[] = []
  try {
    names = readdirSync(directory)
  } catch (error) {
    const code = errorCode(error)
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
  }
  const pattern = new RegExp(`^${baseName}-x([1-9][0-9]*)$`)
  for (const name of names) {
    const match = pattern.exec(name)
    if (!match) continue
    if (!isDirectory(join(directory, name))) continue
    const value = Number(match[1])
    if (value > highest) highest = value
  }
  const next = `${baseName}-x${String(highest + 1)}`
  assertEnvironmentName(next)
  return next
}

export function writeProjectEnvironment(projectDir: string, input: ProjectEnvironmentFiles): void {
  assertEnvironmentName(input.name)
  if (!isPhiPlatform(input.platform)) {
    throw new Error(`unsupported platform '${input.platform}'`)
  }
  if (input.spec.name !== input.name) {
    throw new Error(
      `project environment name '${input.name}' does not match spec name '${input.spec.name}'`
    )
  }
  const yaml = stringify(input.spec, { lineWidth: 0 })
  const parsed = parseEnvironmentSpec(yaml.endsWith('\n') ? yaml : `${yaml}\n`)
  if (!parsed.ok) {
    throw new Error(`project environment spec is invalid: ${parsed.errors.join('; ')}`)
  }
  const lock = parseExplicitLock(input.lockText)
  if (!lock.ok) {
    throw new Error(`project environment lock is invalid: ${lock.errors.join('; ')}`)
  }
  const directory = join(environmentsDir(projectDir), input.name)
  atomicWrite(join(directory, 'environment.yml'), yaml.endsWith('\n') ? yaml : `${yaml}\n`)
  atomicWrite(join(directory, 'locks', `${input.platform}.txt`), input.lockText)
}

export function setOverride(projectDir: string, from: string, to: string): void {
  assertEnvironmentRef(from)
  assertProjectRef(to)
  const current = readOverrides(projectDir)
  const overrides = { ...(current.problem ? {} : current.overrides) }
  const externalBindings = current.problem ? undefined : current.externalBindings
  overrides[from] = to
  writeProjectEnvironmentsDoc(projectDir, overrides, externalBindings)
}

/** Replace the overrides map. Every key and `project:` value is validated. */
export function writeOverrides(projectDir: string, overrides: Record<string, string>): void {
  for (const [from, to] of Object.entries(overrides)) {
    assertEnvironmentRef(from)
    assertProjectRef(to)
  }
  const current = readOverrides(projectDir)
  const externalBindings = current.problem ? undefined : current.externalBindings
  writeProjectEnvironmentsDoc(projectDir, overrides, externalBindings)
}

/**
 * Register a pre-existing external conda/mamba/CUDA/HPC environment prefix as a P1
 * project binding for the given ecosystem (`python` or `r`).
 */
export function setExternalBinding(
  projectDir: string,
  ecosystem: ExternalBindingEcosystem,
  binding: ExternalEnvironmentBinding
): void {
  if (!isExternalBindingEcosystem(ecosystem)) {
    throw new Error(`unsupported external binding ecosystem '${String(ecosystem)}'`)
  }
  const normalized = normalizeExternalBinding(binding)
  const current = readOverrides(projectDir)
  const overrides = { ...(current.problem ? {} : current.overrides) }
  const externalBindings: ProjectExternalBindings = {
    ...(current.problem ? {} : (current.externalBindings ?? {})),
    [ecosystem]: normalized
  }
  writeProjectEnvironmentsDoc(projectDir, overrides, externalBindings)
}

/** Remove a registered external environment binding for the given ecosystem. */
export function removeExternalBinding(
  projectDir: string,
  ecosystem: ExternalBindingEcosystem
): void {
  if (!isExternalBindingEcosystem(ecosystem)) {
    throw new Error(`unsupported external binding ecosystem '${String(ecosystem)}'`)
  }
  const current = readOverrides(projectDir)
  if (current.problem || !current.externalBindings?.[ecosystem]) return
  const nextBindings: ProjectExternalBindings = { ...current.externalBindings }
  delete nextBindings[ecosystem]
  writeProjectEnvironmentsDoc(
    projectDir,
    current.overrides,
    Object.keys(nextBindings).length > 0 ? nextBindings : undefined
  )
}

function writeProjectEnvironmentsDoc(
  projectDir: string,
  overrides: Record<string, string>,
  externalBindings?: ProjectExternalBindings
): void {
  const payload: {
    version: 1
    overrides: Record<string, string>
    externalBindings?: ProjectExternalBindings
  } = { version: 1, overrides }
  if (externalBindings && Object.keys(externalBindings).length > 0) {
    payload.externalBindings = externalBindings
  }
  const text = `${JSON.stringify(payload, null, 2)}\n`
  atomicWrite(overridesPath(projectDir), text)
}

/**
 * Apply `environments.json` once. A missing file leaves the ref unchanged and
 * does not warn. An override whose project environment is absent is ignored.
 */
export function applyOverrides(
  ref: string,
  projectDir: string
): { ref: string; warnings: string[] } {
  const file = readOverrides(projectDir)
  const target = file.overrides[ref]
  if (target === undefined) return { ref, warnings: [] }
  let name: string
  try {
    const parsed = parseEnvironmentRef(target)
    if (parsed.kind !== 'project') {
      return { ref, warnings: [`override '${ref}' is invalid and was ignored`] }
    }
    name = parsed.name
  } catch {
    return { ref, warnings: [`override '${ref}' is invalid and was ignored`] }
  }
  if (!projectEnvironmentExists(projectDir, name)) {
    return {
      ref,
      warnings: [
        `override '${ref}' points at missing project environment '${target}' and was ignored`
      ]
    }
  }
  return { ref: target, warnings: [] }
}

/** Names of project environments that have an `environment.yml`, sorted. */
export function listProjectEnvironmentNames(projectDir: string): string[] {
  let names: string[]
  try {
    names = readdirSync(environmentsDir(projectDir))
  } catch {
    return []
  }
  return names.filter((name) => projectEnvironmentExists(projectDir, name)).sort()
}

export function projectEnvironmentExists(projectDir: string, name: string): boolean {
  try {
    return statSync(join(environmentsDir(projectDir), name, 'environment.yml')).isFile()
  } catch {
    return false
  }
}

function overridesPath(projectDir: string): string {
  return join(projectDir, '.phi', ENVIRONMENTS_JSON)
}

function environmentsDir(projectDir: string): string {
  return join(projectDir, '.phi', 'environments')
}

function assertEnvironmentName(name: string): void {
  parseEnvironmentRef(`project:${name}`)
}

function assertEnvironmentRef(ref: string): void {
  parseEnvironmentRef(ref)
}

function assertProjectRef(ref: string): void {
  const parsed = parseEnvironmentRef(ref)
  if (parsed.kind !== 'project') {
    throw new Error(`override target must be project:<name>, got '${ref}'`)
  }
}

function isExternalBindingEcosystem(value: unknown): value is ExternalBindingEcosystem {
  return value === 'python' || value === 'r'
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

function isSafeAbsolutePrefix(prefix: string): boolean {
  if (!prefix || hasControlChars(prefix)) return false
  const isPosixAbs = prefix.startsWith('/')
  const isWindowsAbs = /^[A-Za-z]:[\\/]/u.test(prefix)
  if (!isPosixAbs && !isWindowsAbs) return false
  if (/^\/+$/u.test(prefix) || /^[A-Za-z]:[\\/]+$/u.test(prefix)) return false
  const segments = prefix.split(/[\\/]+/u)
  return !segments.includes('..')
}

export function normalizeExternalBinding(value: unknown): ExternalEnvironmentBinding {
  if (!isRecord(value)) {
    throw new Error('external binding must be an object')
  }
  for (const key of Object.keys(value)) {
    if (key !== 'prefix' && key !== 'name' && key !== 'preserveLdLibraryPath') {
      throw new Error(`unexpected external binding field '${key}'`)
    }
  }
  if (typeof value.prefix !== 'string') {
    throw new Error('external binding prefix must be a string')
  }
  const trimmedPrefix = value.prefix.trim()
  if (!isSafeAbsolutePrefix(trimmedPrefix)) {
    throw new Error(`external binding prefix must be a clean absolute path, got '${value.prefix}'`)
  }
  const out: {
    prefix: string
    name?: string
    preserveLdLibraryPath?: boolean
  } = { prefix: trimmedPrefix }
  if (value.name !== undefined) {
    if (typeof value.name !== 'string') {
      throw new Error('external binding name must be a string')
    }
    const trimmedName = value.name.trim()
    if (!trimmedName || hasControlChars(trimmedName)) {
      throw new Error('external binding name must be a non-empty single-line string')
    }
    out.name = trimmedName
  }
  if (value.preserveLdLibraryPath !== undefined) {
    if (typeof value.preserveLdLibraryPath !== 'boolean') {
      throw new Error('external binding preserveLdLibraryPath must be a boolean')
    }
    if (value.preserveLdLibraryPath) {
      out.preserveLdLibraryPath = true
    }
  }
  return out
}

function validExternalBindings(value: unknown): ProjectExternalBindings | undefined {
  if (!isRecord(value)) return undefined
  const bindings: ProjectExternalBindings = {}
  for (const [ecosystem, rawBinding] of Object.entries(value)) {
    if (!isExternalBindingEcosystem(ecosystem)) return undefined
    try {
      bindings[ecosystem] = normalizeExternalBinding(rawBinding)
    } catch {
      return undefined
    }
  }
  return Object.keys(bindings).length > 0 ? bindings : undefined
}

function parseOverridesMap(raw: unknown): Record<string, string> | undefined {
  if (!isRecord(raw)) return undefined
  const overrides: Record<string, string> = {}
  for (const [from, to] of Object.entries(raw)) {
    if (typeof to !== 'string') return undefined
    try {
      parseEnvironmentRef(from)
      const target = parseEnvironmentRef(to)
      if (target.kind !== 'project') return undefined
    } catch {
      return undefined
    }
    overrides[from] = to
  }
  return overrides
}

function validProjectEnvironmentsDoc(
  value: unknown
): { overrides: Record<string, string>; externalBindings?: ProjectExternalBindings } | undefined {
  if (!isRecord(value) || value.version !== 1) return undefined
  const hasInvalidKey = Object.keys(value).some(
    (key) => key !== 'version' && key !== 'overrides' && key !== 'externalBindings'
  )
  if (hasInvalidKey) return undefined
  if (value.overrides === undefined && value.externalBindings === undefined) return undefined

  const overrides = value.overrides === undefined ? {} : parseOverridesMap(value.overrides)
  if (!overrides) return undefined

  if (value.externalBindings === undefined) return { overrides }
  if (!isRecord(value.externalBindings)) return undefined
  if (Object.keys(value.externalBindings).length === 0) return { overrides }

  const externalBindings = validExternalBindings(value.externalBindings)
  return externalBindings ? { overrides, externalBindings } : undefined
}

function atomicWrite(file: string, text: string): void {
  const directory = dirname(file)
  mkdirSync(directory, { recursive: true })
  const temporary = join(
    directory,
    `.${basename(file)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  )
  try {
    writeFileSync(temporary, text, 'utf8')
    renameSync(temporary, file)
  } catch (error) {
    try {
      unlinkSync(temporary)
    } catch {
      // The temp file may not exist when writeFileSync failed first.
    }
    throw error
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

function isPhiPlatform(value: string): value is PhiPlatform {
  for (const platform of PHI_PLATFORMS) {
    if (platform === value) return true
  }
  return false
}
