import { z } from 'zod'

// All peers use the same civil clock regardless of the container's TZ.
const minute = 60_000, day = 1440 * minute, offset = 480 * minute
const clock = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/)
const minutes = (value: string) => Number(value.slice(0, 2)) * 60 + Number(value.slice(3))
const windowSchema = z.object({ start: clock, end: clock }).strict().refine(({ start, end }) => {
  const duration = (minutes(end) - minutes(start) + 1440) % 1440
  return duration > 0 && duration <= 720
})
const midnight = (ms: number) => Math.floor((ms + offset) / day) * day - offset

function includes(window: z.infer<typeof windowSchema>, at: number) {
  const start = minutes(window.start), end = minutes(window.end)
  return start < end ? at >= start && at < end : at >= start || at < end
}

// The source grants only a daily window. The receiver chooses the cadence.
export const scheduleSchema = z.object({ window: windowSchema }).strict()
// A source-owned overlay, delivered only inside the authenticated home channel.
// The original grant and its signed receiver configuration never change.
export const policySchema = z.object({ schedule: scheduleSchema, automatic: z.boolean(),
  revision: z.number().int().nonnegative(), disabledRevision: z.number().int().nonnegative() }).strict()
export type SyncPolicy = z.infer<typeof policySchema>
export class AutoBlocked extends Error {
  readonly statusCode = 409
  constructor() { super('被同步端已禁止自动同步，仅允许手动同步') }
}
export const intervalSchema = z.discriminatedUnion('unit', [
  z.object({ unit: z.literal('hours'), minutes: z.number().int().min(15).max(365 * 1440) }).strict(),
  z.object({ unit: z.literal('days'), days: z.number().int().min(1).max(365) }).strict(),
])
export type SyncSchedule = z.infer<typeof scheduleSchema>
export class SourceBusy extends Error {}
export const outsideWindow = '当前不在被同步端允许的同步时段内，请在允许时段内重试'
export class WindowClosed extends Error {
  readonly statusCode = 423
  readonly waitMs: number
  constructor(waitMs: number) {
    super(outsideWindow)
    this.waitMs = Number.isSafeInteger(waitMs) && waitMs > 0 && waitMs <= day ? waitMs : minute
  }
}
export function allowedAt(plan: SyncSchedule, now: number) {
  return includes(plan.window, Math.floor((now - midnight(now)) / minute))
}

export function nextOpening(plan: SyncSchedule, at: number) {
  if (allowedAt(plan, at)) return at
  const start = midnight(at) + minutes(plan.window.start) * minute
  return start > at ? start : start + day
}

// This occurrence cannot spill into tomorrow's opening, even after a restart.
export function busyDeadline(plan: SyncSchedule, now: number, nextAt: number | null) {
  if (!allowedAt(plan, now)) return now
  const end = midnight(now) + minutes(plan.window.end) * minute
  return Math.min(now + 30 * minute, nextAt ?? Infinity, end > now ? end : end + day)
}

// Keep the due time so an out-of-window occurrence can become a cancellable
// reservation. The public slot view shows the earliest permitted start.
export function nextSchedule(interval: z.infer<typeof intervalSchema> | undefined, now: number) {
  if (!interval) return null
  return now + (interval.unit === 'days' ? interval.days * day : interval.minutes * minute)
}
