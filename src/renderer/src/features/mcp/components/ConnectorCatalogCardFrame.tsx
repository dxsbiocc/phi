import { Box, Stack, Typography } from '@mui/material'
import { alpha } from '@mui/material/styles'
import { GoCheck } from 'react-icons/go'
import { catalogCardSurfaceSx } from '../../../components/catalog/catalogMotion'

/** Shared catalog card shell for built-in and custom connectors. */
export function ConnectorCatalogCardFrame({
  icon,
  title,
  description,
  titleAccessory,
  children,
  trailing,
  onOpen,
  configured = false
}: {
  icon: React.ReactNode
  title: string
  description: string
  titleAccessory?: React.ReactNode
  children?: React.ReactNode
  trailing?: React.ReactNode
  onOpen?: () => void
  configured?: boolean
}): React.JSX.Element {
  const interactive = Boolean(onOpen)
  return (
    <Box
      role={interactive ? 'button' : undefined}
      tabIndex={interactive ? 0 : undefined}
      onKeyDown={(event) => {
        if (
          interactive &&
          event.target === event.currentTarget &&
          (event.key === 'Enter' || event.key === ' ')
        ) {
          event.preventDefault()
          onOpen?.()
        }
      }}
      onClick={onOpen}
      data-phi-catalog-card="true"
      data-phi-connector-configured={configured}
      sx={catalogCardSurfaceSx(interactive)}
    >
      <Box data-phi-catalog-card-icon="true">{icon}</Box>
      <Box sx={{ flex: 1, minWidth: 0 }}>
        <Stack
          direction="row"
          spacing={0.75}
          data-phi-connector-title-row="true"
          sx={{ alignItems: 'center', minWidth: 0 }}
        >
          <Typography noWrap title={title} sx={{ fontWeight: 700, minWidth: 0 }}>
            {title}
          </Typography>
          {titleAccessory ? (
            <Box sx={{ display: 'flex', alignItems: 'center', flexShrink: 0 }}>
              {titleAccessory}
            </Box>
          ) : null}
        </Stack>
        <Typography
          noWrap
          title={description}
          variant="body2"
          color="text.secondary"
          sx={{ mt: 0.25 }}
        >
          {description}
        </Typography>
        {children}
      </Box>
      {trailing}
    </Box>
  )
}

export function ConnectorAddedMark({ label }: { label: string }): React.JSX.Element {
  return (
    <Box
      role="img"
      aria-label={label}
      data-phi-connector-state="added"
      sx={{
        width: 34,
        height: 34,
        display: 'grid',
        placeItems: 'center',
        flexShrink: 0,
        borderRadius: 1.5,
        color: 'success.dark',
        bgcolor: (theme) =>
          alpha(theme.palette.success.main, theme.palette.mode === 'dark' ? 0.28 : 0.16)
      }}
    >
      <GoCheck size={20} aria-hidden="true" />
    </Box>
  )
}
