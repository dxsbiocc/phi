export type SessionDeleteResult<TCurrentSession = unknown> =
  | { status: 'deleted'; currentSession?: TCurrentSession }
  | { status: 'connection-required' }
  | { status: 'confirmation-required' }
