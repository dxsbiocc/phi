import type { ChatItem } from '../../../types'

export function shouldFinalizeRestoredToolForRun(
  item: ChatItem,
  runId: string | undefined
): item is Extract<ChatItem, { role: 'tool' | 'agent_execution' }> {
  return (
    (item.role === 'tool' || item.role === 'agent_execution') &&
    item.status === 'running' &&
    // Background agents finish independently of the chat run that started them.
    !(item.role === 'agent_execution' && item.background) &&
    (!runId || !item.runId || item.runId === runId)
  )
}

const deploymentProgressPrefix = 'remote-kernel-deployment-'

export function deploymentProgressId(runId?: string): string {
  return `${deploymentProgressPrefix}${runId && runId.length > 0 ? runId : 'current'}`
}

/** Restore-local index: only unsettled foreground rows and deployment notices. */
export class RestoredRunIndex {
  private readonly pendingRunByIndex = new Map<number, string | undefined>()
  private readonly pendingToolsByRun = new Map<string | undefined, Set<number>>()
  private readonly deploymentProgressIds = new Set<string>()

  constructor(private readonly items: ChatItem[]) {}

  track(index: number): void {
    if (this.pendingRunByIndex.has(index)) {
      const previous = this.pendingRunByIndex.get(index)
      const bucket = this.pendingToolsByRun.get(previous)
      bucket?.delete(index)
      if (bucket?.size === 0) this.pendingToolsByRun.delete(previous)
      this.pendingRunByIndex.delete(index)
    }
    const item = this.items[index]
    if (!item || !shouldFinalizeRestoredToolForRun(item, undefined)) return
    const runId = item.runId || undefined
    const bucket = this.pendingToolsByRun.get(runId) ?? new Set<number>()
    bucket.add(index)
    this.pendingToolsByRun.set(runId, bucket)
    this.pendingRunByIndex.set(index, runId)
  }

  appended(fromIndex: number): void {
    for (let index = fromIndex; index < this.items.length; index += 1) {
      this.track(index)
      const id = this.items[index].id
      if (typeof id === 'string' && id.startsWith(deploymentProgressPrefix)) {
        this.deploymentProgressIds.add(id)
      }
    }
  }

  hasDeploymentProgress(runId?: string): boolean {
    return this.deploymentProgressIds.has(deploymentProgressId(runId))
  }

  /** Retry and actual notice removal move slots; rebuild only after these rare operations. */
  rebuild(): void {
    this.pendingRunByIndex.clear()
    this.pendingToolsByRun.clear()
    this.deploymentProgressIds.clear()
    this.appended(0)
  }

  *takeRunningIndices(terminalRunId?: string): IterableIterator<number> {
    const runs = terminalRunId ? [undefined, terminalRunId] : [...this.pendingToolsByRun.keys()]
    for (const runId of runs) {
      const indices = this.pendingToolsByRun.get(runId)
      if (!indices) continue
      this.pendingToolsByRun.delete(runId)
      for (const index of indices) {
        this.pendingRunByIndex.delete(index)
        yield index
      }
    }
  }
}
