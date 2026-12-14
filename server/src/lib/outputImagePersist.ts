export interface OutputImagePersistQueue<T> {
  enqueue: (items: T[], batchId?: number) => Promise<boolean>
  waitForIdle: () => Promise<boolean>
  getPersistedCount: () => number
  getMissingItems: (items: T[]) => T[]
}

// 每个已有输出只能抵消一次。回调和最终结果的顺序可能不同。
export function missingOutputItems<T>(items: T[], savedKeys: readonly string[], keyOf: (item: T) => string): T[] {
  const counts = new Map<string, number>()
  for (const key of savedKeys) counts.set(key, (counts.get(key) ?? 0) + 1)
  return items.filter(item => {
    const key = keyOf(item)
    const count = counts.get(key) ?? 0
    if (!count) return true
    counts.set(key, count - 1)
    return false
  })
}

/** 串行化多图保存，避免并发回调争用同一文件索引。 */
export function createOutputImagePersistQueue<T>(options: {
  isInactive: () => boolean
  persistOne: (item: T) => Promise<boolean>
  getItemKey: (item: T) => string
}): OutputImagePersistQueue<T> {
  const persistedKeys: string[] = []
  const savedBatches = new Set<number>()
  let persistQueue: Promise<boolean> = Promise.resolve(true)

  const enqueue = (items: T[], batchId?: number) => {
    persistQueue = persistQueue.then(async previousOk => {
      if (!previousOk) return false
      // 同一批回调只保存一次，批内或不同批次的相同图片仍是独立输出。
      if (batchId !== undefined && savedBatches.has(batchId)) return true
      for (const item of items) {
        if (options.isInactive()) return false

        const ok = await options.persistOne(item)
        if (!ok) return false

        persistedKeys.push(options.getItemKey(item))
      }
      if (batchId !== undefined) savedBatches.add(batchId)
      return true
    })
    return persistQueue
  }

  return {
    enqueue,
    waitForIdle: () => persistQueue,
    getPersistedCount: () => persistedKeys.length,
    getMissingItems: (items) => missingOutputItems(items, persistedKeys, options.getItemKey),
  }
}

export function assertAllOutputImagesPersisted(persistedCount: number, expectedCount: number) {
  if (persistedCount !== expectedCount) {
    throw new Error(`输出图片保存不完整（${persistedCount}/${expectedCount}）`)
  }
}
