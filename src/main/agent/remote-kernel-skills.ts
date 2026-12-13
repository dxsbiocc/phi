import { existsSync, readFileSync, readdirSync, type Dirent } from 'node:fs'
import { basename, dirname, join, posix, resolve } from 'node:path'

import { errorMessage } from '../../shared/errorCodes'
import {
  isRemoteSkillSyncNoticeName,
  MAX_REMOTE_SKILL_SYNC_NOTICE_NAMES,
  readRemoteSkillSyncNotice,
  sanitizeRemoteSkillSyncFailureReason,
  type RemoteSkillSyncFailureDetail,
  type RemoteSkillSyncNotice
} from '../../shared/remoteSkillSyncNotice'
import { writeAppLog } from './app-logger'
import { loadRemoteProjectSkillCatalog } from './content/remote-project-skill-service'
import { parseSkillFile } from './content/skill'
import { getEnablementSnapshot, isCoreSkill, skillEnablementSource } from './enablement'
import { coreBundledSkillFiles } from './engine/in-process/capability-refresh'
import { listActiveSkillPackages } from './packages/store'
import { listInstalledPlugins } from './plugins/loader'
import { prepareRemoteSkillBundlesBatch } from './remote-runtime/skill-bundle'
import type { RemoteRuntimeWorkspace } from './remote-runtime/types'
import { LEGACY_PROJECT_CONFIG_DIR_NAMES, PHI_PROJECT_CONFIG_DIR_NAME } from './runtime-paths'

export interface DesktopEnabledSkillEntry {
  name: string
  filePath: string
  allowedRoot?: string
}

interface CandidateSkillEntry {
  name: string
  filePath: string
  allowedRoot?: string
  sourceInfo: {
    source: string
    scope: 'user' | 'project'
    origin?: string
    baseDir?: string
  }
}

function listSkillFilesInRoot(rootDir: string): string[] {
  if (!existsSync(rootDir)) return []
  let entries: Dirent[]
  try {
    entries = readdirSync(rootDir, { withFileTypes: true })
  } catch {
    return []
  }
  const files: string[] = []
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const full = join(rootDir, entry.name)
    if (entry.isDirectory() || entry.isSymbolicLink()) {
      const nested = join(full, 'SKILL.md')
      if (existsSync(nested)) files.push(nested)
    } else if (entry.isFile() && entry.name === 'SKILL.md') {
      files.push(full)
    }
  }
  return files
}

function readCandidateSkill(
  filePath: string,
  sourceInfo: CandidateSkillEntry['sourceInfo'],
  allowedRoot?: string
): CandidateSkillEntry | null {
  if (!existsSync(filePath)) return null
  try {
    const raw = readFileSync(filePath, 'utf8')
    const parsed = parseSkillFile(raw)
    if (!parsed.ok) return null
    const rawName = parsed.frontmatter.name
    const name =
      typeof rawName === 'string' && rawName.trim() ? rawName.trim() : basename(dirname(filePath))
    if (!name) return null
    return { name, filePath, ...(allowedRoot ? { allowedRoot } : {}), sourceInfo }
  } catch {
    return null
  }
}

function collectAllCandidateSkills(agentDir: string, projectDir?: string): CandidateSkillEntry[] {
  const seenFiles = new Set<string>()
  const seenNames = new Set<string>()
  const candidates: CandidateSkillEntry[] = []

  const add = (entry: CandidateSkillEntry | null): void => {
    if (!entry) return
    const normalized = resolve(entry.filePath)
    if (seenFiles.has(normalized) || seenNames.has(entry.name)) return
    seenFiles.add(normalized)
    seenNames.add(entry.name)
    candidates.push(entry)
  }

  for (const pkg of listActiveSkillPackages(agentDir)) {
    add(
      readCandidateSkill(join(pkg.dir, 'SKILL.md'), {
        source: 'installed-package',
        scope: 'user',
        origin: pkg.id,
        baseDir: pkg.dir
      })
    )
  }

  for (const filePath of coreBundledSkillFiles()) {
    add(
      readCandidateSkill(filePath, {
        source: 'bundled',
        scope: 'user',
        origin: 'resources',
        baseDir: dirname(dirname(filePath))
      })
    )
  }

  for (const plugin of listInstalledPlugins({ agentDir })) {
    if (!plugin.enabled) continue
    for (const dir of plugin.components.skills) {
      add(
        readCandidateSkill(
          join(dir, 'SKILL.md'),
          { source: 'phi-plugin', scope: 'user', origin: plugin.id, baseDir: dir },
          plugin.dir
        )
      )
    }
  }

  if (projectDir) {
    for (const configDir of [PHI_PROJECT_CONFIG_DIR_NAME, ...LEGACY_PROJECT_CONFIG_DIR_NAMES]) {
      const baseDir = join(projectDir, configDir, 'skills')
      for (const filePath of listSkillFilesInRoot(baseDir)) {
        add(readCandidateSkill(filePath, { source: 'path', scope: 'project', baseDir }))
      }
    }
  }

  const userSkillsDir = join(agentDir, 'skills')
  for (const filePath of listSkillFilesInRoot(userSkillsDir)) {
    add(readCandidateSkill(filePath, { source: 'path', scope: 'user', baseDir: userSkillsDir }))
  }

  return candidates
}

export function discoverDesktopEnabledSkills(
  agentDir: string,
  projectDir?: string
): DesktopEnabledSkillEntry[] {
  const candidates = collectAllCandidateSkills(agentDir, projectDir)
  const snapshot = getEnablementSnapshot({
    agentDir,
    ...(projectDir ? { projectDir } : {})
  })
  return candidates
    .filter((skill) => {
      if (isCoreSkill(skill.name)) return true
      const key = `skill:${skill.name}`
      const source = skillEnablementSource(skill)
      const globalEnabled = snapshot.global[key] ?? source !== 'bundled'
      return snapshot.project[key] ?? globalEnabled
    })
    .map(({ name, filePath, allowedRoot }) => ({
      name,
      filePath,
      ...(allowedRoot ? { allowedRoot } : {})
    }))
}

export function discoverLocalEnabledSkillNames(
  cwd: string,
  agentDir: string,
  noSkills?: boolean
): string[] {
  if (noSkills) return []
  return discoverDesktopEnabledSkills(agentDir, cwd).map((skill) => skill.name)
}

async function scanRemoteProjectSkillNames(
  agentDir: string,
  remoteProject?: { sessionId: string; projectId: string; cwd: string },
  signal?: AbortSignal
): Promise<{ names: string[]; failed: boolean }> {
  if (!remoteProject) return { names: [], failed: false }
  try {
    const catalog = await loadRemoteProjectSkillCatalog({
      sessionId: remoteProject.sessionId,
      projectId: remoteProject.projectId,
      cwd: remoteProject.cwd,
      agentDir
    })
    signal?.throwIfAborted()
    return {
      names: catalog.summaries.filter((summary) => summary.enabled).map((summary) => summary.name),
      failed: false
    }
  } catch (error) {
    signal?.throwIfAborted()
    writeAppLog({
      level: 'warn',
      event: 'remote_kernel_project_skill_scan_failed',
      metadata: { message: errorMessage(error) }
    })
    return { names: [], failed: true }
  }
}

export async function stageRemoteKernelSkills(input: {
  agentDir: string
  workspace: RemoteRuntimeWorkspace
  remoteProject?: { sessionId: string; projectId: string; cwd: string }
  noSkills?: boolean
  signal?: AbortSignal
}): Promise<{ skillFiles: string[]; skillNames: string[]; syncNotice?: RemoteSkillSyncNotice }> {
  if (input.noSkills) return { skillFiles: [], skillNames: [] }
  input.signal?.throwIfAborted()

  const desktopSkills = discoverDesktopEnabledSkills(input.agentDir)
  const skillFiles: string[] = []
  const skillNames: string[] = []
  const failedSkillNames: string[] = []
  const failureDetails: RemoteSkillSyncFailureDetail[] = []
  let omittedSkillCount = 0

  const batchOutcomes = await prepareRemoteSkillBundlesBatch(
    desktopSkills.map((skill) => ({
      id: skill.name,
      skillDir: dirname(skill.filePath),
      ...(skill.allowedRoot ? { allowedRoot: skill.allowedRoot } : {})
    })),
    input.workspace,
    input.signal
  )
  input.signal?.throwIfAborted()
  for (const outcome of batchOutcomes) {
    if (outcome.ok) {
      skillFiles.push(posix.join(outcome.bundle.absoluteDir, 'SKILL.md'))
      skillNames.push(outcome.id)
      continue
    }
    const rawMessage = errorMessage(outcome.error)
    if (
      isRemoteSkillSyncNoticeName(outcome.id) &&
      failedSkillNames.length < MAX_REMOTE_SKILL_SYNC_NOTICE_NAMES
    ) {
      failedSkillNames.push(outcome.id)
      const reason = sanitizeRemoteSkillSyncFailureReason(rawMessage)
      if (reason) failureDetails.push({ name: outcome.id, reason })
    } else {
      omittedSkillCount += 1
    }
    writeAppLog({
      level: 'warn',
      event: 'remote_kernel_skill_stage_failed',
      metadata: { skill: outcome.id, message: rawMessage }
    })
  }

  const projectScan = await scanRemoteProjectSkillNames(
    input.agentDir,
    input.remoteProject,
    input.signal
  )
  skillNames.push(...projectScan.names)

  return {
    skillFiles,
    skillNames: [...new Set(skillNames)],
    syncNotice: readRemoteSkillSyncNotice({
      failedSkillNames: failedSkillNames.sort(),
      ...(failureDetails.length > 0
        ? { failureDetails: failureDetails.sort((a, b) => a.name.localeCompare(b.name)) }
        : {}),
      omittedSkillCount,
      projectScanFailed: projectScan.failed
    })
  }
}

export function createRemoteSkillSyncNotifier(
  notify?: (sessionId: string, notice: RemoteSkillSyncNotice) => void
): (session: object, sessionId: string, notice?: RemoteSkillSyncNotice) => void {
  // The session's existing params object owns the last reported outcome across refreshes.
  const reported = new WeakMap<object, string>()
  return (session, sessionId, notice) => {
    if (!notice || !notify) {
      reported.delete(session)
      return
    }
    const signature = JSON.stringify(notice)
    if (reported.get(session) === signature) return
    reported.set(session, signature)
    try {
      notify(sessionId, notice)
    } catch (error) {
      writeAppLog({
        level: 'warn',
        event: 'remote_kernel_skill_sync_notice_failed',
        metadata: { message: errorMessage(error) }
      })
    }
  }
}
