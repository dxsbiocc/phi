import { Button, CircularProgress, Stack, TextField, Typography } from '@mui/material'

import { useUiLanguage } from '../../../lib/i18n'
import { projectToolbarButtonSx, projectToolbarFieldSx } from '../lib/projectControlStyles'
import { projectCopy } from '../lib/projectCopy'

export function RemoteNewFolderBar({
  parentPath,
  folderName,
  busy,
  error,
  onFolderNameChange,
  onSubmit,
  onCancel
}: {
  parentPath: string
  folderName: string
  busy: boolean
  error: string
  onFolderNameChange: (value: string) => void
  onSubmit: () => void
  onCancel: () => void
}): React.JSX.Element {
  useUiLanguage()
  return (
    <Stack
      spacing={0.75}
      sx={{
        px: 1.25,
        py: 1,
        borderBottom: 1,
        borderColor: 'divider',
        bgcolor: 'action.hover'
      }}
    >
      <Typography variant="caption" color="text.secondary" noWrap title={parentPath}>
        {projectCopy.createFolderIn(parentPath)}
      </Typography>
      <Stack direction="row" spacing={0.75} sx={{ alignItems: 'flex-start' }}>
        <TextField
          size="small"
          fullWidth
          autoFocus
          placeholder={projectCopy.folderName}
          value={folderName}
          disabled={busy}
          error={Boolean(error)}
          helperText={error || undefined}
          onChange={(event) => onFolderNameChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
              event.preventDefault()
              onSubmit()
            } else if (event.key === 'Escape' && !busy) {
              event.preventDefault()
              onCancel()
            }
          }}
          sx={projectToolbarFieldSx}
        />
        <Button
          size="small"
          variant="contained"
          disabled={busy || !folderName.trim()}
          onClick={onSubmit}
          sx={projectToolbarButtonSx}
        >
          {busy ? <CircularProgress size={14} color="inherit" /> : projectCopy.create}
        </Button>
        <Button
          size="small"
          variant="text"
          disabled={busy}
          onClick={onCancel}
          sx={projectToolbarButtonSx}
        >
          {projectCopy.cancel}
        </Button>
      </Stack>
    </Stack>
  )
}
