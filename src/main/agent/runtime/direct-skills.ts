import { readFileSync, statSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import { parseSkillFile } from '../content/skill'

export interface DirectSkillRecord {
  name: string
  description: string
  filePath: string
  baseDir: string
  source: string
  hide?: boolean
  attachTo?: string[]
}

const directSkillFileCache = new Map<
  string,
  {
    ino: number
    size: number
    mtimeMs: number
    ctimeMs: number
    entry: DirectSkillRecord | null
  }
>()

/** The SDK scans child folders; load exact installed versions and the core authoring file directly. */
export function readDirectSkills(files: readonly string[]): DirectSkillRecord[] {
  return files.flatMap((filePath) => {
    try {
      const st = statSync(filePath)
      const cached = directSkillFileCache.get(filePath)
      if (
        cached &&
        cached.ino === st.ino &&
        cached.size === st.size &&
        cached.mtimeMs === st.mtimeMs &&
        cached.ctimeMs === st.ctimeMs
      ) {
        return cached.entry
          ? [
              {
                ...cached.entry,
                ...(cached.entry.attachTo ? { attachTo: [...cached.entry.attachTo] } : {})
              }
            ]
          : []
      }

      const parsed = parseSkillFile(readFileSync(filePath, 'utf8'))
      let entry: DirectSkillRecord | null = null
      if (parsed.ok && parsed.frontmatter.enabled !== false) {
        const { name, description } = parsed.frontmatter
        if (typeof description === 'string' && description.trim()) {
          const hide =
            parsed.frontmatter.hide === true ||
            parsed.frontmatter['disable-model-invocation'] === true
          const rawAttachTo = (parsed.frontmatter.phi as { attachTo?: unknown } | undefined)
            ?.attachTo
          const attachTo =
            Array.isArray(rawAttachTo) && rawAttachTo.length > 0
              ? rawAttachTo.filter(
                  (item): item is string => typeof item === 'string' && item.trim().length > 0
                )
              : undefined
          entry = {
            name:
              typeof name === 'string' && name.trim() ? name.trim() : basename(dirname(filePath)),
            description,
            filePath,
            baseDir: dirname(filePath),
            source: 'phi-content',
            ...(hide ? { hide } : {}),
            ...(attachTo && attachTo.length > 0 ? { attachTo } : {})
          }
        }
      }
      if (directSkillFileCache.size > 512) directSkillFileCache.clear()
      directSkillFileCache.set(filePath, {
        ino: st.ino,
        size: st.size,
        mtimeMs: st.mtimeMs,
        ctimeMs: st.ctimeMs,
        entry
      })
      return entry
        ? [{ ...entry, ...(entry.attachTo ? { attachTo: [...entry.attachTo] } : {}) }]
        : []
    } catch {
      directSkillFileCache.delete(filePath)
      return []
    }
  })
}
