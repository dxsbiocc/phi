import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { validateAgentFile, type PhiAgentDefinition, type PhiAgentSource } from './definition'
import { loadRemoteWrapperAgent } from './remote-wrapper-agent'
import { loadedPlugins } from '../plugins/loader'
import { PHI_PROJECT_CONFIG_DIR_NAME } from '../runtime-paths'

import { isSystemReadOnlyPlanAgent } from '../../../shared/planRunTypes'
import { errorMessage } from '../../../shared/errorCodes'

/**
 * Scans for Phi agents. Phi's own directories are authoritative and are read
 * first; foreign layouts are then read for compatibility only, mirroring how
 * Phi skills also honour legacy config directories. First definition of a name
 * wins, so a Phi agent always beats a compat one.
 *
 *   Phi     <cwd>/.phi/agents · <agentDir>/agents (~/.phi/agents) · bundled resources/agents · plugin agents/
 *   compat  <cwd>/{.omp,.pi,.claude}/agents · ~/.omp/agent/agents · ~/.pi/agent/agents · ~/.claude/agents
 */
export interface PhiAgentDiscoveryOptions {
  cwd: string
  agentDir: string
  /** Bundled `resources/agents` (resolved by the caller: it depends on packaging). */
  bundledDir?: string
  /**
   * Plugin `agents/` directories. Scanned after `bundledDir` and before compatibility
   * roots. Omit to scan bundled plugins. Pass `[]` to skip them.
   */
  pluginAgentDirs?: readonly string[]
  homeDir?: string
  /**
   * Remote projects scan only machine-local global, bundled General/remote Wrapper plus
   * host-invocation agents, and plugins.
   */
  scope?: 'local' | 'remote-local'
}

export interface PhiAgentDiagnostic {
  filePath: string
  message: string
  level: 'error' | 'warning'
}

export interface PhiAgentDiscoveryResult {
  agents: PhiAgentDefinition[]
  diagnostics: PhiAgentDiagnostic[]
}

interface Root {
  dir: string
  source: PhiAgentSource
  pluginId?: string
  remoteWrapper?: boolean
  bundled?: boolean
}

function pluginAgentRoots(options: PhiAgentDiscoveryOptions): Root[] {
  if (options.pluginAgentDirs !== undefined) {
    return options.pluginAgentDirs.map((dir) => ({ dir, source: 'phi' as const }))
  }
  const roots = new Map<string, Root>()
  for (const plugin of loadedPlugins({
    agentDir: options.agentDir,
    ...(options.scope !== 'remote-local' && existsSync(options.cwd)
      ? { projectDir: options.cwd }
      : {})
  })) {
    for (const filePath of plugin.components.agents) {
      const dir = dirname(filePath)
      roots.set(`${plugin.id}\0${dir}`, { dir, source: 'phi', pluginId: plugin.id })
    }
  }
  return [...roots.values()]
}

function agentRoots(options: PhiAgentDiscoveryOptions): Root[] {
  const home = options.homeDir ?? homedir()
  if (options.scope === 'remote-local') {
    return [
      { dir: join(options.agentDir, 'agents'), source: 'phi' },
      ...(options.bundledDir
        ? [{ dir: options.bundledDir, source: 'phi' as const, remoteWrapper: true, bundled: true }]
        : []),
      ...pluginAgentRoots(options)
    ]
  }
  const roots: Root[] = [
    { dir: join(options.cwd, PHI_PROJECT_CONFIG_DIR_NAME, 'agents'), source: 'phi' },
    { dir: join(options.agentDir, 'agents'), source: 'phi' },
    ...(options.bundledDir
      ? [{ dir: options.bundledDir, source: 'phi' as const, bundled: true }]
      : []),
    ...pluginAgentRoots(options)
  ]
  const compat = [
    ...['.omp', '.pi', '.claude'].map((dir) => join(options.cwd, dir, 'agents')),
    join(home, '.omp', 'agent', 'agents'),
    join(home, '.pi', 'agent', 'agents'),
    join(home, '.claude', 'agents')
  ]
  return [...roots, ...compat.map((dir) => ({ dir, source: 'compat' as const }))]
}

function appendAgent(
  agent: PhiAgentDefinition,
  root: Root,
  agents: PhiAgentDefinition[],
  seen: Set<string>
): void {
  if (seen.has(agent.name)) return
  seen.add(agent.name)
  agents.push(root.pluginId ? { ...agent, pluginId: root.pluginId } : agent)
}

interface AgentScan {
  agents: PhiAgentDefinition[]
  diagnostics: PhiAgentDiagnostic[]
  seen: Set<string>
  accept?: (agent: PhiAgentDefinition) => boolean
}

const MAX_CACHED_VALIDATED_AGENTS = 512
const validatedAgentFileCache = new Map<
  string,
  {
    dev: number
    ino: number
    mtimeMs: number
    size: number
    source: PhiAgentSource
    result: ReturnType<typeof validateAgentFile>
  }
>()

function loadValidatedAgentCached(
  filePath: string,
  source: PhiAgentSource
): ReturnType<typeof validateAgentFile> {
  const st = statSync(filePath)
  const cached = validatedAgentFileCache.get(filePath)
  const hit =
    cached &&
    cached.dev === st.dev &&
    cached.ino === st.ino &&
    cached.mtimeMs === st.mtimeMs &&
    cached.size === st.size &&
    cached.source === source
  if (hit) return cached.result
  const result = validateAgentFile(filePath, readFileSync(filePath, 'utf-8'), source)
  if (validatedAgentFileCache.size >= MAX_CACHED_VALIDATED_AGENTS) {
    const oldest = validatedAgentFileCache.keys().next().value
    if (oldest !== undefined) validatedAgentFileCache.delete(oldest)
  }
  validatedAgentFileCache.set(filePath, {
    dev: st.dev,
    ino: st.ino,
    mtimeMs: st.mtimeMs,
    size: st.size,
    source,
    result
  })
  return result
}

function scanAgentFile(filePath: string, root: Root, scan: AgentScan): void {
  let result: ReturnType<typeof validateAgentFile>
  try {
    result = loadValidatedAgentCached(filePath, root.source)
  } catch (error) {
    validatedAgentFileCache.delete(filePath)
    scan.diagnostics.push({
      filePath,
      level: 'error',
      message: errorMessage(error)
    })
    return
  }
  if (!result.ok || !result.agent) {
    for (const error of result.errors) {
      scan.diagnostics.push({ filePath, level: 'error', message: error.message })
    }
    return
  }
  if (isSystemReadOnlyPlanAgent(result.agent.name) && !root.bundled) {
    scan.diagnostics.push({
      filePath,
      level: 'warning',
      message: `Agent ${result.agent.name} is reserved for Phi's bundled read-only role.`
    })
    return
  }
  if (scan.accept && !scan.accept(result.agent)) return
  // Warnings stay on the agent and in the scan log; they do not skip the file.
  for (const warning of result.warnings) {
    scan.diagnostics.push({ filePath, level: 'warning', message: warning.message })
  }
  appendAgent(result.agent, root, scan.agents, scan.seen)
}

function markdownFiles(dir: string): string[] {
  if (!existsSync(dir)) return []
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => (entry.isFile() || entry.isSymbolicLink()) && entry.name.endsWith('.md'))
      .map((entry) => join(dir, entry.name))
      .sort((left, right) => left.localeCompare(right))
  } catch {
    return []
  }
}

function scanRemoteBundledAgents(root: Root, scan: AgentScan): void {
  const wrapper = loadRemoteWrapperAgent(root.dir)
  if (wrapper) appendAgent(wrapper, root, scan.agents, scan.seen)
  for (const filePath of markdownFiles(root.dir)) scanAgentFile(filePath, root, scan)
}

export function discoverPhiAgents(options: PhiAgentDiscoveryOptions): PhiAgentDiscoveryResult {
  const agents: PhiAgentDefinition[] = []
  const diagnostics: PhiAgentDiagnostic[] = []
  const scan: AgentScan = { agents, diagnostics, seen: new Set<string>() }

  for (const root of agentRoots(options)) {
    if (root.remoteWrapper) {
      // Remote sessions get General, ScientificAudit, plus every host-invocation agent (PlanStep).
      // Host agents are runnable by the plan executor but stay out of the model-visible delegation catalog.
      scanRemoteBundledAgents(root, {
        ...scan,
        accept: (agent) =>
          agent.name === 'General' ||
          agent.name === 'ScientificAudit' ||
          agent.invocation === 'host'
      })
      continue
    }
    for (const filePath of markdownFiles(root.dir)) scanAgentFile(filePath, root, scan)
  }
  return { agents, diagnostics }
}
