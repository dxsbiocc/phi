import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'

import {
  ENVIRONMENT_TOOL_IDS,
  ENVIRONMENT_TOOL_LABELS,
  type EnvironmentHostDependency,
  type EnvironmentHostKernel,
  type EnvironmentHostTool,
  type EnvironmentToolId,
  type EnvironmentToolState
} from '../../../shared/environmentTypes'
import { probeWsl, wslRequiredMessage } from '../envs/wsl'
import { detectAnalysisKernels } from '../notebook/analysis-kernels'
import {
  MIN_NEXTFLOW_VERSION,
  isNextflowVersionSupported,
  parseNextflowVersion
} from '../wrappers/composition/nextflow-version'

import { errorMessage } from '../../../shared/errorCodes'
/** Label for a tool the user pointed Phi at explicitly; Phi does not manage it (§5.2). */
export const HOST_UNMANAGED = 'host (unmanaged)'

/**
 * A tool state plus how it is managed. `management` is additive: readers that only know
 * `EnvironmentToolState` keep working. Only a custom nextflow sets it today; wrappers use
 * the managed `phi:nextflow@1` environment unless one is chosen.
 */
/** Kept as an alias: `management` now lives on `EnvironmentToolState` itself. */
export type ManagedToolState = EnvironmentToolState

export type CommandRunner = (command: string, args: string[]) => string

export type WhichResolver = (name: string) => string | undefined

const WINDOWS_EXECUTABLE_EXT_RE = /\.(exe|cmd|bat)$/i

function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

function defaultRunner(command: string, args: string[]): string {
  const commandDirectory = dirname(command)
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: [commandDirectory, ...(process.env.PATH ?? '').split(delimiter).filter(Boolean)].join(
      delimiter
    ),
    NXF_ANSI_LOG: 'false',
    NXF_DISABLE_CHECK_LATEST: 'true'
  }
  const siblingJava = findExecutable(commandDirectory, 'java')
  if (siblingJava) {
    delete childEnv.JAVA_HOME
    delete childEnv.JAVA_CMD
    childEnv.JAVA_CMD = siblingJava
  }
  return execFileSync(command, args, {
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 8_000,
    ...(process.platform === 'win32' && /\.(cmd|bat)$/i.test(command) ? { shell: true } : {}),
    env: childEnv
  })
}

function createDefaultWhich(platform: NodeJS.Platform): WhichResolver {
  if (platform === 'win32') {
    return (name: string): string | undefined => {
      try {
        const lines = execFileSync('where.exe', [name], {
          encoding: 'utf-8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 3_000
        })
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line.length > 0 && existsSync(line) && isRegularFile(line))
        if (lines.length === 0) return undefined
        const preferred = lines.find((line) => WINDOWS_EXECUTABLE_EXT_RE.test(line))
        return preferred ?? lines[0]
      } catch {
        return undefined
      }
    }
  }
  return (name: string): string | undefined => {
    try {
      const found = execFileSync('which', [name], {
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 3_000
      })
        .trim()
        .split('\n')[0]
        ?.trim()
      return found && existsSync(found) ? found : undefined
    } catch {
      return undefined
    }
  }
}

export function findExecutable(
  dir: string,
  name: string,
  platform: NodeJS.Platform = process.platform
): string | undefined {
  if (platform === 'win32') {
    const candidates = WINDOWS_EXECUTABLE_EXT_RE.test(name)
      ? [name]
      : [`${name}.exe`, `${name}.cmd`, `${name}.bat`, name]
    for (const candidateName of candidates) {
      const candidate = join(dir, candidateName)
      if (existsSync(candidate) && isRegularFile(candidate)) return candidate
    }
    return undefined
  }
  const candidate = join(dir, name)
  return existsSync(candidate) && isRegularFile(candidate) ? candidate : undefined
}

function dedupePaths(paths: Array<string | undefined>): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of paths) {
    if (!item || seen.has(item)) continue
    seen.add(item)
    result.push(item)
  }
  return result
}

function collectExecutablesInDirs(
  dirs: string[],
  names: string[],
  platform: NodeJS.Platform
): string[] {
  const found: string[] = []
  for (const dir of dirs) {
    for (const name of names) {
      const bin = findExecutable(dir, name, platform)
      if (bin) found.push(bin)
    }
  }
  return found
}

function safeReaddir(dir: string): string[] {
  if (!existsSync(dir)) return []
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

function windowsCondaBinCandidates(
  names: string[],
  env: NodeJS.ProcessEnv,
  home: string
): string[] {
  const distroNames = ['miniconda3', 'anaconda3', 'miniforge3', 'mambaforge']
  const baseDirs = dedupePaths([home, env.LOCALAPPDATA, env.ProgramData])
  const searchDirs: string[] = []

  for (const baseDir of baseDirs) {
    for (const distro of distroNames) {
      const root = join(baseDir, distro)
      if (!existsSync(root)) continue
      searchDirs.push(
        join(root, 'Scripts'),
        join(root, 'condabin'),
        join(root, 'Library', 'bin'),
        root
      )
      const envsDir = join(root, 'envs')
      for (const envName of safeReaddir(envsDir)) {
        const envDir = join(envsDir, envName)
        searchDirs.push(
          join(envDir, 'Scripts'),
          join(envDir, 'Library', 'bin'),
          join(envDir, 'bin')
        )
      }
    }
  }
  return collectExecutablesInDirs(searchDirs, names, 'win32')
}

function condaEnvBinCandidates(
  names: string[],
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  home: string
): string[] {
  if (platform === 'win32') return windowsCondaBinCandidates(names, env, home)

  const searchDirs: string[] = []
  for (const distro of ['miniconda3', 'anaconda3', 'miniforge3', 'mambaforge']) {
    const envsDir = join(home, distro, 'envs')
    for (const envName of safeReaddir(envsDir)) {
      searchDirs.push(join(envsDir, envName, 'bin'))
    }
  }
  return collectExecutablesInDirs(searchDirs, names, platform)
}

function windowsProgramFilesRscript(env: NodeJS.ProcessEnv): string[] {
  if (!env.ProgramFiles) return []
  const rParent = join(env.ProgramFiles, 'R')
  const searchDirs: string[] = []
  for (const entry of safeReaddir(rParent)) {
    if (!entry.startsWith('R-')) continue
    searchDirs.push(join(rParent, entry, 'bin', 'x64'), join(rParent, entry, 'bin'))
  }
  return collectExecutablesInDirs(searchDirs, ['Rscript'], 'win32')
}

function homeBinCandidates(
  names: string[],
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  home: string
): string[] {
  const roots =
    platform === 'win32'
      ? dedupePaths([
          join(home, '.phi', 'runtimes', 'micromamba'),
          join(home, '.local', 'bin'),
          env.ProgramFiles
            ? join(env.ProgramFiles, 'Docker', 'Docker', 'resources', 'bin')
            : undefined,
          env.LOCALAPPDATA
            ? join(env.LOCALAPPDATA, 'Programs', 'Docker', 'Docker', 'resources', 'bin')
            : undefined,
          env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'micromamba') : undefined
        ])
      : [
          join(home, '.phi', 'runtimes', 'micromamba'),
          join(home, '.local', 'bin'),
          join(home, 'bin'),
          '/opt/homebrew/bin',
          '/usr/local/bin'
        ]

  const found = collectExecutablesInDirs(roots, names, platform)
  if (names.includes('micromamba')) {
    for (const root of roots) {
      // micromamba sometimes lives as the prefix itself
      if (existsSync(root) && isRegularFile(root)) found.push(root)
    }
  }
  if (platform === 'win32' && names.includes('Rscript')) {
    found.push(...windowsProgramFilesRscript(env))
  }
  return found
}

function firstExisting(paths: Array<string | undefined>): string | undefined {
  for (const path of paths) {
    if (path && existsSync(path)) {
      try {
        return realpathSync(path)
      } catch {
        return path
      }
    }
  }
  return undefined
}

function probeVersion(runner: CommandRunner, binary: string, args: string[]): string | undefined {
  try {
    const out = runner(binary, args).trim()
    const line = out
      .split('\n')
      .map((l) => l.trim())
      .find(Boolean)
    return line || undefined
  } catch {
    return undefined
  }
}

function missingTool(id: EnvironmentToolId, messages?: string[]): EnvironmentToolState {
  return {
    id,
    label: ENVIRONMENT_TOOL_LABELS[id],
    status: 'missing',
    source: 'none',
    ...(messages?.length ? { messages } : {})
  }
}

function readyTool(
  id: EnvironmentToolId,
  path: string,
  version?: string,
  detail?: string,
  messages?: string[]
): EnvironmentToolState {
  return {
    id,
    label: ENVIRONMENT_TOOL_LABELS[id],
    status: 'ready',
    detectedPath: path,
    activePath: path,
    source: 'detected',
    ...(version ? { detectedVersion: version } : {}),
    ...(detail ? { detail } : {}),
    ...(messages?.length ? { messages } : {})
  }
}

interface DetectContext {
  platform: NodeJS.Platform
  env: NodeJS.ProcessEnv
  home: string
}

function detectContextFrom(options: DetectEnvironmentOptions): DetectContext {
  return {
    platform: options.platform ?? process.platform,
    env: options.env ?? process.env,
    home: options.homeDir ?? homedir()
  }
}

function binaryBaseName(binaryPath: string): string | undefined {
  return binaryPath.split(/[\\/]/).pop()
}

function resolveNamedBinary(
  names: string[],
  which: WhichResolver,
  context: DetectContext
): string | undefined {
  for (const name of names) {
    const fromWhich = which(name)
    if (fromWhich) return fromWhich
  }
  return firstExisting([
    ...homeBinCandidates(names, context.platform, context.env, context.home),
    ...condaEnvBinCandidates(names, context.platform, context.env, context.home)
  ])
}

function detectMicromambaFamily(
  runner: CommandRunner,
  which: WhichResolver,
  context: DetectContext
): EnvironmentToolState {
  const path = resolveNamedBinary(['micromamba', 'mamba', 'conda'], which, context)
  if (!path) return missingTool('micromamba')
  const base = binaryBaseName(path) ?? 'micromamba'
  const version =
    probeVersion(runner, path, ['--version']) ??
    probeVersion(runner, path, ['-V']) ??
    probeVersion(runner, path, ['info'])
  return readyTool('micromamba', path, version, `检测到 ${base}`)
}

function detectNextflow(
  runner: CommandRunner,
  which: WhichResolver,
  context: DetectContext
): EnvironmentToolState {
  const detectedVersion = (path: string): string | undefined => {
    try {
      return parseNextflowVersion(runner(path, ['-version']))
    } catch {
      return undefined
    }
  }
  if (context.env.NEXTFLOW_BIN && existsSync(context.env.NEXTFLOW_BIN)) {
    const path = context.env.NEXTFLOW_BIN
    return readyTool('nextflow', path, detectedVersion(path), '来自 NEXTFLOW_BIN')
  }
  const path = resolveNamedBinary(['nextflow'], which, context)
  if (!path) return missingTool('nextflow')
  return readyTool('nextflow', path, detectedVersion(path))
}

function detectDocker(
  runner: CommandRunner,
  which: WhichResolver,
  context: DetectContext
): EnvironmentToolState {
  const path = resolveNamedBinary(['docker'], which, context)
  if (!path) return missingTool('docker')
  return readyTool('docker', path, probeVersion(runner, path, ['--version']))
}

function detectSingularity(
  runner: CommandRunner,
  which: WhichResolver,
  context: DetectContext
): EnvironmentToolState {
  const path = resolveNamedBinary(['apptainer', 'singularity'], which, context)
  if (!path) return missingTool('singularity')
  const base = binaryBaseName(path) ?? 'singularity'
  return readyTool('singularity', path, probeVersion(runner, path, ['--version']), `检测到 ${base}`)
}

function detectJupyter(
  runner: CommandRunner,
  which: WhichResolver,
  context: DetectContext
): EnvironmentToolState {
  const path = resolveNamedBinary(['jupyter'], which, context)
  if (!path) return missingTool('jupyter', ['未检测到 jupyter 可执行文件。'])

  const diagnostics = detectAnalysisKernels(runner, path)

  const messages = [...diagnostics.messages]
  if (!diagnostics.jupyterServer.available) {
    return {
      id: 'jupyter',
      label: ENVIRONMENT_TOOL_LABELS.jupyter,
      status: 'missing',
      detectedPath: path,
      source: 'none',
      messages: messages.length
        ? messages
        : [diagnostics.jupyterServer.error ?? 'Jupyter Server 不可用']
    }
  }

  const detailParts = [
    diagnostics.jupyterServer.version ? `server ${diagnostics.jupyterServer.version}` : undefined,
    `${diagnostics.kernels.length} 个 kernel`,
    diagnostics.hasPythonKernel ? 'Python' : undefined,
    diagnostics.hasRKernel ? 'R' : undefined
  ].filter(Boolean)

  return readyTool(
    'jupyter',
    path,
    diagnostics.jupyterServer.version,
    detailParts.join(' · '),
    messages.length ? messages : undefined
  )
}

function detectRscript(
  runner: CommandRunner,
  which: WhichResolver,
  context: DetectContext
): EnvironmentToolState {
  const distroNames = ['miniconda3', 'anaconda3', 'miniforge3', 'mambaforge']
  const managedCandidates =
    context.platform === 'win32'
      ? [
          findExecutable(
            join(context.home, '.phi', 'runtimes', 'figures', 'Scripts'),
            'Rscript',
            'win32'
          ),
          findExecutable(
            join(context.home, '.phi', 'runtimes', 'figures', 'bin'),
            'Rscript',
            'win32'
          ),
          ...distroNames.flatMap((d) => [
            findExecutable(join(context.home, d, 'Scripts'), 'Rscript', 'win32'),
            findExecutable(join(context.home, d, 'bin'), 'Rscript', 'win32'),
            findExecutable(join(context.home, d, 'envs', 'figures', 'Scripts'), 'Rscript', 'win32'),
            findExecutable(join(context.home, d, 'envs', 'figures', 'bin'), 'Rscript', 'win32')
          ])
        ]
      : [
          findExecutable(
            join(context.home, '.phi', 'runtimes', 'figures', 'bin'),
            'Rscript',
            context.platform
          ),
          ...distroNames.flatMap((d) => [
            findExecutable(join(context.home, d, 'bin'), 'Rscript', context.platform),
            findExecutable(
              join(context.home, d, 'envs', 'figures', 'bin'),
              'Rscript',
              context.platform
            )
          ])
        ]
  const managed = firstExisting(managedCandidates)
  const path = managed ?? resolveNamedBinary(['Rscript'], which, context)
  if (!path) return missingTool('rscript')
  return readyTool('rscript', path, probeVersion(runner, path, ['--version']))
}

function hostDependency(
  id: EnvironmentHostDependency['id'],
  label: string,
  path: string | undefined,
  runner: CommandRunner,
  versionArgs: string[],
  detail?: string
): EnvironmentHostDependency {
  if (!path) return { id, label, status: 'missing' }
  const version = probeVersion(runner, path, versionArgs)
  if (!version) {
    return {
      id,
      label,
      status: 'unavailable',
      path,
      messages: ['已找到命令，但无法读取版本或执行检查。']
    }
  }
  return {
    id,
    label,
    status: 'ready',
    path,
    ...(version ? { version } : {}),
    ...(detail ? { detail } : {})
  }
}

function detectWslDependency(options: DetectEnvironmentOptions): EnvironmentHostDependency {
  const probe = options.probeWsl?.() ?? probeWsl({ platform: options.platform ?? process.platform })
  if (probe.status === 'unsupported') {
    return { id: 'wsl', label: 'WSL2', status: 'missing' }
  }
  if (probe.status === 'ready') {
    return {
      id: 'wsl',
      label: 'WSL2',
      status: 'ready',
      path: probe.executable,
      detail: probe.distro,
      version: '2'
    }
  }
  if (probe.status === 'not-version-2') {
    return {
      id: 'wsl',
      label: 'WSL2',
      status: 'unavailable',
      path: probe.executable,
      detail: probe.distro,
      version: String(probe.version),
      messages: [wslRequiredMessage(probe)]
    }
  }
  return {
    id: 'wsl',
    label: 'WSL2',
    status: probe.status === 'no-distro' ? 'unavailable' : 'missing',
    ...(probe.status === 'no-distro' ? { path: probe.executable } : {}),
    messages: [wslRequiredMessage(probe)]
  }
}

/** Host-only dependencies are checked and reported; Phi never installs them. */
export function detectHostDependencies(
  options: DetectEnvironmentOptions = {}
): EnvironmentHostDependency[] {
  const context = detectContextFrom(options)
  const runner = options.runner ?? defaultRunner
  const which = options.which ?? createDefaultWhich(context.platform)

  const dockerPath = resolveNamedBinary(['docker'], which, context)
  let docker: EnvironmentHostDependency
  if (!dockerPath) {
    docker = { id: 'docker', label: 'Docker', status: 'missing' }
  } else {
    try {
      const serverVersion = runner(dockerPath, ['info', '--format', '{{.ServerVersion}}']).trim()
      docker = {
        id: 'docker',
        label: 'Docker',
        status: 'ready',
        path: dockerPath,
        ...(serverVersion ? { version: serverVersion.split('\n')[0]?.trim() } : {})
      }
    } catch (error) {
      docker = {
        id: 'docker',
        label: 'Docker',
        status: 'unavailable',
        path: dockerPath,
        version: probeVersion(runner, dockerPath, ['--version']),
        messages: [`Docker 命令可用，但无法连接 daemon：${errorMessage(error)}`]
      }
    }
  }

  const singularityPath = resolveNamedBinary(['apptainer', 'singularity'], which, context)
  const singularityName = singularityPath ? binaryBaseName(singularityPath) : undefined
  const singularity = hostDependency(
    'singularity',
    'Singularity / Apptainer',
    singularityPath,
    runner,
    ['--version'],
    singularityName ? `检测到 ${singularityName}` : undefined
  )

  return context.platform === 'win32'
    ? [detectWslDependency(options), docker, singularity]
    : [docker, singularity]
}

function hostKernels(
  diagnostics: ReturnType<typeof detectAnalysisKernels>
): EnvironmentHostKernel[] {
  return diagnostics.kernels.map((kernel) => ({
    id: kernel.name,
    displayName: kernel.displayName,
    language: kernel.rawLanguage,
    ...(kernel.resourceDir ? { path: kernel.resourceDir } : {})
  }))
}

function probeHostKernelSpecs(runner: CommandRunner, jupyterPath: string): EnvironmentHostKernel[] {
  try {
    const payload = JSON.parse(runner(jupyterPath, ['kernelspec', 'list', '--json'])) as {
      kernelspecs?: Record<
        string,
        { resource_dir?: unknown; spec?: { display_name?: unknown; language?: unknown } }
      >
    }
    if (!payload.kernelspecs || typeof payload.kernelspecs !== 'object') return []
    return Object.entries(payload.kernelspecs)
      .map(([id, value]) => ({
        id,
        displayName:
          typeof value.spec?.display_name === 'string' && value.spec.display_name.trim()
            ? value.spec.display_name.trim()
            : id,
        language:
          typeof value.spec?.language === 'string' && value.spec.language.trim()
            ? value.spec.language.trim()
            : 'unknown',
        ...(typeof value.resource_dir === 'string' && value.resource_dir
          ? { path: value.resource_dir }
          : {})
      }))
      .sort((left, right) => left.displayName.localeCompare(right.displayName))
  } catch {
    return []
  }
}

/** Optional host versions. They are always labelled unmanaged and never become defaults. */
export function detectEnvironmentHostTools(
  tools: EnvironmentToolState[],
  customPaths: Partial<Record<EnvironmentToolId, string>>,
  options: DetectEnvironmentOptions = {}
): EnvironmentHostTool[] {
  const runner = options.runner ?? defaultRunner
  const nextflow = tools.find((tool) => tool.id === 'nextflow')
  const customNextflow = customPaths.nextflow
  const nextflowTool: EnvironmentHostTool = {
    id: 'nextflow',
    label: 'Nextflow',
    status: customNextflow
      ? (nextflow?.status ?? 'invalid')
      : nextflow?.status === 'ready'
        ? 'not-configured'
        : 'missing',
    management: 'host-unmanaged',
    selected: Boolean(customNextflow && nextflow?.status === 'ready'),
    ...(customNextflow ? { path: customNextflow } : {}),
    ...(nextflow?.detectedPath ? { detectedPath: nextflow.detectedPath } : {}),
    ...(nextflow?.detectedVersion ? { version: nextflow.detectedVersion } : {}),
    ...(nextflow?.detail ? { detail: nextflow.detail } : {}),
    ...(nextflow?.messages ? { messages: nextflow.messages } : {})
  }

  const jupyter = tools.find((tool) => tool.id === 'jupyter')
  const jupyterPath = jupyter?.activePath ?? jupyter?.detectedPath
  const diagnostics = jupyterPath ? detectAnalysisKernels(runner, jupyterPath) : undefined
  const detectedKernels = diagnostics ? hostKernels(diagnostics) : []
  const kernels =
    detectedKernels.length > 0 || !jupyterPath
      ? detectedKernels
      : probeHostKernelSpecs(runner, jupyterPath)
  const jupyterTool: EnvironmentHostTool = {
    id: 'jupyter',
    label: 'Jupyter kernels',
    status: kernels.length > 0 ? 'ready' : (jupyter?.status ?? 'missing'),
    management: 'host-unmanaged',
    selected: jupyter?.source === 'custom',
    ...(jupyter?.source === 'custom' && jupyter.activePath ? { path: jupyter.activePath } : {}),
    ...(jupyter?.detectedPath ? { detectedPath: jupyter.detectedPath } : {}),
    ...(diagnostics?.jupyterServer.version
      ? { version: diagnostics.jupyterServer.version }
      : jupyter?.detectedVersion
        ? { version: jupyter.detectedVersion }
        : {}),
    detail: kernels.length > 0 ? `${kernels.length} 个本机 kernel` : '未检测到本机 kernel',
    ...(kernels.length === 0 && diagnostics?.messages.length
      ? { messages: diagnostics.messages }
      : {}),
    kernels
  }

  return [nextflowTool, jupyterTool]
}

export interface DetectEnvironmentOptions {
  runner?: CommandRunner
  which?: WhichResolver
  now?: () => string
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  homeDir?: string
  probeWsl?: () => ReturnType<typeof probeWsl>
}

/** Fresh detection of all toolchain tools (no user overrides applied). */
export function detectEnvironmentTools(
  options: DetectEnvironmentOptions = {}
): EnvironmentToolState[] {
  const context = detectContextFrom(options)
  const runner = options.runner ?? defaultRunner
  const which = options.which ?? createDefaultWhich(context.platform)
  const byId: Record<EnvironmentToolId, EnvironmentToolState> = {
    micromamba: detectMicromambaFamily(runner, which, context),
    nextflow: detectNextflow(runner, which, context),
    docker: detectDocker(runner, which, context),
    singularity: detectSingularity(runner, which, context),
    jupyter: detectJupyter(runner, which, context),
    rscript: detectRscript(runner, which, context)
  }
  return ENVIRONMENT_TOOL_IDS.map((id) => byId[id])
}

/**
 * Probe a user-supplied absolute path for a tool. Returns a tool state with
 * source 'custom', or invalid if the probe fails.
 */
export function probeCustomToolPath(
  id: EnvironmentToolId,
  absolutePath: string,
  options: DetectEnvironmentOptions = {}
): ManagedToolState {
  const runner = options.runner ?? defaultRunner
  const label = ENVIRONMENT_TOOL_LABELS[id]
  if (!absolutePath || !existsSync(absolutePath)) {
    return {
      id,
      label,
      status: 'invalid',
      activePath: absolutePath || undefined,
      source: 'custom',
      messages: ['路径不存在']
    }
  }

  let version: string | undefined
  let detail: string | undefined
  let messages: string[] | undefined

  try {
    if (id === 'jupyter') {
      const diagnostics = detectAnalysisKernels(runner, absolutePath)
      if (!diagnostics.jupyterServer.available) {
        return {
          id,
          label,
          status: 'invalid',
          activePath: absolutePath,
          source: 'custom',
          messages: [diagnostics.jupyterServer.error ?? '无法用该路径启动 Jupyter Server 探测']
        }
      }
      version = diagnostics.jupyterServer.version
      detail = `${diagnostics.kernels.length} 个 kernel`
      messages = diagnostics.messages.length ? diagnostics.messages : undefined
    } else if (id === 'nextflow') {
      return probeCustomNextflow(runner, absolutePath)
    } else if (id === 'docker' || id === 'singularity' || id === 'micromamba') {
      version =
        probeVersion(runner, absolutePath, ['--version']) ??
        probeVersion(runner, absolutePath, ['-V'])
    } else if (id === 'rscript') {
      version = probeVersion(runner, absolutePath, ['--version'])
    }
  } catch (error) {
    return {
      id,
      label,
      status: 'invalid',
      activePath: absolutePath,
      source: 'custom',
      messages: [errorMessage(error)]
    }
  }

  return {
    id,
    label,
    status: 'ready',
    activePath: absolutePath,
    source: 'custom',
    ...(version ? { detectedVersion: version } : {}),
    ...(detail ? { detail } : {}),
    ...(messages ? { messages } : {})
  }
}

export function dirnameOfBinary(path: string): string {
  return dirname(path)
}

/**
 * A custom nextflow is accepted only when `-version` reports at least the wrappers'
 * minimum; it is then labelled {@link HOST_UNMANAGED}. Too old or unreadable is invalid,
 * and the wrapper executor refuses it too instead of falling back.
 */
function probeCustomNextflow(runner: CommandRunner, absolutePath: string): ManagedToolState {
  const label = ENVIRONMENT_TOOL_LABELS.nextflow
  const output = runner(absolutePath, ['-version'])
  const version = parseNextflowVersion(output)
  if (!version || !isNextflowVersionSupported(version)) {
    return {
      id: 'nextflow',
      label,
      status: 'invalid',
      activePath: absolutePath,
      source: 'custom',
      ...(version ? { detectedVersion: version } : {}),
      messages: [
        version
          ? `该 Nextflow 版本是 ${version}，Wrapper 需要 ${MIN_NEXTFLOW_VERSION} 或更新的版本`
          : `无法从 nextflow -version 读出版本，Wrapper 需要 ${MIN_NEXTFLOW_VERSION} 或更新的版本`
      ]
    }
  }
  return {
    id: 'nextflow',
    label,
    status: 'ready',
    activePath: absolutePath,
    source: 'custom',
    detectedVersion: version,
    detail: HOST_UNMANAGED,
    management: 'host-unmanaged'
  }
}
