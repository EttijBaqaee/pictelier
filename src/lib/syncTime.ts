// Daily windows repeat at fixed UTC minutes. Only untagged v2 replies are
// encoded as UTC+08:00. Do not use today's offset for dated events.
type Hours = { start: string; end: string }
type Schedule = { timeZone?: 'UTC'; window: Hours }
const two = (n: number) => String(n).padStart(2, '0')
function shift(window: Hours, minutes: number): Hours {
  function move(clock: string) {
    if (!clock) return ''
    const [h, m] = clock.split(':').map(Number)
    const t = (h * 60 + m + minutes + 1440) % 1440
    return `${two(Math.floor(t / 60))}:${two(t % 60)}`
  }
  return { start: move(window.start), end: move(window.end) }
}
export function asUtc(plan: Schedule) {
  return { timeZone: 'UTC' as const, window: plan.timeZone === 'UTC' ? plan.window : shift(plan.window, -480) }
}
export function localHours(plan: Schedule, now = new Date()) {
  return shift(asUtc(plan).window, -now.getTimezoneOffset())
}
export function utcHours({ start, end }: Hours, now = new Date()) {
  return { timeZone: 'UTC' as const, window: shift({ start, end }, now.getTimezoneOffset()) }
}
function offset(at: Date) {
  const n = -at.getTimezoneOffset(), abs = Math.abs(n)
  return n === 0 ? 'UTC' : `UTC${n > 0 ? '+' : '-'}${two(Math.floor(abs / 60))}:${two(abs % 60)}`
}
export function localZone(now = new Date()) {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
  return !zone || zone === 'UTC' ? offset(now) : `${zone} · ${offset(now)}`
}
export function syncDate(ms: number, showSeconds = false) {
  const date = new Date(ms)
  return date.toLocaleString(undefined, { year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
    hourCycle: 'h23', second: showSeconds ? '2-digit' : undefined }) + ' ' + offset(date)
}
