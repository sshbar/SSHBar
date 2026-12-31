// Persistent stores for the Android app (JSON files in the app's private storage).
import type { Host, HostInput, KnownHostEntry, Settings, Snippet, SnippetInput } from '../shared/types'
import { safeHostId, sanitizeHost } from '../shared/hostModel'
import { sanitizeSnippet } from '../shared/snippetModel'
import { sanitizeSettings } from '../shared/settingsModel'
import { MutationQueue } from '../shared/syncStore'
import { Native } from './native'

async function load<T>(name: string, fallback: T): Promise<T> {
  try {
    const { data } = await Native.readText({ name })
    if (!data) return fallback
    const parsed = JSON.parse(data) as unknown
    if (parsed === null || (typeof fallback === 'object' && fallback !== null && (typeof parsed !== 'object' || Array.isArray(parsed) !== Array.isArray(fallback)))) {
      return fallback
    }
    return parsed as T
  } catch {
    return fallback
  }
}

function cleanTombstones(v: unknown): Record<string, number> {
  const out: Record<string, number> = Object.create(null)
  if (!v || typeof v !== 'object' || Array.isArray(v)) return out
  for (const [k, at] of Object.entries(v)) if (typeof at === 'number' && Number.isFinite(at)) out[k] = at
  return out
}

// The native bridge can finish requests out of order. Capture each synchronous
// mutation now, then persist those snapshots in order.
const writes = new MutationQueue()
function save(name: string, data: unknown): Promise<void> {
  const text = JSON.stringify(data)
  return writes.run(() => Native.writeText({ name, data: text }))
}

type Listener<T> = (v: T, fromSync: boolean) => void

class Emitter<T> {
  private ls = new Set<Listener<T>>()
  on(cb: Listener<T>): () => void {
    this.ls.add(cb)
    return () => this.ls.delete(cb)
  }
  emit(v: T, fromSync = false): void {
    for (const l of this.ls) l(v, fromSync)
  }
}

export class MobileHosts {
  revision = 0
  private hosts: Host[] = []
  private deleted: Record<string, number> = Object.create(null)
  readonly changed = new Emitter<Host[]>()

  async init(): Promise<void> {
    const raw = await load<{ hosts?: Host[]; deleted?: Record<string, number> }>('hosts.json', {})
    this.hosts = []
    for (const h of Array.isArray(raw.hosts) ? raw.hosts : []) {
      try {
        this.hosts.push(sanitizeHost(h))
      } catch {
        /* skip */
      }
    }
    this.deleted = cleanTombstones(raw.deleted)
  }

  list(): Host[] {
    return structuredClone(this.hosts)
  }
  get(id: string): Host | undefined {
    const h = this.hosts.find((x) => x.id === id)
    return h ? structuredClone(h) : undefined
  }
  tombstones(): Record<string, number> {
    return Object.assign(Object.create(null), this.deleted)
  }

  async save(input: HostInput): Promise<Host> {
    const now = Date.now()
    const normId = typeof input.id === 'string' && input.id ? safeHostId(input.id) : undefined
    const existing = normId ? this.hosts.find((h) => h.id === normId) : undefined
    const host = sanitizeHost({ ...input, createdAt: existing?.createdAt ?? now, updatedAt: now }, now)
    this.hosts = existing ? this.hosts.map((h) => (h.id === host.id ? host : h)) : [...this.hosts, host]
    delete this.deleted[host.id]
    await this.persist()
    return structuredClone(host)
  }

  async remove(id: string): Promise<void> {
    this.hosts = this.hosts.filter((h) => h.id !== id)
    this.deleted[id] = Date.now()
    await this.persist()
  }

  async replaceAll(hosts: Host[], deleted: Record<string, number>, check?: () => void): Promise<void> {
    check?.()
    this.hosts = hosts
    this.deleted = Object.assign(Object.create(null), deleted)
    await this.persist(true)
  }

  private async persist(fromSync = false): Promise<void> {
    this.revision++
    await save('hosts.json', { version: 1, hosts: this.hosts, deleted: this.deleted })
    this.changed.emit(this.list(), fromSync)
  }
}

export class MobileSnippets {
  revision = 0
  private items: Snippet[] = []
  private deleted: Record<string, number> = Object.create(null)
  readonly changed = new Emitter<Snippet[]>()

  async init(): Promise<void> {
    const raw = await load<{ snippets?: Snippet[]; deleted?: Record<string, number> }>('snippets.json', {})
    this.items = []
    for (const s of Array.isArray(raw.snippets) ? raw.snippets : []) {
      try {
        this.items.push(sanitizeSnippet(s))
      } catch {
        /* skip */
      }
    }
    this.deleted = cleanTombstones(raw.deleted)
  }
  list(): Snippet[] {
    return structuredClone(this.items)
  }
  tombstones(): Record<string, number> {
    return Object.assign(Object.create(null), this.deleted)
  }
  async save(input: SnippetInput): Promise<Snippet> {
    const now = Date.now()
    const normId = typeof input.id === 'string' && input.id ? safeHostId(input.id) : undefined
    const existing = normId ? this.items.find((s) => s.id === normId) : undefined
    const snip = sanitizeSnippet({ ...input, createdAt: existing?.createdAt ?? now, updatedAt: now }, now)
    this.items = existing ? this.items.map((s) => (s.id === snip.id ? snip : s)) : [...this.items, snip]
    delete this.deleted[snip.id]
    await this.persist()
    return structuredClone(snip)
  }
  async remove(id: string): Promise<void> {
    this.items = this.items.filter((s) => s.id !== id)
    this.deleted[id] = Date.now()
    await this.persist()
  }
  async replaceAll(items: Snippet[], deleted: Record<string, number>, check?: () => void): Promise<void> {
    check?.()
    this.items = items
    this.deleted = Object.assign(Object.create(null), deleted)
    await this.persist(true)
  }
  private async persist(fromSync = false): Promise<void> {
    this.revision++
    await save('snippets.json', { version: 1, snippets: this.items, deleted: this.deleted })
    this.changed.emit(this.list(), fromSync)
  }
}

export class MobileSettings {
  private data: Settings = sanitizeSettings({})
  readonly changed = new Emitter<Settings>()
  async init(): Promise<void> {
    this.data = sanitizeSettings(await load<Partial<Settings>>('settings.json', {}))
  }
  get(): Settings {
    return structuredClone(this.data)
  }
  async update(patch: Partial<Settings>): Promise<Settings> {
    this.data = sanitizeSettings({
      ...this.data,
      ...patch,
      sync: { ...this.data.sync, ...(patch.sync ?? {}) },
      fileSync: { ...this.data.fileSync, ...(patch.fileSync ?? {}) }
    })
    await save('settings.json', this.data)
    this.changed.emit(this.get())
    return this.get()
  }
}

export function hostKeyName(host: string, port: number): string {
  const h = host.toLowerCase()
  return port === 22 ? h : `[${h}]:${port}`
}

/** Trust-on-first-use host keys (same semantics as the desktop store, without ~/.ssh/known_hosts). */
type KnownMap = Record<string, { keyType: string; key: string; fingerprint: string; addedAt: number }[]>

export class MobileKnownHosts {
  private hosts: KnownMap = Object.create(null)

  async init(): Promise<void> {
    const raw = (await load<{ hosts?: KnownMap }>('known_hosts.json', {})).hosts
    const map: KnownMap = Object.create(null)
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [k, v] of Object.entries(raw)) {
        if (!Array.isArray(v)) continue
        const key = k.toLowerCase()
        map[key] = [...(map[key] ?? []), ...v]
      }
    }
    this.hosts = map
  }

  knownKeyTypes(host: string, port: number): string[] {
    const types: string[] = []
    for (const e of this.hosts[hostKeyName(host, port)] ?? []) {
      if (!types.includes(e.keyType)) types.push(e.keyType)
    }
    return types
  }

  check(host: string, port: number, keyType: string, key: string): { state: 'trusted' } | { state: 'unknown' } | { state: 'changed'; known: string[] } {
    const entries = this.hosts[hostKeyName(host, port)] ?? []
    if (entries.some((e) => e.keyType === keyType && e.key === key)) return { state: 'trusted' }
    if (entries.length) return { state: 'changed', known: entries.map((e) => e.fingerprint) }
    return { state: 'unknown' }
  }

  async trust(host: string, port: number, keyType: string, key: string, fingerprint: string): Promise<void> {
    const name = hostKeyName(host, port)
    this.hosts[name] = [...(this.hosts[name] ?? []).filter((e) => e.keyType !== keyType), { keyType, key, fingerprint, addedAt: Date.now() }]
    await save('known_hosts.json', { version: 1, hosts: this.hosts })
  }

  list(): KnownHostEntry[] {
    return Object.entries(this.hosts)
      .flatMap(([hostKey, es]) => es.map((e) => ({ hostKey, keyType: e.keyType, fingerprint: e.fingerprint, addedAt: e.addedAt })))
      .sort((a, b) => a.hostKey.localeCompare(b.hostKey))
  }

  async remove(hostKey: string): Promise<void> {
    delete this.hosts[hostKey.toLowerCase()]
    await save('known_hosts.json', { version: 1, hosts: this.hosts })
  }
}
