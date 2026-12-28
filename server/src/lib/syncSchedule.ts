import { randomInt } from 'node:crypto'
import { z } from 'zod'

// All peers use the same civil clock regardless of the container's TZ.
const minute = 60_000, day = 1440 * minute, offset = 480 * minute
const clock = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/)
const windowSchema = z.object({ start: clock, end: clock }).strict().refine(w => w.start !== w.end)
const shared = { window: windowSchema.optional() }
const timed = { ...shared, time: clock, jitter: z.boolean() }
const minutes = (value: string) => Number(value.slice(0, 2)) * 60 + Number(value.slice(3))
const midnight = (ms: number) => Math.floor((ms + offset) / day) * day - offset

function includes(window: z.infer<typeof windowSchema> | undefined, at: number) {
  if (!window) return true
  const start = minutes(window.start), end = minutes(window.end)
  return start < end ? at >= start && at < end : at >= start || at < end
}

export const scheduleSchema = z.discriminatedUnion('mode', [
  z.object({ ...shared, mode: z.literal('hours'), intervalHours: z.number().int().min(1).max(8760) }).strict(),
  z.object({ ...timed, mode: z.literal('daily') }).strict(),
  z.object({ ...timed, mode: z.literal('days'), intervalDays: z.number().int().min(1).max(365) }).strict(),
])
export type SyncSchedule = z.infer<typeof scheduleSchema>
export const defaultSchedule: SyncSchedule = { mode: 'hours', intervalHours: 24 }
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
  if (!plan.window || allowedAt(plan, at)) return at
  const start = midnight(at) + minutes(plan.window.start) * minute
  return start > at ? start : start + day
}

// Store the nominal occurrence separately: jitter across midnight must never
// shift the cadence or cause a second run for the same calendar day.
export function nextSchedule(plan: SyncSchedule, now: number, previous?: number, pick = (size: number) => randomInt(size)) {
  if (plan.mode === 'hours') {
    const nextAt = now + plan.intervalHours * 60 * minute
    return { nominalAt: nextAt, nextAt }
  }
  const step = (plan.mode === 'daily' ? 1 : plan.intervalDays) * day
  let nominalAt = midnight(now) + minutes(plan.time) * minute
  if (previous !== undefined) nominalAt = previous + Math.max(1, Math.floor((now - previous) / step) + 1) * step
  else if (nominalAt <= now) nominalAt += day
  const choices = (plan.jitter ? [-2, -1, 0, 1, 2] : [0]).map(delta => nominalAt + delta * minute)
    .filter(at => at > now && allowedAt(plan, at))
  // A preset wholly outside the permitted window becomes a reservation when due.
  return { nominalAt, nextAt: choices.length ? choices[pick(choices.length)] : nominalAt }
}
