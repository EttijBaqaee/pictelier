import { setTimeout as delay } from 'node:timers/promises'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'

const key = 'instance_sync_upload_mib_per_second'
const rate = z.number().finite().min(0).max(1024).refine(n => n === 0 || n >= 0.001)
export const uploadSchema = z.object({ uploadMiB: rate }).strict()

// A single clock for the whole instance, including snapshots, retries and every
// receiver. Never pace control replies: heartbeats must pass even at 1 KiB/s.
export class SyncBandwidth {
  private next = 0
  private revision = 0
  private speed = 5
  constructor(private readonly db: FastifyInstance['db']) {}
  // Reload on admission and status reads, not per chunk. A full reset may
  // remove the local setting while the same server process remains alive.
  get uploadMiB() {
    const saved = rate.safeParse(this.db.getAppSetting<number>(key))
    this.apply(saved.success ? saved.data : 5)
    return this.speed
  }
  set(uploadMiB: number) {
    rate.parse(uploadMiB)
    this.db.setAppSetting(key, uploadMiB)
    this.apply(uploadMiB)
  }
  private apply(uploadMiB: number) {
    if (uploadMiB === this.speed) return
    this.speed = uploadMiB
    this.revision++
    this.next = 0
  }
  async *pace(chunks: Iterable<Buffer> | AsyncIterable<Buffer>, signal: AbortSignal) {
    void this.uploadMiB
    for await (const chunk of chunks) {
      for (let offset = 0; offset < chunk.length;) {
        signal.throwIfAborted()
        const perMs = this.speed * 1024 * 1024 / 1000
        const size = Math.min(chunk.length - offset, 128 * 1024, perMs ? Math.max(1, Math.floor(perMs * 40)) : Infinity)
        if (perMs) {
          const now = performance.now(), revision = this.revision
          // Reserve before awaiting; no accumulated idle credit or per-file bursts.
          this.next = Math.max(this.next, now - 1) + size / perMs
          const wait = this.next - now
          if (wait >= 1) await delay(wait, undefined, { signal })
          if (revision !== this.revision) continue
        }
        yield chunk.subarray(offset, offset + size)
        offset += size
      }
    }
  }
}
