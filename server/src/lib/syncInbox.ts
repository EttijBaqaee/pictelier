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

function records(app: Context) {
  return app.db.getAppSetting<Notice[]>(key) ?? []
}

// Rolling the inbox must not re-arm an ongoing incident. Retain its marker in
// the same atomic setting until recovery, without expanding the public list.
const limit = 50
function save(app: Context, items: Notice[]) {
  app.db.setAppSetting(key, items.filter((item, i) => i < limit || (item.incident && !item.resolved)))
}
export function syncInbox(app: Context) {
  return records(app).slice(0, limit).map(({ incident: _, ...visible }) => visible)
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
  app.db.setAppSetting(key, items)
}

export function markSyncRead(app: Context, ids: string[]) {
  const items = records(app)
  for (const item of items) if (ids.includes(item.id)) item.read = true
  app.db.setAppSetting(key, items)
}
