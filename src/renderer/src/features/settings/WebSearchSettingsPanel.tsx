import { settingsUi } from './lib/settingsUi'
import { showAppSnackbar, useAppSnackbarMessage } from '../../lib/appSnackbar'
import { useUiLanguage } from '../../lib/i18n'
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Box,
  Button,
  Chip,
  CircularProgress,
  IconButton,
  Stack,
  Tooltip,
  Typography
} from '@mui/material'
import { GoPlus, GoSync } from 'react-icons/go'
import type {
  SearxngEngineOption,
  WebSearchKeyStatus,
  WebSearchSettings,
  WebSearchSettingsPatch
} from '../../../../shared/webSearchSettingsTypes'
import { formatUserFacingError } from '../../lib/userFacingError'
import { LabeledIconButton } from '../../components/LabeledIconButton'
import { PhiIcons } from '../../icons'
import { SearxngEnginePicker } from './components/SearxngEnginePicker'
import { SearxngInstanceDialog } from './components/SearxngInstanceDialog'
import { SearchProviderList } from './components/SearchProviderList'

const SearxngSectionHeader = memo(function SearxngSectionHeader({
  searxngEndpoint,
  instanceReachable,
  searxngEnabled,
  hasCustomEngines,
  saving,
  onEnableSearxng,
  onResetEngines,
  onOpenInstanceDialog
}: {
  searxngEndpoint: string
  instanceReachable: boolean | null
  searxngEnabled: boolean
  hasCustomEngines: boolean
  saving: boolean
  onEnableSearxng: () => void
  onResetEngines: () => void
  onOpenInstanceDialog: () => void
}): React.JSX.Element {
  return (
    <Stack direction="row" sx={{ alignItems: 'center', justifyContent: 'space-between', gap: 1 }}>
      <Stack direction="row" spacing={1.5} sx={{ alignItems: 'center', minWidth: 0 }}>
        <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
          SearXNG
        </Typography>
        <Chip
          size="small"
          label={
            !searxngEndpoint
              ? settingsUi.notConfigured
              : instanceReachable === null
                ? settingsUi.checking
                : instanceReachable
                  ? settingsUi.connected
                  : settingsUi.connectionFailed
          }
          color={
            searxngEndpoint && instanceReachable
              ? 'success'
              : searxngEndpoint && instanceReachable === false
                ? 'warning'
                : 'default'
          }
        />
        {!searxngEnabled && (
          <Button size="small" onClick={onEnableSearxng}>
            {settingsUi.enableSource}
          </Button>
        )}
      </Stack>
      <Stack direction="row" spacing={1}>
        {hasCustomEngines && (
          <Button size="small" disabled={saving} onClick={onResetEngines}>
            {settingsUi.useDefault}
          </Button>
        )}
        <Tooltip title={searxngEndpoint ? settingsUi.editInstance : settingsUi.addInstance}>
          <span>
            <Button
              size="small"
              variant="contained"
              startIcon={searxngEndpoint ? undefined : <GoPlus size={16} />}
              disabled={saving}
              onClick={onOpenInstanceDialog}
            >
              {searxngEndpoint ? settingsUi.edit : settingsUi.add}
            </Button>
          </span>
        </Tooltip>
      </Stack>
    </Stack>
  )
})

export const WebSearchSettingsEditor = memo(function WebSearchSettingsEditor({
  settings,
  onSave,
  onDirty,
  onRefresh,
  searxngCatalog,
  onSetApiKey,
  onClearApiKey,
  onOpenProviderSettings
}: {
  settings: WebSearchSettings
  onSave: (patch: WebSearchSettingsPatch) => Promise<void>
  onDirty?: () => void
  onRefresh?: () => void
  searxngCatalog?: SearxngEngineOption[]
  onSetApiKey?: (id: string, key: string) => Promise<WebSearchKeyStatus>
  onClearApiKey?: (id: string) => Promise<WebSearchKeyStatus>
  onOpenProviderSettings?: () => void
}): React.JSX.Element {
  useUiLanguage()
  const [enabledIds, setEnabledIds] = useState(settings.orderedEnabledIds)
  const [engines, setEngines] = useState(settings.searxngEngines)
  const [instanceReachable, setInstanceReachable] = useState<boolean | null>(() =>
    searxngCatalog ? true : null
  )
  const [instanceDialogOpen, setInstanceDialogOpen] = useState(false)
  const [saving, setSaving] = useState(false)

  const defaultIds = useMemo(
    () => settings.providers.map((provider) => provider.id),
    [settings.providers]
  )
  const enabledKey = useMemo(() => enabledIds.join('\0'), [enabledIds])
  const defaultKey = useMemo(() => defaultIds.join('\0'), [defaultIds])
  const savedEnabledKey = useMemo(
    () => settings.orderedEnabledIds.join('\0'),
    [settings.orderedEnabledIds]
  )
  const hasChanges = enabledKey !== savedEnabledKey || engines !== settings.searxngEngines

  const toggleProvider = useCallback(
    (id: string): void => {
      onDirty?.()
      setEnabledIds((current) =>
        current.includes(id) ? current.filter((item) => item !== id) : [...current, id]
      )
    },
    [onDirty]
  )

  const moveProvider = useCallback(
    (id: string, direction: -1 | 1): void => {
      onDirty?.()
      setEnabledIds((current) => {
        const index = current.indexOf(id)
        const nextIndex = index + direction
        if (index < 0 || nextIndex < 0 || nextIndex >= current.length) return current
        const next = [...current]
        const selected = next[index]!
        next[index] = next[nextIndex]!
        next[nextIndex] = selected
        return next
      })
    },
    [onDirty]
  )

  const prioritizeProvider = useCallback(
    (id: string): void => {
      onDirty?.()
      setEnabledIds((current) => [id, ...current.filter((item) => item !== id)])
    },
    [onDirty]
  )

  const handleEnableSearxng = useCallback(() => {
    toggleProvider('searxng')
  }, [toggleProvider])

  const handleEnginesChange = useCallback(
    (value: string) => {
      onDirty?.()
      setEngines(value)
    },
    [onDirty]
  )

  const handleResetEngines = useCallback(() => {
    onDirty?.()
    setEngines('')
  }, [onDirty])

  const handleOpenInstanceDialog = useCallback(() => {
    setInstanceDialogOpen(true)
  }, [])

  const handleCloseInstanceDialog = useCallback(() => {
    setInstanceDialogOpen(false)
  }, [])

  const save = async (): Promise<void> => {
    setSaving(true)
    try {
      await onSave({
        orderedEnabledIds: enabledIds,
        searxngEndpoint: settings.searxngEndpoint,
        searxngEngines: engines
      })
    } catch (cause) {
      showAppSnackbar(formatUserFacingError(cause), 'error')
    } finally {
      setSaving(false)
    }
  }

  const saveInstance = useCallback(
    async (nextEndpoint: string): Promise<void> => {
      setSaving(true)
      try {
        await onSave({
          orderedEnabledIds: enabledIds,
          searxngEndpoint: nextEndpoint,
          searxngEngines: nextEndpoint ? engines : ''
        })
        setInstanceDialogOpen(false)
      } finally {
        setSaving(false)
      }
    },
    [enabledIds, engines, onSave]
  )

  return (
    <Stack spacing={4}>
      <Stack direction="row" sx={{ alignItems: 'center', justifyContent: 'space-between', gap: 1 }}>
        <Typography variant="h6">{settingsUi.webSearch}</Typography>
        <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
          {onRefresh && (
            <IconButton
              aria-label={settingsUi.refreshWebSearchSettings}
              size="small"
              onClick={onRefresh}
            >
              <GoSync size={17} />
            </IconButton>
          )}
          <Button
            size="small"
            disabled={saving || enabledKey === defaultKey}
            onClick={() => {
              onDirty?.()
              setEnabledIds(defaultIds)
            }}
          >
            {settingsUi.resetProviders}
          </Button>
          <Button
            variant="contained"
            size="small"
            disabled={saving || !hasChanges}
            onClick={() => void save()}
          >
            {saving ? settingsUi.saving : settingsUi.save}
          </Button>
        </Stack>
      </Stack>

      <Stack spacing={2.5}>
        <SearxngSectionHeader
          searxngEndpoint={settings.searxngEndpoint}
          instanceReachable={instanceReachable}
          searxngEnabled={enabledIds.includes('searxng')}
          hasCustomEngines={Boolean(engines)}
          saving={saving}
          onEnableSearxng={handleEnableSearxng}
          onResetEngines={handleResetEngines}
          onOpenInstanceDialog={handleOpenInstanceDialog}
        />
        <SearxngEnginePicker
          endpoint={settings.searxngEndpoint}
          engines={engines}
          onChange={handleEnginesChange}
          disabled={saving}
          catalog={searxngCatalog}
          onConnectionChange={setInstanceReachable}
        />
      </Stack>

      <Box>
        <Stack direction="row" spacing={1.5} sx={{ alignItems: 'center', mb: 2.5 }}>
          <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
            {settingsUi.searchProviders}
          </Typography>
          <Chip
            size="small"
            label={settingsUi.valueValueEnabled(enabledIds.length, settings.providers.length)}
          />
        </Stack>
        <SearchProviderList
          providers={settings.providers}
          enabledIds={enabledIds}
          disabled={saving}
          onToggle={toggleProvider}
          onMove={moveProvider}
          onPrioritize={prioritizeProvider}
          onSetApiKey={onSetApiKey}
          onClearApiKey={onClearApiKey}
          onOpenProviderSettings={onOpenProviderSettings}
        />
      </Box>

      {instanceDialogOpen && (
        <SearxngInstanceDialog
          initialEndpoint={settings.searxngEndpoint}
          onClose={handleCloseInstanceDialog}
          onSave={saveInstance}
        />
      )}
    </Stack>
  )
})

const NOOP_DIRTY = (): void => undefined

export const WebSearchSettingsPanel = memo(function WebSearchSettingsPanel({
  onOpenProviderSettings
}: {
  onOpenProviderSettings?: () => void
}): React.JSX.Element {
  useUiLanguage()
  const [settings, setSettings] = useState<WebSearchSettings | null>(null)
  const [revision, setRevision] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const hasLoadedSettingsRef = useRef(false)

  const load = useCallback(async (): Promise<void> => {
    setLoading(true)
    setError(null)
    try {
      const loaded = await window.api.getWebSearchSettings()
      hasLoadedSettingsRef.current = true
      setSettings(loaded)
      setRevision((current) => current + 1)
    } catch (cause) {
      const message = formatUserFacingError(cause)
      setError(message)
      if (hasLoadedSettingsRef.current) {
        showAppSnackbar(`${settingsUi.refreshFailed}${message}`, 'error')
      }
    } finally {
      setLoading(false)
    }
  }, [])

  const handleRefresh = useCallback(() => {
    void load()
  }, [load])

  useEffect(() => {
    let active = true
    void window.api
      .getWebSearchSettings()
      .then((result) => {
        if (active) {
          hasLoadedSettingsRef.current = true
          setSettings(result)
        }
      })
      .catch((cause: unknown) => {
        if (active) setError(formatUserFacingError(cause))
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [])

  const save = useCallback(async (patch: WebSearchSettingsPatch): Promise<void> => {
    const next = await window.api.updateWebSearchSettings(patch)
    hasLoadedSettingsRef.current = true
    setSettings(next)
    setRevision((current) => current + 1)
    showAppSnackbar(settingsUi.searchSettingsSavedTheyWillApplyToFuture, 'success')
  }, [])

  useAppSnackbarMessage(!loading && !settings ? error : null, 'error')

  if (loading) {
    return (
      <Stack spacing={1} sx={{ py: 2 }}>
        <Typography variant="h6">{settingsUi.webSearch}</Typography>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          <CircularProgress size={18} />
          <Typography variant="body2" color="text.secondary">
            {settingsUi.loadingSettings}
          </Typography>
        </Box>
      </Stack>
    )
  }

  if (!settings) {
    return (
      <Stack direction="row" spacing={1} sx={{ alignItems: 'center', py: 2 }}>
        <Typography variant="body2" color="text.secondary">
          {settingsUi.unableToLoadWebSearchSettings}
        </Typography>
        <LabeledIconButton label={settingsUi.retry} size="small" onClick={handleRefresh}>
          <PhiIcons.action.refresh size={16} aria-hidden />
        </LabeledIconButton>
      </Stack>
    )
  }

  return (
    <Stack spacing={1.5}>
      <WebSearchSettingsEditor
        key={revision}
        settings={settings}
        onSave={save}
        onDirty={NOOP_DIRTY}
        onRefresh={handleRefresh}
        onSetApiKey={window.api.setWebSearchApiKey}
        onClearApiKey={window.api.clearWebSearchApiKey}
        onOpenProviderSettings={onOpenProviderSettings}
      />
    </Stack>
  )
})
