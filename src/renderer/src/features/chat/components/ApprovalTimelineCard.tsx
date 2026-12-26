import { memo } from 'react'
import { useUiLanguage } from '../../../lib/i18n'
import { Box } from '@mui/material'

import type { ChatMessage } from '../../../types'
import type { ChatContentResizeHandler } from '../../../components/chat/useCollapseResizeNotifier'
import { APPROVAL_STATUS_LABELS, formatApprovalToolLabel } from '../lib/approvalTimeline'
import { ApprovalDetails } from './ApprovalDetails'

export const ApprovalTimelineCard = memo(function ApprovalTimelineCard({
  approval,
  onContentResize
}: {
  approval: NonNullable<ChatMessage['approval']>
  onContentResize?: ChatContentResizeHandler
}): React.JSX.Element {
  useUiLanguage()
  return (
    <Box
      data-phi-approval-state={approval.status}
      role={approval.status === 'denied' ? 'alert' : 'status'}
      sx={{
        alignSelf: 'stretch',
        minWidth: 0,
        color: approval.status === 'denied' ? 'error.main' : 'text.secondary'
      }}
    >
      <ApprovalDetails
        summary={approval.summary}
        status={approval.status}
        label={`${APPROVAL_STATUS_LABELS[approval.status]} · ${formatApprovalToolLabel(approval)}`}
        onContentResize={onContentResize}
      />
    </Box>
  )
})
