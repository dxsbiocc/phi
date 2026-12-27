import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Box, MenuItem, Stack, TextField, Typography } from '@mui/material'
import { useUiLanguage } from '../../../lib/i18n'
import { remoteSetupCopy } from '../lib/remoteSetupCopy'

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

const MONO_INPUT_SX = {
  '& input, & textarea': { fontFamily: 'var(--font-mono)', fontSize: '0.8rem' }
} as const

const QUEUE_SIZE_SX = { minWidth: 150 } as const

type MirrorFieldKey = 'dockerRegistryMirror' | 'quayRegistryMirror' | 'condaMirrorBaseUrl'
type ClusterTextFieldKey = 'queue' | 'account' | 'clusterOptions' | 'queueSize'

const HpcControllerFields = memo(function HpcControllerFields({
  scheduler,
  controller,
  controllerOptions,
  recommendedController,
  recommendedControllerReason,
  onControllerChange,
  onControllerOptionsChange
}: {
  scheduler: HpcDraft['scheduler']
  controller: HpcDraft['controller']
  controllerOptions: string
  recommendedController?: 'login' | 'batch'
  recommendedControllerReason?: string
  onControllerChange: (next: HpcDraft['controller']) => void
  onControllerOptionsChange: (next: string) => void
}): React.JSX.Element | null {
  useUiLanguage()
  const slurm = scheduler === 'slurm'
  const isCluster = scheduler !== 'local'
  if (!isCluster) return null
  const batchControllerValue: HpcDraft['controller'] = slurm ? 'sbatch' : 'batch'
  const normalizedController: HpcDraft['controller'] = isBatchController(controller)
    ? batchControllerValue
    : 'login'
  const batchLabel = slurm
    ? remoteSetupCopy.submitAsSlurmJob
    : remoteSetupCopy.submitAsClusterBatchJob(scheduler.toUpperCase())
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
        onChange={(event) => onControllerChange(event.target.value as HpcDraft['controller'])}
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
      {isBatchController(controller) && (
        <TextField
          size="small"
          fullWidth
          label={
            slurm ? remoteSetupCopy.controllerSbatchOptions : remoteSetupCopy.controllerBatchOptions
          }
          value={controllerOptions}
          onChange={(event) => onControllerOptionsChange(event.target.value)}
          placeholder={slurm ? '--time=7-00:00:00 --mem=8G' : '-l walltime=48:00:00'}
          sx={MONO_INPUT_SX}
        />
      )}
    </>
  )
})

const HpcSchedulerRuntimeRow = memo(function HpcSchedulerRuntimeRow({
  scheduler,
  runtime,
  onSchedulerChange,
  onRuntimeChange
}: {
  scheduler: HpcDraft['scheduler']
  runtime: HpcDraft['runtime']
  onSchedulerChange: (next: HpcDraft['scheduler']) => void
  onRuntimeChange: (next: HpcDraft['runtime']) => void
}): React.JSX.Element {
  useUiLanguage()
  const slurm = scheduler === 'slurm'
  const isCluster = scheduler !== 'local'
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
        value={scheduler}
        onChange={(event) => onSchedulerChange(event.target.value as HpcDraft['scheduler'])}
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
        value={runtime}
        onChange={(event) => onRuntimeChange(event.target.value as HpcDraft['runtime'])}
      >
        <MenuItem value="singularity">Singularity / Apptainer</MenuItem>
        <MenuItem value="conda">Conda</MenuItem>
        <MenuItem value="docker">Docker</MenuItem>
      </TextField>
    </Stack>
  )
})

const HpcClusterQueueFields = memo(function HpcClusterQueueFields({
  scheduler,
  queue,
  account,
  clusterOptions,
  queueSize,
  onFieldChange
}: {
  scheduler: HpcDraft['scheduler']
  queue: string
  account: string
  clusterOptions: string
  queueSize: string
  onFieldChange: (field: ClusterTextFieldKey, next: string) => void
}): React.JSX.Element | null {
  useUiLanguage()
  if (scheduler === 'local') return null
  const slurm = scheduler === 'slurm'
  return (
    <>
      <Stack direction="row" spacing={1.5}>
        <TextField
          size="small"
          fullWidth
          label={remoteSetupCopy.queuePartition}
          value={queue}
          onChange={(event) => onFieldChange('queue', event.target.value)}
          placeholder={remoteSetupCopy.defaultQueueHelp}
        />
        <TextField
          size="small"
          fullWidth
          label={remoteSetupCopy.account}
          value={account}
          onChange={(event) => onFieldChange('account', event.target.value)}
        />
      </Stack>
      <Stack direction="row" spacing={1.5}>
        <TextField
          size="small"
          fullWidth
          label={slurm ? remoteSetupCopy.extraSbatchOptions : remoteSetupCopy.extraClusterOptions}
          value={clusterOptions}
          onChange={(event) => onFieldChange('clusterOptions', event.target.value)}
          placeholder="--qos=normal"
          sx={MONO_INPUT_SX}
        />
        <TextField
          size="small"
          label={remoteSetupCopy.maxQueuedJobs}
          value={queueSize}
          onChange={(event) => onFieldChange('queueSize', event.target.value)}
          placeholder={remoteSetupCopy.unlimited}
          sx={QUEUE_SIZE_SX}
        />
      </Stack>
    </>
  )
})

const REMOTE_MIRROR_CUSTOM = '__custom__'

const RemoteMirrorOverrideField = memo(function RemoteMirrorOverrideField({
  field,
  label,
  value,
  presets,
  placeholder,
  onFieldChange
}: {
  field: MirrorFieldKey
  label: string
  value: string
  presets: readonly WrapperMirrorPreset[]
  placeholder: string
  onFieldChange: (field: MirrorFieldKey, next: string) => void
}): React.JSX.Element {
  useUiLanguage()
  const presetValues = useMemo(() => new Set(presets.map((p) => p.value)), [presets])
  const trimmed = value.trim()
  const isKnown = !trimmed || trimmed === WRAPPER_MIRROR_DIRECT || presetValues.has(trimmed)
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
          onFieldChange(field, next)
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
          onChange={(event) => onFieldChange(field, event.target.value)}
          placeholder={placeholder}
          sx={MONO_INPUT_SX}
        />
      )}
    </Stack>
  )
})

/** Site-specific scheduler, controller and runtime settings for one project binding. */
export const WrapperHpcSettingsFields = memo(function WrapperHpcSettingsFields({
  value,
  onChange,
  advancedOnly = false,
  recommendedController,
  recommendedControllerReason
}: Props): React.JSX.Element {
  useUiLanguage()
  const latestRef = useRef({ value, onChange })
  useEffect(() => {
    latestRef.current = { value, onChange }
  }, [value, onChange])

  const handleControllerChange = useCallback((controller: HpcDraft['controller']): void => {
    const { value: current, onChange: emit } = latestRef.current
    emit({ ...current, controller })
  }, [])

  const handleControllerOptionsChange = useCallback((controllerOptions: string): void => {
    const { value: current, onChange: emit } = latestRef.current
    emit({ ...current, controllerOptions })
  }, [])

  const handleSchedulerChange = useCallback((nextScheduler: HpcDraft['scheduler']): void => {
    const { value: current, onChange: emit } = latestRef.current
    const nextController: HpcDraft['controller'] =
      nextScheduler === 'local'
        ? 'login'
        : isBatchController(current.controller)
          ? nextScheduler === 'slurm'
            ? 'sbatch'
            : 'batch'
          : current.controller
    emit({ ...current, scheduler: nextScheduler, controller: nextController })
  }, [])

  const handleRuntimeChange = useCallback((runtime: HpcDraft['runtime']): void => {
    const { value: current, onChange: emit } = latestRef.current
    emit({ ...current, runtime })
  }, [])

  const handleClusterFieldChange = useCallback(
    (field: ClusterTextFieldKey, nextValue: string): void => {
      const { value: current, onChange: emit } = latestRef.current
      emit({ ...current, [field]: nextValue })
    },
    []
  )

  const handleMirrorFieldChange = useCallback((field: MirrorFieldKey, nextValue: string): void => {
    const { value: current, onChange: emit } = latestRef.current
    emit({ ...current, [field]: nextValue })
  }, [])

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
        scheduler={value.scheduler}
        controller={value.controller}
        controllerOptions={value.controllerOptions}
        recommendedController={recommendedController}
        recommendedControllerReason={recommendedControllerReason}
        onControllerChange={handleControllerChange}
        onControllerOptionsChange={handleControllerOptionsChange}
      />
      {!advancedOnly && (
        <HpcSchedulerRuntimeRow
          scheduler={value.scheduler}
          runtime={value.runtime}
          onSchedulerChange={handleSchedulerChange}
          onRuntimeChange={handleRuntimeChange}
        />
      )}
      <HpcClusterQueueFields
        scheduler={value.scheduler}
        queue={value.queue}
        account={value.account}
        clusterOptions={value.clusterOptions}
        queueSize={value.queueSize}
        onFieldChange={handleClusterFieldChange}
      />
      {value.runtime === 'singularity' && (
        <TextField
          size="small"
          fullWidth
          label={remoteSetupCopy.singularityCacheDirectory}
          value={value.singularityCacheDir}
          onChange={(event) => onChange({ ...value, singularityCacheDir: event.target.value })}
          placeholder="/shared/lab/singularity"
          sx={MONO_INPUT_SX}
        />
      )}
      <TextField
        size="small"
        fullWidth
        label={remoteSetupCopy.nextflowPath}
        value={value.nextflowBin}
        onChange={(event) => onChange({ ...value, nextflowBin: event.target.value })}
        placeholder={remoteSetupCopy.nextflowPathHelp}
        sx={MONO_INPUT_SX}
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
        sx={MONO_INPUT_SX}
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
        sx={MONO_INPUT_SX}
      />
      <Stack spacing={1.25}>
        <Box>
          <Typography variant="subtitle2">{remoteSetupCopy.mirrorOverridesTitle}</Typography>
          <Typography variant="caption" color="text.secondary">
            {remoteSetupCopy.mirrorOverridesHelp}
          </Typography>
        </Box>
        <RemoteMirrorOverrideField
          field="dockerRegistryMirror"
          label={remoteSetupCopy.dockerHubMirror}
          value={value.dockerRegistryMirror}
          presets={DOCKER_REGISTRY_MIRROR_PRESETS}
          placeholder="docker.m.daocloud.io"
          onFieldChange={handleMirrorFieldChange}
        />
        <RemoteMirrorOverrideField
          field="quayRegistryMirror"
          label={remoteSetupCopy.quayMirror}
          value={value.quayRegistryMirror}
          presets={QUAY_REGISTRY_MIRROR_PRESETS}
          placeholder="quay.m.daocloud.io"
          onFieldChange={handleMirrorFieldChange}
        />
        <RemoteMirrorOverrideField
          field="condaMirrorBaseUrl"
          label={remoteSetupCopy.condaMirror}
          value={value.condaMirrorBaseUrl}
          presets={CONDA_MIRROR_PRESETS}
          placeholder="https://mirrors.tuna.tsinghua.edu.cn/anaconda/cloud"
          onFieldChange={handleMirrorFieldChange}
        />
      </Stack>
    </Stack>
  )
})
