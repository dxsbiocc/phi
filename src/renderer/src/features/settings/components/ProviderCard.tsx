import { useState } from 'react'
import {
  Box,
  Button,
  Chip,
  Collapse,
  IconButton,
  Paper,
  Stack,
  Switch,
  Tooltip,
  Typography
} from '@mui/material'
import { GoChevronDown, GoChevronUp } from 'react-icons/go'
import {
  defaultLocalProviderConfig,
  type SavedCustomProviderConfig
} from '../../../../../shared/customProviderTypes'
import type { ModelAvailabilityChange } from '../../../../../shared/modelAvailabilityTypes'
import type { ProviderAuthStatus } from '../../../types'
import { ProviderModelIcon } from '../../../components/chat/ProviderModelIcon'
import { PhiIcons } from '../../../icons'
import { useUiLanguage } from '../../../lib/i18n'
import { settingsUi } from '../lib/settingsUi'
import { providerManagementUi as copy } from '../lib/providerManagementUi'
import { availabilityTarget, type AvailabilityState } from '../lib/modelAvailabilityController'
import { formatProviderUsage } from '../lib/providerUsageFormat'
import { ProviderModelList } from './ProviderModelList'

const providerCardHoverActionsSx = {
  alignItems: 'center',
  opacity: 0,
  pointerEvents: 'none',
  transition: (theme: {
    transitions: {
      create: (prop: string, options: { duration: number }) => string
      duration: { shortest: number }
    }
  }) =>
    theme.transitions.create('opacity', {
      duration: theme.transitions.duration.shortest
    }),
  '@media (hover: none)': {
    opacity: 1,
    pointerEvents: 'auto'
  }
} as const

function ProviderActionButtons({
  provider,
  state,
  enabled,
  target,
  customConfig,
  onEditCustomProvider,
  onLogout,
  onChange
}: {
  provider: ProviderAuthStatus
  state: AvailabilityState
  enabled: boolean
  target: string
  customConfig: SavedCustomProviderConfig | undefined
  onEditCustomProvider?: (config: SavedCustomProviderConfig) => void
  onLogout: (providerId: string) => void
  onChange: (change: ModelAvailabilityChange) => void
}): React.JSX.Element {
  const LogoutIcon = PhiIcons.action.logout
  const DeleteIcon = PhiIcons.action.delete
  const EditIcon = PhiIcons.action.edit
  const removeLabel = customConfig ? settingsUi.removeProvider : settingsUi.logOut
  return (
    <Stack
      direction="row"
      spacing={0.5}
      sx={{
        alignItems: 'center',
        justifyContent: { xs: 'flex-end', sm: 'flex-start' },
        flexShrink: 0
      }}
    >
      <Stack
        direction="row"
        spacing={0.5}
        data-phi-provider-card-actions="true"
        sx={providerCardHoverActionsSx}
      >
        {customConfig && onEditCustomProvider ? (
          <Tooltip title={settingsUi.editProvider}>
            <IconButton
              size="small"
              aria-label={settingsUi.editProvider}
              onClick={() => onEditCustomProvider(customConfig)}
              sx={{ width: 34, height: 34 }}
            >
              <EditIcon size={16} aria-hidden />
            </IconButton>
          </Tooltip>
        ) : null}
        <Tooltip title={removeLabel}>
          <IconButton
            size="small"
            color="error"
            aria-label={removeLabel}
            onClick={() => onLogout(provider.providerId)}
            sx={{ width: 34, height: 34 }}
          >
            {customConfig ? (
              <DeleteIcon size={16} aria-hidden />
            ) : (
              <LogoutIcon size={16} aria-hidden />
            )}
          </IconButton>
        </Tooltip>
      </Stack>
      <Switch
        checked={enabled}
        disabled={!state.snapshot || state.loading || state.pending.includes(target)}
        slotProps={{ input: { 'aria-label': copy.providerSwitch(provider.name) } }}
        onChange={(_, next) => onChange({ providerId: provider.providerId, enabled: next })}
      />
    </Stack>
  )
}

function ProviderHeader({
  provider,
  state,
  onEditCustomProvider,
  onReloginProvider,
  onLogout,
  onChange
}: ProviderCardProps): React.JSX.Element {
  useUiLanguage()
  const enabled = !state.snapshot?.disabledProviders.includes(provider.providerId)
  const target = availabilityTarget({ providerId: provider.providerId })
  const KeyIcon = PhiIcons.entity.apiKey
  const ShieldIcon = PhiIcons.settings.permissions
  const decision = provider.modelKinds?.includes('decision')
  const isSessionExpired = !provider.configured && Boolean(provider.authError)
  const usageDisplay = formatProviderUsage(provider.usage)
  const customConfig =
    provider.customConfig ?? defaultLocalProviderConfig(provider.providerId, false)
  return (
    <Stack
      direction={{ xs: 'column', sm: 'row' }}
      spacing={1.25}
      sx={{ alignItems: { xs: 'stretch', sm: 'center' }, minWidth: 0, width: '100%' }}
    >
      <Box aria-hidden sx={{ display: 'inline-flex', flexShrink: 0 }}>
        <ProviderModelIcon
          providerId={provider.providerId}
          disabled={!enabled || isSessionExpired}
          size={32}
        />
      </Box>
      <Box sx={{ minWidth: 0, flex: 1 }}>
        <Typography variant="subtitle1" noWrap sx={{ fontWeight: 700, lineHeight: 1.35 }}>
          {provider.name}
        </Typography>
        <Stack direction="row" spacing={0.75} sx={{ mt: 0.75, flexWrap: 'wrap', rowGap: 0.75 }}>
          <Chip
            size="small"
            color={isSessionExpired ? 'error' : enabled ? 'success' : 'default'}
            label={
              isSessionExpired
                ? copy.sessionExpired
                : enabled
                  ? settingsUi.configured
                  : copy.disabled
            }
          />
          {customConfig && <Chip size="small" variant="outlined" label={copy.localCustom} />}
          {provider.hasApiKey && <Chip size="small" icon={<KeyIcon />} label="API Key" />}
          {provider.hasOAuth && <Chip size="small" icon={<ShieldIcon />} label="OAuth" />}
          {decision && <Chip size="small" variant="outlined" label={copy.decision} />}
          {usageDisplay && (
            <Tooltip
              slotProps={{
                tooltip: {
                  sx: {
                    maxWidth: 340,
                    py: 0.75,
                    px: 1.25
                  }
                }
              }}
              title={
                usageDisplay.tooltipLines.length > 0 ? (
                  <Stack spacing={0.35}>
                    {usageDisplay.accountLine && (
                      <Typography
                        variant="caption"
                        sx={{
                          color: 'inherit',
                          fontWeight: 600,
                          ...(usageDisplay.detailLines.length > 0
                            ? {
                                pb: 0.4,
                                mb: 0.15,
                                borderBottom: '1px solid',
                                borderColor: 'color-mix(in srgb, currentColor 18%, transparent)'
                              }
                            : {})
                        }}
                      >
                        {usageDisplay.accountLine}
                      </Typography>
                    )}
                    {usageDisplay.detailLines.map((line, index) => (
                      <Typography
                        key={`${index}-${line}`}
                        variant="caption"
                        sx={{ color: 'inherit', opacity: 0.9, lineHeight: 1.45 }}
                      >
                        {line}
                      </Typography>
                    ))}
                  </Stack>
                ) : (
                  ''
                )
              }
              disableHoverListener={usageDisplay.tooltipLines.length === 0}
            >
              <Chip
                size="small"
                variant="outlined"
                color={usageDisplay.chipColor}
                data-phi-provider-usage-chip="true"
                label={
                  usageDisplay.expiryLabel
                    ? `${usageDisplay.balanceLabel} · ${usageDisplay.expiryLabel}`
                    : usageDisplay.balanceLabel
                }
              />
            </Tooltip>
          )}
        </Stack>
      </Box>
      {isSessionExpired ? (
        <Stack
          direction="row"
          spacing={0.75}
          sx={{
            alignItems: 'center',
            justifyContent: { xs: 'flex-end', sm: 'flex-start' },
            flexShrink: 0
          }}
        >
          <Tooltip title={customConfig ? settingsUi.removeProvider : settingsUi.logOut}>
            <IconButton
              size="small"
              color="error"
              aria-label={customConfig ? settingsUi.removeProvider : settingsUi.logOut}
              onClick={() => onLogout(provider.providerId)}
              sx={{ width: 34, height: 34 }}
            >
              {customConfig ? (
                <PhiIcons.action.delete size={16} aria-hidden />
              ) : (
                <PhiIcons.action.logout size={16} aria-hidden />
              )}
            </IconButton>
          </Tooltip>
          {onReloginProvider ? (
            <Button
              size="small"
              variant="contained"
              color="primary"
              onClick={() => onReloginProvider(provider.providerId)}
              sx={{ flexShrink: 0, whiteSpace: 'nowrap' }}
            >
              {copy.signInAgain}
            </Button>
          ) : null}
        </Stack>
      ) : (
        <ProviderActionButtons
          provider={provider}
          state={state}
          enabled={enabled}
          target={target}
          customConfig={customConfig}
          onEditCustomProvider={onEditCustomProvider}
          onLogout={onLogout}
          onChange={onChange}
        />
      )}
    </Stack>
  )
}

export interface ProviderCardProps {
  provider: ProviderAuthStatus
  state: AvailabilityState
  onEditCustomProvider?: (config: SavedCustomProviderConfig) => void
  onReloginProvider?: (providerId: string) => void
  onLogout: (providerId: string) => void
  onChange: (change: ModelAvailabilityChange) => void
}

export function ProviderCard(props: ProviderCardProps): React.JSX.Element {
  useUiLanguage()
  const [expanded, setExpanded] = useState(false)
  const { provider, state, onChange } = props
  const models =
    state.snapshot?.models.filter((model) => model.providerId === provider.providerId) ?? []
  const enabled = !state.snapshot?.disabledProviders.includes(provider.providerId)
  const isSessionExpired = !provider.configured && Boolean(provider.authError)
  return (
    <Paper
      variant="outlined"
      sx={{
        px: 1.5,
        py: 1.25,
        borderRadius: 1.5,
        width: '100%',
        minWidth: 0,
        overflow: 'hidden',
        ...(isSessionExpired ? { borderColor: 'error.main' } : {}),
        '&:hover [data-phi-provider-card-actions="true"], &:focus-within [data-phi-provider-card-actions="true"]':
          {
            opacity: 1,
            pointerEvents: 'auto'
          }
      }}
    >
      <ProviderHeader {...props} />
      {isSessionExpired && provider.authError && (
        <Typography
          variant="caption"
          color="error.main"
          data-phi-provider-auth-error="true"
          sx={{ display: 'block', mt: 1, lineHeight: 1.5 }}
        >
          {provider.authError}
        </Typography>
      )}
      {!enabled && !isSessionExpired && (
        <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 1 }}>
          {copy.disabledHelp}
        </Typography>
      )}
      {(!isSessionExpired || models.length > 0) && (
        <>
          <Button
            size="small"
            onClick={() => setExpanded((value) => !value)}
            aria-expanded={expanded}
            endIcon={expanded ? <GoChevronUp /> : <GoChevronDown />}
            sx={{ mt: 0.75 }}
          >
            {copy.models(models.length)}
          </Button>
          <Collapse in={expanded} unmountOnExit sx={{ minWidth: 0, width: '100%' }}>
            <ProviderModelList
              models={models}
              state={state}
              providerEnabled={enabled}
              onChange={onChange}
            />
          </Collapse>
        </>
      )}
    </Paper>
  )
}
