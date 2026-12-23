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
import { memo, useMemo } from 'react'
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

function A2UIOptionCardLabel({ option }: { option: A2UISelectOption }): React.JSX.Element {
  return (
    <Box sx={{ py: 0.25 }}>
      <Typography variant="body2" sx={{ fontWeight: 600, lineHeight: 1.35 }}>
        {option.label}
      </Typography>
      {option.description ? (
        <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
          {option.description}
        </Typography>
      ) : null}
    </Box>
  )
}

const OPTION_CARD_ACTIVE_SX = {
  border: '1px solid',
  borderColor: 'primary.main',
  borderRadius: 1.25,
  bgcolor: 'action.selected',
  px: 0.75,
  py: 0.25
} as const

const OPTION_CARD_INACTIVE_SX = {
  border: '1px solid',
  borderColor: 'divider',
  borderRadius: 1.25,
  bgcolor: 'background.paper',
  px: 0.75,
  py: 0.25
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
  const errorText = formatA2UIFieldError(error)
  const displayValue = value === undefined || value === null ? '' : String(value)
  const isNumber = node.inputType === 'number'

  return (
    <MuiTextField
      fullWidth
      size="small"
      label={node.label}
      type="text"
      required={Boolean(node.required)}
      disabled={mode === 'readonly'}
      placeholder={node.placeholder}
      value={displayValue}
      error={Boolean(errorText)}
      helperText={errorText ?? node.helperText}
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
    <Box sx={{ px: 0.5 }}>
      <Box
        sx={{
          display: 'flex',
          alignItems: 'baseline',
          justifyContent: 'space-between',
          mb: 0.25
        }}
      >
        <Typography variant="body2" sx={{ fontWeight: 600 }}>
          {node.label}
        </Typography>
        <Typography
          variant="caption"
          color="primary"
          sx={{ fontWeight: 700, fontFamily: 'var(--font-mono)' }}
        >
          {formattedValue}
        </Typography>
      </Box>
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
      {node.helperText ? (
        <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: -0.25 }}>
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
      <FormLabel sx={{ fontSize: '0.85rem', fontWeight: 600, mb: 0.5 }}>
        {node.label}
        {node.required ? ' *' : ''}
      </FormLabel>
      <RadioGroup
        value={selected}
        onChange={(event) => onChange(node.bindPath, event.target.value)}
      >
        <Stack spacing={0.5}>
          {node.options.map((opt) => (
            <A2UIOptionCardBox key={opt.value} active={selected === opt.value}>
              <FormControlLabel
                value={opt.value}
                control={
                  <Radio
                    size="small"
                    onClick={() => {
                      if (!node.required && mode !== 'readonly' && selected === opt.value) {
                        onChange(node.bindPath, '')
                      }
                    }}
                  />
                }
                label={<A2UIOptionCardLabel option={opt} />}
                sx={{ alignItems: 'flex-start', m: 0, width: '100%' }}
              />
            </A2UIOptionCardBox>
          ))}
        </Stack>
      </RadioGroup>
      {errorText || node.helperText ? (
        <FormHelperText>{errorText ?? node.helperText}</FormHelperText>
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
    <FormControl fullWidth size="small" error={Boolean(errorText)} disabled={mode === 'readonly'}>
      <Typography variant="caption" sx={{ fontWeight: 600, mb: 0.35, color: 'text.secondary' }}>
        {node.label}
        {node.required ? ' *' : ''}
      </Typography>
      <MuiSelect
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
        <FormHelperText>{errorText ?? node.helperText}</FormHelperText>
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
      <FormLabel sx={{ fontSize: '0.85rem', fontWeight: 600, mb: 0.5 }}>
        {node.label}
        {node.required ? ' *' : ''}
      </FormLabel>
      <FormGroup>
        <Stack spacing={0.5}>
          {node.options.map((opt) => {
            const checked = selectedSet.has(opt.value)
            return (
              <A2UIOptionCardBox key={opt.value} active={checked}>
                <FormControlLabel
                  control={
                    <Checkbox
                      size="small"
                      checked={checked}
                      onChange={() => toggleOption(opt.value)}
                    />
                  }
                  label={<A2UIOptionCardLabel option={opt} />}
                  sx={{ alignItems: 'flex-start', m: 0, width: '100%' }}
                />
              </A2UIOptionCardBox>
            )
          })}
        </Stack>
      </FormGroup>
      {errorText || node.helperText ? (
        <FormHelperText>{errorText ?? node.helperText}</FormHelperText>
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
    <Box>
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
          <Typography variant="body2" sx={{ fontWeight: 600 }}>
            {node.label}
          </Typography>
        }
        sx={{ m: 0 }}
      />
      {node.helperText ? (
        <Typography variant="caption" color="text.secondary" sx={{ display: 'block', pl: 0.5 }}>
          {node.helperText}
        </Typography>
      ) : null}
    </Box>
  )
})
