// Edit a remote file in a local editor: download it to a private temp folder, open it, and upload
// it again every time the editor saves. Contains no Electron code, so it can be tested on its own.
import { execFile } from 'node:child_process'
import { promises as fs, unwatchFile, watchFile, type Stats } from 'node:fs'
import { join } from 'node:path'
import type { SFTPWrapper } from 'ssh2'
import type { EditEvent } from '../shared/types'

/** Larger files are better downloaded: an editor isn't the place for them. */
export const MAX_EDIT_BYTES = 20 * 1024 * 1024
const SAVE_SETTLE_MS = 400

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
  /** local mtime of the copy as last uploaded */
  uploadedLocalMtime: number
  timer?: NodeJS.Timeout
  busy: boolean
  again: boolean
}

const posixBase = (p: string): string => p.split('/').filter(Boolean).pop() ?? 'file'

/** A file name safe on every OS (keeps the extension, so the right editor opens it). */
export function safeLocalName(remotePath: string): string {
  const name = posixBase(remotePath).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '')
  return name || 'file'
}

const statRemote = (sftp: SFTPWrapper, path: string): Promise<{ mtime: number; size: number; isFile: boolean }> =>
  new Promise((resolve, reject) =>
    sftp.stat(path, (err, st) => (err ? reject(err) : resolve({ mtime: st.mtime, size: st.size, isFile: st.isFile() })))
  )

const readRemote = (sftp: SFTPWrapper, path: string): Promise<Buffer> =>
  new Promise((resolve, reject) => sftp.readFile(path, (err, data) => (err ? reject(err) : resolve(data))))

/** Overwrites in place, so the file keeps its owner and permissions. */
const writeRemote = (sftp: SFTPWrapper, path: string, data: Buffer): Promise<void> =>
  new Promise((resolve, reject) => sftp.writeFile(path, data, (err) => (err ? reject(err) : resolve())))

export class RemoteEdits {
  private edits = new Map<string, Edit>()

  constructor(private deps: RemoteEditDeps) {}

  private key(sessionId: string, remotePath: string): string {
    return `${sessionId}\n${remotePath}`
  }

  async open(sessionId: string, remotePath: string): Promise<void> {
    const existing = this.edits.get(this.key(sessionId, remotePath))
    if (existing) return this.deps.openInEditor(existing.localPath)

    const sftp = await this.deps.sftp(sessionId)
    const st = await statRemote(sftp, remotePath)
    if (!st.isFile) throw new Error('Only files can be edited')
    if (st.size > MAX_EDIT_BYTES) throw new Error(`This file is ${Math.round(st.size / 1e6)} MB. Download it instead: editing is for files up to 20 MB.`)
    const data = await readRemote(sftp, remotePath)

    await fs.mkdir(this.deps.tempRoot, { recursive: true, mode: 0o700 })
    const dir = await fs.mkdtemp(join(this.deps.tempRoot, 'e-'))
    const localPath = join(dir, safeLocalName(remotePath))
    await fs.writeFile(localPath, data, { mode: 0o600 })
    const local = await fs.stat(localPath)

    const edit: Edit = {
      sessionId,
      remotePath,
      name: posixBase(remotePath),
      localPath,
      remote: { mtime: st.mtime, size: st.size },
      uploadedLocalMtime: local.mtimeMs,
      busy: false,
      again: false
    }
    this.edits.set(this.key(sessionId, remotePath), edit)
    // Polling copes with editors that save by writing a new file and renaming it over the old one.
    watchFile(localPath, { interval: 700 }, (cur: Stats) => {
      if (cur.mtimeMs && cur.mtimeMs !== edit.uploadedLocalMtime) this.scheduleUpload(edit)
    })
    await this.deps.openInEditor(localPath)
    this.deps.emit({ sessionId, remotePath, name: edit.name, state: 'opened' })
  }

  private scheduleUpload(edit: Edit): void {
    if (edit.timer) clearTimeout(edit.timer)
    // editors often write in several steps: wait until the file stops changing
    edit.timer = setTimeout(() => void this.upload(edit), SAVE_SETTLE_MS)
  }

  /** Upload the local copy (also used by tests instead of waiting for the watcher). */
  async upload(edit: Edit): Promise<void> {
    if (edit.busy) {
      edit.again = true
      return
    }
    edit.busy = true
    const ev = { sessionId: edit.sessionId, remotePath: edit.remotePath, name: edit.name }
    try {
      const local = await fs.stat(edit.localPath)
      if (local.mtimeMs === edit.uploadedLocalMtime) return
      const data = await fs.readFile(edit.localPath)
      this.deps.emit({ ...ev, state: 'saving' })
      const sftp = await this.deps.sftp(edit.sessionId)
      const now = await statRemote(sftp, edit.remotePath).catch(() => null)
      if (now && (now.mtime !== edit.remote.mtime || now.size !== edit.remote.size) && !(await this.deps.confirmOverwrite(edit.name))) {
        edit.uploadedLocalMtime = local.mtimeMs
        this.deps.emit({ ...ev, state: 'error', message: 'Not saved: the file changed on the server' })
        return
      }
      await writeRemote(sftp, edit.remotePath, data)
      const after = await statRemote(sftp, edit.remotePath)
      edit.remote = { mtime: after.mtime, size: after.size }
      edit.uploadedLocalMtime = local.mtimeMs
      this.deps.emit({ ...ev, state: 'saved' })
    } catch (e) {
      this.deps.emit({ ...ev, state: 'error', message: (e as Error).message })
    } finally {
      edit.busy = false
      if (edit.again) {
        edit.again = false
        this.scheduleUpload(edit)
      }
    }
  }

  /** The edit for a file, if it's open (for tests). */
  get(sessionId: string, remotePath: string): Edit | undefined {
    return this.edits.get(this.key(sessionId, remotePath))
  }

  /** Stop watching a session's files and delete their local copies (the tab was closed). */
  async closeSession(sessionId: string): Promise<void> {
    for (const [k, e] of this.edits) {
      if (e.sessionId !== sessionId) continue
      this.forget(k, e)
      await fs.rm(join(e.localPath, '..'), { recursive: true, force: true }).catch(() => undefined)
    }
  }

  private forget(k: string, e: Edit): void {
    unwatchFile(e.localPath)
    if (e.timer) clearTimeout(e.timer)
    this.edits.delete(k)
  }

  /** Remove every local copy (at quit, and leftovers from a previous run at start). */
  async disposeAll(): Promise<void> {
    for (const [k, e] of this.edits) this.forget(k, e)
    await fs.rm(this.deps.tempRoot, { recursive: true, force: true }).catch(() => undefined)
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
      const child = execFile(file, args, { windowsHide: false }, () => undefined)
      child.once('error', (e) => reject(new Error(`Could not start the editor ${file}: ${e.message}`)))
      child.once('spawn', () => {
        child.unref()
        resolve()
      })
    })
  return async (path) => {
    const parts = splitCommand(opts.command)
    if (parts.length) return run(parts[0], [...parts.slice(1), path])
    // The local copy is never executable, so on Linux only launchers (.desktop) would start something.
    const runs = opts.platform === 'linux' ? /\.desktop$/i.test(path) : await opts.runnable(path)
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
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g
  for (let m = re.exec(cmd); m; m = re.exec(cmd)) out.push(m[1] ?? m[2] ?? m[3])
  return out
}
