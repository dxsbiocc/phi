import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'

import {
  normalizeCustomProviderInput,
  type CustomProviderConfigInput,
  type NormalizedCustomProviderConfig
} from '../../shared/customProviderTypes'
import { isRecord } from '../../shared/guards'
import { getPhiAgentDir } from './runtime-paths'

export function getModelsConfigPath(agentDir = getPhiAgentDir()): string {
  return join(agentDir, 'models.yml')
}

function readModelsYaml(agentDir: string): Record<string, unknown> {
  const path = getModelsConfigPath(agentDir)
  if (!existsSync(path)) return {}
  const raw = readFileSync(path, 'utf8')
  if (!raw.trim()) return {}
  const parsed: unknown = parseYaml(raw)
  return isRecord(parsed) ? parsed : {}
}

function writeModelsYaml(config: Record<string, unknown>, agentDir: string): void {
  mkdirSync(agentDir, { recursive: true })
  const path = getModelsConfigPath(agentDir)
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, stringifyYaml(config), {
      encoding: 'utf8',
      mode: 0o600
    })
    renameSync(temporary, path)
  } finally {
    rmSync(temporary, { force: true })
  }
}

function ensureV1BaseUrl(baseUrl: string): string {
  try {
    const parsed = new URL(baseUrl)
    const trimmedPath = parsed.pathname.replace(/\/+$/g, '')
    if (trimmedPath.endsWith('/v1')) return `${parsed.protocol}//${parsed.host}${trimmedPath}`
    return `${parsed.protocol}//${parsed.host}${trimmedPath}/v1`
  } catch {
    return baseUrl.endsWith('/v1') ? baseUrl : `${baseUrl}/v1`
  }
}

export function saveCustomProviderConfig(
  input: CustomProviderConfigInput,
  agentDir = getPhiAgentDir()
): NormalizedCustomProviderConfig {
  const normalized = normalizeCustomProviderInput(input)
  const doc = readModelsYaml(agentDir)
  const providers = isRecord(doc.providers) ? { ...doc.providers } : {}

  const providerEntry: Record<string, unknown> = {
    baseUrl: normalized.modelId ? ensureV1BaseUrl(normalized.baseUrl) : normalized.baseUrl,
    api: normalized.api,
    ...(normalized.apiKey
      ? { apiKey: normalized.apiKey, auth: 'apiKey' }
      : { auth: 'none' }),
    ...(normalized.modelId
      ? {
          models: [
            {
              id: normalized.modelId,
              name: normalized.modelName || normalized.modelId,
              reasoning: false,
              input: ['text'],
              contextWindow: normalized.contextWindow,
              maxTokens: normalized.maxTokens,
              cost: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0
              }
            }
          ]
        }
      : {
          discovery: {
            type: normalized.discoveryType
          }
        })
  }

  providers[normalized.providerId] = providerEntry
  writeModelsYaml({ ...doc, providers }, agentDir)
  return normalized
}

export function removeCustomProviderConfig(
  providerId: string,
  agentDir = getPhiAgentDir()
): boolean {
  const path = getModelsConfigPath(agentDir)
  if (!existsSync(path)) return false
  const doc = readModelsYaml(agentDir)
  if (!isRecord(doc.providers) || !Object.hasOwn(doc.providers, providerId)) {
    return false
  }
  const providers = { ...doc.providers }
  delete providers[providerId]
  writeModelsYaml({ ...doc, providers }, agentDir)
  return true
}
