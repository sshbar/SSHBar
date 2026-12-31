import { promises as fs, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomBytes } from 'node:crypto'

/** Read a JSON file synchronously, returning `fallback` if it is missing, unreadable or wrong type. */
export function readJsonSync<T>(file: string, fallback: T): T {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown
    if (parsed === null || (typeof fallback === 'object' && fallback !== null && (typeof parsed !== 'object' || Array.isArray(parsed) !== Array.isArray(fallback)))) {
      return fallback
    }
    return parsed as T
  } catch {
    return fallback
  }
}

/**
 * Write text atomically (write to a unique temp file with O_EXCL, then rename) with owner-only permissions.
 * Writes to the same file are serialized so a slow write never overwrites a newer one.
 */
const queues = new Map<string, Promise<void>>()

async function atomicWrite(file: string, text: string): Promise<void> {
  await fs.mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${randomBytes(8).toString('hex')}.tmp`
  try {
    await fs.writeFile(tmp, text, { mode: 0o600, flag: 'wx' })
    for (let attempt = 0; ; attempt++) {
      try {
        await fs.rename(tmp, file)
        return
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code
        if (attempt < 3 && (code === 'EPERM' || code === 'EBUSY')) {
          await new Promise((r) => setTimeout(r, 40 * (attempt + 1)))
          continue
        }
        throw e
      }
    }
  } catch (e) {
    await fs.rm(tmp, { force: true }).catch(() => undefined)
    throw e
  }
}

export function writeJson(file: string, data: unknown): Promise<void> {
  return writeText(file, JSON.stringify(data, null, 2))
}

/** Write text atomically (temp file + rename), serialized per file like writeJson. */
export function writeText(file: string, text: string): Promise<void> {
  const prev = queues.get(file) ?? Promise.resolve()
  const next = prev.catch(() => undefined).then(() => atomicWrite(file, text))
  const tracked = next.finally(() => {
    if (queues.get(file) === tracked) queues.delete(file)
  })
  queues.set(file, tracked)
  return tracked
}
