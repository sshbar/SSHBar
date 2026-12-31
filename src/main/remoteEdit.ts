// Edit a remote file in a local editor: download it to a private temp folder, open it, and upload
// it again every time the editor saves. Contains no Electron code, so it can be tested on its own.
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promises as fs, unwatchFile, watchFile, type Stats } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { SFTPWrapper } from 'ssh2'
import type { EditEvent } from '../shared/types'

/** Larger files are better downloaded: an editor isn't the place for them. */
export const MAX_EDIT_BYTES = 20 * 1024 * 1024
const SAVE_SETTLE_MS = 400
const WIN_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i

export interface RemoteEditDeps {
  /** Folder for the local copies; only this app's user can read it. */
  tempRoot: string
  /** SFTP channel of a connected session (throws when it isn't connected). */
  sftp(sessionId: string): Promise<SFTPWrapper>
  /** Open the local copy in the user's editor. */
  openInEditor(localPath: string): Promise<void>
  /** The file changed on the server since it was opened: overwrite it? */
  confirmOverwrite(name: string): Promise<boolean>
  emit(ev: EditEvent): void
}

interface Edit {
  sessionId: string
  remotePath: string
  name: string
  localPath: string
  /** remote mtime (seconds) and size as last downloaded or uploaded, to notice edits made by others */
  remote: { mtime: number; size: number }
  uploadedHash: string
  declinedHash?: string
  timer?: NodeJS.Timeout
  active?: Promise<void>
  closed: boolean
}

const hash = (data: Buffer): string => createHash('sha256').update(data).digest('hex')

/** Keep a small record of the last confirmed server copy, outside the editor's working directory. */
async function markClean(path: string, digest: string): Promise<void> {
  await fs.writeFile(dirname(path) + '.json', JSON.stringify({ name: basename(path), digest }), { mode: 0o600 })
}

/** An unreadable copy or an interrupted marker write is always kept for recovery. */
async function removeIfClean(path: string, digest: string): Promise<boolean> {
  try {
    const st = await fs.lstat(path)
    if (!st.isFile() || st.size > MAX_EDIT_BYTES || hash(await fs.readFile(path)) !== digest) return false
    await fs.unlink(path)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT'
  }
}

async function removeEmptyDir(dir: string): Promise<void> {
  await fs.rmdir(dir).catch(() => undefined)
  await fs.rm(dir + '.json', { force: true }).catch(() => undefined)
}

const posixBase = (p: string): string => p.split('/').filter(Boolean).pop() ?? 'file'

/** A file name safe on every OS (keeps the extension, so the right editor opens it). */
export function safeLocalName(remotePath: string): string {
  let name = posixBase(remotePath).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '')
  if (WIN_RESERVED.test(name)) name = `_${name}`
  return name || 'file'
}

const statRemote = (sftp: SFTPWrapper, path: string): Promise<{ mtime: number; size: number; isFile: boolean }> =>
  new Promise((resolve, reject) =>
    sftp.stat(path, (err, st) => (err ? reject(err) : resolve({ mtime: st.mtime, size: st.size, isFile: st.isFile() })))
  )

const readRemote = (sftp: SFTPWrapper, path: string): Promise<Buffer> =>
  new Promise((resolve, reject) =>
    sftp.readFile(path, (err, data) => {
      if (err) return reject(err)
      if (data.length > MAX_EDIT_BYTES) return reject(new Error(`This file is ${Math.round(data.length / 1e6)} MB. Download it instead: editing is for files up to 20 MB.`))
      resolve(data)
    })
  )

/** Overwrites in place, so the file keeps its owner and permissions. */
const writeRemote = (sftp: SFTPWrapper, path: string, data: Buffer): Promise<void> =>
  new Promise((resolve, reject) => sftp.writeFile(path, data, (err) => (err ? reject(err) : resolve())))

export class RemoteEdits {
  private edits = new Map<string, Edit>()
  private opening = new Map<string, { sessionId: string; controller: AbortController; promise: Promise<void> }>()
  private recovery?: Promise<string[]>

  constructor(private deps: RemoteEditDeps) {}

  /** On a crash the watcher never gets a chance to record that the editor saved. Check the bytes. */
  recoverOnStartup(): Promise<string[]> {
    this.recovery ??= this.recover()
    return this.recovery
  }

  private async recover(): Promise<string[]> {
    const kept: string[] = []
    const dirs = await fs.readdir(this.deps.tempRoot, { withFileTypes: true }).catch(() => [])
    for (const entry of dirs) {
      if (!entry.isDirectory() || !entry.name.startsWith('e-')) continue
      const dir = join(this.deps.tempRoot, entry.name)
      const files = await fs.readdir(dir).catch(() => null)
      if (!files) {
        kept.push(dir)
        continue
      }
      const marker = await fs.readFile(dir + '.json', 'utf8').then((text) => JSON.parse(text)).catch(() => null)
      for (const name of files) {
        const path = join(dir, name)
        if (name === marker?.name && await removeIfClean(path, marker.digest)) continue
        kept.push(path)
      }
      await removeEmptyDir(dir)
    }
    return kept
  }

  private key(sessionId: string, remotePath: string): string {
    return `${sessionId}\n${remotePath}`
  }

  open(sessionId: string, remotePath: string): Promise<void> {
    const k = this.key(sessionId, remotePath)
    const existing = this.edits.get(k)
    if (existing) return this.deps.openInEditor(existing.localPath)
    const inflight = this.opening.get(k)
    if (inflight) return inflight.promise
    const controller = new AbortController()
    const promise = this.doOpen(sessionId, remotePath, k, controller.signal).finally(() => {
      if (this.opening.get(k)?.controller === controller) this.opening.delete(k)
    })
    this.opening.set(k, { sessionId, controller, promise })
    return promise
  }

  private async doOpen(sessionId: string, remotePath: string, k: string, signal: AbortSignal): Promise<void> {
    await this.recoverOnStartup()
    if (signal.aborted) return
    const sftp = await this.deps.sftp(sessionId)
    if (signal.aborted) return
    const st = await statRemote(sftp, remotePath)
    if (signal.aborted) return
    if (!st.isFile) throw new Error('Only files can be edited')
    if (st.size > MAX_EDIT_BYTES) throw new Error(`This file is ${Math.round(st.size / 1e6)} MB. Download it instead: editing is for files up to 20 MB.`)
    const data = await readRemote(sftp, remotePath)
    if (signal.aborted) return

    await fs.mkdir(this.deps.tempRoot, { recursive: true, mode: 0o700 })
    const dir = await fs.mkdtemp(join(this.deps.tempRoot, 'e-'))
    const localPath = join(dir, safeLocalName(remotePath))
    const uploadedHash = hash(data)
    try {
      await fs.writeFile(localPath, data, { mode: 0o600 })
      await markClean(localPath, uploadedHash)
      if (!signal.aborted) await this.deps.openInEditor(localPath)
      if (signal.aborted) {
        if (await removeIfClean(localPath, uploadedHash)) await removeEmptyDir(dir)
        return
      }
      const edit: Edit = {
        sessionId,
        remotePath,
        name: posixBase(remotePath),
        localPath,
        remote: { mtime: st.mtime, size: st.size },
        uploadedHash,
        closed: false
      }
      this.edits.set(k, edit)
      // Polling copes with editors that save by writing a new file and renaming it over the old one.
      watchFile(localPath, { interval: 700 }, (cur: Stats) => {
        if (!edit.closed && cur.mtimeMs) this.scheduleUpload(edit)
      })
      this.deps.emit({ sessionId, remotePath, name: edit.name, state: 'opened' })
    } catch (e) {
      if (await removeIfClean(localPath, uploadedHash)) await removeEmptyDir(dir)
      throw e
    }
  }

  private scheduleUpload(edit: Edit): void {
    if (edit.closed) return
    if (edit.timer) clearTimeout(edit.timer)
    // editors often write in several steps: wait until the file stops changing
    edit.timer = setTimeout(() => void this.upload(edit), SAVE_SETTLE_MS)
  }

  /** A save while offline may already have fired its only file-watcher event. */
  resumeSession(sessionId: string): void {
    for (const e of this.edits.values()) {
      if (e.sessionId === sessionId) this.scheduleUpload(e)
    }
  }

  /** Upload the local copy (also used by tests instead of waiting for the watcher). */
  async upload(edit: Edit): Promise<void> {
    if (edit.closed) return
    const active = (edit.active ?? Promise.resolve()).then(() => this.uploadChanged(edit))
    edit.active = active
    await active
    if (edit.active === active) edit.active = undefined
  }

  private async uploadChanged(edit: Edit): Promise<void> {
    if (edit.closed) return
    const ev = { sessionId: edit.sessionId, remotePath: edit.remotePath, name: edit.name }
    try {
      const local = await fs.stat(edit.localPath)
      if (local.size > MAX_EDIT_BYTES) throw new Error('Edited file exceeds the 20 MB limit')
      const data = await fs.readFile(edit.localPath)
      const digest = hash(data)
      if (edit.closed || digest === edit.uploadedHash || digest === edit.declinedHash) return
      this.deps.emit({ ...ev, state: 'saving' })
      const sftp = await this.deps.sftp(edit.sessionId)
      const now = await statRemote(sftp, edit.remotePath)
      if ((now.mtime !== edit.remote.mtime || now.size !== edit.remote.size) && !(await this.deps.confirmOverwrite(edit.name))) {
        edit.declinedHash = digest
        this.deps.emit({ ...ev, state: 'error', message: 'Not saved: the file changed on the server' })
        return
      }
      if (edit.closed) return
      await writeRemote(sftp, edit.remotePath, data)
      const after = await statRemote(sftp, edit.remotePath)
      edit.remote = { mtime: after.mtime, size: after.size }
      edit.uploadedHash = digest
      edit.declinedHash = undefined
      await markClean(edit.localPath, digest)
      this.deps.emit({ ...ev, state: 'saved' })
    } catch (e) {
      if (!edit.closed) this.deps.emit({ ...ev, state: 'error', message: (e as Error).message })
    }
  }

  /** The edit for a file, if it's open (for tests). */
  get(sessionId: string, remotePath: string): Edit | undefined {
    return this.edits.get(this.key(sessionId, remotePath))
  }

  /** Flush before an orderly disconnect. On transport loss, preserve every unconfirmed save. */
  async closeSession(sessionId: string, flush = false): Promise<void> {
    // A later connection can reuse both the tab id and the remote path.
    for (const [k, pending] of this.opening) {
      if (pending.sessionId !== sessionId) continue
      pending.controller.abort()
      this.opening.delete(k)
    }
    const closing = [...this.edits].filter(([, edit]) => edit.sessionId === sessionId)
    await Promise.all(closing.map(async ([k, e]) => {
      unwatchFile(e.localPath)
      if (e.timer) clearTimeout(e.timer)
      this.edits.delete(k)
      if (flush) await this.upload(e)
      e.closed = true
      if (await removeIfClean(e.localPath, e.uploadedHash)) {
        await removeEmptyDir(dirname(e.localPath))
      } else {
        this.deps.emit({ sessionId, remotePath: e.remotePath, name: e.name, state: 'error', message: `Unsent edits kept at ${e.localPath}` })
      }
    }))
  }

  hasOpenEdits(): boolean {
    return this.edits.size > 0 || this.opening.size > 0
  }

  async disposeAll(flush = false): Promise<void> {
    const ids = new Set([...this.edits.values()].map((e) => e.sessionId))
    for (const pending of this.opening.values()) ids.add(pending.sessionId)
    await Promise.all([...ids].map((id) => this.closeSession(id, flush)))
  }
}

/**
 * Open a file in an editor. `command` is the user's choice (e.g. `code` or `"C:\Program Files\…\notepad++.exe"`);
 * without one, the system's choice for the file type, except types the system would run instead of open.
 */
export function editorLauncher(opts: {
  command: string
  platform: string
  runnable: (path: string) => Promise<boolean>
  openPath: (path: string) => Promise<string>
}): (path: string) => Promise<void> {
  const run = (file: string, args: string[]): Promise<void> =>
    new Promise((resolve, reject) => {
      const child = spawn(file, args, { detached: true, stdio: 'ignore', windowsHide: false })
      child.once('error', (e) => reject(new Error(`Could not start the editor ${file}: ${e.message}`)))
      child.once('spawn', () => {
        child.unref()
        resolve()
      })
    })
  return async (path) => {
    const parts = splitCommand(opts.command)
    if (parts.length) return run(parts[0], [...parts.slice(1), path])
    // The local copy is never executable, so on Linux scripts open in the text editor; block launchers/packages xdg-open runs.
    const runs = opts.platform === 'linux' ? /\.(desktop|jar|deb|rpm|appimage)$/i.test(path) : await opts.runnable(path)
    if (runs) {
      // a script or program would run, not open: use the plain text editor instead
      if (opts.platform === 'win32') return run('notepad.exe', [path])
      if (opts.platform === 'darwin') return run('open', ['-t', path])
      throw new Error('This file type would run instead of opening. Choose an editor in Settings → Editing remote files.')
    }
    const err = await opts.openPath(path)
    if (err) throw new Error(err)
  }
}

/** Split a command line into words, honouring "double" and 'single' quotes (no shell involved). */
export function splitCommand(cmd: string): string[] {
  const out: string[] = []
  let cur = ''
  let quote: '"' | "'" | null = null
  let inToken = false
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]
    if (quote) {
      if (ch === quote) quote = null
      else cur += ch
    } else if (ch === '"' || ch === "'") {
      quote = ch
      inToken = true
    } else if (/\s/.test(ch)) {
      if (inToken) {
        out.push(cur)
        cur = ''
        inToken = false
      }
    } else {
      cur += ch
      inToken = true
    }
  }
  if (inToken) out.push(cur)
  return out
}
