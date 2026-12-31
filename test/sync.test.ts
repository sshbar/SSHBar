import { mkdtempSync, readFileSync, renameSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { decodePayload, encodePayload, mergeHosts, syncHosts } from '../src/main/sync'
import { ProtonPass } from '../src/main/protonpass'
import { HostStore, sanitizeHost } from '../src/main/store/hosts'
import { SettingsStore } from '../src/main/store/settings'
import { SnippetStore } from '../src/main/store/snippets'
import { writeText } from '../src/main/store/jsonFile'
import type { Host } from '../src/shared/types'

const h = (id: string, updatedAt: number, label = id): Host => sanitizeHost({ id, hostname: `${id}.example`, label, updatedAt, createdAt: 1 })

describe('host sync merge', () => {
  it('keeps the newest version of each host', () => {
    const m = mergeHosts({ hosts: [h('a', 10, 'old'), h('b', 5)], deleted: {} }, { hosts: [h('a', 20, 'new'), h('c', 7)], deleted: {} }, 100)
    expect(m.hosts.map((x) => `${x.id}:${x.label}`).sort()).toEqual(['a:new', 'b:b', 'c:c'])
  })

  it('applies deletions unless the host was edited afterwards', () => {
    const m = mergeHosts({ hosts: [h('a', 10), h('b', 50)], deleted: {} }, { hosts: [], deleted: { a: 20, b: 30 } }, 100)
    expect(m.hosts.map((x) => x.id)).toEqual(['b'])
    expect(m.deleted).toEqual({ a: 20 })
  })

  it('expires very old tombstones', () => {
    const now = Date.now()
    const m = mergeHosts({ hosts: [], deleted: { x: now - 365 * 86400_000 } }, { hosts: [], deleted: {} }, now)
    expect(m.deleted).toEqual({})
  })

  it('round-trips the payload, compressing large lists', () => {
    const small = { v: 1 as const, at: 1, hosts: [h('a', 1)], deleted: {}, snippets: [], snippetsDeleted: {} }
    expect(encodePayload(small).startsWith('{')).toBe(true)
    const many = { v: 1 as const, at: 2, hosts: Array.from({ length: 80 }, (_, i) => h(`host-${i}`, i)), deleted: { z: 5 }, snippets: [], snippetsDeleted: {} }
    const enc = encodePayload(many)
    expect(enc.startsWith('gz1:')).toBe(true)
    expect(enc.length).toBeLessThan(JSON.stringify(many).length / 3)
    const dec = decodePayload(enc)
    expect(dec.hosts).toHaveLength(80)
    expect(dec.deleted).toEqual({ z: 5 })
    expect(decodePayload(undefined).hosts).toEqual([])
  })

  it('drops invalid hosts from untrusted payloads', () => {
    const dec = decodePayload(JSON.stringify({ hosts: [{ id: 'x', hostname: 'bad host/name' }, { id: 'y', hostname: 'ok.example', port: 99999 }] }))
    expect(dec.hosts.map((x) => x.id)).toEqual(['y'])
    expect(dec.hosts[0].port).toBe(22)
  })
})

describe('size limits on synced data', () => {
  it('refuses a Proton Pass note that would expand past 32 MB', async () => {
    const { gzipSync } = await import('node:zlib')
    const bomb = 'gz1:' + gzipSync(Buffer.alloc(40 * 1024 * 1024, 0x20)).toString('base64')
    expect(bomb.length).toBeLessThan(200_000)
    expect(() => decodePayload(bomb)).toThrow(/Cannot create a Buffer larger|maxOutputLength|larger than/i)
  })

  it('refuses a sync file larger than 32 MB before reading it', async () => {
    const { FileSync, MAX_SYNC_FILE_BYTES } = await import('../src/main/fileSync')
    const dir = mkdtempSync(join(tmpdir(), 'sb-big-'))
    const path = join(dir, 'sshbar-sync.json')
    writeFileSync(path, '')
    truncateSync(path, MAX_SYNC_FILE_BYTES + 1)
    const sync = new FileSync({ hosts: {} as never, secrets: {} as never, settings: { get: () => ({ fileSync: {} }) } as never, snippets: {} as never, onStatus: () => undefined })
    await expect(sync.enable({ path, password: 'correct horse battery', includeSecrets: false, rememberPassword: false, create: false })).rejects.toThrow(/32 MB, too large/)
    sync.dispose()
  })
})

describe('sync and persistence races', () => {
  async function setup() {
    const dir = mkdtempSync(join(tmpdir(), 'sb-sync-'))
    const settings = new SettingsStore(dir)
    const hosts = new HostStore(dir)
    const snippets = new SnippetStore(dir)
    await settings.update({ sync: { ...settings.get().sync, enabled: true, shareId: 'a', itemId: 'note' } })
    await hosts.save(h('local', 1))
    const pp = new ProtonPass(() => { throw new Error('Unexpected CLI call') })
    vi.spyOn(pp, 'readField').mockResolvedValue(JSON.stringify({
      hosts: [h('remote', 2)],
      snippets: [{ id: 'r', name: 'remote', command: 'ls', createdAt: 2, updatedAt: 2 }]
    }))
    const write = vi.spyOn(pp, 'writeField').mockResolvedValue(undefined)
    return { dir, settings, hosts, snippets, write, sync: () => syncHosts(pp, hosts, settings, snippets) }
  }

  it('merges edits during a Proton Pass write and includes them in the note', async () => {
    const { dir, hosts, snippets, write, sync } = await setup()
    write.mockImplementationOnce(async () => {
      await hosts.save(h('late', 3))
      await snippets.save({ name: 'late', command: 'pwd' })
    })
    expect((await sync()).ok).toBe(true)
    const note = decodePayload(write.mock.lastCall![3])
    expect(note.hosts.map((x) => x.id).sort()).toEqual(['late', 'local', 'remote'])
    expect(note.snippets.map((x) => x.name).sort()).toEqual(['late', 'remote'])
    expect(new HostStore(dir).list()).toEqual(note.hosts)
    expect(new SnippetStore(dir).list()).toEqual(note.snippets)
  })

  it.each([true, false])('keeps the new vault settings after an obsolete write (success=%s)', async (success) => {
    const { settings, write, hosts, sync } = await setup()
    const next = { ...settings.get().sync, enabled: false, shareId: 'b', itemId: '' }
    write.mockImplementationOnce(async () => {
      await settings.update({ sync: next })
      if (!success) throw new Error('Error from the old vault')
    })
    expect((await sync()).ok).toBe(false)
    expect(settings.get().sync).toEqual(next)
    expect(hosts.get('remote')).toBeUndefined()
  })

  it('checks for a queued edit before installing the merged host list', async () => {
    const { hosts, write, sync } = await setup()
    let pending: Promise<void> | undefined
    write.mockImplementationOnce(async () => {
      pending = hosts.remove('local')
    })
    expect((await sync()).ok).toBe(true)
    await pending
    expect(hosts.list().map((x) => x.id)).toEqual(['remote'])
    expect(hosts.tombstones().local).toBeGreaterThan(0)
  })

  it('reports a failed write only to the caller and lets the next write succeed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sb-write-'))
    const blocked = join(dir, 'folder')
    writeFileSync(blocked, 'a file')
    const path = join(blocked, 'value.json')
    await expect(writeText(path, 'first')).rejects.toThrow()
    // Let a rejection from the internal queue surface before the next write.
    await new Promise((resolve) => setImmediate(resolve))
    renameSync(blocked, join(dir, 'moved'))
    await writeText(path, 'second')
    expect(readFileSync(path, 'utf8')).toBe('second')
  })
})
