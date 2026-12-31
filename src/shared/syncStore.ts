/** Mutations must read the result of the previous commit, including when it failed. */
export class MutationQueue {
  private tail = Promise.resolve()

  run<T>(work: () => Promise<T>): Promise<T> {
    const result = this.tail.then(work)
    this.tail = result.then(() => undefined, () => undefined)
    return result
  }
}

export type ChangeSource = 'local' | 'file' | 'protonpass'

export interface SyncStore<T> {
  /** Bumped whenever the visible state changes. Simple adapters can omit it. */
  readonly revision?: number
  list(): T[]
  tombstones(): Record<string, number>
  /** Recheck the snapshot inside the mutation queue, immediately before committing. */
  replaceAll(items: T[], deleted: Record<string, number>, check?: () => void, source?: ChangeSource): Promise<void>
}

class ConcurrentEdit extends Error {}

/** Keep slow keychain and network calls outside the write queue. A local edit during
 * those calls invalidates the prepared merge, even if the edit is still being saved. */
export function snapshot<T>(store: SyncStore<T>, checkTarget?: () => void) {
  const items = store.list()
  const deleted = store.tombstones()
  const before = store.revision ?? JSON.stringify([items, deleted])
  return {
    items,
    deleted,
    check(): void {
      checkTarget?.()
      const current = store.revision ?? JSON.stringify([store.list(), store.tombstones()])
      if (before !== current) {
        throw new ConcurrentEdit('Local data changed during sync. Try syncing again.')
      }
    }
  }
}

/** If edits keep arriving the debounced sync will pick them up when things settle. */
export async function retryMerge<T>(merge: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await merge()
    } catch (e) {
      if (!(e instanceof ConcurrentEdit) || attempt >= 2) throw e
    }
  }
}
