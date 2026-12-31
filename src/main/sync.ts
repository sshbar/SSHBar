import { gunzipSync, gzipSync } from 'node:zlib'
import type { Host, Snippet, SyncResult } from '../shared/types'
import type { HostStore } from './store/hosts'
import { sanitizeHost } from './store/hosts'
import { sanitizeSnippet, type SnippetStore } from './store/snippets'
import type { SettingsStore } from './store/settings'
import type { ProtonPass } from './protonpass'
import { snapshot, retryMerge } from '../shared/syncStore'
import { countDiff, fingerprintOf, mergeHosts, mergeRecords, recordsFingerprint } from '../shared/merge'

export { countDiff, mergeHosts, mergeRecords, recordsFingerprint }

/**
 * Host sync through Proton Pass: the host list (no secrets — only references to Proton Pass
 * items, key file paths and "saved on this device" markers) is stored end-to-end encrypted in a
 * Proton Pass note item, in a custom field. Every device merges by last-writer-wins per host.
 */

export const SYNC_NOTE_TITLE = 'SSHbar Sync'
export const SYNC_FIELD = 'sshbar_hosts'

export interface SyncPayload {
  v: 1
  at: number
  hosts: Host[]
  deleted: Record<string, number>
  snippets: Snippet[]
  snippetsDeleted: Record<string, number>
}

export function encodePayload(p: SyncPayload): string {
  const json = JSON.stringify(p)
  // Keep the CLI argument small (Windows command lines are limited to ~32k chars).
  return json.length > 4000 ? 'gz1:' + gzipSync(Buffer.from(json)).toString('base64') : json
}

/** Far above any real host list. */
const MAX_PAYLOAD_BYTES = 32 * 1024 * 1024

function sanitizeTombstones(v: unknown): Record<string, number> {
  const out: Record<string, number> = Object.create(null)
  if (!v || typeof v !== 'object' || Array.isArray(v)) return out
  for (const [k, at] of Object.entries(v)) {
    if (typeof at === 'number' && Number.isFinite(at)) out[k] = at
  }
  return out
}

export function decodePayload(s: string | undefined): SyncPayload {
  if (!s) return { v: 1, at: 0, hosts: [], deleted: {}, snippets: [], snippetsDeleted: {} }
  // the note may sit in a shared vault: don't let a small gzip bomb expand without limit
  const json = s.startsWith('gz1:') ? gunzipSync(Buffer.from(s.slice(4), 'base64'), { maxOutputLength: MAX_PAYLOAD_BYTES }).toString('utf8') : s
  const raw = JSON.parse(json) as Partial<SyncPayload>
  const hosts: Host[] = []
  for (const h of Array.isArray(raw?.hosts) ? raw.hosts : []) {
    try {
      hosts.push(sanitizeHost(h))
    } catch {
      /* skip invalid */
    }
  }
  return {
    v: 1,
    at: Number.isFinite(Number(raw?.at)) ? Number(raw?.at) : 0,
    hosts,
    deleted: sanitizeTombstones(raw?.deleted),
    snippets: sanitizeSnippets(raw?.snippets),
    snippetsDeleted: sanitizeTombstones(raw?.snippetsDeleted)
  }
}

export function sanitizeSnippets(list: unknown): Snippet[] {
  const out: Snippet[] = []
  for (const s of Array.isArray(list) ? list : []) {
    try {
      out.push(sanitizeSnippet(s as Snippet))
    } catch {
      /* skip invalid */
    }
  }
  return out
}

export async function syncHosts(pp: ProtonPass, hosts: HostStore, settings: SettingsStore, snippets?: SnippetStore): Promise<SyncResult> {
  const s = settings.get().sync
  const at = Date.now()
  if (!s.shareId) return { ok: false, message: 'Choose a Proton Pass vault for sync first', pulled: 0, pushed: 0, at }
  const isCurrent = (): boolean => {
    const cur = settings.get().sync
    return cur.enabled === s.enabled && cur.shareId === s.shareId && cur.itemId === s.itemId
  }
  const checkTarget = (): void => {
    if (!isCurrent()) throw new Error('Proton Pass sync settings changed during sync')
  }
  try {
    let itemId = s.itemId
    let raw: string | undefined
    if (itemId) {
      try {
        raw = await pp.readField(s.shareId, itemId, SYNC_FIELD)
      } catch {
        itemId = '' // item was deleted or moved: look it up again
      }
    }
    if (!itemId) {
      checkTarget()
      itemId = (await pp.findNote(s.shareId, SYNC_NOTE_TITLE)) ?? ''
      checkTarget()
      if (itemId) raw = await pp.readField(s.shareId, itemId, SYNC_FIELD)
    }
    if (!itemId) {
      checkTarget()
      itemId = await pp.createNote(
        s.shareId,
        SYNC_NOTE_TITLE,
        'Managed by SSHbar. Contains your SSH host list (no passwords or keys). Do not edit by hand.'
      )
    }

    const remote = decodePayload(raw)
    const result = await retryMerge(async () => {
      checkTarget()
      const hostSnapshot = snapshot(hosts, checkTarget)
      const local = { hosts: hostSnapshot.items, deleted: hostSnapshot.deleted }
      const merged = mergeHosts(local, remote, at)
      const pulled = countDiff(local, merged)
      const pushed = countDiff(remote, merged)
      const localSnips = snippets && snapshot(snippets, checkTarget)
      const remoteSnips = { items: remote.snippets, deleted: remote.snippetsDeleted }
      const snips = localSnips ? mergeRecords(localSnips, remoteSnips, at) : remoteSnips
      const snipsChangedRemote = recordsFingerprint(snips.items, snips.deleted) !== recordsFingerprint(remote.snippets, remote.snippetsDeleted)

      if (fingerprintOf(merged) !== fingerprintOf(remote) || snipsChangedRemote || !raw) {
        const payload: SyncPayload = { v: 1, at, ...merged, snippets: snips.items, snippetsDeleted: snips.deleted }
        await pp.writeField(s.shareId, itemId, SYNC_FIELD, encodePayload(payload))
      }

      // A CLI invocation can take seconds. Re-merge any local edits it overlapped.
      hostSnapshot.check()
      localSnips?.check()
      if (fingerprintOf(merged) !== fingerprintOf(local)) {
        await hosts.replaceAll(merged.hosts, merged.deleted, hostSnapshot.check, 'protonpass')
      }
      if (snippets && localSnips && recordsFingerprint(snips.items, snips.deleted) !== recordsFingerprint(localSnips.items, localSnips.deleted)) {
        await snippets.replaceAll(snips.items, snips.deleted, localSnips.check, 'protonpass')
      }
      return { ok: true, message: `Synced ${merged.hosts.length} hosts, ${snips.items.length} snippets`, pulled, pushed, at }
    })
    checkTarget()
    await settings.update({ sync: { ...settings.get().sync, itemId, lastSyncAt: at, lastError: '' } })
    return result
  } catch (e) {
    const message = (e as Error).message
    if (isCurrent()) await settings.update({ sync: { ...settings.get().sync, lastError: message } })
    return { ok: false, message, pulled: 0, pushed: 0, at }
  }
}
