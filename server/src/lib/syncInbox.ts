import { createHash, randomUUID } from 'node:crypto'
import type { Context, Grant } from './syncPairing.js'

// Separate from user announcements. Persist only structured, local metadata;
// never store a peer address, credentials or an exception in the inbox.
const key = 'instance_sync_inbox'
type SlotReason = 'grant' | 'connection' | 'paused' | 'source-disabled'
type ChannelReason = 'channel-receiver' | 'channel-source' | 'policy'
type Notice = {
  id: string; slot: number; createdAt: number; reason: SlotReason | ChannelReason
  read: boolean; resolved: boolean; incident?: string
}

// Deleting a message must not re-arm an ongoing incident. Keep only its
// deduplication key after dismissal, never the message id, date or unread flag.
type Incident = Pick<Notice, 'slot' | 'reason' | 'incident' | 'resolved'>
const limit = 50
function marker({ slot, reason, incident, resolved }: Incident): Incident {
  return { slot, reason, incident, resolved }
}
function records(app: Context): (Notice | Incident)[] {
  const items = app.db.getAppSetting<(Notice | Incident)[]>(key) ?? []
  // Older builds stored active incidents beyond the visible window as notices.
  return items.map((item, i) => i < limit ? item : marker(item))
}
function save(app: Context, items: (Notice | Incident)[]) {
  const visible: Notice[] = [], pending: Incident[] = []
  for (const item of items) {
    if ('id' in item && visible.length < limit) visible.push(item)
    else if (!item.resolved) pending.push(marker(item))
  }
  app.db.setAppSetting(key, [...visible, ...pending])
}
export function syncInbox(app: Context) {
  return records(app).filter((item): item is Notice => 'id' in item).map(({ incident: _, ...visible }) => visible)
}

export function policyNotice(app: Context, slot: number) {
  save(app, [{ id: randomUUID(), slot, reason: 'policy', createdAt: Date.now(), read: false, resolved: true }, ...records(app)])
}

// A remote receiver's slot number is not a local slot. Keep incidents scoped
// to the authenticated pair across restarts, read receipts and re-pairing.
export function channelIssue(app: Context, grant: Grant, reason: ChannelReason, failed: boolean) {
  const incident = createHash('sha256').update(`${grant.source}:${grant.receiver}`).digest('hex')
  const items = records(app)
  const previous = items.find(item => item.incident === incident && item.reason === reason && !item.resolved)
  if (failed === Boolean(previous)) return
  if (previous) previous.resolved = true
  else items.unshift({ id: randomUUID(), slot: grant.config.slot, reason, incident, createdAt: Date.now(), read: false, resolved: false })
  save(app, items)
}

export function notifySyncIssue(app: Context, slot: number, reason: SlotReason) {
  const items = records(app)
  const previous = items.find(item => !item.incident && item.slot === slot && !item.resolved)
  if (previous?.reason === reason) return
  if (previous) previous.resolved = true
  const notice: Notice = { id: randomUUID(), slot, reason, createdAt: Date.now(), read: false, resolved: false }
  save(app, [notice, ...items])
}

export function resolveSyncIssue(app: Context, slot: number) {
  const items = records(app)
  const previous = items.find(item => !item.incident && item.slot === slot && !item.resolved)
  if (!previous) return
  previous.resolved = true
  save(app, items)
}

export function markSyncRead(app: Context, ids: string[]) {
  const items = records(app)
  for (const item of items) if ('id' in item && ids.includes(item.id)) item.read = true
  save(app, items)
}

export function deleteSyncMessages(app: Context, ids: string[], readOnly: boolean) {
  const selected = new Set(ids)
  save(app, records(app).map(item => 'id' in item && selected.has(item.id) && (!readOnly || item.read) ? marker(item) : item))
}
