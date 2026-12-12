import { describeApprovalSandboxScope } from '../features/chat/lib/approvalSandboxScope'
import { chatCopy } from '../features/chat/lib/chatCopy'
import { useUiLanguage } from '../lib/i18n'
import { Box, Button, Paper, Stack, Tooltip, Typography } from '@mui/material'
import type { ToolApprovalRequest, ToolApprovalResponseOptions } from '../types'
import { resourceCatalogCopy } from '../lib/resourceUi'

const TOOL_LABELS: Record<string, string> = {
  get bash() {
    return chatCopy.executeTerminalCommand
  },
  get powershell() {
    return chatCopy.executePowerShellCommand
  },
  get write() {
    return chatCopy.writeFile
  },
  get edit() {
    return chatCopy.editFile
  },
  get browser() {
    return chatCopy.browserAction
  },
  get remote_jupyter_start() {
    return chatCopy.startRemoteJupyter
  },
  get capability_install() {
    return resourceCatalogCopy.capabilityInstall
  },
  get find_skills() {
    return resourceCatalogCopy.externalSkillSearch
  }
}

type ToolApprovalDialogProps = {
  request: ToolApprovalRequest | null
  onRespond: (requestId: string, approved: boolean, options?: ToolApprovalResponseOptions) => void
}

function ToolApprovalActions({
  request,
  resourceApproval,
  outsideDirectory,
  onRespond
}: {
  request: ToolApprovalRequest
  resourceApproval: boolean
  outsideDirectory?: string
  onRespond: ToolApprovalDialogProps['onRespond']
}): React.JSX.Element {
  return (
    <Box
      sx={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'flex-end',
        flexWrap: 'wrap',
        gap: 1
      }}
    >
      <Button
        color="error"
        data-testid="gui-e2e-approval-deny"
        onClick={() => onRespond(request.requestId, false)}
      >
        {resourceApproval ? resourceCatalogCopy.reject : chatCopy.reject}
      </Button>
      {outsideDirectory && (
        <Tooltip title={chatCopy.allowDirectoryInSessionHint(outsideDirectory)}>
          <Button
            variant="outlined"
            data-testid="gui-e2e-approval-allow-directory-session"
            onClick={() => onRespond(request.requestId, true, { alwaysAllowInSession: true })}
          >
            {chatCopy.allowDirectoryInSession}
          </Button>
        </Tooltip>
      )}
      <Button
        variant="contained"
        data-testid="gui-e2e-approval-approve"
        onClick={() => onRespond(request.requestId, true)}
      >
        {resourceApproval
          ? resourceCatalogCopy.approve
          : request.toolName === 'browser'
            ? chatCopy.allowOnce
            : chatCopy.approve}
      </Button>
    </Box>
  )
}

function ToolApprovalDialog({ request, onRespond }: ToolApprovalDialogProps): React.JSX.Element {
  useUiLanguage()
  if (!request) {
    return <></>
  }
  const resourceApproval =
    request.toolName === 'capability_install' || request.toolName === 'find_skills'
  const outsideDirectory =
    request.outsideProject?.readOnly && request.outsideProject.directory
      ? request.outsideProject.directory
      : undefined
  const riskReasonLabel = request.policyReason
    ? chatCopy.riskReason(request.policyReason)
    : undefined
  const sandboxScope = describeApprovalSandboxScope(request)
  const sandboxScopeHint =
    sandboxScope === 'bypass'
      ? chatCopy.sandboxOneShotBypassHint
      : sandboxScope === 'scoped_write'
        ? chatCopy.sandboxOneShotScopedWriteHint
        : undefined
  const displaySummary = [
    riskReasonLabel,
    request.outsideProject?.path
      ? chatCopy.outsideProjectPath(request.outsideProject.path)
      : undefined,
    request.summary
  ]
    .filter(Boolean)
    .join('\n')

  return (
    <Paper
      variant="outlined"
      data-testid="gui-e2e-tool-approval"
      data-phi-approval-tool={request.toolName}
      role="alert"
      aria-label={
        resourceApproval ? resourceCatalogCopy.permissionApproval : chatCopy.permissionApproval
      }
      sx={{
        width: '100%',
        mb: 1,
        borderRadius: 2,
        p: 2,
        borderColor: 'warning.main',
        bgcolor: 'background.paper',
        boxShadow: (theme) =>
          theme.palette.mode === 'dark'
            ? '0 18px 48px rgba(0, 0, 0, 0.42)'
            : '0 18px 48px rgba(15, 42, 48, 0.14)'
      }}
    >
      <Stack spacing={1.25}>
        <Box>
          <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
            {TOOL_LABELS[request.toolName] ?? request.toolName}
          </Typography>
          <Stack direction="row" spacing={1} sx={{ mt: 0.25, flexWrap: 'wrap' }}>
            {request.projectName && (
              <Typography variant="caption" color="text.secondary">
                {request.projectName}
              </Typography>
            )}
            {request.cwd && (
              <Typography
                variant="caption"
                color="text.secondary"
                sx={{
                  fontFamily: 'var(--font-mono)',
                  minWidth: 0,
                  maxWidth: '100%',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap'
                }}
                title={request.cwd}
              >
                {request.cwd}
              </Typography>
            )}
          </Stack>
        </Box>
        <Typography
          variant="body2"
          sx={{
            fontFamily: 'var(--font-mono)',
            fontSize: '0.85rem',
            lineHeight: 1.55,
            whiteSpace: 'pre-wrap',
            overflowWrap: 'anywhere',
            maxHeight: 132,
            overflow: 'auto',
            bgcolor: 'action.hover',
            borderRadius: 1,
            p: 1.5
          }}
        >
          {displaySummary}
        </Typography>
        {outsideDirectory && (
          <Typography
            variant="caption"
            color="text.secondary"
            sx={{
              fontFamily: 'var(--font-mono)',
              display: 'block',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap'
            }}
            title={chatCopy.allowDirectoryInSessionHint(outsideDirectory)}
          >
            {chatCopy.allowDirectoryInSessionHint(outsideDirectory)}
          </Typography>
        )}
        {sandboxScopeHint && (
          <Typography
            variant="caption"
            color={sandboxScope === 'bypass' ? 'warning.main' : 'text.secondary'}
            data-testid="gui-e2e-approval-sandbox-scope"
            sx={{ display: 'block' }}
          >
            {sandboxScopeHint}
          </Typography>
        )}
        <ToolApprovalActions
          request={request}
          resourceApproval={resourceApproval}
          outsideDirectory={outsideDirectory}
          onRespond={onRespond}
        />
      </Stack>
    </Paper>
  )
}

export default ToolApprovalDialog
