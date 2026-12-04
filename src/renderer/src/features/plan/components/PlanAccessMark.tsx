import { Box, Stack, Tooltip } from '@mui/material'
import {
  resolvePlanStepCapabilities,
  type PlanStepAccess,
  type PlanStepCapability
} from '../../../../../shared/planRunTypes'
import { PhiIcons } from '../../../icons'
import { useUiLanguage } from '../../../lib/i18n'
import { planCopy } from '../lib/planCopy'

export type PlanAccessMarkProps = {
  access: PlanStepAccess
  capabilities?: PlanStepCapability[] | undefined
  stepId?: string | undefined
  overridden?: boolean | undefined
  onToggle?: (() => void) | undefined
  onToggleCapability?: ((capability: Exclude<PlanStepCapability, 'read'>) => void) | undefined
}

export function PlanAccessMark({
  access,
  capabilities,
  stepId,
  overridden = false,
  onToggle,
  onToggleCapability
}: PlanAccessMarkProps): React.JSX.Element {
  useUiLanguage()
  const effective = resolvePlanStepCapabilities({
    access,
    ...(capabilities ? { capabilities } : {})
  })
  return (
    <Stack direction="row" spacing={0.35} sx={{ flex: 'none', alignItems: 'center' }}>
      {(['read', 'compute', 'write'] as const).map((capability) => {
        const enabled = effective.includes(capability)
        const toggle =
          capability !== 'read' && onToggleCapability
            ? () => onToggleCapability(capability)
            : capability === 'write'
              ? onToggle
              : undefined
        const Icon =
          capability === 'read'
            ? PhiIcons.tool.read
            : capability === 'compute'
              ? PhiIcons.tool.compute
              : PhiIcons.tool.edit
        const color =
          capability === 'read'
            ? 'info.main'
            : capability === 'compute'
              ? 'primary.main'
              : 'warning.main'
        const label = planCopy.capabilityLabel(
          capability,
          enabled,
          Boolean(toggle),
          effective.includes('write')
        )
        return (
          <Tooltip key={capability} title={label} enterDelay={250}>
            <Box
              component={toggle ? 'button' : 'span'}
              {...(toggle ? { type: 'button', 'aria-pressed': enabled } : { role: 'img' })}
              aria-label={label}
              onClick={
                toggle
                  ? (event: React.MouseEvent<HTMLElement>) => {
                      event.stopPropagation()
                      toggle()
                    }
                  : undefined
              }
              data-phi-plan-capability={capability}
              data-phi-plan-capability-enabled={enabled ? 'true' : 'false'}
              {...(toggle && stepId
                ? { 'data-phi-plan-capability-toggle': `${stepId}:${capability}` }
                : {})}
              {...(toggle && stepId && capability === 'write'
                ? { 'data-phi-plan-access-toggle': stepId }
                : {})}
              {...(toggle && overridden ? { 'data-phi-plan-access-overridden': 'true' } : {})}
              sx={{
                width: 22,
                height: 22,
                p: 0,
                m: 0,
                flex: 'none',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                borderRadius: '50%',
                border: '1px solid',
                borderColor: enabled ? color : 'divider',
                color: enabled ? color : 'text.disabled',
                bgcolor: enabled && overridden ? 'action.selected' : 'transparent',
                cursor: toggle ? 'pointer' : 'default',
                outline: 'none',
                transition: 'background-color 120ms ease',
                ...(toggle
                  ? {
                      '&:hover': { bgcolor: 'action.hover' },
                      '&:focus-visible': { outline: '2px solid', outlineColor: color }
                    }
                  : {})
              }}
            >
              <Icon size={12} aria-hidden />
            </Box>
          </Tooltip>
        )
      })}
    </Stack>
  )
}
