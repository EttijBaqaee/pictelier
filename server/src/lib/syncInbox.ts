import { randomUUID } from 'node:crypto'
import type { Context } from './syncPairing.js'

// Separate from user announcements. Persist only structured, local metadata;
// never store a peer address, credentials or an exception in the inbox.
const key = 'instance_sync_inbox'
type Notice = {
  id: string; slot: number; createdAt: number; reason: 'grant' | 'connection' | 'paused' | 'source-disabled'
  read: boolean; resolved: boolean
}

export function syncInbox(app: Context) {
  return app.db.getAppSetting<Notice[]>(key) ?? []
}

export function notifySyncIssue(app: Context, slot: number, reason: Notice['reason']) {
  const items = syncInbox(app)
  const previous = items.find(item => item.slot === slot && !item.resolved)
  if (previous?.reason === reason) return
  if (previous) previous.resolved = true
  const notice: Notice = { id: randomUUID(), slot, reason, createdAt: Date.now(), read: false, resolved: false }
  app.db.setAppSetting(key, [notice, ...items].slice(0, 50))
}

export function resolveSyncIssue(app: Context, slot: number) {
  const items = syncInbox(app)
  const previous = items.find(item => item.slot === slot && !item.resolved)
  if (!previous) return
  previous.resolved = true
  app.db.setAppSetting(key, items)
}

export function markSyncRead(app: Context, ids: string[]) {
  const items = syncInbox(app)
  for (const item of items) if (ids.includes(item.id)) item.read = true
  app.db.setAppSetting(key, items)
}
