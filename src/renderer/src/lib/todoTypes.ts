/**
 * The main agent's `todo` tool (see @oh-my-pi/pi-coding-agent's TodoTool)
 * snapshots the *whole* task list on every call, not a diff — so the most
 * recent one seen in the chat timeline is the full current state.
 */
export type TodoTaskStatus = 'pending' | 'in_progress' | 'completed' | 'abandoned' | 'blocked'

/**
 * Execution lifecycle of the owning chat run, kept orthogonal to each task's
 * declared plan status so non-running sessions never render active spinners.
 */
export type TodoRunState =
  'running' | 'awaiting_user' | 'paused' | 'completed' | 'failed' | 'interrupted'

export interface TodoTaskSnapshot {
  /** Optional provider-assigned stable task identifier (for merge updates). */
  id?: string
  content: string
  status: TodoTaskStatus
  /** Set when `status === 'blocked'`: what the task is waiting for. */
  blocker?: string
}

export interface TodoPhaseSnapshot {
  name: string
  tasks: TodoTaskSnapshot[]
}

export interface TodoSnapshot {
  /** The op that produced this snapshot (init/start/done/...), when known. */
  op?: string
  phases: TodoPhaseSnapshot[]
}
