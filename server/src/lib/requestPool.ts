import type { DistributionSettings } from './db.js'

// A slot covers one generation (including polling) rather than one HTTP packet.
// Per-profile FIFO queues are shared by all tasks. Never reserve a task's entire batch.
export class RequestPool {
  private readonly queues = new Map<string, { active: number; waiting: Array<() => void> }>()
  constructor(private settings: DistributionSettings) {}

  configure(settings: DistributionSettings) {
    this.settings = settings
    for (const id of this.queues.keys()) this.drain(id)
  }

  private drain(id: string) {
    const queue = this.queues.get(id)
    if (!queue) return
    const limit = this.settings.providerRequestLimits[id] ?? this.settings.maxRequestsPerProvider
    while (queue.active < limit && queue.waiting.length) {
      queue.active++
      queue.waiting.shift()!()
    }
    if (!queue.active && !queue.waiting.length) this.queues.delete(id)
  }

  async run<T>(id: string, fn: () => Promise<T>) {
    const queue = this.queues.get(id) ?? { active: 0, waiting: [] as Array<() => void> }
    this.queues.set(id, queue)
    await new Promise<void>(resolve => { queue.waiting.push(resolve); this.drain(id) })
    try { return await fn() }
    finally { queue.active--; this.drain(id) }
  }

  async batches(id: string, total: number, serial: boolean, inactive: () => boolean, dispatch: (slot: number) => Promise<void>) {
    const width = serial ? 1 : Math.min(total, this.settings.maxRequestsPerTask)
    let next = 0
    const failures: Array<{ slot: number; error: unknown; uncertain: boolean }> = []
    const lane = async () => {
      while (next < total && !inactive()) {
        const slot = ++next
        try {
          await this.run(id, async () => { if (!inactive()) await dispatch(slot) })
        } catch (error) {
          failures.push({ slot, error, uncertain: isUncertain(error) })
          // An async provider may have returned a job ID. Do not overwrite it
          // with a later submission if that job still needs recovery.
          if (serial) break
        }
      }
    }
    await Promise.all(Array.from({ length: width }, lane))
    return { failures, attempted: next }
  }
}

export function isUncertain(error: unknown) {
  const text = error instanceof Error ? `${error.name} ${error.message} ${String(error.cause ?? '')}` : String(error)
  return /timed?\s*out|timeout|aborted|ECONNRESET|socket|fetch failed|network|connection lost|HTTP (408|502|503|504|524)|超时|连接中断|网络异常|提交状态未知|输出图片保存失败/i.test(text)
}
