import { Box, Button, Typography } from '@mui/material'
import { useState, type ReactNode } from 'react'
import { useUiLanguage } from '../lib/i18n'
import { providerErrorCopy } from '../lib/providerErrorCopy'

export function TechnicalDetailsDisclosure({
  details,
  defaultExpanded = false,
  onToggle
}: {
  details: string
  defaultExpanded?: boolean
  onToggle?: () => void
}): ReactNode {
  useUiLanguage()
  const [open, setOpen] = useState(defaultExpanded)
  return (
    <Box sx={{ mt: 0.75 }}>
      <Button
        size="small"
        variant="text"
        aria-expanded={open}
        onClick={() => {
          setOpen((prev) => !prev)
          onToggle?.()
        }}
        sx={{
          minWidth: 0,
          px: 0,
          py: 0.25,
          fontSize: '0.75rem',
          color: 'text.disabled',
          textTransform: 'none',
          '&:hover': { color: 'text.secondary', backgroundColor: 'transparent' }
        }}
      >
        {open ? providerErrorCopy.hideTechnicalDetails : providerErrorCopy.showTechnicalDetails}
      </Button>
      {open ? (
        <Typography
          variant="caption"
          component="pre"
          data-phi-technical-details="true"
          sx={{
            mt: 0.5,
            mb: 0,
            p: 1,
            borderRadius: 1,
            bgcolor: 'action.hover',
            color: 'text.secondary',
            fontFamily: 'monospace',
            whiteSpace: 'pre-wrap',
            overflowWrap: 'anywhere'
          }}
        >
          {details}
        </Typography>
      ) : null}
    </Box>
  )
}
