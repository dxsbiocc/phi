import { useEffect, useState } from 'react'
import Box from '@mui/material/Box'
import Button from '@mui/material/Button'
import MenuItem from '@mui/material/MenuItem'
import Stack from '@mui/material/Stack'
import TextField from '@mui/material/TextField'
import Typography from '@mui/material/Typography'

import { formatUserFacingError } from '../../../lib/userFacingError'
import {
  CONDA_MIRROR_PRESETS,
  DOCKER_REGISTRY_MIRROR_PRESETS,
  QUAY_REGISTRY_MIRROR_PRESETS,
  normalizeCondaMirrorBaseUrl,
  normalizeRegistryMirrorHost,
  type WrapperMirrorPreset,
  type WrapperMirrorSettings
} from '../../../../../shared/wrapperMirrorTypes'
import type { SnackbarSeverity } from '../../../components/AppSnackbarCard'
import { defineCopy, useUiLanguage } from '../../../lib/i18n'

const CUSTOM_MODE = '__custom__'
const OFFICIAL_MODE = ''

const mirrorCopy = defineCopy(
  {
    sectionTitle: 'Container & Conda mirrors (optional)',
    sectionDescription:
      'Global defaults for local and remote Wrapper runs and managed Conda environments. Leave as official unless the host has slow or blocked registry access. Remote servers can override these per connection.',
    dockerHubLabel: 'Docker Hub mirror',
    quayLabel: 'Quay.io mirror',
    condaLabel: 'Conda channel mirror (conda-forge / bioconda)',
    officialDefault: 'Official source (default)',
    customOption: 'Custom…',
    customRegistryPlaceholder: 'e.g. docker.m.daocloud.io or mirror.internal:5000',
    customQuayPlaceholder: 'e.g. quay.m.daocloud.io',
    customCondaPlaceholder: 'e.g. https://mirrors.tuna.tsinghua.edu.cn/anaconda/cloud',
    save: 'Save mirrors',
    saving: 'Saving…',
    saved: 'Mirror settings saved',
    invalidRegistry: 'Enter a valid registry hostname (e.g. docker.m.daocloud.io)',
    invalidCondaUrl: 'Enter a valid http(s):// mirror base URL without credentials'
  },
  {
    sectionTitle: '容器与 Conda 镜像源（可选）',
    sectionDescription:
      '作为本地与远程 Wrapper 运行及托管 Conda 环境的全局默认源；留空即使用官方源。可在各远程服务器配置中单独覆盖或指定直连。',
    dockerHubLabel: 'Docker Hub 镜像源',
    quayLabel: 'Quay.io 镜像源',
    condaLabel: 'Conda 频道镜像（conda-forge / bioconda）',
    officialDefault: '官方源（默认）',
    customOption: '自定义…',
    customRegistryPlaceholder: '例如 docker.m.daocloud.io 或 mirror.internal:5000',
    customQuayPlaceholder: '例如 quay.m.daocloud.io',
    customCondaPlaceholder: '例如 https://mirrors.tuna.tsinghua.edu.cn/anaconda/cloud',
    save: '保存镜像源',
    saving: '保存中…',
    saved: '镜像源设置已保存',
    invalidRegistry: '请输入有效的镜像源域名（例如 docker.m.daocloud.io）',
    invalidCondaUrl: '请输入有效的 http(s):// Conda 镜像根地址（不含凭据）'
  }
)

function selectValueFor(value: string, presets: readonly WrapperMirrorPreset[]): string {
  const trimmed = value.trim()
  if (!trimmed) return OFFICIAL_MODE
  if (presets.some((preset) => preset.value === trimmed)) return trimmed
  return CUSTOM_MODE
}

function MirrorSelectField({
  label,
  value,
  presets,
  customPlaceholder,
  error,
  onChange
}: {
  label: string
  value: string
  presets: readonly WrapperMirrorPreset[]
  customPlaceholder: string
  error: string | null
  onChange: (nextValue: string) => void
}): React.JSX.Element {
  const selected = selectValueFor(value, presets)
  const [customForValue, setCustomForValue] = useState<string | null>(null)
  const isCustom = selected === CUSTOM_MODE || customForValue === value

  return (
    <Stack spacing={1}>
      <TextField
        select
        size="small"
        fullWidth
        label={label}
        value={isCustom ? CUSTOM_MODE : selected}
        onChange={(event) => {
          const next = event.target.value
          if (next === CUSTOM_MODE) {
            setCustomForValue(value)
            return
          }
          setCustomForValue(null)
          onChange(next)
        }}
      >
        <MenuItem value={OFFICIAL_MODE}>{mirrorCopy.officialDefault}</MenuItem>
        {presets.map((preset) => (
          <MenuItem key={preset.value} value={preset.value}>
            {preset.label}
          </MenuItem>
        ))}
        <MenuItem value={CUSTOM_MODE}>{mirrorCopy.customOption}</MenuItem>
      </TextField>
      {isCustom && (
        <TextField
          size="small"
          fullWidth
          value={value}
          onChange={(event) => onChange(event.target.value)}
          placeholder={customPlaceholder}
          error={Boolean(error)}
          helperText={error ?? undefined}
          sx={{ '& input': { fontFamily: 'var(--font-mono)', fontSize: '0.8rem' } }}
        />
      )}
    </Stack>
  )
}

export function WrapperMirrorSettingsSection({
  onNotify
}: {
  onNotify?: (severity: SnackbarSeverity, message: string) => void
}): React.JSX.Element {
  useUiLanguage()
  const [loaded, setLoaded] = useState(
    () => typeof window === 'undefined' || typeof window.api?.getAppSettings !== 'function'
  )
  const [saving, setSaving] = useState(false)
  const [initial, setInitial] = useState<WrapperMirrorSettings>({})
  const [dockerRegistry, setDockerRegistry] = useState('')
  const [quayRegistry, setQuayRegistry] = useState('')
  const [condaMirrorBaseUrl, setCondaMirrorBaseUrl] = useState('')

  useEffect(() => {
    let active = true
    const api = typeof window !== 'undefined' ? window.api : undefined
    if (typeof api?.getAppSettings !== 'function') return
    void api
      .getAppSettings()
      .then((settings) => {
        if (!active) return
        const mirrors = settings?.wrapperMirrors ?? {}
        setInitial(mirrors)
        setDockerRegistry(mirrors.dockerRegistry ?? '')
        setQuayRegistry(mirrors.quayRegistry ?? '')
        setCondaMirrorBaseUrl(mirrors.condaMirrorBaseUrl ?? '')
        setLoaded(true)
      })
      .catch(() => {
        if (active) setLoaded(true)
      })
    return () => {
      active = false
    }
  }, [])

  const dockerNorm = normalizeRegistryMirrorHost(dockerRegistry, { allowDirect: false })
  const quayNorm = normalizeRegistryMirrorHost(quayRegistry, { allowDirect: false })
  const condaNorm = normalizeCondaMirrorBaseUrl(condaMirrorBaseUrl, { allowDirect: false })

  const dockerError = dockerNorm === null ? mirrorCopy.invalidRegistry : null
  const quayError = quayNorm === null ? mirrorCopy.invalidRegistry : null
  const condaError = condaNorm === null ? mirrorCopy.invalidCondaUrl : null
  const hasError = Boolean(dockerError || quayError || condaError)

  const dirty =
    (dockerNorm ?? '') !== (initial.dockerRegistry ?? '') ||
    (quayNorm ?? '') !== (initial.quayRegistry ?? '') ||
    (condaNorm ?? '') !== (initial.condaMirrorBaseUrl ?? '')

  const handleSave = async (): Promise<void> => {
    if (hasError || saving) return
    const nextMirrors: WrapperMirrorSettings = {
      ...(dockerNorm ? { dockerRegistry: dockerNorm } : {}),
      ...(quayNorm ? { quayRegistry: quayNorm } : {}),
      ...(condaNorm ? { condaMirrorBaseUrl: condaNorm } : {})
    }
    const api = typeof window !== 'undefined' ? window.api : undefined
    if (typeof api?.updateAppSettings !== 'function') return
    setSaving(true)
    try {
      const updated = await api.updateAppSettings({ wrapperMirrors: nextMirrors })
      const saved = updated.wrapperMirrors ?? {}
      setInitial(saved)
      setDockerRegistry(saved.dockerRegistry ?? '')
      setQuayRegistry(saved.quayRegistry ?? '')
      setCondaMirrorBaseUrl(saved.condaMirrorBaseUrl ?? '')
      onNotify?.('success', mirrorCopy.saved)
    } catch (error) {
      onNotify?.('error', formatUserFacingError(error))
    } finally {
      setSaving(false)
    }
  }

  if (!loaded) return <></>

  return (
    <Box
      sx={(theme) => ({
        p: 2,
        borderRadius: 1.5,
        border: '1px solid',
        borderColor: `var(--phi-workspace-border-color, ${theme.palette.divider})`,
        bgcolor: 'transparent'
      })}
    >
      <Stack spacing={1.75}>
        <Box>
          <Typography variant="subtitle2">{mirrorCopy.sectionTitle}</Typography>
          <Typography variant="caption" color="text.secondary">
            {mirrorCopy.sectionDescription}
          </Typography>
        </Box>
        <MirrorSelectField
          label={mirrorCopy.dockerHubLabel}
          value={dockerRegistry}
          presets={DOCKER_REGISTRY_MIRROR_PRESETS}
          customPlaceholder={mirrorCopy.customRegistryPlaceholder}
          error={dockerError}
          onChange={setDockerRegistry}
        />
        <MirrorSelectField
          label={mirrorCopy.quayLabel}
          value={quayRegistry}
          presets={QUAY_REGISTRY_MIRROR_PRESETS}
          customPlaceholder={mirrorCopy.customQuayPlaceholder}
          error={quayError}
          onChange={setQuayRegistry}
        />
        <MirrorSelectField
          label={mirrorCopy.condaLabel}
          value={condaMirrorBaseUrl}
          presets={CONDA_MIRROR_PRESETS}
          customPlaceholder={mirrorCopy.customCondaPlaceholder}
          error={condaError}
          onChange={setCondaMirrorBaseUrl}
        />
        <Box sx={{ display: 'flex', justifyContent: 'flex-end' }}>
          <Button
            size="small"
            variant="contained"
            disabled={!dirty || hasError || saving}
            onClick={() => void handleSave()}
          >
            {saving ? mirrorCopy.saving : mirrorCopy.save}
          </Button>
        </Box>
      </Stack>
    </Box>
  )
}
