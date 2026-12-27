import { settingsUi } from '../lib/settingsUi'
import { showAppSnackbar } from '../../../lib/appSnackbar'
import { useUiLanguage } from '../../../lib/i18n'
import { memo, useCallback, useMemo, useState } from 'react'
import {
  Button,
  Card,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControl,
  IconButton,
  InputAdornment,
  InputLabel,
  Menu,
  MenuItem,
  Select,
  Stack,
  Switch,
  Tab,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TablePagination,
  TableRow,
  Tabs,
  Tooltip,
  TextField,
  Typography
} from '@mui/material'
import { GoKebabHorizontal, GoSearch } from 'react-icons/go'
import type {
  WebSearchKeyStatus,
  WebSearchProviderOption
} from '../../../../../shared/webSearchSettingsTypes'
import { formatUserFacingError } from '../../../lib/userFacingError'
import {
  listSearchProviderPage,
  type SearchProviderCostFilter,
  type SearchProviderEnabledFilter
} from '../lib/searchProviderList'
import { TabLabel } from './TabCountBadge'

function authDescription(provider: WebSearchProviderOption): string {
  switch (provider.auth) {
    case 'none':
      return settingsUi.noAuthentication
    case 'optional':
      return settingsUi.optionalKey
    case 'api-key':
      return 'API Key'
    case 'oauth-or-key':
      return settingsUi.keyAuthorization
    case 'oauth':
      return settingsUi.accountAuthorization
    case 'endpoint':
      return settingsUi.instanceURL
  }
}

function costLabel(access: WebSearchProviderOption['access']): string {
  return access === 'free'
    ? settingsUi.free
    : access === 'metered'
      ? settingsUi.mayRequirePayment
      : settingsUi.custom
}

export const SearchProviderApiKeyDialog = memo(function SearchProviderApiKeyDialog({
  provider,
  onClose,
  onSave
}: {
  provider: WebSearchProviderOption | null
  onClose: () => void
  onSave: (providerId: string, key: string) => Promise<boolean>
}): React.JSX.Element {
  useUiLanguage()
  const [activeProviderId, setActiveProviderId] = useState<string | null>(provider?.id ?? null)
  const [key, setKey] = useState('')
  const [saving, setSaving] = useState(false)

  const currentProviderId = provider?.id ?? null
  if (currentProviderId !== activeProviderId) {
    setActiveProviderId(currentProviderId)
    setKey('')
    setSaving(false)
  }

  async function handleSave(): Promise<void> {
    if (!provider || saving || !key.trim()) return
    setSaving(true)
    try {
      const ok = await onSave(provider.id, key)
      if (ok) {
        setKey('')
        onClose()
      }
    } finally {
      setSaving(false)
    }
  }

  const handleClose = (): void => {
    if (saving) return
    setKey('')
    onClose()
  }

  return (
    <Dialog
      open={Boolean(provider)}
      onClose={saving ? undefined : handleClose}
      maxWidth="xs"
      fullWidth
    >
      <DialogTitle>{provider?.label} API Key</DialogTitle>
      <DialogContent>
        <Stack spacing={1.5} sx={{ pt: 1 }}>
          {provider?.apiKeyUrl && (
            <Button
              component="a"
              href={provider.apiKeyUrl}
              target="_blank"
              rel="noreferrer"
              size="small"
              sx={{ alignSelf: 'flex-start', pl: 0 }}
            >
              {settingsUi.visit} {provider.label} {settingsUi.getAKey}
            </Button>
          )}
          <TextField
            autoFocus
            fullWidth
            type="password"
            label="API Key"
            value={key}
            onChange={(event) => setKey(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !saving && key.trim()) {
                event.preventDefault()
                void handleSave()
              }
            }}
            helperText={
              provider?.apiKeyEnv
                ? settingsUi.globalCredentialsYouCanAlsoSetValue(provider.apiKeyEnv)
                : settingsUi.globalCredentials
            }
          />
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button disabled={saving} onClick={handleClose}>
          {settingsUi.cancel}
        </Button>
        <Button
          variant="contained"
          disabled={saving || !key.trim()}
          onClick={() => void handleSave()}
        >
          {settingsUi.save}
        </Button>
      </DialogActions>
    </Dialog>
  )
})

const SearchProviderTableRow = memo(function SearchProviderTableRow({
  provider,
  priorityIndex,
  isOnlyEnabled,
  disabled,
  clearingBusy,
  hasKey,
  canConfigureKey,
  onToggle,
  onOpenKeyDialog,
  onOpenProviderSettings,
  onOpenMenu
}: {
  provider: WebSearchProviderOption
  priorityIndex: number
  isOnlyEnabled: boolean
  disabled: boolean
  clearingBusy: boolean
  hasKey: boolean
  canConfigureKey: boolean
  onToggle: (id: string) => void
  onOpenKeyDialog: (provider: WebSearchProviderOption) => void
  onOpenProviderSettings?: () => void
  onOpenMenu: (provider: WebSearchProviderOption, anchor: HTMLElement) => void
}): React.JSX.Element {
  useUiLanguage()
  const enabled = priorityIndex >= 0
  const canSetKey =
    provider.auth === 'api-key' || provider.auth === 'oauth-or-key' || provider.auth === 'optional'
  const canLogin = provider.auth === 'oauth' || provider.auth === 'oauth-or-key'

  return (
    <TableRow hover>
      <TableCell padding="checkbox">
        <Switch
          size="small"
          checked={enabled}
          disabled={disabled || (enabled && isOnlyEnabled)}
          onChange={() => onToggle(provider.id)}
          slotProps={{
            input: { 'aria-label': settingsUi.enableValueSearch(provider.label) }
          }}
        />
      </TableCell>
      <TableCell>
        <Typography variant="body2" sx={{ fontWeight: 600 }}>
          {provider.label}
        </Typography>
        <Typography
          variant="caption"
          color="text.secondary"
          sx={{ fontFamily: 'var(--font-mono)' }}
        >
          {provider.id}
        </Typography>
      </TableCell>
      <TableCell>
        <Chip size="small" label={costLabel(provider.access)} />
      </TableCell>
      <TableCell>
        <Typography variant="caption" color="text.secondary">
          {authDescription(provider)}
        </Typography>
        {(hasKey || provider.oauthConfigured) && (
          <Stack direction="row" spacing={0.5} sx={{ mt: 0.25 }}>
            {hasKey && <Chip size="small" color="success" label={settingsUi.keyConfigured} />}
            {provider.oauthConfigured && (
              <Chip size="small" color="success" label={settingsUi.authorized} />
            )}
          </Stack>
        )}
        {(canSetKey || canLogin) && (
          <Stack
            direction="row"
            spacing={0.5}
            sx={{ mt: 0.25, flexWrap: 'nowrap', alignItems: 'center' }}
          >
            {canSetKey && canConfigureKey && (
              <Button
                size="small"
                disabled={disabled || clearingBusy}
                onClick={() => onOpenKeyDialog(provider)}
                sx={{ whiteSpace: 'nowrap', minWidth: 0, px: 0.75 }}
              >
                {hasKey ? settingsUi.changeKey : settingsUi.enterKey}
              </Button>
            )}
            {canLogin && onOpenProviderSettings && (
              <Tooltip title={settingsUi.accountAuthorization}>
                <span>
                  <Button
                    size="small"
                    disabled={disabled || clearingBusy}
                    onClick={onOpenProviderSettings}
                    sx={{ whiteSpace: 'nowrap', minWidth: 0, px: 0.75 }}
                  >
                    {settingsUi.authorize}
                  </Button>
                </span>
              </Tooltip>
            )}
          </Stack>
        )}
      </TableCell>
      <TableCell>{enabled ? `#${priorityIndex + 1}` : '—'}</TableCell>
      <TableCell align="right">
        <IconButton
          size="small"
          aria-label={settingsUi.moreActionsForValue(provider.label)}
          disabled={disabled || clearingBusy}
          onClick={(event) => onOpenMenu(provider, event.currentTarget)}
        >
          <GoKebabHorizontal size={18} />
        </IconButton>
      </TableCell>
    </TableRow>
  )
})

export const SearchProviderList = memo(function SearchProviderList({
  providers,
  enabledIds,
  disabled,
  onToggle,
  onMove,
  onPrioritize,
  onSetApiKey,
  onClearApiKey,
  onOpenProviderSettings
}: {
  providers: WebSearchProviderOption[]
  enabledIds: string[]
  disabled: boolean
  onToggle: (id: string) => void
  onMove: (id: string, direction: -1 | 1) => void
  onPrioritize: (id: string) => void
  onSetApiKey?: (id: string, key: string) => Promise<WebSearchKeyStatus>
  onClearApiKey?: (id: string) => Promise<WebSearchKeyStatus>
  onOpenProviderSettings?: () => void
}): React.JSX.Element {
  const uiLanguage = useUiLanguage()
  const [costFilter, setCostFilter] = useState<SearchProviderCostFilter>('all')
  const [enabledFilter, setEnabledFilter] = useState<SearchProviderEnabledFilter>('all')
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(0)
  const [rowsPerPage, setRowsPerPage] = useState(5)
  const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null)
  const [menuProvider, setMenuProvider] = useState<WebSearchProviderOption | null>(null)
  const [keyProvider, setKeyProvider] = useState<WebSearchProviderOption | null>(null)
  const [clearingBusy, setClearingBusy] = useState(false)
  const [keyStatus, setKeyStatus] = useState<Record<string, WebSearchKeyStatus>>({})

  const accessCounts = useMemo(() => {
    let free = 0
    let metered = 0
    let selfHosted = 0
    for (const provider of providers) {
      if (provider.access === 'free') free += 1
      else if (provider.access === 'metered') metered += 1
      else if (provider.access === 'self-hosted') selfHosted += 1
    }
    return { all: providers.length, free, metered, selfHosted }
  }, [providers])

  const enabledIndexById = useMemo(
    () => new Map(enabledIds.map((id, index) => [id, index])),
    [enabledIds]
  )

  const result = useMemo(() => {
    void uiLanguage
    return listSearchProviderPage(providers, enabledIds, {
      cost: costFilter,
      enabled: enabledFilter,
      query,
      page,
      rowsPerPage
    })
  }, [costFilter, enabledFilter, enabledIds, page, providers, query, rowsPerPage, uiLanguage])

  const menuIndex = menuProvider ? (enabledIndexById.get(menuProvider.id) ?? -1) : -1
  const menuCanSetKey =
    menuProvider?.auth === 'api-key' ||
    menuProvider?.auth === 'oauth-or-key' ||
    menuProvider?.auth === 'optional'
  const menuCanLogin = menuProvider?.auth === 'oauth' || menuProvider?.auth === 'oauth-or-key'
  const menuHasStoredKey = menuProvider
    ? (keyStatus[menuProvider.id]?.apiKeyStored ?? menuProvider.apiKeyStored ?? false)
    : false

  const handleOpenMenu = useCallback(
    (provider: WebSearchProviderOption, anchor: HTMLElement): void => {
      setMenuProvider(provider)
      setMenuAnchor(anchor)
    },
    []
  )

  const closeMenu = useCallback((): void => {
    setMenuAnchor(null)
    setMenuProvider(null)
  }, [])

  const closeKeyDialog = useCallback((): void => {
    setKeyProvider(null)
  }, [])

  const saveKey = useCallback(
    async (providerId: string, nextKey: string): Promise<boolean> => {
      if (!onSetApiKey) return false
      try {
        const status = await onSetApiKey(providerId, nextKey)
        setKeyStatus((current) => ({ ...current, [providerId]: status }))
        return true
      } catch (cause) {
        showAppSnackbar(formatUserFacingError(cause), 'error')
        return false
      }
    },
    [onSetApiKey]
  )

  async function clearKey(provider: WebSearchProviderOption): Promise<void> {
    if (!onClearApiKey) return
    setClearingBusy(true)
    try {
      const status = await onClearApiKey(provider.id)
      setKeyStatus((current) => ({ ...current, [provider.id]: status }))
    } catch (cause) {
      showAppSnackbar(formatUserFacingError(cause), 'error')
    } finally {
      setClearingBusy(false)
    }
  }

  const canConfigureKey = Boolean(onSetApiKey)
  const isOnlyEnabled = enabledIds.length === 1

  return (
    <>
      <Card sx={{ borderRadius: 1.5 }}>
        <Tabs
          value={costFilter}
          onChange={(_, value: SearchProviderCostFilter) => {
            setCostFilter(value)
            setPage(0)
          }}
          variant="scrollable"
          scrollButtons="auto"
          aria-label={settingsUi.filterSearchProvidersByCost}
          sx={{ px: 3, borderBottom: 1, borderColor: 'divider' }}
        >
          <Tab value="all" label={<TabLabel text={settingsUi.all} count={accessCounts.all} />} />
          <Tab
            value="free"
            label={
              <TabLabel text={settingsUi.noCredentials} count={accessCounts.free} tone="success" />
            }
          />
          <Tab
            value="metered"
            label={
              <TabLabel text={settingsUi.accountAPI} count={accessCounts.metered} tone="warning" />
            }
          />
          <Tab
            value="self-hosted"
            label={<TabLabel text={settingsUi.custom} count={accessCounts.selfHosted} />}
          />
        </Tabs>
        <Stack
          direction={{ xs: 'column', sm: 'row' }}
          spacing={2}
          sx={{ px: 3, py: 2.5, borderBottom: 1, borderColor: 'divider', alignItems: 'center' }}
        >
          <FormControl size="small" sx={{ minWidth: 145 }}>
            <InputLabel id="web-search-enabled-filter-label">{settingsUi.enabledStatus}</InputLabel>
            <Select
              labelId="web-search-enabled-filter-label"
              label={settingsUi.enabledStatus}
              value={enabledFilter}
              onChange={(event) => {
                setEnabledFilter(event.target.value as SearchProviderEnabledFilter)
                setPage(0)
              }}
            >
              <MenuItem value="all">{settingsUi.allStatuses}</MenuItem>
              <MenuItem value="enabled">{settingsUi.enabled}</MenuItem>
              <MenuItem value="disabled">{settingsUi.disabled}</MenuItem>
            </Select>
          </FormControl>
          <TextField
            fullWidth
            size="small"
            placeholder={settingsUi.searchProviderNameOrID}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value)
              setPage(0)
            }}
            slotProps={{
              input: {
                startAdornment: (
                  <InputAdornment position="start">
                    <GoSearch size={17} />
                  </InputAdornment>
                )
              }
            }}
          />
        </Stack>
        <TableContainer>
          <Table
            size="small"
            sx={{
              minWidth: 620,
              '& th:first-of-type, & td:first-of-type': { pl: 3 },
              '& th:last-of-type, & td:last-of-type': { pr: 3 }
            }}
            aria-label={settingsUi.webSearchProviders}
          >
            <TableHead>
              <TableRow sx={{ '& th': { whiteSpace: 'nowrap' } }}>
                <TableCell sx={{ width: 68 }}>{settingsUi.use}</TableCell>
                <TableCell sx={{ width: 148 }}>{settingsUi.provider}</TableCell>
                <TableCell sx={{ width: 120 }}>{settingsUi.cost}</TableCell>
                <TableCell sx={{ minWidth: 180 }}>{settingsUi.authentication}</TableCell>
                <TableCell sx={{ width: 80 }}>{settingsUi.priority}</TableCell>
                <TableCell align="right" sx={{ width: 68 }}>
                  {settingsUi.actions}
                </TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {result.rows.map((provider) => (
                <SearchProviderTableRow
                  key={provider.id}
                  provider={provider}
                  priorityIndex={enabledIndexById.get(provider.id) ?? -1}
                  isOnlyEnabled={isOnlyEnabled}
                  disabled={disabled}
                  clearingBusy={clearingBusy}
                  hasKey={
                    keyStatus[provider.id]?.apiKeyConfigured ?? provider.apiKeyConfigured ?? false
                  }
                  canConfigureKey={canConfigureKey}
                  onToggle={onToggle}
                  onOpenKeyDialog={setKeyProvider}
                  onOpenProviderSettings={onOpenProviderSettings}
                  onOpenMenu={handleOpenMenu}
                />
              ))}
              {result.rows.length === 0 && (
                <TableRow>
                  <TableCell colSpan={6} align="center" sx={{ py: 3, color: 'text.secondary' }}>
                    {settingsUi.noMatchingSearchProviders}
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </TableContainer>
        <TablePagination
          component="div"
          count={result.total}
          page={result.page}
          onPageChange={(_, nextPage) => setPage(nextPage)}
          rowsPerPage={rowsPerPage}
          onRowsPerPageChange={(event) => {
            setRowsPerPage(Number(event.target.value))
            setPage(0)
          }}
          rowsPerPageOptions={[5, 10, 20]}
          labelRowsPerPage={settingsUi.perPage}
          labelDisplayedRows={({ from, to, count }) => `${from}–${to} / ${count}`}
          sx={{ '& .MuiTablePagination-toolbar': { pl: 3 } }}
        />
      </Card>
      <Menu anchorEl={menuAnchor} open={Boolean(menuAnchor)} onClose={closeMenu}>
        {menuProvider && menuIndex > 0 && (
          <MenuItem
            onClick={() => {
              onPrioritize(menuProvider.id)
              closeMenu()
            }}
          >
            {settingsUi.moveToTop}
          </MenuItem>
        )}
        {menuProvider && menuIndex > 0 && (
          <MenuItem
            onClick={() => {
              onMove(menuProvider.id, -1)
              closeMenu()
            }}
          >
            {settingsUi.moveUp}
          </MenuItem>
        )}
        {menuProvider && menuIndex >= 0 && menuIndex < enabledIds.length - 1 && (
          <MenuItem
            onClick={() => {
              onMove(menuProvider.id, 1)
              closeMenu()
            }}
          >
            {settingsUi.moveDown}
          </MenuItem>
        )}
        {menuProvider && menuCanSetKey && onSetApiKey && (
          <MenuItem
            onClick={() => {
              setKeyProvider(menuProvider)
              closeMenu()
            }}
          >
            {(keyStatus[menuProvider.id]?.apiKeyConfigured ?? menuProvider.apiKeyConfigured)
              ? settingsUi.changeAPIKey
              : settingsUi.enterAPIKey}
          </MenuItem>
        )}
        {menuProvider && menuHasStoredKey && onClearApiKey && (
          <MenuItem
            onClick={() => {
              void clearKey(menuProvider)
              closeMenu()
            }}
          >
            {settingsUi.clearKey}
          </MenuItem>
        )}
        {menuProvider && menuCanLogin && onOpenProviderSettings && (
          <MenuItem
            onClick={() => {
              closeMenu()
              onOpenProviderSettings()
            }}
          >
            {settingsUi.accountAuthorization}
          </MenuItem>
        )}
        {menuProvider && menuIndex < 0 && !menuCanSetKey && !menuCanLogin && (
          <MenuItem disabled>{settingsUi.useTheSwitchToEnable}</MenuItem>
        )}
      </Menu>
      {onSetApiKey ? (
        <SearchProviderApiKeyDialog
          provider={keyProvider}
          onClose={closeKeyDialog}
          onSave={saveKey}
        />
      ) : null}
    </>
  )
})
