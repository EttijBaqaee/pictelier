// The compact bar shows only the tail. Details and grants show a matching
// masked identifier, even when paired with an older server returning a digest.
export function shortFingerprint(value: string) {
  return /^[a-f0-9]{8}(?:…|[a-f0-9]{48})[a-f0-9]{8}$/.test(value) ? `${value.slice(0, 8)}…${value.slice(-8)}` : '…'
}
export function syncPercent(percent: number, files: number, bytes: number, total: number) {
  const tiny = percent === 0 && (files > 0 || bytes > 0)
  return { value: tiny && total > 0 ? Math.min(0.999, bytes / total * 100) : percent, label: tiny ? '<1%' : `${percent}%` }
}
