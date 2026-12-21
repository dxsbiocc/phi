import { useState } from 'react'
import { useUiLanguage } from '../../../lib/i18n'
import { remoteSetupCopy } from '../lib/remoteSetupCopy'
import { Box, MenuItem, Stack, TextField, Typography } from '@mui/material'

import {
  CONDA_MIRROR_PRESETS,
  DOCKER_REGISTRY_MIRROR_PRESETS,
  QUAY_REGISTRY_MIRROR_PRESETS,
  WRAPPER_MIRROR_DIRECT,
  type WrapperMirrorPreset
} from '../../../../../shared/wrapperMirrorTypes'
import { isBatchController } from '../../../../../shared/wrapperRemoteTypes'
import type { HpcDraft } from '../lib/remoteHpcDraft'

interface Props {
  value: HpcDraft
  onChange: (next: HpcDraft) => void
  advancedOnly?: boolean
  recommendedController?: 'login' | 'batch'
  recommendedControllerReason?: string
}

function HpcControllerFields({
  value,
  onChange,
  recommendedController,
  recommendedControllerReason,
  monoInput
}: {
  value: HpcDraft
  onChange: (next: HpcDraft) => void
  recommendedController?: 'login' | 'batch'
  recommendedControllerReason?: string
  monoInput: Record<string, unknown>
}): React.JSX.Element | null {
  const slurm = value.scheduler === 'slurm'
  const isCluster = value.scheduler !== 'local'
  if (!isCluster) return null
  const batchControllerValue: HpcDraft['controller'] = slurm ? 'sbatch' : 'batch'
  const normalizedController: HpcDraft['controller'] = isBatchController(value.controller)
    ? batchControllerValue
    : 'login'
  const batchLabel = slurm
    ? remoteSetupCopy.submitAsSlurmJob
    : remoteSetupCopy.submitAsClusterBatchJob(value.scheduler.toUpperCase())
  const controllerHelp =
    recommendedControllerReason ??
    (normalizedController === 'login'
      ? remoteSetupCopy.loginControllerHelp
      : slurm
        ? remoteSetupCopy.slurmControllerHelp
        : remoteSetupCopy.clusterControllerHelp)
  return (
    <>
      <TextField
        select
        size="small"
        fullWidth
        label={remoteSetupCopy.nextflowControllerLocation}
        value={normalizedController}
        onChange={(event) =>
          onChange({ ...value, controller: event.target.value as HpcDraft['controller'] })
        }
        helperText={controllerHelp}
      >
        <MenuItem value="login">
          {remoteSetupCopy.loginNodeBackground}
          {recommendedController === 'login' ? remoteSetupCopy.recommendedSuffix : ''}
        </MenuItem>
        <MenuItem value={batchControllerValue}>
          {batchLabel}
          {recommendedController === 'batch' ? remoteSetupCopy.recommendedSuffix : ''}
        </MenuItem>
      </TextField>
      {isBatchController(value.controller) && (
        <TextField
          size="small"
          fullWidth
          label={
            slurm ? remoteSetupCopy.controllerSbatchOptions : remoteSetupCopy.controllerBatchOptions
          }
          value={value.controllerOptions}
          onChange={(event) => onChange({ ...value, controllerOptions: event.target.value })}
          placeholder={slurm ? '--time=7-00:00:00 --mem=8G' : '-l walltime=48:00:00'}
          sx={monoInput}
        />
      )}
    </>
  )
}

function HpcSchedulerRuntimeRow({
  value,
  onChange
}: {
  value: HpcDraft
  onChange: (next: HpcDraft) => void
}): React.JSX.Element {
  const slurm = value.scheduler === 'slurm'
  const isCluster = value.scheduler !== 'local'
  const tasksHelp = slurm
    ? remoteSetupCopy.slurmTasksHelp
    : isCluster
      ? remoteSetupCopy.clusterTasksHelp
      : remoteSetupCopy.directTasksHelp
  return (
    <Stack direction="row" spacing={1.5}>
      <TextField
        select
        size="small"
        fullWidth
        label={remoteSetupCopy.scheduler}
        value={value.scheduler}
        onChange={(event) => {
          const nextScheduler = event.target.value as HpcDraft['scheduler']
          const nextController: HpcDraft['controller'] =
            nextScheduler === 'local'
              ? 'login'
              : isBatchController(value.controller)
                ? nextScheduler === 'slurm'
                  ? 'sbatch'
                  : 'batch'
                : value.controller
          onChange({ ...value, scheduler: nextScheduler, controller: nextController })
        }}
        helperText={tasksHelp}
      >
        <MenuItem value="slurm">{remoteSetupCopy.slurmCluster}</MenuItem>
        <MenuItem value="pbspro">{remoteSetupCopy.pbsProCluster}</MenuItem>
        <MenuItem value="pbs">{remoteSetupCopy.pbsTorqueCluster}</MenuItem>
        <MenuItem value="lsf">{remoteSetupCopy.lsfCluster}</MenuItem>
        <MenuItem value="sge">{remoteSetupCopy.sgeCluster}</MenuItem>
        <MenuItem value="local">{remoteSetupCopy.runDirectlyOnHost}</MenuItem>
      </TextField>
      <TextField
        select
        size="small"
        fullWidth
        label={remoteSetupCopy.softwareEnvironment}
        value={value.runtime}
        onChange={(event) =>
          onChange({ ...value, runtime: event.target.value as HpcDraft['runtime'] })
        }
      >
        <MenuItem value="singularity">Singularity / Apptainer</MenuItem>
        <MenuItem value="conda">Conda</MenuItem>
        <MenuItem value="docker">Docker</MenuItem>
      </TextField>
    </Stack>
  )
}

function HpcClusterQueueFields({
  value,
  onChange,
  monoInput
}: {
  value: HpcDraft
  onChange: (next: HpcDraft) => void
  monoInput: Record<string, unknown>
}): React.JSX.Element | null {
  if (value.scheduler === 'local') return null
  const slurm = value.scheduler === 'slurm'
  return (
    <>
      <Stack direction="row" spacing={1.5}>
        <TextField
          size="small"
          fullWidth
          label={remoteSetupCopy.queuePartition}
          value={value.queue}
          onChange={(event) => onChange({ ...value, queue: event.target.value })}
          placeholder={remoteSetupCopy.defaultQueueHelp}
        />
        <TextField
          size="small"
          fullWidth
          label={remoteSetupCopy.account}
          value={value.account}
          onChange={(event) => onChange({ ...value, account: event.target.value })}
        />
      </Stack>
      <Stack direction="row" spacing={1.5}>
        <TextField
          size="small"
          fullWidth
          label={slurm ? remoteSetupCopy.extraSbatchOptions : remoteSetupCopy.extraClusterOptions}
          value={value.clusterOptions}
          onChange={(event) => onChange({ ...value, clusterOptions: event.target.value })}
          placeholder="--qos=normal"
          sx={monoInput}
        />
        <TextField
          size="small"
          label={remoteSetupCopy.maxQueuedJobs}
          value={value.queueSize}
          onChange={(event) => onChange({ ...value, queueSize: event.target.value })}
          placeholder={remoteSetupCopy.unlimited}
          sx={{ minWidth: 150 }}
        />
      </Stack>
    </>
  )
}

const REMOTE_MIRROR_CUSTOM = '__custom__'

function RemoteMirrorOverrideField({
  label,
  value,
  presets,
  placeholder,
  monoInput,
  onChange
}: {
  label: string
  value: string
  presets: readonly WrapperMirrorPreset[]
  placeholder: string
  monoInput: Record<string, unknown>
  onChange: (next: string) => void
}): React.JSX.Element {
  const trimmed = value.trim()
  const isKnown =
    !trimmed ||
    trimmed === WRAPPER_MIRROR_DIRECT ||
    presets.some((preset) => preset.value === trimmed)
  const [customForValue, setCustomForValue] = useState<string | null>(null)
  const isCustom = !isKnown || customForValue === trimmed
  return (
    <Stack spacing={1}>
      <TextField
        select
        size="small"
        fullWidth
        label={label}
        value={isCustom ? REMOTE_MIRROR_CUSTOM : trimmed}
        onChange={(event) => {
          const next = event.target.value
          if (next === REMOTE_MIRROR_CUSTOM) {
            setCustomForValue(trimmed)
            return
          }
          setCustomForValue(null)
          onChange(next)
        }}
      >
        <MenuItem value="">{remoteSetupCopy.mirrorInheritGlobal}</MenuItem>
        <MenuItem value={WRAPPER_MIRROR_DIRECT}>{remoteSetupCopy.mirrorDirectOfficial}</MenuItem>
        {presets.map((preset) => (
          <MenuItem key={preset.value} value={preset.value}>
            {preset.label}
          </MenuItem>
        ))}
        <MenuItem value={REMOTE_MIRROR_CUSTOM}>{remoteSetupCopy.mirrorCustomOption}</MenuItem>
      </TextField>
      {isCustom && (
        <TextField
          size="small"
          fullWidth
          value={value}
          onChange={(event) => onChange(event.target.value)}
          placeholder={placeholder}
          sx={monoInput}
        />
      )}
    </Stack>
  )
}

/** Site-specific scheduler, controller and runtime settings for one project binding. */
export function WrapperHpcSettingsFields({
  value,
  onChange,
  advancedOnly = false,
  recommendedController,
  recommendedControllerReason
}: Props): React.JSX.Element {
  useUiLanguage()
  const monoInput = {
    '& input, & textarea': { fontFamily: 'var(--font-mono)', fontSize: '0.8rem' }
  }
  return (
    <Stack spacing={2}>
      {!advancedOnly && (
        <Box>
          <Typography variant="subtitle2">{remoteSetupCopy.executionMode}</Typography>
          <Typography variant="caption" color="text.secondary">
            {remoteSetupCopy.nextflowBackgroundHelp}
          </Typography>
        </Box>
      )}
      <HpcControllerFields
        value={value}
        onChange={onChange}
        recommendedController={recommendedController}
        recommendedControllerReason={recommendedControllerReason}
        monoInput={monoInput}
      />
      {!advancedOnly && <HpcSchedulerRuntimeRow value={value} onChange={onChange} />}
      <HpcClusterQueueFields value={value} onChange={onChange} monoInput={monoInput} />
      {value.runtime === 'singularity' && (
        <TextField
          size="small"
          fullWidth
          label={remoteSetupCopy.singularityCacheDirectory}
          value={value.singularityCacheDir}
          onChange={(event) => onChange({ ...value, singularityCacheDir: event.target.value })}
          placeholder="/shared/lab/singularity"
          sx={monoInput}
        />
      )}
      <TextField
        size="small"
        fullWidth
        label={remoteSetupCopy.nextflowPath}
        value={value.nextflowBin}
        onChange={(event) => onChange({ ...value, nextflowBin: event.target.value })}
        placeholder={remoteSetupCopy.nextflowPathHelp}
        sx={monoInput}
      />
      <TextField
        size="small"
        fullWidth
        multiline
        minRows={2}
        label={remoteSetupCopy.setupCommands}
        value={value.setupText}
        onChange={(event) => onChange({ ...value, setupText: event.target.value })}
        placeholder={'module load java\nmodule load nextflow'}
        helperText={remoteSetupCopy.setupCommandsHelp}
        sx={monoInput}
      />
      <TextField
        size="small"
        fullWidth
        multiline
        minRows={2}
        label={remoteSetupCopy.additionalNextflowConfiguration}
        value={value.nextflowConfig}
        onChange={(event) => onChange({ ...value, nextflowConfig: event.target.value })}
        placeholder={"process.conda = '/shared/envs/rnaseq'"}
        helperText={remoteSetupCopy.nextflowConfigurationHelp}
        sx={monoInput}
      />
      <Stack spacing={1.25}>
        <Box>
          <Typography variant="subtitle2">{remoteSetupCopy.mirrorOverridesTitle}</Typography>
          <Typography variant="caption" color="text.secondary">
            {remoteSetupCopy.mirrorOverridesHelp}
          </Typography>
        </Box>
        <RemoteMirrorOverrideField
          label={remoteSetupCopy.dockerHubMirror}
          value={value.dockerRegistryMirror}
          presets={DOCKER_REGISTRY_MIRROR_PRESETS}
          placeholder="docker.m.daocloud.io"
          monoInput={monoInput}
          onChange={(dockerRegistryMirror) => onChange({ ...value, dockerRegistryMirror })}
        />
        <RemoteMirrorOverrideField
          label={remoteSetupCopy.quayMirror}
          value={value.quayRegistryMirror}
          presets={QUAY_REGISTRY_MIRROR_PRESETS}
          placeholder="quay.m.daocloud.io"
          monoInput={monoInput}
          onChange={(quayRegistryMirror) => onChange({ ...value, quayRegistryMirror })}
        />
        <RemoteMirrorOverrideField
          label={remoteSetupCopy.condaMirror}
          value={value.condaMirrorBaseUrl}
          presets={CONDA_MIRROR_PRESETS}
          placeholder="https://mirrors.tuna.tsinghua.edu.cn/anaconda/cloud"
          monoInput={monoInput}
          onChange={(condaMirrorBaseUrl) => onChange({ ...value, condaMirrorBaseUrl })}
        />
      </Stack>
    </Stack>
  )
}
