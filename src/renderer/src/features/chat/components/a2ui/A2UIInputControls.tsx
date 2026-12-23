import {
  Box,
  Checkbox,
  FormControl,
  FormControlLabel,
  FormGroup,
  FormHelperText,
  FormLabel,
  MenuItem,
  Radio,
  RadioGroup,
  Select as MuiSelect,
  Slider as MuiSlider,
  Stack,
  Switch as MuiSwitch,
  TextField as MuiTextField,
  Typography
} from '@mui/material'
import type React from 'react'
import { memo, useId, useMemo } from 'react'
import type {
  A2UICheckboxGroupNode,
  A2UIDataValue,
  A2UISelectNode,
  A2UISelectOption,
  A2UISliderNode,
  A2UISwitchNode,
  A2UITextFieldNode
} from '../../../../../../shared/a2uiTypes'
import { A2UI_MAX_USER_INPUT_LENGTH } from '../../../../../../shared/kernel-protocol/a2ui-guards'
import { useUiLanguage } from '../../../../lib/i18n'
import {
  formatA2UIFieldError,
  getCachedNodeAllowedSet,
  sanitizeAllowedA2UIStringList,
  sanitizeSelectA2UIValue,
  sanitizeSliderValue,
  type A2UIFieldError
} from '../../lib/a2uiModel'
import { chatCopy } from '../../lib/chatCopy'

export type A2UIRenderMode = 'interactive' | 'readonly'

type ControlBaseProps = {
  mode: A2UIRenderMode
  error?: A2UIFieldError
  onChange: (bindPath: string, value: A2UIDataValue) => void
}

const FIELD_LABEL_SX = {
  display: 'block',
  fontSize: '0.8125rem',
  fontWeight: 600,
  lineHeight: 1.4,
  mb: 0.75,
  color: 'text.primary'
} as const

const FIELD_LABEL_ERROR_SX = {
  ...FIELD_LABEL_SX,
  color: 'error.main'
} as const

const INPUT_CONTROL_SX = {
  '& .MuiOutlinedInput-root': {
    minHeight: 40,
    borderRadius: 1.25,
    fontSize: '0.875rem'
  },
  '& .MuiOutlinedInput-input': {
    py: 1,
    px: 1.5
  },
  '& .MuiSelect-select': {
    display: 'flex',
    alignItems: 'center',
    minHeight: '22px !important',
    py: '9px !important',
    px: '12px !important'
  }
} as const

const HELPER_TEXT_SX = { mx: 0.25, mt: 0.5, lineHeight: 1.4 } as const

function A2UIFieldLabel({
  label,
  required,
  error,
  htmlFor
}: {
  label: string
  required?: boolean
  error?: boolean
  htmlFor?: string
}): React.JSX.Element {
  return (
    <FormLabel htmlFor={htmlFor} sx={error ? FIELD_LABEL_ERROR_SX : FIELD_LABEL_SX}>
      {label}
      {required ? ' *' : ''}
    </FormLabel>
  )
}

function A2UIOptionCardLabel({ option }: { option: A2UISelectOption }): React.JSX.Element {
  return (
    <Box sx={{ py: option.description ? 0.5 : 0.25, minWidth: 0 }}>
      <Typography variant="body2" sx={{ fontWeight: 600, lineHeight: 1.4 }}>
        {option.label}
      </Typography>
      {option.description ? (
        <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.15 }}>
          {option.description}
        </Typography>
      ) : null}
    </Box>
  )
}

const OPTION_CARD_BASE_SX = {
  minHeight: 40,
  display: 'flex',
  alignItems: 'center',
  border: '1px solid',
  borderRadius: 1.25,
  px: 1.25,
  py: 0.35,
  transition: 'border-color 120ms ease, background-color 120ms ease'
} as const

const OPTION_CARD_ACTIVE_SX = {
  ...OPTION_CARD_BASE_SX,
  borderColor: 'primary.main',
  bgcolor: 'action.selected'
} as const

const OPTION_CARD_INACTIVE_SX = {
  ...OPTION_CARD_BASE_SX,
  borderColor: 'divider',
  bgcolor: 'background.paper'
} as const

function A2UIOptionCardBox({
  active,
  children
}: {
  active: boolean
  children: React.ReactNode
}): React.JSX.Element {
  return <Box sx={active ? OPTION_CARD_ACTIVE_SX : OPTION_CARD_INACTIVE_SX}>{children}</Box>
}

export const A2UITextFieldControl = memo(function A2UITextFieldControl({
  node,
  value,
  mode,
  error,
  onChange
}: ControlBaseProps & {
  node: A2UITextFieldNode
  value: unknown
}): React.JSX.Element {
  useUiLanguage()
  const inputId = useId()
  const errorText = formatA2UIFieldError(error)
  const displayValue = value === undefined || value === null ? '' : String(value)
  const isNumber = node.inputType === 'number'

  return (
    <FormControl fullWidth error={Boolean(errorText)} disabled={mode === 'readonly'}>
      <A2UIFieldLabel
        htmlFor={inputId}
        label={node.label}
        required={node.required}
        error={Boolean(errorText)}
      />
      <MuiTextField
        id={inputId}
        fullWidth
        size="small"
        type="text"
        required={Boolean(node.required)}
        disabled={mode === 'readonly'}
        placeholder={node.placeholder}
        value={displayValue}
        error={Boolean(errorText)}
        sx={INPUT_CONTROL_SX}
        onChange={(event) => {
          const raw = event.target.value
          onChange(node.bindPath, raw.includes('\0') ? raw.replace(/\0/gu, '') : raw)
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
            event.preventDefault()
            event.stopPropagation()
          }
        }}
        slotProps={{
          htmlInput: {
            inputMode: isNumber ? 'decimal' : 'text',
            maxLength: A2UI_MAX_USER_INPUT_LENGTH
          }
        }}
      />
      {errorText || node.helperText ? (
        <FormHelperText sx={HELPER_TEXT_SX}>{errorText ?? node.helperText}</FormHelperText>
      ) : null}
    </FormControl>
  )
})

export const A2UISliderControl = memo(function A2UISliderControl({
  node,
  value,
  mode,
  onChange
}: ControlBaseProps & {
  node: A2UISliderNode
  value: unknown
}): React.JSX.Element {
  useUiLanguage()
  const numericValue = sanitizeSliderValue(node, value)
  const formattedValue = node.unit ? `${numericValue} ${node.unit}` : String(numericValue)

  return (
    <Box>
      <Box
        sx={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 1,
          mb: 0.5
        }}
      >
        <Typography sx={{ fontSize: '0.8125rem', fontWeight: 600, lineHeight: 1.4 }}>
          {node.label}
        </Typography>
        <Typography
          variant="caption"
          color="primary"
          sx={{
            fontWeight: 700,
            fontFamily: 'var(--font-mono)',
            px: 0.75,
            py: 0.15,
            borderRadius: 1,
            bgcolor: 'action.hover'
          }}
        >
          {formattedValue}
        </Typography>
      </Box>
      <Box sx={{ px: 0.75 }}>
        <MuiSlider
          size="small"
          disabled={mode === 'readonly'}
          min={node.min}
          max={node.max}
          step={node.step}
          value={numericValue}
          aria-label={node.label}
          onChange={(_, next) => {
            if (typeof next === 'number') onChange(node.bindPath, sanitizeSliderValue(node, next))
          }}
        />
      </Box>
      {node.helperText ? (
        <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.25 }}>
          {node.helperText}
        </Typography>
      ) : null}
    </Box>
  )
})

function A2UIRadioSelectControl({
  node,
  selected,
  mode,
  errorText,
  onChange
}: {
  node: A2UISelectNode
  selected: string
  mode: A2UIRenderMode
  errorText: string | undefined
  onChange: (bindPath: string, value: A2UIDataValue) => void
}): React.JSX.Element {
  return (
    <FormControl
      component="fieldset"
      error={Boolean(errorText)}
      disabled={mode === 'readonly'}
      fullWidth
    >
      <A2UIFieldLabel label={node.label} required={node.required} error={Boolean(errorText)} />
      <RadioGroup
        value={selected}
        onChange={(event) => onChange(node.bindPath, event.target.value)}
      >
        <Stack spacing={1}>
          {node.options.map((opt) => (
            <A2UIOptionCardBox key={opt.value} active={selected === opt.value}>
              <FormControlLabel
                value={opt.value}
                control={
                  <Radio
                    size="small"
                    sx={{ py: 0.5, pr: 1 }}
                    onClick={() => {
                      if (!node.required && mode !== 'readonly' && selected === opt.value) {
                        onChange(node.bindPath, '')
                      }
                    }}
                  />
                }
                label={<A2UIOptionCardLabel option={opt} />}
                sx={{ alignItems: opt.description ? 'flex-start' : 'center', m: 0, width: '100%' }}
              />
            </A2UIOptionCardBox>
          ))}
        </Stack>
      </RadioGroup>
      {errorText || node.helperText ? (
        <FormHelperText sx={HELPER_TEXT_SX}>{errorText ?? node.helperText}</FormHelperText>
      ) : null}
    </FormControl>
  )
}

export const A2UISelectControl = memo(function A2UISelectControl({
  node,
  value,
  mode,
  error,
  onChange
}: ControlBaseProps & {
  node: A2UISelectNode
  value: unknown
}): React.JSX.Element {
  useUiLanguage()
  const labelId = useId()
  const errorText = formatA2UIFieldError(error)
  const selected = sanitizeSelectA2UIValue(node, value, getCachedNodeAllowedSet(node))
  const labelByValue = useMemo(
    () => new Map(node.options.map((opt) => [opt.value, opt.label])),
    [node.options]
  )

  if (node.presentation === 'radio') {
    return (
      <A2UIRadioSelectControl
        node={node}
        selected={selected}
        mode={mode}
        errorText={errorText}
        onChange={onChange}
      />
    )
  }

  return (
    <FormControl
      fullWidth
      size="small"
      error={Boolean(errorText)}
      disabled={mode === 'readonly'}
      sx={INPUT_CONTROL_SX}
    >
      <FormLabel id={labelId} sx={errorText ? FIELD_LABEL_ERROR_SX : FIELD_LABEL_SX}>
        {node.label}
        {node.required ? ' *' : ''}
      </FormLabel>
      <MuiSelect
        labelId={labelId}
        value={selected}
        displayEmpty
        inputProps={{ 'aria-label': node.label }}
        renderValue={(val) => {
          const matchedLabel = typeof val === 'string' ? labelByValue.get(val) : undefined
          if (matchedLabel !== undefined) return matchedLabel
          return (
            <Typography component="span" variant="body2" color="text.disabled">
              {chatCopy.selectionNeeded}
            </Typography>
          )
        }}
        onChange={(event) => onChange(node.bindPath, String(event.target.value))}
      >
        {!node.required && selected !== '' ? (
          <MenuItem value="">
            <Typography variant="body2" color="text.secondary">
              —
            </Typography>
          </MenuItem>
        ) : null}
        {node.options.map((opt) => (
          <MenuItem key={opt.value} value={opt.value}>
            <A2UIOptionCardLabel option={opt} />
          </MenuItem>
        ))}
      </MuiSelect>
      {errorText || node.helperText ? (
        <FormHelperText sx={HELPER_TEXT_SX}>{errorText ?? node.helperText}</FormHelperText>
      ) : null}
    </FormControl>
  )
})

export const A2UICheckboxGroupControl = memo(function A2UICheckboxGroupControl({
  node,
  value,
  mode,
  error,
  onChange
}: ControlBaseProps & {
  node: A2UICheckboxGroupNode
  value: unknown
}): React.JSX.Element {
  useUiLanguage()
  const errorText = formatA2UIFieldError(error)
  const selected = useMemo(
    () => sanitizeAllowedA2UIStringList(value, getCachedNodeAllowedSet(node)),
    [node, value]
  )
  const selectedSet = useMemo(() => new Set(selected), [selected])

  const toggleOption = (optValue: string): void => {
    const next = selectedSet.has(optValue)
      ? selected.filter((item) => item !== optValue)
      : [...selected, optValue]
    onChange(node.bindPath, next)
  }

  return (
    <FormControl
      component="fieldset"
      error={Boolean(errorText)}
      disabled={mode === 'readonly'}
      fullWidth
    >
      <A2UIFieldLabel label={node.label} required={node.required} error={Boolean(errorText)} />
      <FormGroup>
        <Stack spacing={1}>
          {node.options.map((opt) => {
            const checked = selectedSet.has(opt.value)
            return (
              <A2UIOptionCardBox key={opt.value} active={checked}>
                <FormControlLabel
                  control={
                    <Checkbox
                      size="small"
                      sx={{ py: 0.5, pr: 1 }}
                      checked={checked}
                      onChange={() => toggleOption(opt.value)}
                    />
                  }
                  label={<A2UIOptionCardLabel option={opt} />}
                  sx={{
                    alignItems: opt.description ? 'flex-start' : 'center',
                    m: 0,
                    width: '100%'
                  }}
                />
              </A2UIOptionCardBox>
            )
          })}
        </Stack>
      </FormGroup>
      {errorText || node.helperText ? (
        <FormHelperText sx={HELPER_TEXT_SX}>{errorText ?? node.helperText}</FormHelperText>
      ) : null}
    </FormControl>
  )
})

export const A2UISwitchControl = memo(function A2UISwitchControl({
  node,
  value,
  mode,
  onChange
}: ControlBaseProps & {
  node: A2UISwitchNode
  value: unknown
}): React.JSX.Element {
  useUiLanguage()
  const checked = Boolean(value)
  return (
    <Box
      sx={{
        minHeight: 40,
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'center',
        px: 1.25,
        py: 0.75,
        border: '1px solid',
        borderColor: 'divider',
        borderRadius: 1.25,
        bgcolor: 'background.paper'
      }}
    >
      <FormControlLabel
        disabled={mode === 'readonly'}
        control={
          <MuiSwitch
            size="small"
            checked={checked}
            onChange={(event) => onChange(node.bindPath, event.target.checked)}
          />
        }
        label={
          <Box sx={{ ml: 0.5 }}>
            <Typography sx={{ fontSize: '0.8125rem', fontWeight: 600, lineHeight: 1.4 }}>
              {node.label}
            </Typography>
            {node.helperText ? (
              <Typography
                variant="caption"
                color="text.secondary"
                sx={{ display: 'block', mt: 0.15 }}
              >
                {node.helperText}
              </Typography>
            ) : null}
          </Box>
        }
        sx={{ alignItems: node.helperText ? 'flex-start' : 'center', m: 0, width: '100%' }}
      />
    </Box>
  )
})
