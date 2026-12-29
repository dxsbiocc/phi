import {
  createModelAccessBroker,
  ModelAccessBrokerError,
  type ModelAccessBroker
} from '../kernel-host/model-access-broker'
import { isRecord, stringValue } from './common'
import { getContext } from './runtime-context'

const brokers = new Map<string, Promise<ModelAccessBroker>>()

function agentDirFrom(params: unknown): string {
  const agentDir = stringValue(isRecord(params) ? params.agentDir : undefined)
  if (!agentDir) throw new TypeError('Desktop model access requires an agent directory.')
  return agentDir
}

function brokerFor(agentDir: string): Promise<ModelAccessBroker> {
  const existing = brokers.get(agentDir)
  if (existing) return existing
  const created = getContext(agentDir)
    .then((context) => createModelAccessBroker(context.authStorage))
    .catch((error: unknown) => {
      brokers.delete(agentDir)
      throw error
    })
  brokers.set(agentDir, created)
  return created
}

function formatDisabledCredentialCause(cause: string): string {
  return cause
    .replace(/^oauth refresh failed:\s*(?:(?:OAuth)?Error:\s*)?/i, '')
    .trim()
    .slice(0, 512)
}

export async function desktopModelAccessCredentials(params: unknown): Promise<unknown> {
  const record = isRecord(params) ? params : {}
  const agentDir = agentDirFrom(record)
  const provider = stringValue(record.provider)
  const [broker, context] = await Promise.all([brokerFor(agentDir), getContext(agentDir)])
  const base = await broker.credentials(provider ? { provider } : {})
  const disabledRows = await context.authStorage.credentials
    .listDisabled()
    .catch(() => [] as Array<{ provider: string; cause: string; disabledAtMs?: number }>)
  const latestByProvider = new Map<string, { cause: string; disabledAtMs: number }>()
  for (const row of disabledRows) {
    if (provider && row.provider !== provider) continue
    const formatted = formatDisabledCredentialCause(row.cause)
    if (!formatted) continue
    const ts = typeof row.disabledAtMs === 'number' ? row.disabledAtMs : 0
    const existing = latestByProvider.get(row.provider)
    if (!existing || ts >= existing.disabledAtMs) {
      latestByProvider.set(row.provider, { cause: formatted, disabledAtMs: ts })
    }
  }
  const disabledProviders = [...latestByProvider.entries()].map(([id, entry]) => ({
    provider: id,
    cause: entry.cause
  }))
  return disabledProviders.length > 0 ? { ...base, disabledProviders } : base
}

export async function desktopModelAccessRefresh(params: unknown): Promise<unknown> {
  const record = isRecord(params) ? params : {}
  const agentDir = agentDirFrom(record)
  const credentialId = record.credentialId
  if (!Number.isSafeInteger(credentialId) || (credentialId as number) < 0) {
    throw new TypeError('Desktop model access requires a credential id.')
  }
  const reason = record.reason === 'auth-recovery' ? record.reason : undefined
  try {
    const credential = await (
      await brokerFor(agentDir)
    ).refresh({
      credentialId: credentialId as number,
      ...(reason ? { reason } : {})
    })
    return { ok: true, credential }
  } catch (error) {
    const code = error instanceof ModelAccessBrokerError ? error.code : 'REFRESH_FAILED'
    return { ok: false, code }
  }
}
