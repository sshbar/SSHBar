import type { Host, SecretKind } from '../shared/types'
import { Native } from './native'

export const KINDS: SecretKind[] = ['password', 'key', 'passphrase']
export const secretKey = (owner: string, kind: SecretKind): string => `${owner}:${kind}`
export const phoneKey = (id: string, kind: SecretKind): string => `phone:${id}:${kind}`

/** A passphrase entered for a phone's replacement key belongs with that key. */
export function shareable(h: Host, kind: SecretKind): boolean {
  if (h.auth[kind].source !== 'local') return false
  return kind === 'password' ? h.auth.method === 'password' : h.auth.method === 'key' && h.auth.key.source === 'local'
}

/** Earlier versions stored overrides alongside shareable credentials. Separate them
 * before the first sync on upgrade, without decrypting anything into the WebView. */
export async function migratePhoneSecrets(hosts: Host[]): Promise<void> {
  const keys = hosts.flatMap((h) => KINDS.filter((kind) => !shareable(h, kind)).map((kind) => secretKey(h.id, kind)))
  await Native.isolatePhoneSecrets({ keys })
}

export async function removeSecret(id: string, kind: SecretKind): Promise<void> {
  await Native.secureRemove({ key: secretKey(id, kind) })
  await Native.secureRemove({ key: phoneKey(id, kind) })
}

export async function removeHostSecrets(id: string): Promise<void> {
  for (const kind of KINDS) await removeSecret(id, kind)
}
