// Secrets in the sync file when this device can't read its own secret store.
import { describe, expect, it } from 'vitest'
import { decryptVault, deriveKey, encryptVault, newKdf, parseEnvelope } from '../src/main/vaultFile'
import { emptyHost } from '../src/shared/defaults'
import type { Host, SecretKind } from '../src/shared/types'
import { syncVault, type VaultCodec, type VaultStores } from '../src/shared/vaultSync'

const PASSWORD = 'correct horse battery'
const kdf = newKdf(2 ** 14)
const codec: VaultCodec<Buffer> = {
  newKdf: () => kdf,
  keyFor: (k) => deriveKey(PASSWORD, k),
  encrypt: async (p, key, k) => encryptVault(p, key, k),
  decrypt: async (e, key) => decryptVault(e, key)
}
const host = (updatedAt: number): Host => ({ ...emptyHost(), id: 'h1', label: 'web', hostname: 'web.example', updatedAt }) as Host

/** the file another device wrote: host h1 (version 1) with its password and key */
async function fileFromOtherDevice(): Promise<string> {
  const env = encryptVault({ v: 1, at: 1, hosts: [host(1)], deleted: {}, secrets: { h1: { password: 'pw-web', key: 'KEY' } }, snippets: [], snippetsDeleted: {} }, await codec.keyFor(kdf), kdf)
  return JSON.stringify(env)
}

/** this device: the same host edited later (version 2), and a secret store in the given state */
function thisDevice(store: { available: boolean; saved?: Partial<Record<SecretKind, string>>; unreadable?: SecretKind[] }) {
  const saved = { ...(store.saved ?? {}) }
  const writes: string[] = []
  const stores: VaultStores = {
    hosts: { list: () => [host(2)], tombstones: () => ({}), replaceAll: async () => undefined },
    secrets: {
      getAll: async () => ({ ...saved }),
      unreadable: async () => store.unreadable ?? [],
      set: async (_id, k, v) => {
        writes.push(`set ${k}`)
        saved[k] = v
      },
      remove: async (_id, k) => {
        writes.push(`remove ${k}`)
        delete saved[k]
      },
      removeHost: async () => undefined,
      available: async () => store.available
    }
  }
  return { stores, saved, writes }
}

const secretsInFile = async (text: string | undefined) => text && decryptVault(parseEnvelope(text), await codec.keyFor(kdf)).secrets

describe('sync file secrets when this device cannot read its own', () => {
  it('keeps them when there is no keychain at all (Linux without a keyring)', async () => {
    const dev = thisDevice({ available: false })
    const res = await syncVault({ text: await fileFromOtherDevice(), codec, stores: dev.stores, includeSecrets: true })
    expect(await secretsInFile(res.write)).toEqual({ h1: { password: 'pw-web', key: 'KEY' } })
    expect(dev.writes).toEqual([])
  })

  it('keeps the ones that no longer decrypt, and repairs the local copy from the file', async () => {
    const dev = thisDevice({ available: true, saved: { key: 'KEY' }, unreadable: ['password'] })
    const res = await syncVault({ text: await fileFromOtherDevice(), codec, stores: dev.stores, includeSecrets: true })
    expect(await secretsInFile(res.write)).toEqual({ h1: { password: 'pw-web', key: 'KEY' } })
    expect(dev.saved).toEqual({ password: 'pw-web', key: 'KEY' })
  })

  it('still passes on a password that was really removed here', async () => {
    const dev = thisDevice({ available: true, saved: { key: 'KEY' } })
    const res = await syncVault({ text: await fileFromOtherDevice(), codec, stores: dev.stores, includeSecrets: true })
    expect(await secretsInFile(res.write)).toEqual({ h1: { key: 'KEY' } })
  })
})

describe('host ids from imports and sync files', () => {
  it("can't name the master password, Proton Pass copies or the object prototype", async () => {
    const { safeHostId, sanitizeHost } = await import('../src/shared/hostModel')
    const id = (v: string): string => sanitizeHost({ id: v, hostname: 'h.example' } as never).id
    expect(id('2f1c8e0a-6d3b-4a51-9a8e-0c6b1d2e3f40')).toBe('2f1c8e0a-6d3b-4a51-9a8e-0c6b1d2e3f40')
    expect(id('__sync_file__')).toBe('x__sync_file__')
    expect(id('__proto__')).toBe('x__proto__')
    expect(id('pp:share:item')).toBe('xpp_share_item')
    // stable, so the same host keeps its id on every load and device
    expect(id('pp:share:item')).toBe(id('pp:share:item'))
    expect(sanitizeHost({ id: 'a', jumpHostId: '__sync_file__', hostname: 'h' } as never).jumpHostId).toBe('x__sync_file__')
    expect(safeHostId('x'.repeat(80))).toHaveLength(64)
  })
})
