import type { IpcMain } from 'electron'

import { isRecord } from '../../shared/guards'
import { IPC } from '../../shared/ipcChannels'
import {
  RESOURCE_SHARING_MODES,
  type HostResourceStoreConfig
} from '../../shared/sharedReferenceTypes'
import {
  assertValidAssetFingerprint,
  assertValidAssetKind,
  inspectHostSharedResources,
  listManagedResourceHosts,
  normalizeHostResourceStoreConfig,
  probeHostSharedStorage,
  removeHostSharedAsset,
  saveHostSharedResourceConfig
} from '../agent/resources/index'

const MAX_HOST_ID_LENGTH = 256
const MAX_PATH_LENGTH = 4096
const MAX_READ_ONLY_ROOTS = 64
const MAX_TIMESTAMP_LENGTH = 128
const SHARING_MODE_SET = new Set<string>(RESOURCE_SHARING_MODES)

function parseHostProfileId(raw: unknown): string {
  if (typeof raw !== 'string' || /[\0\r\n]/.test(raw)) {
    throw new Error('Invalid hostProfileId')
  }
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > MAX_HOST_ID_LENGTH) {
    throw new Error('Invalid hostProfileId')
  }
  return trimmed
}

function parseInspectOptions(raw: unknown): { refresh?: boolean } {
  if (raw === undefined) return {}
  if (!isRecord(raw)) throw new Error('Invalid shared resources inspect options')
  if (raw.refresh !== undefined && typeof raw.refresh !== 'boolean') {
    throw new Error('Invalid shared resources inspect option: refresh')
  }
  return raw.refresh !== undefined ? { refresh: raw.refresh } : {}
}

function parseHostConfig(raw: unknown): HostResourceStoreConfig {
  if (!isRecord(raw)) throw new Error('Invalid host resource store configuration')
  if (typeof raw.sharingMode !== 'string' || !SHARING_MODE_SET.has(raw.sharingMode)) {
    throw new Error('Invalid resource sharingMode')
  }
  if (
    raw.writableRoot !== undefined &&
    (typeof raw.writableRoot !== 'string' || raw.writableRoot.length > MAX_PATH_LENGTH)
  ) {
    throw new Error('Invalid writableRoot')
  }
  if (
    !Array.isArray(raw.readOnlyRoots) ||
    raw.readOnlyRoots.length > MAX_READ_ONLY_ROOTS ||
    raw.readOnlyRoots.some((item) => typeof item !== 'string' || item.length > MAX_PATH_LENGTH)
  ) {
    throw new Error('Invalid readOnlyRoots')
  }
  if (
    raw.confirmedAt !== undefined &&
    (typeof raw.confirmedAt !== 'string' || raw.confirmedAt.length > MAX_TIMESTAMP_LENGTH)
  ) {
    throw new Error('Invalid confirmedAt')
  }
  return normalizeHostResourceStoreConfig(raw)
}

function parseAssetKind(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length > 64) {
    throw new Error('Invalid shared asset kind')
  }
  return assertValidAssetKind(raw)
}

function parseAssetFingerprint(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length > 64) {
    throw new Error('Invalid shared asset fingerprint')
  }
  return assertValidAssetFingerprint(raw)
}

export function registerSharedReferencesIpc(
  ipcMain: Pick<IpcMain, 'handle'>,
  agentDir?: string
): void {
  ipcMain.handle(IPC.resources.listHosts, async () => listManagedResourceHosts(agentDir))

  ipcMain.handle(
    IPC.resources.inspectHost,
    async (_, rawHostProfileId: unknown, rawOptions?: unknown) => {
      const hostProfileId = parseHostProfileId(rawHostProfileId)
      const options = parseInspectOptions(rawOptions)
      return inspectHostSharedResources({
        hostProfileId,
        ...options,
        ...(agentDir !== undefined ? { agentDir } : {})
      })
    }
  )

  ipcMain.handle(IPC.resources.probeHostStorage, async (_, rawHostProfileId: unknown) => {
    const hostProfileId = parseHostProfileId(rawHostProfileId)
    return probeHostSharedStorage({
      hostProfileId,
      ...(agentDir !== undefined ? { agentDir } : {})
    })
  })

  ipcMain.handle(
    IPC.resources.saveHostConfig,
    async (_, rawHostProfileId: unknown, rawConfig: unknown) => {
      const hostProfileId = parseHostProfileId(rawHostProfileId)
      const config = parseHostConfig(rawConfig)
      return saveHostSharedResourceConfig({
        hostProfileId,
        config,
        ...(agentDir !== undefined ? { agentDir } : {})
      })
    }
  )

  ipcMain.handle(
    IPC.resources.deleteAsset,
    async (_, rawHostProfileId: unknown, rawKind: unknown, rawFingerprint: unknown) => {
      const hostProfileId = parseHostProfileId(rawHostProfileId)
      const kind = parseAssetKind(rawKind)
      const fingerprint = parseAssetFingerprint(rawFingerprint)
      return removeHostSharedAsset({
        hostProfileId,
        kind,
        fingerprint,
        ...(agentDir !== undefined ? { agentDir } : {})
      })
    }
  )
}
