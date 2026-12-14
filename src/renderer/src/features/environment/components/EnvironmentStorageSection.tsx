import { useCallback, useEffect, useState } from 'react'
import Alert from '@mui/material/Alert'
import Box from '@mui/material/Box'
import Button from '@mui/material/Button'
import Chip from '@mui/material/Chip'
import CircularProgress from '@mui/material/CircularProgress'
import Paper from '@mui/material/Paper'
import Stack from '@mui/material/Stack'
import TextField from '@mui/material/TextField'
import Typography from '@mui/material/Typography'

import type {
  EnvironmentStorageConfig,
  EnvironmentStorageProbeResult
} from '../../../../../shared/environmentTypes'
import { errorMessage } from '../../../../../shared/errorCodes'
import { useUiLanguage } from '../../../lib/i18n'

export interface EnvironmentStorageSectionProps {
  onStorageChanged?: () => void
}

function hasStorageApi(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.api?.getEnvironmentStorageConfig === 'function' &&
    typeof window.api?.saveEnvironmentStorageConfig === 'function'
  )
}

export function EnvironmentStorageSection({
  onStorageChanged
}: EnvironmentStorageSectionProps): React.JSX.Element | null {
  const language = useUiLanguage()
  const isZh = language === 'zh-CN'

  const [config, setConfig] = useState<EnvironmentStorageConfig | null>(null)
  const [runtimeRootDraft, setRuntimeRootDraft] = useState('')
  const [sharedRootsDraft, setSharedRootsDraft] = useState<string[]>([])
  const [newSharedRoot, setNewSharedRoot] = useState('')
  const [probeResult, setProbeResult] = useState<EnvironmentStorageProbeResult | null>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [probing, setProbing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const loadConfig = useCallback(async () => {
    if (!hasStorageApi()) {
      setLoading(false)
      return
    }
    setLoading(true)
    setError(null)
    try {
      const loaded = await window.api.getEnvironmentStorageConfig()
      setConfig(loaded)
      setRuntimeRootDraft(loaded.configuredRuntimeRoot ?? '')
      setSharedRootsDraft(loaded.sharedEnvRoots)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadConfig()
  }, [loadConfig])

  if (!hasStorageApi()) return null

  const dirty =
    config !== null &&
    (runtimeRootDraft.trim() !== (config.configuredRuntimeRoot ?? '') ||
      JSON.stringify(sharedRootsDraft) !== JSON.stringify(config.sharedEnvRoots))

  async function pickPrimaryRoot(): Promise<void> {
    if (typeof window.api?.pickEnvironmentStorageDirectory !== 'function') return
    const selected = await window.api.pickEnvironmentStorageDirectory()
    if (selected) setRuntimeRootDraft(selected)
  }

  async function pickSharedRoot(): Promise<void> {
    if (typeof window.api?.pickEnvironmentStorageDirectory !== 'function') return
    const selected = await window.api.pickEnvironmentStorageDirectory()
    if (!selected) return
    setSharedRootsDraft((prev) => (prev.includes(selected) ? prev : [...prev, selected]))
  }

  function addTypedSharedRoot(): void {
    const trimmed = newSharedRoot.trim()
    if (!trimmed) return
    setSharedRootsDraft((prev) => (prev.includes(trimmed) ? prev : [...prev, trimmed]))
    setNewSharedRoot('')
  }

  function removeSharedRoot(target: string): void {
    setSharedRootsDraft((prev) => prev.filter((item) => item !== target))
  }

  async function save(): Promise<void> {
    setSaving(true)
    setError(null)
    setNotice(null)
    try {
      const saved = await window.api.saveEnvironmentStorageConfig({
        runtimeRoot: runtimeRootDraft.trim() ? runtimeRootDraft.trim() : null,
        sharedEnvRoots: sharedRootsDraft
      })
      setConfig(saved)
      setRuntimeRootDraft(saved.configuredRuntimeRoot ?? '')
      setSharedRootsDraft(saved.sharedEnvRoots)
      setNotice(
        isZh
          ? '环境存储路径已保存并生效，后续构建将优先复用共享目录中的已有环境。'
          : 'Environment storage paths saved. Future runs will reuse matching shared environments first.'
      )
      onStorageChanged?.()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  async function resetRuntimeRoot(): Promise<void> {
    setRuntimeRootDraft('')
    setSaving(true)
    setError(null)
    setNotice(null)
    try {
      const saved = await window.api.saveEnvironmentStorageConfig({
        runtimeRoot: null,
        sharedEnvRoots: sharedRootsDraft
      })
      setConfig(saved)
      setRuntimeRootDraft('')
      setNotice(isZh ? '已恢复为默认环境安装路径。' : 'Restored default environment runtime root.')
      onStorageChanged?.()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  async function probeStorage(): Promise<void> {
    if (typeof window.api?.probeEnvironmentStorage !== 'function') return
    setProbing(true)
    setError(null)
    try {
      const result = await window.api.probeEnvironmentStorage()
      setProbeResult(result)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setProbing(false)
    }
  }

  return (
    <Paper variant="outlined" sx={{ p: 2, borderRadius: 2 }}>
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
          <Button
            size="small"
            variant="outlined"
            disabled={probing || loading}
            onClick={() => void probeStorage()}
            startIcon={probing ? <CircularProgress size={14} color="inherit" /> : undefined}
          >
            {isZh ? '探测已有环境' : 'Detect Existing Envs'}
          </Button>
        </Stack>

        {error ? (
          <Alert severity="error" variant="outlined" onClose={() => setError(null)}>
            {error}
          </Alert>
        ) : null}
        {notice ? (
          <Alert severity="success" variant="outlined" onClose={() => setNotice(null)}>
            {notice}
          </Alert>
        ) : null}

        <Stack spacing={1}>
          <Typography variant="body2" sx={{ fontWeight: 500 }}>
            {isZh ? '主环境安装路径（可写）' : 'Primary Runtime Root (Writable)'}
          </Typography>
          <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1}>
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
            <Button
              size="small"
              variant="outlined"
              disabled={loading || saving}
              onClick={() => void pickPrimaryRoot()}
              sx={{ height: 40, flexShrink: 0 }}
            >
              {isZh ? '选择目录' : 'Browse'}
            </Button>
            {config?.configuredRuntimeRoot ? (
              <Button
                size="small"
                variant="text"
                disabled={loading || saving}
                onClick={() => void resetRuntimeRoot()}
                sx={{ height: 40, flexShrink: 0 }}
              >
                {isZh ? '恢复默认' : 'Reset'}
              </Button>
            ) : null}
          </Stack>
        </Stack>

        <Stack spacing={1}>
          <Typography variant="body2" sx={{ fontWeight: 500 }}>
            {isZh ? '共享环境搜索目录（只读复用）' : 'Shared Read-Only Environment Roots'}
          </Typography>
          <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1}>
            <TextField
              size="small"
              fullWidth
              value={newSharedRoot}
              onChange={(e) => setNewSharedRoot(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  addTypedSharedRoot()
                }
              }}
              placeholder={isZh ? '/shared/phi-runtime 或课题组共享环境目录' : '/shared/phi-runtime'}
              disabled={loading || saving}
            />
            <Button
              size="small"
              variant="outlined"
              disabled={loading || saving || !newSharedRoot.trim()}
              onClick={addTypedSharedRoot}
              sx={{ height: 40, flexShrink: 0 }}
            >
              {isZh ? '添加路径' : 'Add'}
            </Button>
            <Button
              size="small"
              variant="outlined"
              disabled={loading || saving}
              onClick={() => void pickSharedRoot()}
              sx={{ height: 40, flexShrink: 0 }}
            >
              {isZh ? '选择目录' : 'Browse'}
            </Button>
          </Stack>

          {sharedRootsDraft.length > 0 ? (
            <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: 'wrap', pt: 0.5 }}>
              {sharedRootsDraft.map((root) => {
                const summary = config?.sharedRootSummaries?.find((s) => s.path === root)
                const suffix = summary
                  ? summary.exists && summary.readable
                    ? isZh
                      ? `（${summary.phiEnvCount} 个可复用）`
                      : ` (${summary.phiEnvCount} reusable)`
                    : isZh
                      ? '（不可读/不存在）'
                      : ' (unreadable)'
                  : ''
                return (
                  <Chip
                    key={root}
                    size="small"
                    variant="outlined"
                    label={`${root}${suffix}`}
                    onDelete={() => removeSharedRoot(root)}
                  />
                )
              })}
            </Stack>
          ) : (
            <Typography variant="caption" color="text.secondary">
              {isZh
                ? '暂未配置共享环境目录。配置后，Phi 在构建前会自动检查并复用其中的同指纹环境。'
                : 'No shared environment roots configured yet.'}
            </Typography>
          )}
        </Stack>

        <Stack direction="row" spacing={1} sx={{ justifyContent: 'flex-end' }}>
          <Button
            size="small"
            variant="contained"
            disabled={loading || saving || !dirty}
            onClick={() => void save()}
            startIcon={saving ? <CircularProgress size={14} color="inherit" /> : undefined}
          >
            {isZh ? '保存路径配置' : 'Save Storage Settings'}
          </Button>
        </Stack>

        {probeResult ? (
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
                {isZh ? '未在常见 Conda/Mamba/共享路径下发现额外环境。' : 'No external environments found.'}
              </Typography>
            )}
          </Box>
        ) : null}
      </Stack>
    </Paper>
  )
}
