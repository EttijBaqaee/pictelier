// Run with the bundled Node 26 after compiling the server. No browser or database.
import assert from 'node:assert/strict'
import { asUtc, localHours, localZone, syncDate, utcHours } from '../../src/lib/syncTime.ts'
import { shortFingerprint, syncPercent } from '../../src/lib/syncDisplay.ts'
import { adminSchedule, allowedAt, busyDeadline, nextOpening, utcSchedule } from '../../server/dist/lib/syncSchedule.js'

const old = { window: { start: '01:00', end: '02:00' } }
const tagged = { timeZone: 'UTC', window: { start: '17:00', end: '18:00' } }
assert.deepEqual(utcSchedule(old), tagged)
assert.deepEqual(asUtc(old), tagged)
assert.deepEqual(asUtc(tagged), tagged)
assert.deepEqual(adminSchedule.parse(tagged), old)
assert.deepEqual(adminSchedule.parse(old), old)
for (const timeZone of ['UTC+8', 'Asia/Macau', null]) assert(!adminSchedule.safeParse({ ...old, timeZone }).success)
const cross = adminSchedule.parse({ timeZone: 'UTC', window: { start: '23:45', end: '00:10' } })
const midnight = Date.UTC(2026, 0, 1), minute = 60000
assert.equal(nextOpening(cross, midnight - 16 * minute), midnight - 15 * minute)
assert(allowedAt(cross, midnight - 15 * minute) && allowedAt(cross, midnight + 10 * minute - 1))
assert(!allowedAt(cross, midnight + 10 * minute))
assert.equal(busyDeadline(cross, midnight - 1, null), midnight + 10 * minute)
assert.equal(nextOpening(cross, midnight + 10 * minute), midnight + 1425 * minute)
const jan = new Date(Date.UTC(2026, 0, 20)), jul = new Date(Date.UTC(2026, 6, 20))
for (const [zone, winter, summer, start] of [
  ['UTC', 0, 0, '17:00'], ['Asia/Macau', 480, 480, '01:00'], ['Asia/Kathmandu', 345, 345, '22:45'],
  ['America/New_York', -300, -240, '12:00'], ['Australia/Adelaide', 630, 570, '03:30'],
  ['Pacific/Kiritimati', 840, 840, '07:00'], ['Pacific/Pago_Pago', -660, -660, '06:00'],
]) {
  process.env.TZ = zone
  assert.equal(localHours(old, jan).start, start, zone)
  for (const [day, off] of [[jan, winter], [jul, summer]]) {
    assert.equal(day.getTimezoneOffset() + off, 0, zone)
    const local = localHours(tagged, day)
    assert.deepEqual(local, localHours(old, day))
    assert.deepEqual(utcHours(local, day), tagged)
    const edit = { start: '23:48', end: '00:35' }
    assert.deepEqual(localHours(utcSchedule(adminSchedule.parse(utcHours(edit, day))), day), edit)
    const label = off === 0 ? 'UTC' : 'UTC' + (off < 0 ? '-' : '+') + String(Math.floor(Math.abs(off) / 60)).padStart(2, '0') + ':' + String(Math.abs(off) % 60).padStart(2, '0')
    assert(syncDate(+day, true).endsWith(label) && localZone(day).endsWith(label), zone)
  }
  console.log('PASS', zone, 'winter/summer, local input + UTC round trip, legacy time', start)
}
assert.equal(shortFingerprint('a'.repeat(64)), 'aaaaaaaa…aaaaaaaa')
assert.equal(shortFingerprint('https://example.invalid/'), '…')
assert.equal(syncPercent(0, 6, 28000000, 31700000000).label, '<1%')
assert.equal(syncPercent(0, 0, 0, 0).label, '0%')
assert.equal(syncPercent(100, 6, 100, 100).label, '100%')
console.log('PASS UTC midnight, exclusive close, peer masking and small progress')
