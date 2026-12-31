import { promises as fs } from 'node:fs'
import { basename, join, relative, resolve, sep } from 'node:path'
import { posix } from 'node:path'
import type { SFTPWrapper, Stats } from 'ssh2'
import type { DirListing, FileEntry, FileKind } from '../../shared/types'
import { downloadName, localPathKey } from '../../shared/transferNames'

const MAX_WALK_DEPTH = 64

const S_IFMT = 0o170000
const S_IFDIR = 0o040000
const S_IFREG = 0o100000
const S_IFLNK = 0o120000

export function kindOf(mode: number): FileKind {
  const t = mode & S_IFMT
  if (t === S_IFDIR) return 'dir'
  if (t === S_IFREG) return 'file'
  if (t === S_IFLNK) return 'link'
  return 'other'
}

export function permString(mode: number): string {
  const t = mode & S_IFMT
  const type = t === S_IFDIR ? 'd' : t === S_IFLNK ? 'l' : t === S_IFREG ? '-' : '?'
  const rwx = (bits: number): string => `${bits & 4 ? 'r' : '-'}${bits & 2 ? 'w' : '-'}${bits & 1 ? 'x' : '-'}`
  return type + rwx((mode >> 6) & 7) + rwx((mode >> 3) & 7) + rwx(mode & 7)
}

function p<T>(fn: (cb: (err: Error | null | undefined, res: T) => void) => void): Promise<T> {
  return new Promise((resolve, reject) => fn((err, res) => (err ? reject(err) : resolve(res))))
}

function sftpError(e: unknown, path: string): Error {
  const err = e as { code?: number; message?: string }
  const codes: Record<number, string> = { 2: 'No such file or directory', 3: 'Permission denied', 4: 'Operation failed' }
  const msg = (err.code !== undefined && codes[err.code]) || err.message || 'SFTP error'
  return new Error(`${msg}: ${path}`)
}

export async function remoteRealpath(sftp: SFTPWrapper, path: string): Promise<string> {
  return p<string>((cb) => sftp.realpath(path, cb))
}

export async function remoteStat(sftp: SFTPWrapper, path: string): Promise<Stats> {
  return p<Stats>((cb) => sftp.stat(path, cb))
}

export async function remoteList(sftp: SFTPWrapper, dir: string): Promise<DirListing> {
  let list: { filename: string; attrs: Stats }[]
  try {
    list = await p((cb) => sftp.readdir(dir, cb))
  } catch (e) {
    throw sftpError(e, dir)
  }
  const entries: FileEntry[] = list
    .filter((f) => f.filename !== '.' && f.filename !== '..' && !f.filename.includes('/'))
    .map((f) => ({
      name: f.filename,
      path: posix.join(dir, f.filename),
      kind: kindOf(f.attrs.mode),
      size: f.attrs.size,
      mtime: f.attrs.mtime * 1000,
      mode: f.attrs.mode,
      permissions: permString(f.attrs.mode)
    }))
  // Resolve whether symlinks point at directories (bounded parallelism).
  const links = entries.filter((e) => e.kind === 'link')
  for (let i = 0; i < links.length; i += 16) {
    await Promise.all(
      links.slice(i, i + 16).map(async (l) => {
        try {
          l.isDirLink = kindOf((await remoteStat(sftp, l.path)).mode) === 'dir'
        } catch {
          l.isDirLink = false
        }
      })
    )
  }
  return { path: dir, parent: dir === '/' ? null : posix.dirname(dir), entries }
}

export async function remoteMkdir(sftp: SFTPWrapper, path: string): Promise<void> {
  try {
    await p<void>((cb) => sftp.mkdir(path, (err) => cb(err, undefined)))
  } catch (e) {
    throw sftpError(e, path)
  }
}

export async function remoteRename(sftp: SFTPWrapper, from: string, to: string): Promise<void> {
  try {
    await p<void>((cb) => sftp.rename(from, to, (err) => cb(err, undefined)))
  } catch (e) {
    throw sftpError(e, from)
  }
}

/** Delete files and directories (recursively). Symlinks are removed, never followed. */
export async function remoteRemove(sftp: SFTPWrapper, path: string, depth = 0): Promise<void> {
  const norm = posix.normalize(path)
  if (!path || norm === '/' || norm === '.' || norm === '..') throw new Error('Refusing to delete /')
  if (depth > MAX_WALK_DEPTH) throw new Error('Directory nesting too deep')
  let st: Stats
  try {
    st = await p<Stats>((cb) => sftp.lstat(path, cb))
  } catch (e) {
    throw sftpError(e, path)
  }
  if (kindOf(st.mode) === 'dir') {
    const list = await p<{ filename: string }[]>((cb) => sftp.readdir(path, cb))
    for (const f of list) {
      if (f.filename === '.' || f.filename === '..' || f.filename.includes('/')) continue
      await remoteRemove(sftp, posix.join(path, f.filename), depth + 1)
    }
    await p<void>((cb) => sftp.rmdir(path, (err) => cb(err, undefined))).catch((e) => {
      throw sftpError(e, path)
    })
  } else {
    await p<void>((cb) => sftp.unlink(path, (err) => cb(err, undefined))).catch((e) => {
      throw sftpError(e, path)
    })
  }
}

// ---------- transfer planning ----------

export interface PlannedFile {
  src: string
  dst: string
  size: number
  mode?: number
}

export interface TransferPlan {
  dirs: string[]
  files: PlannedFile[]
  bytes: number
}

function assertInside(root: string, target: string): string {
  const rel = relative(root, target)
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || resolve(root, rel) !== resolve(target)) {
    throw new Error(`Refusing unsafe destination path: ${target}`)
  }
  return target
}

/** Walk a remote path and plan a download into localDir. */
export async function planDownload(
  sftp: SFTPWrapper,
  remotePath: string,
  localDir: string,
  isCancelled: () => boolean = () => false,
  name = safeLocalName(posix.basename(remotePath))
): Promise<TransferPlan> {
  const plan: TransferPlan = { dirs: [], files: [], bytes: 0 }
  const rootDir = resolve(localDir)
  const destinations = new Set<string>()
  const walk = async (src: string, dst: string, depth: number, followRootLink: boolean): Promise<void> => {
    if (isCancelled()) throw new Error('cancelled')
    if (depth > MAX_WALK_DEPTH) throw new Error(`Directory nesting too deep: ${src}`)
    assertInside(rootDir, dst)
    // Follow a symlink only at the top level the user explicitly chose; skip nested symlinks to avoid loops/escapes.
    const st = await (followRootLink
      ? remoteStat(sftp, src)
      : p<Stats>((cb) => sftp.lstat(src, cb))
    ).catch((e) => {
      throw sftpError(e, src)
    })
    const kind = kindOf(st.mode)
    if (kind !== 'dir' && kind !== 'file') return
    const key = localPathKey(dst, process.platform)
    if (destinations.has(key)) throw new Error(`Multiple remote items map to ${dst}. Rename one before downloading.`)
    destinations.add(key)
    // The confirmation dialog names the top-level target only. A converted child name
    // must not accidentally replace another file during a confirmed folder merge.
    if (depth > 0 && basename(dst) !== posix.basename(src)) {
      const existing = await fs.lstat(dst).catch((e) => {
        if (e.code !== 'ENOENT') throw e
      })
      if (existing) throw new Error(`Downloading ${src} would overwrite ${dst} after renaming. Rename one first.`)
    }
    if (kind === 'dir') {
      plan.dirs.push(dst)
      const list = await p<{ filename: string }[]>((cb) => sftp.readdir(src, cb))
      for (const f of list) {
        if (isCancelled()) throw new Error('cancelled')
        if (f.filename === '.' || f.filename === '..' || f.filename.includes('/')) continue
        await walk(posix.join(src, f.filename), join(dst, safeLocalName(f.filename)), depth + 1, false)
      }
    } else if (kind === 'file') {
      plan.files.push({ src, dst, size: st.size, mode: st.mode & 0o777 })
      plan.bytes += st.size
    }
  }
  await walk(remotePath, join(rootDir, name), 0, true)
  return plan
}

/** Walk a local path and plan an upload into remoteDir. */
export async function planUpload(
  localPath: string,
  remoteDir: string,
  isCancelled: () => boolean = () => false,
  name = basename(localPath)
): Promise<TransferPlan> {
  const plan: TransferPlan = { dirs: [], files: [], bytes: 0 }
  const walk = async (src: string, dst: string, depth: number, followRootLink: boolean): Promise<void> => {
    if (isCancelled()) throw new Error('cancelled')
    if (depth > MAX_WALK_DEPTH) throw new Error(`Directory nesting too deep: ${src}`)
    const st = followRootLink ? await fs.stat(src) : await fs.lstat(src)
    if (st.isDirectory()) {
      plan.dirs.push(dst)
      for (const name of await fs.readdir(src)) {
        if (isCancelled()) throw new Error('cancelled')
        if (name === '.' || name === '..' || name.includes('/')) continue
        await walk(join(src, name), posix.join(dst, name), depth + 1, false)
      }
    } else if (st.isFile()) {
      plan.files.push({ src, dst, size: st.size, mode: st.mode & 0o777 })
      plan.bytes += st.size
    }
  }
  await walk(localPath, posix.join(remoteDir, name), 0, true)
  return plan
}

/** Sanitize a remote filename for the local filesystem (no path separators, control chars, or Windows reserved names). */
export function safeLocalName(name: string, platform: string = process.platform): string {
  return downloadName(name, platform)
}

export function fastGet(sftp: SFTPWrapper, src: string, dst: string, onStep: (done: number) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.fastGet(src, dst, { concurrency: 64, chunkSize: 32768, step: (done) => onStep(done) }, (err) =>
      err ? reject(sftpError(err, src)) : resolve()
    )
  })
}

export async function fastPut(sftp: SFTPWrapper, src: string, dst: string, mode: number | undefined, onStep: (done: number) => void): Promise<void> {
  try {
    await p<void>((cb) => sftp.fastPut(src, dst, { concurrency: 64, chunkSize: 32768, step: onStep }, (err) => cb(err, undefined)))
    // Keep the staging file private during upload. fastPut skips its mode option for empty files.
    if (mode !== undefined) await p<void>((cb) => sftp.chmod(dst, mode, (err) => cb(err, undefined)))
  } catch (e) {
    throw sftpError(e, dst)
  }
}

/** Reserve a fresh remote file before fastPut opens it for writing. */
export function createRemoteTemp(sftp: SFTPWrapper, path: string): Promise<Buffer> {
  return p<Buffer>((cb) => sftp.open(path, 'wx', 0o600, cb))
}

/** POSIX rename can replace an existing file. Plain SFTP rename is safe for new files. */
export async function commitUpload(sftp: SFTPWrapper, tmp: string, dst: string, replace: boolean): Promise<void> {
  if (replace && sftp.ext_openssh_rename) {
    try {
      await p<void>((cb) => sftp.ext_openssh_rename(tmp, dst, (err) => cb(err, undefined)))
      return
    } catch (e) {
      if ((e as { code?: number }).code !== 8 && !(e as Error).message.includes('does not support')) throw sftpError(e, dst)
    }
  }
  // Never unlink the destination to make room on servers without atomic replace.
  try {
    await remoteRename(sftp, tmp, dst)
  } catch (e) {
    const reason = replace ? 'The server may not support atomic replacement' : 'Check whether the file already exists'
    throw new Error(`Could not rename the upload to ${dst}. ${reason}. ${(e as Error).message}`)
  }
}

export async function ensureRemoteDir(sftp: SFTPWrapper, dir: string, replace = true): Promise<void> {
  if (!replace) return remoteMkdir(sftp, dir)
  try {
    const st = await p<Stats>((cb) => sftp.lstat(dir, cb))
    if (kindOf(st.mode) === 'dir') return
    throw new Error(`Not a directory: ${dir}`)
  } catch (e) {
    if ((e as { code?: number }).code !== 2) throw e
    await remoteMkdir(sftp, dir)
  }
}
