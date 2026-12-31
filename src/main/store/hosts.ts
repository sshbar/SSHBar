import { join } from 'node:path'
import { MutationQueue, type ChangeSource } from '../../shared/syncStore'
import type { Host, HostInput } from '../../shared/types'
import { safeHostId, sanitizeHost } from '../../shared/hostModel'
import { readJsonSync, writeJson } from './jsonFile'

export { sanitizeHost, sanitizeForwards } from '../../shared/hostModel'

interface HostsFile {
  version: 1
  hosts: Host[]
  /** id -> deletedAt, so deletions propagate through sync */
  deleted: Record<string, number>
}

export class HostStore {
  revision = 0
  private mutations = new MutationQueue()
  private file: string
  private data: HostsFile
  private listeners = new Set<(hosts: Host[], source: ChangeSource) => void>()

  constructor(dir: string) {
    this.file = join(dir, 'hosts.json')
    const raw = readJsonSync<Partial<HostsFile>>(this.file, {})
    const hosts: Host[] = []
    for (const h of raw.hosts ?? []) {
      try {
        hosts.push(sanitizeHost(h))
      } catch {
        /* drop corrupt entries */
      }
    }
    const deleted: Record<string, number> = Object.create(null)
    if (raw.deleted && typeof raw.deleted === 'object' && !Array.isArray(raw.deleted)) {
      for (const [k, v] of Object.entries(raw.deleted)) if (typeof v === 'number' && Number.isFinite(v)) deleted[k] = v
    }
    this.data = { version: 1, hosts, deleted }
  }

  list(): Host[] {
    return structuredClone(this.data.hosts)
  }

  get(id: string): Host | undefined {
    const h = this.data.hosts.find((x) => x.id === id)
    return h ? structuredClone(h) : undefined
  }

  tombstones(): Record<string, number> {
    return Object.assign(Object.create(null), this.data.deleted)
  }

  onChange(cb: (hosts: Host[], source: ChangeSource) => void): () => void {
    this.listeners.add(cb)
    return () => this.listeners.delete(cb)
  }

  save(input: HostInput): Promise<Host> {
    return this.mutations.run(async () => {
      const now = Date.now()
      const normId = typeof input.id === 'string' && input.id ? safeHostId(input.id) : undefined
      const existing = normId ? this.data.hosts.find((h) => h.id === normId) : undefined
      const host = sanitizeHost({ ...input, createdAt: existing?.createdAt ?? now, updatedAt: now }, now)
      const nextHosts = existing ? this.data.hosts.map((h) => (h.id === host.id ? host : h)) : [...this.data.hosts, host]
      const nextDeleted = Object.assign(Object.create(null), this.data.deleted) as Record<string, number>
      delete nextDeleted[host.id]
      await this.commit({ version: 1, hosts: nextHosts, deleted: nextDeleted })
      return structuredClone(host)
    })
  }

  remove(id: string): Promise<void> {
    return this.mutations.run(async () => {
      const nextHosts = this.data.hosts.filter((h) => h.id !== id)
      const nextDeleted = Object.assign(Object.create(null), this.data.deleted) as Record<string, number>
      nextDeleted[id] = Date.now()
      await this.commit({ version: 1, hosts: nextHosts, deleted: nextDeleted })
    })
  }

  /** Replace all data (used by sync after merging). */
  replaceAll(hosts: Host[], deleted: Record<string, number>, check?: () => void, source: ChangeSource = 'file'): Promise<void> {
    return this.mutations.run(async () => {
      check?.()
      await this.commit({ version: 1, hosts, deleted: Object.assign(Object.create(null), deleted) }, source)
    })
  }

  private async commit(next: HostsFile, source: ChangeSource = 'local'): Promise<void> {
    await writeJson(this.file, next)
    this.data = next
    this.revision++
    const snapshot = this.list()
    for (const l of this.listeners) l(snapshot, source)
  }
}
