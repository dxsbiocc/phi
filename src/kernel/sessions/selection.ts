import { writeManifestAtomic } from './persistence'
import type { PersistentSession, SessionManifest } from './types'

export async function updatePersistentSessionSelection(
  session: PersistentSession | undefined,
  patch: {
    model?: SessionManifest['model']
    thinkingLevel?: string
    autoCompaction?: { enabled?: boolean; thresholdPercent?: 70 | 80 | 90 } | null
  }
): Promise<void> {
  if (!session) return
  const nextPolicy =
    patch.autoCompaction !== undefined && session.manifest.policy?.sessionPolicy
      ? {
          ...session.manifest.policy,
          sessionPolicy: (() => {
            const base = { ...session.manifest.policy.sessionPolicy }
            delete base.autoCompaction
            if (patch.autoCompaction && Object.keys(patch.autoCompaction).length > 0) {
              base.autoCompaction = { ...patch.autoCompaction }
            }
            return base
          })()
        }
      : session.manifest.policy
  session.manifest = {
    ...session.manifest,
    ...(patch.model ? { model: { ...patch.model } } : {}),
    ...(patch.thinkingLevel ? { thinkingLevel: patch.thinkingLevel } : {}),
    ...(nextPolicy ? { policy: nextPolicy } : {}),
    updatedAt: new Date().toISOString()
  }
  await writeManifestAtomic(session.manifestPath, session.manifest)
}
