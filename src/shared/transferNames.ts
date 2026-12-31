const WIN_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i

export type TransferOptions = { replaceNames: string[] } | { saveAs: string[] }

/** The confirmation dialog and the transfer planner must agree on the final name. */
export function downloadName(name: string, platform: string): string {
  let n = name.replace(/[\u0000-\u001f/\\]/g, '_')
  if (platform === 'win32') {
    n = n.replace(/[<>:"|?*]/g, '_').replace(/[. ]+$/, '_')
    if (WIN_RESERVED.test(n)) n = `_${n}`
  }
  return n === '' || n === '.' || n === '..' ? '_' : n
}

/** Be conservative on platforms whose default volumes are case insensitive. */
export function localPathKey(path: string, platform: string): string {
  if (platform === 'darwin') return path.normalize('NFD').toLowerCase()
  return platform === 'win32' ? path.toLowerCase() : path
}

/** Keep both gives each top-level item a distinct name. Reserve all selected names first
 * so a numbered copy never takes another selected item's original name. */
export function transferConflicts(names: string[], existing: string[], platform: string) {
  const key = (name: string): string => localPathKey(name, platform)
  const taken = new Set(existing.map(key))
  const selected = new Set<string>()
  const duplicates = new Set<string>()
  for (const name of names) {
    const k = key(name)
    if (selected.has(k)) duplicates.add(k)
    selected.add(k)
  }
  const conflicts = names.map((name) => taken.has(key(name)) || duplicates.has(key(name)))
  const next = new Map<string, number>()
  const saveAs = names.map((name) => {
    const k = key(name)
    let result = name
    if (taken.has(k)) {
      const dot = name.lastIndexOf('.')
      const stem = dot > 0 ? name.slice(0, dot) : name
      const ext = dot > 0 ? name.slice(dot) : ''
      let i = next.get(k) ?? 2
      do {
        result = `${stem} (${i++})${ext}`
      } while (taken.has(key(result)) || selected.has(key(result)))
      next.set(k, i)
    }
    taken.add(key(result))
    return result
  })
  return { conflicts, saveAs, canReplace: !duplicates.size }
}
