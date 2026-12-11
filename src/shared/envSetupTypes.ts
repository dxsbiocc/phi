export type EnvSetupRuntimeKind = 'python' | 'r'

export type EnvSetupStage = 'idle' | 'preparing' | 'done' | 'error'

export interface EnvSetupState {
  stage: EnvSetupStage
  envName: string
  runtime: EnvSetupRuntimeKind
  percent: number
  message: string
}
