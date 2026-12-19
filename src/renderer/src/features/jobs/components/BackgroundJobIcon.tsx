import { Box } from '@mui/material'
import { GoPackage, GoTerminal, GoUpload } from 'react-icons/go'

import type { ResourceIconRef } from '../../../../../shared/resourceIconTypes'
import { PhiIcons } from '../../../icons'
import { AgentAvatar } from '../../../components/AgentAvatar'
import { ResourceIcon } from '../../../components/ResourceIcon'
import { SidePanelIconTile } from '../../../components/SidePanelIconTile'
import type { LiveBackgroundJob } from '../lib/backgroundJobs'

type JobKind = LiveBackgroundJob['kind']

const iconColors: Record<JobKind, string> = {
  agent: '#7958D4',
  shell: '#607D98',
  wrapper: '#00A98A',
  environment: '#8B69C8',
  connector: '#3C80BC',
  upload: '#3288E8',
  jupyter: '#FFF1E5',
  'notebook-ai': '#FFF1E5',
  plugin: '#4C8F5B',
  uninstall: '#00A98A',
  'older-kernel-wait': '#8B5CF6'
}

function JobSymbol({
  kind,
  jobKey,
  size
}: {
  kind: Exclude<JobKind, 'agent'>
  jobKey?: string
  size: number
}): React.JSX.Element {
  const iconSize = Math.max(12, Math.round(size * 0.58))
  switch (kind) {
    case 'jupyter':
    case 'notebook-ai':
      return <PhiIcons.file.jupyter size={Math.max(14, Math.round(size * 0.68))} />
    case 'wrapper':
      return <PhiIcons.entity.wrapper size={iconSize} />
    case 'shell':
      return <GoTerminal size={iconSize} />
    case 'upload':
      return <GoUpload size={iconSize} />
    case 'connector':
      return <PhiIcons.entity.mcp size={iconSize} />
    case 'plugin':
      return <PhiIcons.entity.plugin size={iconSize} />
    case 'environment':
      return <GoPackage size={iconSize} />
    case 'uninstall':
      if (jobKey?.startsWith('uninstall:skill:')) return <PhiIcons.entity.skill size={iconSize} />
      if (jobKey?.startsWith('uninstall:connector:')) return <PhiIcons.entity.mcp size={iconSize} />
      return <PhiIcons.entity.wrapper size={iconSize} />
    case 'older-kernel-wait':
      return <PhiIcons.nav.settings size={iconSize} />
  }
}

/**
 * Subagent jobs use their own AgentAvatar; plugin jobs with an icon use that icon;
 * every other job shows its kind's symbol.
 */
export function BackgroundJobIcon({
  kind,
  icon,
  jobKey,
  agentName,
  size = 24
}: {
  kind: JobKind
  icon?: ResourceIconRef
  jobKey?: string
  agentName?: string
  size?: number
}): React.JSX.Element {
  if (kind === 'agent') {
    return (
      <Box data-phi-background-job-icon="agent" sx={{ display: 'inline-flex', flexShrink: 0 }}>
        <AgentAvatar
          displayName={agentName ?? ''}
          size={size}
          decorative
          sx={{ borderRadius: 1 }}
        />
      </Box>
    )
  }
  if (kind === 'plugin' && icon) {
    return (
      <SidePanelIconTile
        data-phi-background-job-icon={kind}
        backgroundColor={iconColors.plugin}
        size={size}
        sx={{ overflow: 'hidden' }}
      >
        <ResourceIcon
          icon={icon}
          kind="plugin"
          size={size}
          fallbackSize={Math.max(14, Math.round(size * 0.58))}
        />
      </SidePanelIconTile>
    )
  }
  const backgroundColor =
    kind === 'uninstall'
      ? jobKey?.startsWith('uninstall:skill:')
        ? '#2E8B78'
        : jobKey?.startsWith('uninstall:connector:')
          ? iconColors.connector
          : iconColors.wrapper
      : iconColors[kind]
  return (
    <SidePanelIconTile
      data-phi-background-job-icon={kind}
      backgroundColor={backgroundColor}
      foregroundColor={kind === 'jupyter' || kind === 'notebook-ai' ? 'text.primary' : '#fff'}
      size={size}
    >
      <JobSymbol kind={kind} jobKey={jobKey} size={size} />
    </SidePanelIconTile>
  )
}
