import { existsSync, readFileSync, readdirSync, type Dirent } from 'node:fs'
import { basename, dirname, join, posix, resolve } from 'node:path'

import { errorMessage } from '../../shared/errorCodes'
import {
  isRemoteSkillSyncNoticeName,
  MAX_REMOTE_SKILL_SYNC_NOTICE_NAMES,
  readRemoteSkillSyncNotice,
  type RemoteSkillSyncNotice
} from '../../shared/remoteSkillSyncNotice'
import { writeAppLog } from './app-logger'
import { loadRemoteProjectSkillCatalog } from './content/remote-project-skill-service'
import { parseSkillFile } from './content/skill'
import { getEnablementSnapshot, isCoreSkill, skillEnablementSource } from './enablement'
import { coreBundledSkillFiles } from './engine/in-process/capability-refresh'
import { listActiveSkillPackages } from './packages/store'
import { listInstalledPlugins } from './plugins/loader'
import { prepareRemoteSkillBundle } from './remote-runtime/skill-bundle'
import type { RemoteRuntimeWorkspace } from './remote-runtime/types'
import { LEGACY_PROJECT_CONFIG_DIR_NAMES, PHI_PROJECT_CONFIG_DIR_NAME } from './runtime-paths'

export interface DesktopEnabledSkillEntry {
  name: string
  filePath: string
}

interface CandidateSkillEntry {
  name: string
  filePath: string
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
  sourceInfo: CandidateSkillEntry['sourceInfo']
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
    return { name, filePath, sourceInfo }
  } catch {
    return null
  }
}

export function discoverDesktopEnabledSkills(
  agentDir: string,
  projectDir?: string
): DesktopEnabledSkillEntry[] {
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
        readCandidateSkill(join(dir, 'SKILL.md'), {
          source: 'phi-plugin',
          scope: 'user',
          origin: plugin.id,
          baseDir: dir
        })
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
    .map(({ name, filePath }) => ({ name, filePath }))
}

export function discoverLocalEnabledSkillNames(
  cwd: string,
  agentDir: string,
  noSkills?: boolean
): string[] {
  if (noSkills) return []
  return discoverDesktopEnabledSkills(agentDir, cwd).map((skill) => skill.name)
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
  let omittedSkillCount = 0
  let projectScanFailed = false

  for (const skill of desktopSkills) {
    input.signal?.throwIfAborted()
    try {
      const bundle = await prepareRemoteSkillBundle(
        dirname(skill.filePath),
        input.workspace,
        input.signal
      )
      input.signal?.throwIfAborted()
      skillFiles.push(posix.join(bundle.absoluteDir, 'SKILL.md'))
      skillNames.push(skill.name)
    } catch (error) {
      input.signal?.throwIfAborted()
      if (
        isRemoteSkillSyncNoticeName(skill.name) &&
        failedSkillNames.length < MAX_REMOTE_SKILL_SYNC_NOTICE_NAMES
      ) {
        failedSkillNames.push(skill.name)
      } else {
        omittedSkillCount += 1
      }
      writeAppLog({
        level: 'warn',
        event: 'remote_kernel_skill_stage_failed',
        metadata: { skill: skill.name, message: errorMessage(error) }
      })
    }
  }

  if (input.remoteProject) {
    try {
      const catalog = await loadRemoteProjectSkillCatalog({
        sessionId: input.remoteProject.sessionId,
        projectId: input.remoteProject.projectId,
        cwd: input.remoteProject.cwd,
        agentDir: input.agentDir
      })
      input.signal?.throwIfAborted()
      skillNames.push(
        ...catalog.summaries.filter((summary) => summary.enabled).map((summary) => summary.name)
      )
    } catch (error) {
      input.signal?.throwIfAborted()
      projectScanFailed = true
      writeAppLog({
        level: 'warn',
        event: 'remote_kernel_project_skill_scan_failed',
        metadata: { message: errorMessage(error) }
      })
    }
  }

  return {
    skillFiles,
    skillNames: [...new Set(skillNames)],
    syncNotice: readRemoteSkillSyncNotice({
      failedSkillNames: failedSkillNames.sort(),
      omittedSkillCount,
      projectScanFailed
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
