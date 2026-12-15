import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

import Ajv2020, { type ErrorObject } from 'ajv/dist/2020.js'
import semver from 'semver'
import { parse as parseYaml } from 'yaml'

import { validateAgentFile, type PhiAgentDefinition } from '../agents/definition'
import { toolPrefixError, validateSkill, type ValidatedSkill } from '../content/skill'
import {
  PHI_LOCK_PLATFORMS,
  PHI_PLATFORMS,
  parseEnvironmentRef,
  parseEnvironmentSpec,
  parseExplicitLock,
  type EnvironmentSpec,
  type PhiPlatform
} from '../envs/contract'
import { pluginManifestSchema, type PhiPluginManifest } from './phi-package'

import { isRecord } from '../../../shared/guards'
import { errorMessage } from '../../../shared/errorCodes'
const PACKAGE_FILE = 'phi-package.yaml'
const RESERVED_DIRECTORIES = ['mcp', 'wrappers', 'orchestrator'] as const

const ajv = new Ajv2020({ allErrors: true, strict: false })
const validateManifestSchema = ajv.compile(pluginManifestSchema)

export type PluginProblem = {
  level: 'error' | 'warning'
  path: string
  message: string
}

export interface ValidatedPluginEnvironment {
  name: string
  /** Absolute environment directory (`environments/` or `environments/<name>/`). */
  envDir: string
  /** Manifest-relative environment spec path (conda `environment.yml`, optional for modern r/uv). */
  spec?: string
  /** Absolute environment spec path (or primary manifest path when `spec` is absent). */
  specPath: string
  /** Absolute `r.yaml` path when declared or present. */
  rPath?: string
  /** Absolute `pyproject.toml` path when declared or present. */
  pyprojectPath?: string
  /** Absolute modern lock file (`uv.lock` or `r.lock.json`) when present. */
  modernLockPath?: string
  /** Primary runtime backend inferred for this environment. */
  backend: 'phi-r' | 'uv' | 'conda'
  /** Absolute conda lock paths shipped (required only for legacy conda-only environments). */
  locks: Partial<Record<PhiPlatform, string>>
  environment: EnvironmentSpec
}

export interface ValidatedPlugin {
  /** Absolute plugin source or installed directory. */
  dir: string
  manifest: PhiPluginManifest
  agents: PhiAgentDefinition[]
  skills: ValidatedSkill[]
  environments: Record<string, ValidatedPluginEnvironment>
}

export interface PluginValidationResult {
  ok: boolean
  errors: PluginProblem[]
  warnings: PluginProblem[]
  plugin?: ValidatedPlugin
}

/** Validate a plugin directory against Plugin contract v1 and its component contracts. */
export function validatePlugin(dir: string): PluginValidationResult {
  const pluginDir = resolve(dir)
  const errors: PluginProblem[] = []
  const warnings: PluginProblem[] = []
  const fail = (path: string, message: string): void => {
    errors.push({ level: 'error', path, message })
  }

  const manifest = readManifest(pluginDir, fail)
  if (!manifest) return finish(errors, warnings)

  validateManifestMetadata(pluginDir, manifest, fail)

  const agentPaths = manifest.components.agents ?? []
  const skillPaths = manifest.components.skills ?? []
  if (agentPaths.length + skillPaths.length === 0) {
    fail('components', 'at least one agent or skill is required')
  }

  validateListedEntries(pluginDir, 'agents', agentPaths, 'file', fail)
  validateListedEntries(pluginDir, 'skills', skillPaths, 'directory', fail)

  const agents = validatePluginAgents(pluginDir, agentPaths, errors, warnings, fail)
  const skills = validatePluginSkills(pluginDir, skillPaths, errors, warnings)

  const environments = validateEnvironments(pluginDir, manifest, fail)
  validateComponentEnvironmentRefs(manifest, agents, skills, fail)
  validateAttachTo(agents, skills, fail)

  const prefixProblem = toolPrefixError(manifest.toolPrefix)
  if (prefixProblem?.endsWith('is reserved')) fail('toolPrefix', prefixProblem)

  if (errors.length > 0) return finish(errors, warnings)
  return finish(errors, warnings, {
    dir: pluginDir,
    manifest,
    agents,
    skills,
    environments
  })
}

function validateManifestMetadata(
  pluginDir: string,
  manifest: PhiPluginManifest,
  fail: (path: string, message: string) => void
): void {
  if (!semver.valid(manifest.version)) {
    fail('version', `'${manifest.version}' is not a valid semantic version`)
  }
  if (manifest.minAppVersion && !semver.valid(manifest.minAppVersion)) {
    fail('minAppVersion', `'${manifest.minAppVersion}' is not a valid semantic version`)
  }

  for (const [index, dependency] of (manifest.dependsOn ?? []).entries()) {
    if (!semver.validRange(dependency.version)) {
      fail(
        `dependsOn[${index}].version`,
        `'${dependency.version}' is not a valid semantic version range`
      )
    }
  }

  for (const reserved of RESERVED_DIRECTORIES) {
    if (existsSync(join(pluginDir, reserved))) {
      fail(reserved, `'${reserved}' is reserved and must not be included in a v1 plugin`)
    }
  }
}

function validatePluginAgents(
  pluginDir: string,
  agentPaths: string[],
  errors: PluginProblem[],
  warnings: PluginProblem[],
  fail: (path: string, message: string) => void
): PhiAgentDefinition[] {
  const agents: PhiAgentDefinition[] = []
  for (const relativePath of agentPaths) {
    const filePath = join(pluginDir, relativePath)
    if (!isFile(filePath)) continue
    let content: string
    try {
      content = readFileSync(filePath, 'utf8')
    } catch (error) {
      fail(relativePath, `cannot read agent file: ${errorMessage(error)}`)
      continue
    }
    const result = validateAgentFile(filePath, content, 'phi')
    addComponentProblems(relativePath, result.errors, errors)
    addComponentProblems(relativePath, result.warnings, warnings)
    if (result.agent) agents.push(result.agent)
  }
  return agents
}

function validatePluginSkills(
  pluginDir: string,
  skillPaths: string[],
  errors: PluginProblem[],
  warnings: PluginProblem[]
): ValidatedSkill[] {
  const skills: ValidatedSkill[] = []
  for (const relativePath of skillPaths) {
    const skillDir = join(pluginDir, relativePath)
    if (!isDirectory(skillDir)) continue
    const result = validateSkill(skillDir, { insidePlugin: true })
    addComponentProblems(relativePath, result.errors, errors)
    addComponentProblems(relativePath, result.warnings, warnings)
    if (result.skill) skills.push(result.skill)
  }
  return skills
}

function readManifest(
  pluginDir: string,
  fail: (path: string, message: string) => void
): PhiPluginManifest | undefined {
  const path = join(pluginDir, PACKAGE_FILE)
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    fail(PACKAGE_FILE, `cannot read ${PACKAGE_FILE}: ${errorMessage(error)}`)
    return undefined
  }

  let document: unknown
  try {
    document = parseYaml(text)
  } catch (error) {
    fail(PACKAGE_FILE, `YAML parse error: ${errorMessage(error)}`)
    return undefined
  }
  if (!isRecord(document)) {
    fail(PACKAGE_FILE, `${PACKAGE_FILE} must be a YAML mapping`)
    return undefined
  }

  if (!validateManifestSchema(document)) {
    for (const error of validateManifestSchema.errors ?? []) {
      fail(schemaPath(error), schemaMessage(error))
    }
    return undefined
  }
  return document as unknown as PhiPluginManifest
}

function validateListedEntries(
  pluginDir: string,
  component: 'agents' | 'skills',
  listedPaths: string[],
  expectedKind: 'file' | 'directory',
  fail: (path: string, message: string) => void
): void {
  const listed = new Set(listedPaths)
  for (const relativePath of listedPaths) {
    const fullPath = join(pluginDir, relativePath)
    const exists = expectedKind === 'file' ? isFile(fullPath) : isDirectory(fullPath)
    if (!exists) fail(relativePath, `listed ${expectedKind} does not exist`)
  }

  const componentDir = join(pluginDir, component)
  if (!existsSync(componentDir)) return
  if (!isDirectory(componentDir)) {
    fail(component, `${component} must be a directory`)
    return
  }

  let entries: string[]
  try {
    entries = readdirSync(componentDir)
  } catch (error) {
    fail(component, `cannot read ${component} directory: ${errorMessage(error)}`)
    return
  }
  for (const name of entries.sort()) {
    if (name === '.DS_Store') continue
    const relativePath = `${component}/${name}`
    if (!listed.has(relativePath)) {
      fail(relativePath, `${relativePath} is not listed in components.${component}`)
    }
  }
}

function validateEnvironmentSpec(
  specPath: string,
  name: string,
  declarationSpec: string,
  fail: (path: string, message: string) => void
): EnvironmentSpec | undefined {
  if (!isFile(specPath)) {
    fail(declarationSpec, 'environment spec does not exist')
    return undefined
  }
  let parsed: ReturnType<typeof parseEnvironmentSpec>
  try {
    parsed = parseEnvironmentSpec(readFileSync(specPath, 'utf8'))
  } catch (error) {
    fail(declarationSpec, `cannot read environment spec: ${errorMessage(error)}`)
    return undefined
  }
  if (!parsed.ok) {
    for (const message of parsed.errors) fail(declarationSpec, message)
    return undefined
  }
  if (parsed.spec.name !== name) {
    fail(
      declarationSpec,
      `environment spec name '${parsed.spec.name}' must equal manifest name '${name}'`
    )
  }
  return parsed.spec
}

function validateEnvironmentLockFile(
  lockPath: string,
  relativePath: string,
  fail: (path: string, message: string) => void
): boolean {
  let lock: ReturnType<typeof parseExplicitLock>
  try {
    lock = parseExplicitLock(readFileSync(lockPath, 'utf8'))
  } catch (error) {
    fail(relativePath, `cannot read lock file: ${errorMessage(error)}`)
    return false
  }
  if (lock.ok) return true
  for (const message of lock.errors) fail(relativePath, message)
  return false
}

function validateEnvironmentLocks(
  pluginDir: string,
  envRelDir: string,
  requireCondaLocks: boolean,
  fail: (path: string, message: string) => void
): {
  locks: Partial<Record<PhiPlatform, string>>
  valid: boolean
} {
  const locks: Partial<Record<PhiPlatform, string>> = {}
  const locksDir = join(pluginDir, envRelDir, 'locks')
  if (!requireCondaLocks && !existsSync(locksDir)) {
    return { locks, valid: true }
  }
  let valid = true
  const requiredPlatforms = new Set<PhiPlatform>(PHI_LOCK_PLATFORMS)
  for (const platform of PHI_PLATFORMS) {
    const relativePath = `${envRelDir}/locks/${platform}.txt`
    const lockPath = join(pluginDir, relativePath)
    if (!isFile(lockPath)) {
      if (requireCondaLocks && requiredPlatforms.has(platform)) {
        valid = false
        fail(relativePath, `lock file ${relativePath} is required`)
      }
      continue
    }
    locks[platform] = lockPath
    if (!validateEnvironmentLockFile(lockPath, relativePath, fail)) valid = false
  }
  return { locks, valid }
}

function validateDeclaredEnvPath(
  name: string,
  field: 'spec' | 'r' | 'pyproject',
  declared: string,
  fileName: string,
  fail: (path: string, message: string) => void
): boolean {
  const flatPath = `environments/${fileName}`
  const nestedPath = `environments/${name}/${fileName}`
  if (declared !== flatPath && declared !== nestedPath) {
    fail(
      `environments.${name}.${field}`,
      `${field} for environment '${name}' must be ${flatPath} or ${nestedPath}`
    )
    return false
  }
  return true
}

function validateRSpecFile(
  rPath: string,
  relativePath: string,
  fail: (path: string, message: string) => void
): boolean {
  if (!isFile(rPath)) {
    fail(relativePath, 'R environment spec does not exist')
    return false
  }
  try {
    const doc = parseYaml(readFileSync(rPath, 'utf8'))
    if (!isRecord(doc)) {
      fail(relativePath, 'r.yaml must be a YAML mapping')
      return false
    }
    return true
  } catch (error) {
    fail(relativePath, `cannot parse r.yaml: ${errorMessage(error)}`)
    return false
  }
}

function validateEnvironments(
  pluginDir: string,
  manifest: PhiPluginManifest,
  fail: (path: string, message: string) => void
): Record<string, ValidatedPluginEnvironment> {
  const validated: Record<string, ValidatedPluginEnvironment> = {}
  for (const [name, declaration] of Object.entries(manifest.environments ?? {})) {
    let pathOk = true
    if (declaration.spec) {
      pathOk =
        validateDeclaredEnvPath(name, 'spec', declaration.spec, 'environment.yml', fail) && pathOk
    }
    if (declaration.r) {
      pathOk = validateDeclaredEnvPath(name, 'r', declaration.r, 'r.yaml', fail) && pathOk
    }
    if (declaration.pyproject) {
      pathOk =
        validateDeclaredEnvPath(name, 'pyproject', declaration.pyproject, 'pyproject.toml', fail) &&
        pathOk
    }

    const primaryRel = declaration.spec ?? declaration.r ?? declaration.pyproject
    if (!primaryRel) {
      fail(
        `environments.${name}`,
        `environment '${name}' must declare at least one of spec, r, or pyproject`
      )
      continue
    }

    const envRelDir = dirname(primaryRel)
    const envDir = join(pluginDir, envRelDir)

    const specPath = declaration.spec
      ? join(pluginDir, declaration.spec)
      : join(envDir, 'environment.yml')
    const spec = declaration.spec
      ? validateEnvironmentSpec(specPath, name, declaration.spec, fail)
      : isFile(specPath)
        ? validateEnvironmentSpec(specPath, name, `${envRelDir}/environment.yml`, fail)
        : { name, channels: [], dependencies: [] }

    let rPath: string | undefined
    if (declaration.r) {
      const candidate = join(pluginDir, declaration.r)
      if (validateRSpecFile(candidate, declaration.r, fail)) rPath = candidate
    } else if (isFile(join(envDir, 'r.yaml'))) {
      rPath = join(envDir, 'r.yaml')
    }

    let pyprojectPath: string | undefined
    if (declaration.pyproject) {
      const candidate = join(pluginDir, declaration.pyproject)
      if (!isFile(candidate)) {
        fail(declaration.pyproject, 'pyproject.toml does not exist')
      } else {
        pyprojectPath = candidate
      }
    } else if (isFile(join(envDir, 'pyproject.toml'))) {
      pyprojectPath = join(envDir, 'pyproject.toml')
    }

    const uvLockPath = join(envDir, 'uv.lock')
    const rLockPath = join(envDir, 'r.lock.json')
    const modernLockPath = isFile(uvLockPath)
      ? uvLockPath
      : isFile(rLockPath)
        ? rLockPath
        : undefined
    const hasModernBackend = Boolean(rPath || pyprojectPath || modernLockPath)
    const backend: 'phi-r' | 'uv' | 'conda' =
      pyprojectPath || isFile(uvLockPath) ? 'uv' : rPath || isFile(rLockPath) ? 'phi-r' : 'conda'

    const { locks, valid: locksValid } = validateEnvironmentLocks(
      pluginDir,
      envRelDir,
      !hasModernBackend,
      fail
    )

    if (pathOk && spec?.name === name && locksValid) {
      validated[name] = {
        name,
        envDir,
        ...(declaration.spec ? { spec: declaration.spec } : {}),
        specPath: declaration.spec ? specPath : (rPath ?? pyprojectPath ?? specPath),
        ...(rPath ? { rPath } : {}),
        ...(pyprojectPath ? { pyprojectPath } : {}),
        ...(modernLockPath ? { modernLockPath } : {}),
        backend,
        locks,
        environment: spec
      }
    }
  }
  return validated
}

function validateComponentEnvironmentRefs(
  manifest: PhiPluginManifest,
  agents: PhiAgentDefinition[],
  skills: ValidatedSkill[],
  fail: (path: string, message: string) => void
): void {
  const declared = new Set(Object.keys(manifest.environments ?? {}))
  for (const agent of agents) {
    if (!agent.environment) continue
    const ref = parseEnvironmentRef(agent.environment)
    if (ref.kind === 'plugin' && !declared.has(ref.name)) {
      fail(
        `${relativeComponentPath(manifest.components.agents, agent.filePath)}:environment`,
        `plugin environment '${ref.name}' is not declared by plugin '${manifest.id}'`
      )
    }
  }
  for (const skill of skills) {
    const ref = skill.environment
    if (ref?.kind === 'plugin' && !declared.has(ref.name)) {
      fail(
        `${relativeComponentPath(manifest.components.skills, skill.dir)}:phi.environment`,
        `plugin environment '${ref.name}' is not declared by plugin '${manifest.id}'`
      )
    }
  }
}

function validateAttachTo(
  agents: PhiAgentDefinition[],
  skills: ValidatedSkill[],
  fail: (path: string, message: string) => void
): void {
  const ownAgents = new Set(agents.map((agent) => agent.name))
  for (const skill of skills) {
    const attachTo = skill.phi?.attachTo ?? ['main']
    for (const [index, target] of attachTo.entries()) {
      if (target !== 'main' && !ownAgents.has(target)) {
        fail(
          `${skillPath(skill)}:phi.attachTo[${index}]`,
          `attachTo target '${target}' must be main or an agent in this plugin`
        )
      }
    }
  }
}

function relativeComponentPath(paths: string[] | undefined, absolutePath: string): string {
  return paths?.find((path) => absolutePath.endsWith(path)) ?? absolutePath
}

function skillPath(skill: ValidatedSkill): string {
  return `skills/${skill.name}`
}

function addComponentProblems(
  componentPath: string,
  source: Array<{ level: 'error' | 'warning'; path: string; message: string }>,
  target: PluginProblem[]
): void {
  for (const problem of source) {
    target.push({
      level: problem.level,
      path: `${componentPath}:${problem.path}`,
      message: problem.message
    })
  }
}

function finish(
  errors: PluginProblem[],
  warnings: PluginProblem[],
  plugin?: ValidatedPlugin
): PluginValidationResult {
  return {
    ok: errors.length === 0,
    errors,
    warnings,
    ...(plugin && errors.length === 0 ? { plugin } : {})
  }
}

function schemaPath(error: ErrorObject): string {
  const parts = error.instancePath
    .split('/')
    .filter(Boolean)
    .map((part) => part.replace(/~1/g, '/').replace(/~0/g, '~'))
  const params = error.params as Record<string, unknown>
  if (error.keyword === 'required') parts.push(String(params.missingProperty))
  if (error.keyword === 'additionalProperties') parts.push(String(params.additionalProperty))
  if (error.keyword === 'propertyNames' && typeof params.propertyName === 'string') {
    parts.push(params.propertyName)
  }
  if (parts.length === 0) return PACKAGE_FILE
  return parts.reduce(
    (path, part) => (path ? (/^\d+$/.test(part) ? `${path}[${part}]` : `${path}.${part}`) : part),
    ''
  )
}

function schemaMessage(error: ErrorObject): string {
  const params = error.params as Record<string, unknown>
  if (error.keyword === 'additionalProperties') {
    return `unknown property '${String(params.additionalProperty)}'`
  }
  if (error.keyword === 'required') return 'is required'
  if (error.keyword === 'pattern') return `does not match ${String(params.pattern)}`
  return (error.message ?? 'is invalid').trim()
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}
