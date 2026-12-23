import { Box, ButtonBase, Typography } from '@mui/material'
import { memo } from 'react'
import { PhiIcons } from '../../../icons'
import type { AgentExecutionItem } from '../../../types'
import { agentRunStatusText } from '../../../lib/agentExecutionControl'
import { useUiLanguage } from '../../../lib/i18n'
import { AgentAvatar } from '../../../components/AgentAvatar'
import { AgentRunLoader } from '../../../components/AgentRunLoader'
import { StatusIndicator } from '../../../components/ToolCallCard'
import { agentDisplayLabel } from '../../../lib/agentAvatar'
import { useAgentRunElapsed, useAgentRunState } from '../hooks/useAgentRunStatus'
import { chatCopy } from '../lib/chatCopy'

const ChevronRightIcon = PhiIcons.action.back

const AgentRunElapsed = memo(function AgentRunElapsed({
  item,
  isRunning
}: {
  item: AgentExecutionItem
  isRunning: boolean
}): React.JSX.Element {
  const elapsed = useAgentRunElapsed(item, isRunning)
  return <>{elapsed}</>
})
const StopIcon = PhiIcons.action.stop

function AgentLeadingIcon({
  agentName,
  leadingIconKind,
  status
}: {
  agentName: string
  leadingIconKind: 'cancelled' | 'status' | 'type'
  status: AgentExecutionItem['status']
}): React.JSX.Element {
  return (
    <Box
      data-phi-agent-leading-icon={leadingIconKind}
      sx={{
        width: 18,
        height: 18,
        position: 'relative',
        flexShrink: 0,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center'
      }}
    >
      <AgentAvatar displayName={agentName} decorative size={18} />
      {leadingIconKind !== 'type' ? (
        <Box
          sx={{
            position: 'absolute',
            right: -5,
            bottom: -5,
            width: 14,
            height: 14,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            borderRadius: '50%',
            bgcolor: 'background.paper'
          }}
        >
          {leadingIconKind === 'cancelled' ? (
            <StopIcon sx={{ fontSize: 12 }} aria-label={chatCopy.cancelled} />
          ) : (
            <StatusIndicator status={status} />
          )}
        </Box>
      ) : null}
    </Box>
  )
}

function AgentExecutionCard({
  item,
  settled = false,
  onOpen
}: {
  item: AgentExecutionItem
  settled?: boolean
  onOpen: (item: AgentExecutionItem) => void
}): React.JSX.Element {
  useUiLanguage()
  const { lost, isRunning } = useAgentRunState(item, { settled })
  const displayName = agentDisplayLabel(item.agentName)
  const statusText = agentRunStatusText(item, { lost })
  const leadingIconKind = item.cancelled
    ? 'cancelled'
    : lost || item.status === 'error'
      ? 'status'
      : 'type'

  return (
    <ButtonBase
      data-agent-card-id={item.id}
      data-agent-status={
        item.cancelled ? 'cancelled' : lost && item.status === 'running' ? 'lost' : item.status
      }
      onClick={() => onOpen(item)}
      aria-label={chatCopy.openAgentSession(item.agentName)}
      sx={{
        alignSelf: 'stretch',
        display: 'flex',
        gap: 0.75,
        minWidth: 0,
        px: 0.5,
        py: 0.75,
        borderRadius: 1,
        textAlign: 'left',
        color: 'text.secondary',
        '&:hover': { bgcolor: 'action.hover', color: 'text.primary' },
        '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.main' }
      }}
    >
      <AgentLeadingIcon
        agentName={item.agentName}
        leadingIconKind={leadingIconKind}
        status={lost ? 'error' : item.status}
      />
      <Box sx={{ flex: 1, minWidth: 0 }}>
        <Typography
          component="div"
          variant="body2"
          noWrap
          data-agent-name={item.agentName}
          sx={{ color: 'text.primary' }}
        >
          {chatCopy.delegatedTo} {displayName}
        </Typography>
        <Typography component="div" variant="caption" noWrap>
          {isRunning ? (
            <>
              <AgentRunLoader label={statusText} sx={{ mr: 0.5 }} />
              <AgentRunElapsed item={item} isRunning={isRunning} />
            </>
          ) : (
            <>
              {statusText} · <AgentRunElapsed item={item} isRunning={false} />
            </>
          )}
        </Typography>
      </Box>
      <ChevronRightIcon
        data-phi-agent-chevron="true"
        aria-hidden
        sx={{ fontSize: 16, flexShrink: 0 }}
      />
    </ButtonBase>
  )
}

export default memo(AgentExecutionCard)
