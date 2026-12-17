import { Box } from '@mui/material'
import { TbCpu, TbDeviceDesktop } from 'react-icons/tb'

const remoteColors = ['#166F86', '#7358A6', '#A85D3F', '#3D719C', '#91624F']

function remoteColor(label: string): string {
  const hash = [...label.toLocaleLowerCase()].reduce(
    (value, character) => (Math.imul(value, 31) + (character.codePointAt(0) ?? 0)) >>> 0,
    0
  )
  return remoteColors[hash % remoteColors.length]
}

export function RuntimeServerBadge({
  kind,
  label
}: {
  kind: 'local' | 'ssh'
  label: string
}): React.JSX.Element {
  return (
    <Box
      aria-hidden="true"
      data-phi-runtime-server-badge={kind}
      sx={{
        width: 36,
        height: 36,
        mr: 1.25,
        borderRadius: 1,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        bgcolor: kind === 'local' ? 'primary.main' : remoteColor(label),
        color: kind === 'local' ? 'primary.contrastText' : '#fff',
        flexShrink: 0
      }}
    >
      {kind === 'local' ? <TbDeviceDesktop size={21} /> : <TbCpu size={21} />}
    </Box>
  )
}
