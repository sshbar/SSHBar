import { join } from 'node:path'
import type { SecretBackendInfo, SecretKind } from '../../shared/types'
import { readJsonSync, writeJson } from './jsonFile'

/** Minimal interface over Electron's safeStorage so the store can be tested outside Electron. */
export interface Cipher {
  info(): Promise<SecretBackendInfo>
  encrypt(plain: string): Promise<Buffer>
  decrypt(data: Buffer): Promise<string>
}

interface SecretsFile {
  version: 1
  /** `${hostId}:${kind}` -> base64(ciphertext) */
  entries: Record<string, string>
}

/**
 * Per-device secret storage. Values are encrypted with the OS keychain
 * (Keychain on macOS, DPAPI on Windows, libsecret/kwallet on Linux) and are
 * never sent to the renderer. Encrypted file sync can include them by request.
 */
export class SecretStore {
  private file: string
  private data: SecretsFile
  private listeners = new Set<(fromSync: boolean) => void>()

  constructor(
    dir: string,
    private cipher: Cipher
  ) {
    this.file = join(dir, 'secrets.json')
    const raw = readJsonSync<Partial<SecretsFile>>(this.file, { version: 1, entries: {} })
    const entries: Record<string, string> = Object.create(null)
    if (raw.entries && typeof raw.entries === 'object' && !Array.isArray(raw.entries)) {
      for (const [k, v] of Object.entries(raw.entries)) if (typeof v === 'string') entries[k] = v
    }
    this.data = { version: 1, entries }
  }

  private assertOwnerId(hostId: string): void {
    if (!hostId || hostId.includes(':')) throw new Error('Invalid secret owner id')
  }

  onChange(cb: (fromSync: boolean) => void): () => void {
    this.listeners.add(cb)
    return () => this.listeners.delete(cb)
  }

  private async persist(fromSync = false): Promise<void> {
    await writeJson(this.file, this.data)
    for (const l of this.listeners) l(fromSync)
  }

  /** All saved secrets for one host (decrypted). */
  async getAll(hostId: string): Promise<Partial<Record<SecretKind, string>>> {
    const out: Partial<Record<SecretKind, string>> = {}
    for (const k of ['password', 'key', 'passphrase'] as SecretKind[]) {
      const v = await this.get(hostId, k)
      if (v !== undefined) out[k] = v
    }
    return out
  }

  /** Kinds saved for a host that no longer decrypt (keychain reset, a backup restored on another machine). */
  async unreadable(hostId: string): Promise<SecretKind[]> {
    const out: SecretKind[] = []
    for (const k of ['password', 'key', 'passphrase'] as SecretKind[]) {
      const enc = this.data.entries[`${hostId}:${k}`]
      if (enc && (await this.get(hostId, k)) === undefined) out.push(k)
    }
    return out
  }

  backend(): Promise<SecretBackendInfo> {
    return this.cipher.info()
  }

  private async assertAvailable(): Promise<void> {
    const info = await this.cipher.info()
    if (!info.available) {
      throw new Error(
        `Secure storage is unavailable (${info.reason ?? info.backend}). Use "Ask every time" or Proton Pass instead.`
      )
    }
  }

  async set(hostId: string, kind: SecretKind, value: string, fromSync = false): Promise<void> {
    this.assertOwnerId(hostId)
    await this.assertAvailable()
    if (!value) return this.remove(hostId, kind, fromSync)
    this.data.entries[`${hostId}:${kind}`] = (await this.cipher.encrypt(value)).toString('base64')
    await this.persist(fromSync)
  }

  async get(hostId: string, kind: SecretKind): Promise<string | undefined> {
    const enc = this.data.entries[`${hostId}:${kind}`]
    if (!enc) return undefined
    try {
      return await this.cipher.decrypt(Buffer.from(enc, 'base64'))
    } catch {
      return undefined
    }
  }

  has(hostId: string): Record<SecretKind, boolean> {
    return {
      password: Object.hasOwn(this.data.entries, `${hostId}:password`),
      key: Object.hasOwn(this.data.entries, `${hostId}:key`),
      passphrase: Object.hasOwn(this.data.entries, `${hostId}:passphrase`)
    }
  }

  async remove(hostId: string, kind: SecretKind, fromSync = false): Promise<void> {
    this.assertOwnerId(hostId)
    delete this.data.entries[`${hostId}:${kind}`]
    await this.persist(fromSync)
  }

  async removeHost(hostId: string, fromSync = false): Promise<void> {
    this.assertOwnerId(hostId)
    for (const k of Object.keys(this.data.entries)) {
      if (k.startsWith(`${hostId}:`)) delete this.data.entries[k]
    }
    await this.persist(fromSync)
  }

  async copyHost(fromId: string, toId: string): Promise<void> {
    this.assertOwnerId(fromId)
    this.assertOwnerId(toId)
    for (const [k, v] of Object.entries(this.data.entries)) {
      if (k.startsWith(`${fromId}:`)) this.data.entries[`${toId}:${k.slice(fromId.length + 1)}`] = v
    }
    await this.persist()
  }
}
