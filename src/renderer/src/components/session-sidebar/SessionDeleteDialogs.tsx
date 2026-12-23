import { navigationCopy } from '../../lib/navigationCopy'
import { useUiLanguage } from '../../lib/i18n'
import { Button, DialogActions, DialogContent, DialogContentText, DialogTitle } from '@mui/material'
import { ConfirmationDialog } from '../ConfirmationDialog'

type SessionDeleteDialogsProps = {
  deleteSessionOpen: boolean
  deleteSessionTitle: string
  deleteProjectOpen: boolean
  deleteProjectName: string
  onCancelSessionDelete: () => void
  onConfirmSessionDelete: () => void
  onCancelProjectDelete: () => void
  onConfirmProjectDelete: () => void
}

export function SessionDeleteDialogs({
  deleteSessionOpen,
  deleteSessionTitle,
  deleteProjectOpen,
  deleteProjectName,
  onCancelSessionDelete,
  onConfirmSessionDelete,
  onCancelProjectDelete,
  onConfirmProjectDelete
}: SessionDeleteDialogsProps): React.JSX.Element | null {
  useUiLanguage()

  if (!deleteSessionOpen && !deleteProjectOpen) return null

  return (
    <>
      {deleteSessionOpen ? (
        <ConfirmationDialog open onClose={onCancelSessionDelete}>
          <DialogTitle>{navigationCopy.deleteThisConversation}</DialogTitle>
          <DialogContent>
            <DialogContentText>
              {deleteSessionTitle} {navigationCopy.willBePermanentlyDeletedAndCannotBeRecovered}
            </DialogContentText>
          </DialogContent>
          <DialogActions>
            <Button onClick={onCancelSessionDelete}>{navigationCopy.cancel}</Button>
            <Button color="error" variant="contained" onClick={onConfirmSessionDelete}>
              {navigationCopy.delete}
            </Button>
          </DialogActions>
        </ConfirmationDialog>
      ) : null}

      {deleteProjectOpen ? (
        <ConfirmationDialog open onClose={onCancelProjectDelete}>
          <DialogTitle>{navigationCopy.removeThisProject}</DialogTitle>
          <DialogContent>
            <DialogContentText>
              {navigationCopy.remove}
              {deleteProjectName}
              {navigationCopy.fromTheListOnlyTheWorkingDirectoryAndConversationHistory}
            </DialogContentText>
          </DialogContent>
          <DialogActions>
            <Button onClick={onCancelProjectDelete}>{navigationCopy.cancel}</Button>
            <Button color="error" variant="contained" onClick={onConfirmProjectDelete}>
              {navigationCopy.remove2}
            </Button>
          </DialogActions>
        </ConfirmationDialog>
      ) : null}
    </>
  )
}
