import { FiAlertTriangle, FiCheckCircle, FiInfo, FiXCircle } from 'react-icons/fi'
import { PhiIcons } from '../../../icons'
import { SidePanelIconTile } from '../../../components/SidePanelIconTile'
import type { PackageManagerType } from '../../../../../shared/packageManagerTypes'
import type { MessageKind, SystemNoticeSeverity } from '../lib/messages'

const packageIconColors: Record<PackageManagerType, string> = {
  plugin: '#4C8F5B',
  skill: '#5A8FBF',
  wrapper: '#00A98A',
  mcp: '#3C80BC'
}

const noticeIconColors: Record<SystemNoticeSeverity, string> = {
  error: '#C81919',
  warning: '#B76D00',
  info: '#2455E8',
  success: '#16834A'
}

const appUpdateColor = '#7958D4'

function PackageTypeIcon({ type }: { type: PackageManagerType }): React.JSX.Element {
  switch (type) {
    case 'plugin':
      return <PhiIcons.entity.plugin size={16} />
    case 'skill':
      return <PhiIcons.entity.skill size={16} />
    case 'wrapper':
      return <PhiIcons.entity.wrapper size={16} />
    case 'mcp':
      return <PhiIcons.entity.mcp size={16} />
  }
}

function NoticeSeverityIcon({ severity }: { severity: SystemNoticeSeverity }): React.JSX.Element {
  switch (severity) {
    case 'error':
      return <FiXCircle size={15} />
    case 'warning':
      return <FiAlertTriangle size={15} />
    case 'success':
      return <FiCheckCircle size={15} />
    default:
      return <FiInfo size={15} />
  }
}

/** The package-type mark is shared with the jobs and catalog surfaces. */
export function MessageIcon({
  kind,
  packageType,
  noticeSeverity
}: {
  kind: MessageKind
  packageType?: PackageManagerType
  noticeSeverity?: SystemNoticeSeverity
}): React.JSX.Element {
  if (kind === 'system-notice') {
    const severity = noticeSeverity ?? 'info'
    return (
      <SidePanelIconTile
        data-phi-message-icon={`notice-${severity}`}
        backgroundColor={noticeIconColors[severity]}
        size={26}
      >
        <NoticeSeverityIcon severity={severity} />
      </SidePanelIconTile>
    )
  }
  const type = packageType ?? 'skill'
  return (
    <SidePanelIconTile
      data-phi-message-icon={kind === 'package-update' ? `package-${type}` : kind}
      backgroundColor={kind === 'package-update' ? packageIconColors[type] : appUpdateColor}
      size={26}
    >
      {kind === 'package-update' ? (
        <PackageTypeIcon type={type} />
      ) : (
        <PhiIcons.state.launching size={16} />
      )}
    </SidePanelIconTile>
  )
}
