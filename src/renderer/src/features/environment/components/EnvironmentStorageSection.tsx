import * as ReactModule from 'react'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import Box from '@mui/material/Box'
import Chip from '@mui/material/Chip'
import CircularProgress from '@mui/material/CircularProgress'
import Divider from '@mui/material/Divider'
import IconButton from '@mui/material/IconButton'
import Paper from '@mui/material/Paper'
import Stack from '@mui/material/Stack'
import TextField from '@mui/material/TextField'
import Tooltip from '@mui/material/Tooltip'
import Typography from '@mui/material/Typography'

import type {
  SharedEnvRootSummary,
  EnvironmentStorageConfig,
  EnvironmentStorageProbeResult
} from '../../../../../shared/environmentTypes'
import {
  LOCAL_RESOURCE_HOST_ID,
  type HostResourceStoreConfig
} from '../../../../../shared/sharedReferenceTypes'
import { formatUserFacingError } from '../../../lib/userFacingError'
import type { SnackbarSeverity } from '../../../components/AppSnackbarCard'
import { PhiIcons } from '../../../icons'
import { useUiLanguage } from '../../../lib/i18n'

const safeMemo: typeof ReactModule.memo =
  typeof ReactModule.memo === 'function'
    ? ReactModule.memo
    : (((component: unknown) => component) as typeof ReactModule.memo)

const StorageIconAction = safeMemo(function StorageIconAction({
  label,
  disabled,
  onClick,
  color = 'default',
  icon,
  dataAction
}: {
  label: string
  disabled?: boolean
  onClick: () => void
  color?: 'default' | 'primary'
  icon: ReactNode
  dataAction?: string
}): React.JSX.Element {
  return (
    <Tooltip title={label}>
      <span style={{ display: 'inline-flex', flexShrink: 0 }}>
        <IconButton
          size="small"
          color={color}
          aria-label={label}
          disabled={disabled}
          data-phi-storage-action={dataAction}
          onClick={onClick}
          sx={{
            width: 40,
            height: 40,
            flexShrink: 0,
            color: color === 'primary' ? 'primary.main' : 'text.secondary'
          }}
        >
          {icon}
        </IconButton>
      </span>
    </Tooltip>
  )
})

const AddSharedRootComposer = safeMemo(function AddSharedRootComposer({
  isZh,
  disabled,
  onAddRoot,
  onBrowseRoot
}: {
  isZh: boolean
  disabled: boolean
  onAddRoot: (path: string) => void
  onBrowseRoot: () => void
}): React.JSX.Element {
  const [newSharedRoot, setNewSharedRoot] = useState('')
  const handleCommit = useCallback((): void => {
    const trimmed = newSharedRoot.trim()
    if (!trimmed) return
    onAddRoot(trimmed)
    setNewSharedRoot('')
  }, [newSharedRoot, onAddRoot])

  return (
    <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1}>
      <TextField
        size="small"
        fullWidth
        value={newSharedRoot}
        onChange={(e) => setNewSharedRoot(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault()
            handleCommit()
          }
        }}
        placeholder={isZh ? '/shared/phi-runtime 或课题组共享环境目录' : '/shared/phi-runtime'}
        disabled={disabled}
      />
      <StorageIconAction
        label={isZh ? '添加路径' : 'Add'}
        disabled={disabled || !newSharedRoot.trim()}
        dataAction="add-shared-root"
        onClick={handleCommit}
        icon={<PhiIcons.action.add size={18} aria-hidden />}
      />
      <StorageIconAction
        label={isZh ? '选择目录' : 'Browse'}
        disabled={disabled}
        dataAction="browse-shared-root"
        onClick={onBrowseRoot}
        icon={<PhiIcons.entity.folder size={18} aria-hidden />}
      />
    </Stack>
  )
})

const SharedRootsList = safeMemo(function SharedRootsList({
  isZh,
  disabled,
  roots,
  summariesByPath,
  onRemoveRoot
}: {
  isZh: boolean
  disabled: boolean
  roots: readonly string[]
  summariesByPath: ReadonlyMap<string, SharedEnvRootSummary>
  onRemoveRoot: (target: string) => void
}): React.JSX.Element {
  if (roots.length === 0) {
    return (
      <Typography variant="caption" color="text.secondary">
        {isZh
          ? '暂未配置共享环境目录。配置后，Phi 在构建前会自动检查并复用其中的同指纹环境。'
          : 'No shared environment roots configured yet.'}
      </Typography>
    )
  }

  return (
    <Paper variant="outlined" sx={{ borderRadius: 1, overflow: 'hidden', mt: 0.5 }}>
      <Stack divider={<Divider flexItem />}>
        {roots.map((root) => {
          const summary = summariesByPath.get(root)
          const statusText = summary
            ? summary.exists && summary.readable
              ? isZh
                ? `${summary.phiEnvCount} 个可复用`
                : `${summary.phiEnvCount} reusable`
              : isZh
                ? '不可读/不存在'
                : 'unreadable'
            : null
          const isUnreadable = Boolean(summary && (!summary.exists || !summary.readable))
          return (
            <Stack
              key={root}
              direction="row"
              spacing={1}
              sx={{
                px: 1.5,
                py: 0.625,
                alignItems: 'center',
                justifyContent: 'space-between'
              }}
            >
              <Stack
                direction="row"
                spacing={1}
                sx={{ alignItems: 'center', minWidth: 0, flexWrap: 'wrap' }}
              >
                <Typography
                  variant="body2"
                  sx={{
                    fontFamily: 'var(--font-mono)',
                    fontSize: 12.5,
                    wordBreak: 'break-all'
                  }}
                >
                  {root}
                </Typography>
                {statusText ? (
                  <Typography
                    variant="caption"
                    color={isUnreadable ? 'warning.main' : 'text.secondary'}
                    sx={{ flexShrink: 0 }}
                  >
                    {statusText}
                  </Typography>
                ) : null}
              </Stack>
              <IconButton
                size="small"
                disabled={disabled}
                aria-label={isZh ? `移除路径 ${root}` : `Remove path ${root}`}
                onClick={() => onRemoveRoot(root)}
                sx={{ color: 'text.secondary', flexShrink: 0 }}
              >
                <PhiIcons.action.close size={14} aria-hidden />
              </IconButton>
            </Stack>
          )
        })}
      </Stack>
    </Paper>
  )
})

const DetectedEnvironmentsSummary = safeMemo(function DetectedEnvironmentsSummary({
  isZh,
  probeResult
}: {
  isZh: boolean
  probeResult: EnvironmentStorageProbeResult
}): React.JSX.Element {
  return (
    <Box sx={{ pt: 1, borderTop: 1, borderColor: 'divider' }}>
      <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mb: 0.75 }}>
        {isZh
          ? `已在本机探测到 ${probeResult.externalEnvironments.length} 个已有环境：`
          : `Detected ${probeResult.externalEnvironments.length} existing environment(s) on this host:`}
      </Typography>
      {probeResult.externalEnvironments.length > 0 ? (
        <Stack direction="row" spacing={0.75} useFlexGap sx={{ flexWrap: 'wrap' }}>
          {probeResult.externalEnvironments.slice(0, 12).map((env) => (
            <Chip
              key={env.path}
              size="small"
              variant="outlined"
              label={`${env.name} (${env.kind} · ${env.source})`}
              title={env.path}
            />
          ))}
        </Stack>
      ) : (
        <Typography variant="caption" color="text.secondary">
          {isZh
            ? '未在常见 Conda/Mamba/共享路径下发现额外环境。'
            : 'No external environments found.'}
        </Typography>
      )}
    </Box>
  )
})

export interface EnvironmentStorageSectionProps {
  onStorageChanged?: () => void
  onNotify?: (severity: SnackbarSeverity, message: string) => void
}

function hasStorageApi(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.api?.getEnvironmentStorageConfig === 'function' &&
    typeof window.api?.saveEnvironmentStorageConfig === 'function'
  )
}

function hasLocalReferenceApi(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.api?.sharedResourcesListHosts === 'function' &&
    typeof window.api?.sharedResourcesSaveConfig === 'function'
  )
}

function defaultReferenceRootFromRuntime(defaultRuntimeRoot?: string): string {
  if (!defaultRuntimeRoot) return '~/.phi/resources'
  if (/[/\\]runtime$/i.test(defaultRuntimeRoot)) {
    return defaultRuntimeRoot.replace(/runtime$/i, 'resources')
  }
  return '~/.phi/resources'
}

export const EnvironmentStorageSection = safeMemo(function EnvironmentStorageSection({
  onStorageChanged,
  onNotify
}: EnvironmentStorageSectionProps): React.JSX.Element | null {
  const language = useUiLanguage()
  const isZh = language === 'zh-CN'

  const [config, setConfig] = useState<EnvironmentStorageConfig | null>(null)
  const [runtimeRootDraft, setRuntimeRootDraft] = useState('')
  const [sharedRootsDraft, setSharedRootsDraft] = useState<string[]>([])
  const [localRefConfig, setLocalRefConfig] = useState<HostResourceStoreConfig | null>(null)
  const [localRefLoaded, setLocalRefLoaded] = useState(false)
  const [referenceRootDraft, setReferenceRootDraft] = useState('')
  const [probeResult, setProbeResult] = useState<EnvironmentStorageProbeResult | null>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [probing, setProbing] = useState(false)
  const onNotifyRef = useRef(onNotify)
  useEffect(() => {
    onNotifyRef.current = onNotify
  }, [onNotify])

  const loadSeqRef = useRef(0)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const loadConfig = useCallback(async () => {
    if (!hasStorageApi()) {
      setLoading(false)
      return
    }
    const seq = ++loadSeqRef.current
    setLoading(true)
    try {
      const [storageResult, hostsResult] = await Promise.allSettled([
        window.api.getEnvironmentStorageConfig(),
        hasLocalReferenceApi() ? window.api.sharedResourcesListHosts() : Promise.resolve([])
      ])
      if (!mountedRef.current || seq !== loadSeqRef.current) return
      if (storageResult.status === 'fulfilled' && storageResult.value) {
        const loaded = storageResult.value
        setConfig(loaded)
        setRuntimeRootDraft(loaded.configuredRuntimeRoot ?? '')
        setSharedRootsDraft(Array.isArray(loaded.sharedEnvRoots) ? loaded.sharedEnvRoots : [])
      } else if (storageResult.status === 'rejected') {
        onNotifyRef.current?.('error', formatUserFacingError(storageResult.reason))
      }
      if (hostsResult.status === 'fulfilled') {
        const hosts = Array.isArray(hostsResult.value) ? hostsResult.value : []
        const localHost = hosts.find((item) => item.hostProfileId === LOCAL_RESOURCE_HOST_ID)
        const refConfig = localHost?.config ?? null
        setLocalRefConfig(refConfig)
        setLocalRefLoaded(true)
        setReferenceRootDraft(refConfig?.writableRoot ?? '')
      } else {
        setLocalRefLoaded(false)
        onNotifyRef.current?.('error', formatUserFacingError(hostsResult.reason))
      }
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current) {
        setLoading(false)
      }
    }
  }, [])

  useEffect(() => {
    queueMicrotask(() => {
      void loadConfig()
    })
  }, [loadConfig])

  const sharedRootSummariesByPath = useMemo(() => {
    const map = new Map<string, SharedEnvRootSummary>()
    for (const summary of config?.sharedRootSummaries ?? []) {
      map.set(summary.path, summary)
    }
    return map
  }, [config?.sharedRootSummaries])

  const pickPrimaryRoot = useCallback(async (): Promise<void> => {
    if (typeof window.api?.pickEnvironmentStorageDirectory !== 'function') return
    const selected = await window.api.pickEnvironmentStorageDirectory()
    if (selected) setRuntimeRootDraft(selected)
  }, [])

  const handleBrowseSharedRoot = useCallback((): void => {
    if (typeof window.api?.pickEnvironmentStorageDirectory !== 'function') return
    void window.api.pickEnvironmentStorageDirectory().then((selected) => {
      if (!selected) return
      setSharedRootsDraft((prev) => (prev.includes(selected) ? prev : [...prev, selected]))
    })
  }, [])

  const pickReferenceRoot = useCallback(async (): Promise<void> => {
    if (typeof window.api?.pickEnvironmentStorageDirectory !== 'function') return
    const selected = await window.api.pickEnvironmentStorageDirectory()
    if (selected) setReferenceRootDraft(selected)
  }, [])

  const handleAddSharedRoot = useCallback((trimmed: string): void => {
    setSharedRootsDraft((prev) => (prev.includes(trimmed) ? prev : [...prev, trimmed]))
  }, [])

  const handleRemoveSharedRoot = useCallback((target: string): void => {
    setSharedRootsDraft((prev) => prev.filter((item) => item !== target))
  }, [])

  if (!hasStorageApi()) return null

  const defaultReferenceRoot = defaultReferenceRootFromRuntime(config?.defaultRuntimeRoot)
  const savedReferenceRoot = localRefConfig?.writableRoot ?? ''
  const envStorageDirty =
    config !== null &&
    (runtimeRootDraft.trim() !== (config.configuredRuntimeRoot ?? '') ||
      sharedRootsDraft.length !== config.sharedEnvRoots.length ||
      sharedRootsDraft.some((root, index) => root !== config.sharedEnvRoots[index]))
  const referenceRootDirty =
    hasLocalReferenceApi() && localRefLoaded && referenceRootDraft.trim() !== savedReferenceRoot
  const dirty = envStorageDirty || referenceRootDirty

  async function save(): Promise<void> {
    setSaving(true)
    let envStorageSaved = false
    try {
      if (envStorageDirty) {
        const saved = await window.api.saveEnvironmentStorageConfig({
          runtimeRoot: runtimeRootDraft.trim() ? runtimeRootDraft.trim() : null,
          sharedEnvRoots: sharedRootsDraft
        })
        setConfig(saved)
        setRuntimeRootDraft(saved.configuredRuntimeRoot ?? '')
        setSharedRootsDraft(saved.sharedEnvRoots)
        envStorageSaved = true
      }
      if (referenceRootDirty && hasLocalReferenceApi() && localRefLoaded) {
        const nextRoot = referenceRootDraft.trim() || defaultReferenceRoot
        const savedRef = await window.api.sharedResourcesSaveConfig(LOCAL_RESOURCE_HOST_ID, {
          sharingMode: localRefConfig?.sharingMode === 'group' ? 'group' : 'user',
          writableRoot: nextRoot,
          readOnlyRoots: localRefConfig?.readOnlyRoots ?? []
        })
        setLocalRefConfig(savedRef)
        setReferenceRootDraft(savedRef.writableRoot ?? '')
      }
      onNotify?.('success', isZh ? '路径配置已保存并生效。' : 'Storage paths saved.')
    } catch (err) {
      onNotify?.('error', formatUserFacingError(err))
    } finally {
      setSaving(false)
      if (envStorageSaved) onStorageChanged?.()
    }
  }

  async function resetRuntimeRoot(): Promise<void> {
    setSaving(true)
    try {
      const saved = await window.api.saveEnvironmentStorageConfig({
        runtimeRoot: null
      })
      setConfig(saved)
      setRuntimeRootDraft('')
      onNotify?.(
        'success',
        isZh ? '已恢复为默认环境安装路径。' : 'Restored default environment runtime root.'
      )
      onStorageChanged?.()
    } catch (err) {
      onNotify?.('error', formatUserFacingError(err))
    } finally {
      setSaving(false)
    }
  }

  async function resetReferenceRoot(): Promise<void> {
    if (!hasLocalReferenceApi() || !localRefLoaded) return
    setSaving(true)
    try {
      const savedRef = await window.api.sharedResourcesSaveConfig(LOCAL_RESOURCE_HOST_ID, {
        sharingMode: localRefConfig?.sharingMode === 'group' ? 'group' : 'user',
        writableRoot: defaultReferenceRoot,
        readOnlyRoots: localRefConfig?.readOnlyRoots ?? []
      })
      setLocalRefConfig(savedRef)
      setReferenceRootDraft(savedRef.writableRoot ?? '')
      onNotify?.(
        'success',
        isZh ? '已恢复为默认参考库路径。' : 'Restored default reference library path.'
      )
    } catch (err) {
      onNotify?.('error', formatUserFacingError(err))
    } finally {
      setSaving(false)
    }
  }

  async function probeStorage(): Promise<void> {
    if (typeof window.api?.probeEnvironmentStorage !== 'function') return
    setProbing(true)
    try {
      const result = await window.api.probeEnvironmentStorage()
      setProbeResult(result)
    } catch (err) {
      onNotify?.('error', formatUserFacingError(err))
    } finally {
      setProbing(false)
    }
  }

  return (
    <Paper variant="outlined" sx={{ p: 2, borderRadius: 1.5 }}>
      <Stack spacing={2}>
        <Stack
          direction={{ xs: 'column', sm: 'row' }}
          spacing={1}
          sx={{ justifyContent: 'space-between', alignItems: { xs: 'flex-start', sm: 'center' } }}
        >
          <Box>
            <Typography variant="subtitle1" sx={{ fontWeight: 600 }}>
              {isZh ? '环境存储路径与共享复用' : 'Environment Storage & Shared Reuse'}
            </Typography>
            <Typography variant="body2" color="text.secondary">
              {isZh
                ? '自定义环境安装根目录，或添加只读共享环境目录（按环境指纹自动复用，避免重复构建）。'
                : 'Customize the writable runtime root or add shared read-only environment roots for automatic reuse.'}
            </Typography>
          </Box>
          <StorageIconAction
            label={isZh ? '探测已有环境' : 'Detect Existing Envs'}
            disabled={probing || loading}
            dataAction="probe-existing"
            onClick={() => void probeStorage()}
            icon={
              probing ? (
                <CircularProgress size={16} color="inherit" />
              ) : (
                <PhiIcons.action.search size={18} aria-hidden />
              )
            }
          />
        </Stack>

        <Stack spacing={1}>
          <Typography variant="body2" sx={{ fontWeight: 500 }}>
            {isZh ? '主环境安装路径（可写）' : 'Primary Runtime Root (Writable)'}
          </Typography>
          <Stack
            direction={{ xs: 'column', sm: 'row' }}
            spacing={1}
            sx={{ alignItems: 'flex-start' }}
          >
            <TextField
              size="small"
              fullWidth
              value={runtimeRootDraft}
              onChange={(e) => setRuntimeRootDraft(e.target.value)}
              placeholder={config?.defaultRuntimeRoot ?? '~/.phi/runtime'}
              disabled={loading || saving}
              helperText={
                config
                  ? isZh
                    ? `当前生效：${config.runtimeRoot}（留空则使用默认路径 ${config.defaultRuntimeRoot}）`
                    : `Active: ${config.runtimeRoot} (leave blank for default ${config.defaultRuntimeRoot})`
                  : undefined
              }
            />
            <StorageIconAction
              label={isZh ? '选择目录' : 'Browse'}
              disabled={loading || saving}
              dataAction="browse-primary-root"
              onClick={() => void pickPrimaryRoot()}
              icon={<PhiIcons.entity.folder size={18} aria-hidden />}
            />
            {config?.configuredRuntimeRoot ? (
              <StorageIconAction
                label={isZh ? '恢复默认' : 'Reset'}
                disabled={loading || saving}
                dataAction="reset-primary-root"
                onClick={() => void resetRuntimeRoot()}
                icon={<PhiIcons.action.refresh size={18} aria-hidden />}
              />
            ) : null}
          </Stack>
        </Stack>

        <Stack spacing={1}>
          <Typography variant="body2" sx={{ fontWeight: 500 }}>
            {isZh ? '共享环境搜索目录（只读复用）' : 'Shared Read-Only Environment Roots'}
          </Typography>
          <AddSharedRootComposer
            isZh={isZh}
            disabled={loading || saving}
            onAddRoot={handleAddSharedRoot}
            onBrowseRoot={handleBrowseSharedRoot}
          />
          <SharedRootsList
            isZh={isZh}
            disabled={loading || saving}
            roots={sharedRootsDraft}
            summariesByPath={sharedRootSummariesByPath}
            onRemoveRoot={handleRemoveSharedRoot}
          />
        </Stack>

        {hasLocalReferenceApi() ? (
          <Stack spacing={1}>
            <Typography variant="body2" sx={{ fontWeight: 500 }}>
              {isZh ? '参考库路径（可写）' : 'Reference Library Path (Writable)'}
            </Typography>
            <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1}>
              <TextField
                size="small"
                fullWidth
                value={referenceRootDraft}
                onChange={(e) => setReferenceRootDraft(e.target.value)}
                placeholder={defaultReferenceRoot}
                disabled={loading || saving}
                helperText={
                  isZh
                    ? `本机跨项目复用参考基因组与索引的存储目录（默认 ${defaultReferenceRoot}）`
                    : `Local directory for reusing reference genomes and indexes across projects (default ${defaultReferenceRoot})`
                }
              />
              <StorageIconAction
                label={isZh ? '选择目录' : 'Browse'}
                disabled={loading || saving}
                dataAction="browse-reference-root"
                onClick={() => void pickReferenceRoot()}
                icon={<PhiIcons.entity.folder size={18} aria-hidden />}
              />
              {savedReferenceRoot && savedReferenceRoot !== defaultReferenceRoot ? (
                <StorageIconAction
                  label={isZh ? '恢复默认' : 'Reset'}
                  disabled={loading || saving}
                  dataAction="reset-reference-root"
                  onClick={() => void resetReferenceRoot()}
                  icon={<PhiIcons.action.refresh size={18} aria-hidden />}
                />
              ) : null}
            </Stack>
          </Stack>
        ) : null}

        <Stack direction="row" spacing={1} sx={{ justifyContent: 'flex-end' }}>
          <StorageIconAction
            label={isZh ? '保存路径配置' : 'Save Storage Settings'}
            color="primary"
            disabled={loading || saving || !dirty}
            dataAction="save-storage-settings"
            onClick={() => void save()}
            icon={
              saving ? (
                <CircularProgress size={16} color="inherit" />
              ) : (
                <PhiIcons.action.save size={18} aria-hidden />
              )
            }
          />
        </Stack>

        {probeResult ? <DetectedEnvironmentsSummary isZh={isZh} probeResult={probeResult} /> : null}
      </Stack>
    </Paper>
  )
})
