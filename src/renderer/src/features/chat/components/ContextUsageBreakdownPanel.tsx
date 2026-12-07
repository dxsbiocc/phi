import { chatCopy } from '../lib/chatCopy'
import { useUiLanguage } from '../../../lib/i18n'
import { alpha, Box, Button, IconButton, Typography } from '@mui/material'
import type { ContextUsageSnapshot } from '../../../../../shared/contextUsageTypes'
import { PhiIcons } from '../../../icons'
import { contextUsageCategories } from '../lib/contextUsageBreakdown'
import { contextUsagePresentation, formatTokens } from '../lib/contextUsagePresentation'

function ContextCompactButton({
  compacting,
  disabled,
  onCompact
}: {
  compacting: boolean
  disabled: boolean
  onCompact: () => void
}): React.JSX.Element {
  return (
    <Button
      type="button"
      fullWidth
      data-phi-context-compact="true"
      aria-label={chatCopy.compactTheCurrentConversationContext}
      aria-busy={compacting || undefined}
      disabled={disabled || compacting}
      onClick={onCompact}
      startIcon={<PhiIcons.action.compact size={16} aria-hidden />}
      sx={(theme) => {
        const isDark = theme.palette.mode === 'dark'
        return {
          mt: 2,
          minHeight: 38,
          py: 0.875,
          px: 1.5,
          borderRadius: 1.5,
          fontWeight: 500,
          color: 'text.primary',
          bgcolor: alpha(theme.palette.text.primary, isDark ? 0.08 : 0.05),
          border: 1,
          borderColor: alpha(theme.palette.text.primary, 0.08),
          '&:hover': {
            bgcolor: alpha(theme.palette.text.primary, isDark ? 0.14 : 0.09),
            borderColor: alpha(theme.palette.text.primary, 0.14)
          },
          '&.Mui-disabled': {
            color: 'text.disabled',
            bgcolor: alpha(theme.palette.text.primary, isDark ? 0.05 : 0.035),
            borderColor: alpha(theme.palette.text.primary, 0.06)
          }
        }
      }}
    >
      {compacting ? chatCopy.compacting : chatCopy.compactContext}
    </Button>
  )
}

export function ContextUsageBreakdownPanel({
  usage,
  loading,
  compacting = false,
  compactDisabled = false,
  onCompact,
  onClose
}: {
  usage: ContextUsageSnapshot | null
  loading: boolean
  compacting?: boolean
  compactDisabled?: boolean
  onCompact?: () => void
  onClose?: () => void
}): React.JSX.Element {
  useUiLanguage()
  const presentation = contextUsagePresentation(usage, loading)
  const categories = contextUsageCategories(usage)
  const barDenominator = usage ? Math.max(usage.contextWindow, usage.tokens) : 1
  const freeTokens = usage ? Math.max(0, usage.contextWindow - usage.tokens) : 0
  const freePercent = usage ? (freeTokens / usage.contextWindow) * 100 : 0
  const largestId = categories.find((category) => category.tokens > 0)?.id

  return (
    <Box
      data-phi-context-breakdown-panel="true"
      sx={{
        width: 'min(340px, calc(100vw - 40px))',
        maxWidth: 'calc(100vw - 40px)',
        p: 2,
        border: 1,
        borderColor: 'divider',
        borderRadius: 2,
        bgcolor: 'background.paper',
        color: 'text.primary',
        boxShadow: 8
      }}
    >
      <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', mb: 1.5 }}>
        <Typography variant="subtitle1" sx={{ fontWeight: 600 }}>
          {chatCopy.contextUsage}
        </Typography>
        {onClose && (
          <IconButton
            size="small"
            aria-label={chatCopy.closeContextDetails}
            onClick={onClose}
            sx={{ ml: 1 }}
          >
            <PhiIcons.action.close size={16} />
          </IconButton>
        )}
      </Box>
      <Box sx={{ display: 'flex', justifyContent: 'space-between', gap: 2, mb: 1 }}>
        <Typography variant="body2" color="text.secondary">
          {usage ? chatCopy.valueUsed(Math.round(usage.percent)) : presentation.label}
        </Typography>
        {usage && (
          <Typography variant="body2" color="text.secondary" sx={{ whiteSpace: 'nowrap' }}>
            {formatTokens(usage.tokens)} / {formatTokens(usage.contextWindow)} tokens
          </Typography>
        )}
      </Box>
      {usage && (
        <Box
          aria-label={chatCopy.contextUsageByCategory}
          sx={{
            display: 'flex',
            width: '100%',
            height: 8,
            overflow: 'hidden',
            borderRadius: 4,
            bgcolor: 'action.hover',
            mb: 1.5
          }}
        >
          {categories.length > 0 ? (
            categories.map((category) =>
              category.tokens > 0 ? (
                <Box
                  key={category.id}
                  title={`${category.label} ${formatTokens(category.tokens)} tokens`}
                  data-phi-context-segment={category.id}
                  sx={{
                    width: `${(category.tokens / barDenominator) * 100}%`,
                    minWidth: 2,
                    bgcolor: category.color,
                    flexShrink: 0
                  }}
                />
              ) : null
            )
          ) : (
            <Box sx={{ width: `${presentation.progress ?? 0}%`, bgcolor: 'text.disabled' }} />
          )}
          {freeTokens > 0 && <Box sx={{ flex: 1, bgcolor: 'action.selected' }} />}
        </Box>
      )}
      {categories.length > 0 ? (
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.75 }}>
          {categories.map((category) => (
            <Box
              key={category.id}
              data-phi-context-category={category.id}
              sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}
            >
              <Box
                sx={{
                  width: 12,
                  height: 12,
                  flexShrink: 0,
                  borderRadius: 0.5,
                  bgcolor: category.color
                }}
              />
              <Typography
                variant="body2"
                sx={{ flex: 1, minWidth: 0, fontWeight: category.id === largestId ? 700 : 400 }}
              >
                {category.label}
                {category.id === largestId ? chatCopy.largest : ''}
              </Typography>
              <Typography
                variant="body2"
                color="text.secondary"
                sx={{ fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}
              >
                {formatTokens(category.tokens)} · {category.windowPercent.toFixed(1)}%
              </Typography>
            </Box>
          ))}
          <Box
            title={chatCopy.unusedCapacityIncludesTheAutoCompactionReserve}
            sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}
          >
            <Box
              sx={{
                width: 12,
                height: 12,
                flexShrink: 0,
                borderRadius: 0.5,
                bgcolor: 'action.disabledBackground'
              }}
            />
            <Typography variant="body2" sx={{ flex: 1, minWidth: 0 }}>
              {chatCopy.unusedCapacity}
            </Typography>
            <Typography
              variant="body2"
              color="text.secondary"
              sx={{ fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}
            >
              {formatTokens(freeTokens)} · {freePercent.toFixed(1)}%
            </Typography>
          </Box>
          {usage?.deferredMcpTokens !== undefined && usage.deferredMcpTokens > 0 && (
            <Box
              data-phi-context-deferred-mcp="true"
              title={chatCopy.potentialFullSchemaOverheadIsExcludedFromCurrentUsageCatalog}
              sx={{
                display: 'flex',
                alignItems: 'center',
                gap: 1,
                minWidth: 0,
                pt: 0.75,
                borderTop: 1,
                borderColor: 'divider'
              }}
            >
              <Box
                sx={{
                  width: 12,
                  height: 12,
                  flexShrink: 0,
                  borderRadius: 0.5,
                  bgcolor: 'text.disabled'
                }}
              />
              <Typography variant="body2" sx={{ flex: 1, minWidth: 0 }}>
                {chatCopy.mCPToolsNotInjected}
              </Typography>
              <Typography
                variant="body2"
                color="text.secondary"
                sx={{ fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}
              >
                {formatTokens(usage.deferredMcpTokens)} · —
              </Typography>
            </Box>
          )}
        </Box>
      ) : (
        <Typography variant="body2" color="text.secondary">
          {usage
            ? chatCopy.theCurrentRuntimeProvidesTotalsOnlyCategoryDetailsAreUnavailable
            : presentation.detail}
        </Typography>
      )}
      {onCompact && (
        <ContextCompactButton
          compacting={compacting}
          disabled={compactDisabled}
          onCompact={onCompact}
        />
      )}
    </Box>
  )
}
