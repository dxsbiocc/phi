import { navigationCopy } from '../../lib/navigationCopy'
import { useUiLanguage } from '../../lib/i18n'
import { formatUserFacingError } from '../../lib/userFacingError'
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Box,
  Button,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
  IconButton,
  TextField,
  Tooltip,
  Typography
} from '@mui/material'
import type { Theme } from '@mui/material/styles'
import { GoX } from 'react-icons/go'
import { TbSparkles } from 'react-icons/tb'

type SessionRenamePanelProps = {
  open: boolean
  title: string
  compactHoverPreview: boolean
  onTitleChange: (title: string) => void
  onClose: () => void
  onSave: () => void | Promise<void>
  onGenerateTitle?: () => Promise<string>
  generateTitleDisabledReason?: string
  autoGenerateOnOpen?: boolean
}

export function SessionRenamePanel(props: SessionRenamePanelProps): React.JSX.Element {
  useUiLanguage()
  return <SessionRenameDialog key={props.open ? 'open' : 'closed'} {...props} />
}

function SessionRenameDialog({
  open,
  title,
  compactHoverPreview,
  onTitleChange,
  onClose,
  onSave,
  onGenerateTitle,
  generateTitleDisabledReason,
  autoGenerateOnOpen = false
}: SessionRenamePanelProps): React.JSX.Element {
  useUiLanguage()
  const [generating, setGenerating] = useState(false)
  const [generationError, setGenerationError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const generationRequestRef = useRef(0)
  const generationPendingRef = useRef(false)
  const saveRequestRef = useRef(0)
  const savePendingRef = useRef(false)
  const autoGenerateRef = useRef(autoGenerateOnOpen)

  useEffect(() => {
    return () => {
      generationRequestRef.current += 1
      generationPendingRef.current = false
      saveRequestRef.current += 1
      savePendingRef.current = false
    }
  }, [])

  const close = (): void => {
    generationRequestRef.current += 1
    generationPendingRef.current = false
    saveRequestRef.current += 1
    savePendingRef.current = false
    onClose()
  }
  const generateTitle = useCallback(async (): Promise<void> => {
    if (!open || !onGenerateTitle || generateTitleDisabledReason || generationPendingRef.current) {
      return
    }
    const request = ++generationRequestRef.current
    generationPendingRef.current = true
    setGenerating(true)
    setGenerationError(null)
    try {
      const suggestion = (await onGenerateTitle()).trim()
      if (request !== generationRequestRef.current) return
      if (!suggestion) throw new Error(navigationCopy.noValidTitleWasGeneratedTryAgain)
      onTitleChange(suggestion)
    } catch (error) {
      if (request !== generationRequestRef.current) return
      setGenerationError(
        formatUserFacingError(error, navigationCopy.titleGenerationFailedTryAgain, {
          domain: 'provider'
        })
      )
    } finally {
      if (request === generationRequestRef.current) {
        generationPendingRef.current = false
        setGenerating(false)
      }
    }
  }, [open, onGenerateTitle, generateTitleDisabledReason, onTitleChange])

  useEffect(() => {
    if (!autoGenerateRef.current) return
    autoGenerateRef.current = false
    void generateTitle()
  }, [generateTitle])

  const save = async (): Promise<void> => {
    if (!open || generating || saving || savePendingRef.current || !title.trim()) return
    const request = ++saveRequestRef.current
    savePendingRef.current = true
    setSaving(true)
    setSaveError(null)
    try {
      await onSave()
    } catch (error) {
      if (request !== saveRequestRef.current) return
      setSaveError(formatUserFacingError(error, navigationCopy.titleSaveFailedTryAgain))
    } finally {
      if (request === saveRequestRef.current) {
        savePendingRef.current = false
        setSaving(false)
      }
    }
  }

  return (
    <Dialog
      open={open}
      onClose={close}
      fullWidth
      maxWidth="xs"
      aria-labelledby="session-rename-title"
      aria-describedby="session-rename-description"
      data-phi-session-rename-dialog="true"
      slotProps={{
        paper: {
          sx: {
            borderRadius: 2.5,
            border: 1,
            borderColor: 'divider',
            bgcolor: 'background.paper'
          }
        }
      }}
      sx={compactHoverPreview ? { zIndex: (theme: Theme) => theme.zIndex.tooltip + 2 } : undefined}
    >
      <DialogTitle
        id="session-rename-title"
        sx={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          px: 3,
          pt: 2.5,
          pb: 0.5,
          fontSize: '1.25rem',
          fontWeight: 700
        }}
      >
        <Box component="span">{navigationCopy.renameConversation}</Box>
        <IconButton
          size="small"
          aria-label={navigationCopy.closeRenameDialog}
          onClick={close}
          sx={{ color: 'text.secondary' }}
        >
          <GoX aria-hidden size={18} />
        </IconButton>
      </DialogTitle>
      <DialogContent sx={{ px: 3, pb: 1 }}>
        <DialogContentText id="session-rename-description" sx={{ fontSize: '0.875rem', mb: 2 }}>
          {navigationCopy.keepItShortAndRecognizable}
        </DialogContentText>
        <TextField
          autoFocus
          fullWidth
          label={navigationCopy.conversationTitle}
          aria-label={navigationCopy.newConversationTitle}
          value={title}
          disabled={generating || saving}
          sx={{ '& .MuiOutlinedInput-root': { borderRadius: 1.5 } }}
          onChange={(event) => onTitleChange(event.target.value)}
          onFocus={(event) => event.target.select()}
          onKeyDown={(event) => {
            if (
              event.key === 'Enter' &&
              !event.nativeEvent.isComposing &&
              !generating &&
              !saving &&
              title.trim()
            ) {
              event.preventDefault()
              void save()
            }
          }}
        />
        {onGenerateTitle && (
          <Box sx={{ mt: 1.5 }}>
            <Tooltip title={generateTitleDisabledReason ?? ''}>
              <span>
                <Button
                  size="small"
                  disabled={generating || saving || Boolean(generateTitleDisabledReason)}
                  onClick={() => void generateTitle()}
                  startIcon={
                    generating ? (
                      <CircularProgress
                        size={15}
                        color="inherit"
                        aria-label={navigationCopy.generatingTitle}
                      />
                    ) : (
                      <TbSparkles size={17} aria-hidden />
                    )
                  }
                  sx={{ textTransform: 'none' }}
                >
                  {navigationCopy.generateTitleWithAI}
                </Button>
              </span>
            </Tooltip>
            {generationError && (
              <Typography role="alert" color="error" sx={{ mt: 0.5, fontSize: '0.8125rem' }}>
                {generationError}
              </Typography>
            )}
          </Box>
        )}
        {saveError && (
          <Typography role="alert" color="error" sx={{ mt: 0.5, fontSize: '0.8125rem' }}>
            {saveError}
          </Typography>
        )}
      </DialogContent>
      <DialogActions sx={{ px: 3, pt: 1, pb: 2.5, gap: 1 }}>
        <Button variant="outlined" onClick={close} sx={{ minWidth: 76 }}>
          {navigationCopy.cancel}
        </Button>
        <Button
          variant="contained"
          disabled={generating || saving || !title.trim()}
          onClick={() => void save()}
          sx={{ minWidth: 76 }}
        >
          {navigationCopy.save}
        </Button>
      </DialogActions>
    </Dialog>
  )
}
