import { useUiLanguage } from '../../../lib/i18n'
import { resourceUi } from '../../../lib/resourceUi'
import {
  workspaceChromeDividerColor,
  workspaceGlassBackdropSx,
  workspaceGlassDialogSurface,
  workspacePanelCardBorderColor
} from '../../../lib/workspaceAtmosphere'
import { pluginCopy } from '../lib/pluginCopy'
import { useId } from 'react'
import {
  Alert,
  Box,
  Dialog,
  DialogContent,
  DialogTitle,
  Divider,
  IconButton,
  Stack,
  Typography
} from '@mui/material'
import { alpha, type Theme } from '@mui/material/styles'
import { PhiIcons } from '../../../icons'
import type { PhiPluginDisplayItem } from '../hooks/usePhiPlugins'
import {
  PHI_PLUGIN_APPROVAL_LABELS,
  PHI_PLUGIN_COMPONENT_LABELS,
  phiPluginComponentEnvironments,
  type PhiPluginInspectableComponent
} from '../lib/phiPluginComponents'

function DetailField({
  label,
  children
}: {
  label: string
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <Stack spacing={0.5} sx={{ minWidth: 0 }}>
      <Typography
        variant="overline"
        color="text.secondary"
        sx={{ lineHeight: 1.4, letterSpacing: '0.05em', fontWeight: 600 }}
      >
        {label}
      </Typography>
      <Box sx={{ overflowWrap: 'anywhere', minWidth: 0 }}>{children}</Box>
    </Stack>
  )
}

export function PhiPluginComponentDialog({
  plugin,
  component,
  open,
  icon,
  onClose
}: {
  plugin: PhiPluginDisplayItem
  component: PhiPluginInspectableComponent
  open: boolean
  icon: React.ReactNode
  onClose: () => void
}): React.JSX.Element {
  useUiLanguage()

  const titleId = useId()
  const environments = phiPluginComponentEnvironments(plugin, component)
  return (
    <Dialog
      open={open}
      onClose={onClose}
      fullWidth
      maxWidth="sm"
      aria-labelledby={titleId}
      data-phi-plugin-component-dialog={component.kind}
      slotProps={{
        backdrop: { sx: workspaceGlassBackdropSx },
        paper: {
          sx: (theme: Theme) => ({
            ...workspaceGlassDialogSurface(theme),
            maxWidth: 540,
            borderRadius: '18px'
          })
        }
      }}
    >
      <DialogTitle id={titleId} sx={{ px: 3, pt: 2.5, pb: 2 }}>
        <Stack direction="row" spacing={1.75} sx={{ alignItems: 'center' }}>
          <Box
            sx={(theme) => ({
              width: 40,
              height: 40,
              borderRadius: '11px',
              flexShrink: 0,
              display: 'grid',
              placeItems: 'center',
              color: 'primary.main',
              bgcolor: alpha(
                theme.palette.primary.main,
                theme.palette.mode === 'dark' ? 0.16 : 0.1
              ),
              border: '1px solid',
              borderColor: alpha(
                theme.palette.primary.main,
                theme.palette.mode === 'dark' ? 0.28 : 0.16
              )
            })}
          >
            {icon}
          </Box>
          <Box sx={{ flex: 1, minWidth: 0 }}>
            <Typography
              component="span"
              variant="caption"
              color="text.secondary"
              sx={{ display: 'block', lineHeight: 1.35, fontWeight: 500 }}
            >
              {pluginCopy.componentDetails(PHI_PLUGIN_COMPONENT_LABELS[component.kind])}
            </Typography>
            <Typography
              component="span"
              variant="h6"
              sx={{
                display: 'block',
                fontWeight: 700,
                lineHeight: 1.3,
                mt: 0.15,
                overflowWrap: 'anywhere',
                ...(component.kind === 'script' ? { fontFamily: 'var(--font-mono)' } : {})
              }}
            >
              {component.name}
            </Typography>
          </Box>
          <IconButton
            aria-label={pluginCopy.closeComponentDetails}
            onClick={onClose}
            size="small"
            sx={{ alignSelf: 'flex-start', mt: -0.25, mr: -0.5 }}
          >
            <PhiIcons.action.close size={18} />
          </IconButton>
        </Stack>
      </DialogTitle>
      <Divider sx={(theme) => ({ borderColor: workspaceChromeDividerColor(theme) })} />
      <DialogContent sx={{ px: 3, pt: 2.25, pb: 3 }}>
        <Stack spacing={2.25}>
          <DetailField label={resourceUi.description}>
            <Typography
              variant="body2"
              sx={{ whiteSpace: 'pre-wrap', lineHeight: 1.65, color: 'text.primary' }}
            >
              {component.description || pluginCopy.noDescription}
            </Typography>
          </DetailField>

          <Box
            data-phi-plugin-component-meta-grid="true"
            sx={(theme) => ({
              display: 'grid',
              gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr' },
              columnGap: 2.5,
              rowGap: 1.75,
              p: 1.75,
              borderRadius: '12px',
              border: '1px solid',
              borderColor: workspacePanelCardBorderColor(theme),
              bgcolor:
                theme.palette.mode === 'dark'
                  ? alpha(theme.palette.common.white, 0.028)
                  : alpha(theme.palette.text.primary, 0.02)
            })}
          >
            <DetailField label={pluginCopy.ownerPlugin}>
              <Typography variant="body2" sx={{ fontWeight: 500 }}>
                {plugin.title} · v{plugin.version}
              </Typography>
            </DetailField>

            <DetailField label={pluginCopy.relatedEnvironments}>
              {environments.length > 0 ? (
                <Stack spacing={0.75}>
                  {environments.map((environment, index) => {
                    const { ref } = environment
                    return (
                      <Box key={`${ref}:${index}`}>
                        <Typography variant="body2" sx={{ fontWeight: 500 }}>
                          {environment?.name || ref}
                        </Typography>
                        {environment?.name && (
                          <Typography
                            variant="caption"
                            color="text.secondary"
                            sx={(theme) => ({
                              display: 'inline-block',
                              mt: 0.25,
                              px: 0.75,
                              py: 0.1,
                              borderRadius: 0.75,
                              fontFamily: 'var(--font-mono)',
                              bgcolor: alpha(
                                theme.palette.text.primary,
                                theme.palette.mode === 'dark' ? 0.1 : 0.05
                              )
                            })}
                          >
                            {ref}
                          </Typography>
                        )}
                      </Box>
                    )
                  })}
                </Stack>
              ) : (
                <Typography variant="body2" color="text.secondary">
                  {pluginCopy.noRelatedEnvironment}
                </Typography>
              )}
            </DetailField>

            {component.kind === 'script' && (
              <>
                <DetailField label={pluginCopy.approval}>
                  <Typography variant="body2" sx={{ fontWeight: 500 }}>
                    {component.approval
                      ? PHI_PLUGIN_APPROVAL_LABELS[component.approval]
                      : pluginCopy.notDeclared}
                  </Typography>
                </DetailField>
                <DetailField label={pluginCopy.ownerSkill}>
                  <Typography
                    variant="body2"
                    sx={{
                      fontWeight: 500,
                      fontFamily: component.skillName ? 'var(--font-mono)' : undefined,
                      fontSize: component.skillName ? '0.8125rem' : undefined
                    }}
                  >
                    {component.skillName || pluginCopy.notDeclared}
                  </Typography>
                </DetailField>
              </>
            )}
          </Box>

          {component.warning && <Alert severity="warning">{component.warning}</Alert>}
        </Stack>
      </DialogContent>
    </Dialog>
  )
}
