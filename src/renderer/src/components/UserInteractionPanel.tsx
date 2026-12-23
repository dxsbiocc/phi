import type React from 'react'
import { memo } from 'react'
import { A2UIInteractionCard } from '../features/chat/components/a2ui/A2UIInteractionCard'
import { McpAuthPromptCard } from '../features/chat/components/McpAuthPromptCard'
import { MissingToolPromptCard } from '../features/chat/components/MissingToolPromptCard'
import { QuestionStepperInteractionCard } from '../features/chat/components/QuestionStepperInteractionCard'
import { PlanReviewPanel } from '../features/plan/components/PlanReviewPanel'
import type { AgentUserInteractionRequest, AgentUserInteractionResponse } from '../types'

type UserInteractionPanelProps = {
  request: AgentUserInteractionRequest | null
  onRespond: (
    requestId: string,
    response: AgentUserInteractionResponse,
    cancelled?: boolean
  ) => void
}

const UserInteractionPanel = memo(function UserInteractionPanel({
  request,
  onRespond
}: UserInteractionPanelProps): React.JSX.Element {
  if (!request) return <></>
  if (request.planReview) return <PlanReviewPanel request={request} onRespond={onRespond} />
  if (request.missingTool) {
    return (
      <MissingToolPromptCard
        request={{ requestId: request.requestId, ...request.missingTool }}
        onRespond={onRespond}
      />
    )
  }
  if (request.mcpAuth) {
    return (
      <McpAuthPromptCard
        request={{ requestId: request.requestId, ...request.mcpAuth }}
        onRespond={onRespond}
      />
    )
  }
  if (request.a2ui !== undefined) {
    return <A2UIInteractionCard key={request.requestId} request={request} onRespond={onRespond} />
  }
  if (request.questions.length === 0) return <></>
  return (
    <QuestionStepperInteractionCard
      key={request.requestId}
      request={request}
      onRespond={onRespond}
    />
  )
})

export default UserInteractionPanel
