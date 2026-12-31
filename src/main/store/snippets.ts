import { join } from 'node:path'
import { MutationQueue, type ChangeSource } from '../../shared/syncStore'
import type { Snippet, SnippetInput } from '../../shared/types'
import { readJsonSync, writeJson } from './jsonFile'
import { safeHostId } from '../../shared/hostModel'
import { sanitizeSnippet } from '../../shared/snippetModel'

export { sanitizeSnippet }

interface SnippetsFile {
  version: 1
  snippets: Snippet[]
  deleted: Record<string, number>
}

/** Saved commands, with deletion tombstones so removals propagate through sync. */
export class SnippetStore {
  revision = 0
  private mutations = new MutationQueue()
  private file: string
  private data: SnippetsFile
  private listeners = new Set<(s: Snippet[], source: ChangeSource) => void>()

  constructor(dir: string) {
    this.file = join(dir, 'snippets.json')
    const raw = readJsonSync<Partial<SnippetsFile>>(this.file, {})
    const snippets: Snippet[] = []
    for (const s of raw.snippets ?? []) {
      try {
        snippets.push(sanitizeSnippet(s))
      } catch {
        /* drop invalid */
      }
    }
    const deleted: Record<string, number> = Object.create(null)
    if (raw.deleted && typeof raw.deleted === 'object' && !Array.isArray(raw.deleted)) {
      for (const [k, v] of Object.entries(raw.deleted)) if (typeof v === 'number' && Number.isFinite(v)) deleted[k] = v
    }
    this.data = { version: 1, snippets, deleted }
  }

  list(): Snippet[] {
    return structuredClone(this.data.snippets)
  }

  tombstones(): Record<string, number> {
    return Object.assign(Object.create(null), this.data.deleted)
  }

  onChange(cb: (s: Snippet[], source: ChangeSource) => void): () => void {
    this.listeners.add(cb)
    return () => this.listeners.delete(cb)
  }

  save(input: SnippetInput): Promise<Snippet> {
    return this.mutations.run(async () => {
      const now = Date.now()
      const normId = typeof input.id === 'string' && input.id ? safeHostId(input.id) : undefined
      const existing = normId ? this.data.snippets.find((s) => s.id === normId) : undefined
      const snip = sanitizeSnippet({ ...input, createdAt: existing?.createdAt ?? now, updatedAt: now }, now)
      const nextSnips = existing ? this.data.snippets.map((s) => (s.id === snip.id ? snip : s)) : [...this.data.snippets, snip]
      const nextDeleted = Object.assign(Object.create(null), this.data.deleted) as Record<string, number>
      delete nextDeleted[snip.id]
      await this.commit({ version: 1, snippets: nextSnips, deleted: nextDeleted })
      return structuredClone(snip)
    })
  }

  remove(id: string): Promise<void> {
    return this.mutations.run(async () => {
      const nextSnips = this.data.snippets.filter((s) => s.id !== id)
      const nextDeleted = Object.assign(Object.create(null), this.data.deleted) as Record<string, number>
      nextDeleted[id] = Date.now()
      await this.commit({ version: 1, snippets: nextSnips, deleted: nextDeleted })
    })
  }

  replaceAll(snippets: Snippet[], deleted: Record<string, number>, check?: () => void, source: ChangeSource = 'file'): Promise<void> {
    return this.mutations.run(async () => {
      check?.()
      await this.commit({ version: 1, snippets, deleted: Object.assign(Object.create(null), deleted) }, source)
    })
  }

  private async commit(next: SnippetsFile, source: ChangeSource = 'local'): Promise<void> {
    await writeJson(this.file, next)
    this.data = next
    this.revision++
    const snap = this.list()
    for (const l of this.listeners) l(snap, source)
  }
}
