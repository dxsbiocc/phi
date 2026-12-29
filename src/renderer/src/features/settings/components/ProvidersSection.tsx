import { useEffect, useMemo, useRef, useState } from 'react'
import { Box, Button, IconButton, Paper, Stack, Tooltip, Typography } from '@mui/material'
import { GoPlus, GoSync } from 'react-icons/go'
import type { SavedCustomProviderConfig } from '../../../../../shared/customProviderTypes'
import { formatUserFacingError } from '../../../lib/userFacingError'
import type { ProviderAuthStatus } from '../../../types'
import { PhiIcons } from '../../../icons'
import { showAppSnackbar } from '../../../lib/appSnackbar'
import { useUiLanguage } from '../../../lib/i18n'
import { settingsUi } from '../lib/settingsUi'
import { providerManagementUi as copy } from '../lib/providerManagementUi'
import { useModelAvailability } from '../hooks/useModelAvailability'
import { ProviderCard } from './ProviderCard'

export function ProvidersToolbar({
  loading = false,
  onRefresh,
  onOpenAddProvider
}: {
  loading?: boolean
  onRefresh: () => void
  onOpenAddProvider: () => void
}): React.JSX.Element {
  useUiLanguage()
  const refreshLabel = loading ? copy.loading : settingsUi.refreshStatus
  return (
    <Box
      sx={{
        display: 'flex',
        justifyContent: 'space-between',
        alignItems: 'center',
        flexWrap: 'wrap',
        gap: 1
      }}
    >
      <Typography variant="h5">{settingsUi.providers}</Typography>
      <Stack direction="row" spacing={1}>
        <Tooltip title={refreshLabel}>
          <span style={{ display: 'inline-flex' }}>
            <IconButton
              aria-label={refreshLabel}
              aria-busy={loading}
              disabled={loading}
              data-phi-providers-refresh-button="true"
              data-phi-providers-refresh-spinning={loading ? 'true' : 'false'}
              onClick={onRefresh}
              sx={{
                width: 40,
                height: 40,
                color: loading ? 'primary.main' : 'text.secondary',
                '&.Mui-disabled': {
                  color: 'primary.main',
                  opacity: 0.88
                },
                '@keyframes phi-providers-refresh-spin': {
                  from: { transform: 'rotate(0deg)' },
                  to: { transform: 'rotate(360deg)' }
                },
                '& svg': {
                  animation: loading ? 'phi-providers-refresh-spin 0.9s linear infinite' : 'none'
                }
              }}
            >
              <GoSync size={19} />
            </IconButton>
          </span>
        </Tooltip>
        <Tooltip title={settingsUi.addProvider}>
          <IconButton
            aria-label={settingsUi.addProvider}
            color="primary"
            onClick={onOpenAddProvider}
            sx={{ width: 40, height: 40 }}
          >
            <GoPlus size={28} />
          </IconButton>
        </Tooltip>
      </Stack>
    </Box>
  )
}

interface ProvidersSectionProps {
  providers: ProviderAuthStatus[]
  onRefresh: () => Promise<void>
  onOpenAddProvider: () => void
  onReloginProvider?: (providerId: string) => void
  onEditCustomProvider?: (config: SavedCustomProviderConfig) => void
  onLogout: (providerId: string) => void
}

function EmptyProvidersCard({
  onOpenAddProvider
}: {
  onOpenAddProvider: () => void
}): React.JSX.Element {
  const AddIcon = PhiIcons.action.add
  return (
    <Paper variant="outlined" sx={{ p: 3, borderRadius: 1.5 }}>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
        {settingsUi.noProvidersConfigured}
      </Typography>
      <Button
        variant="contained"
        onClick={onOpenAddProvider}
        startIcon={<AddIcon />}
        sx={{ minHeight: 44 }}
      >
        {settingsUi.addAProvider}
      </Button>
    </Paper>
  )
}

export function ProvidersSection({
  providers,
  onRefresh,
  onOpenAddProvider,
  onReloginProvider,
  onEditCustomProvider,
  onLogout
}: ProvidersSectionProps): React.JSX.Element {
  useUiLanguage()
  const providersKey = useMemo(
    () =>
      providers
        .map(
          (p) =>
            `${p.providerId}:${p.configured ? 1 : 0}:${p.source ?? ''}:${p.hasApiKey ? 1 : 0}:${p.hasOAuth ? 1 : 0}:${p.hasConfigError ? 1 : 0}:${p.authError ?? ''}:${p.customConfig?.baseUrl ?? ''}:${p.customConfig?.models?.length ?? 0}`
        )
        .join('|'),
    [providers]
  )
  const { state, controller } = useModelAvailability(providersKey)
  const [refreshing, setRefreshing] = useState(false)
  const refreshRevision = useRef(0)
  useEffect(
    () => () => {
      refreshRevision.current += 1
    },
    []
  )
  const configured = providers.filter(
    (provider) => provider.configured || Boolean(provider.authError)
  )
  const isLoading = refreshing || state.loading
  async function refresh(): Promise<void> {
    const revision = ++refreshRevision.current
    setRefreshing(true)
    try {
      await onRefresh()
      await controller.refresh()
    } catch (cause) {
      if (refreshRevision.current === revision) {
        showAppSnackbar(
          `${copy.authFailed}: ${formatUserFacingError(cause, undefined, { domain: 'provider' })}`,
          'error'
        )
      }
    } finally {
      if (refreshRevision.current === revision) setRefreshing(false)
    }
  }
  return (
    <Stack spacing={1.5} sx={{ minWidth: 0, width: '100%' }}>
      <ProvidersToolbar
        loading={isLoading}
        onRefresh={() => void refresh()}
        onOpenAddProvider={onOpenAddProvider}
      />
      {!configured.length ? (
        <EmptyProvidersCard onOpenAddProvider={onOpenAddProvider} />
      ) : (
        configured.map((provider) => (
          <ProviderCard
            key={provider.providerId}
            provider={provider}
            state={state}
            onEditCustomProvider={onEditCustomProvider}
            onReloginProvider={onReloginProvider}
            onLogout={onLogout}
            onChange={(change) => void controller.change(change)}
          />
        ))
      )}
    </Stack>
  )
}
