import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { basename, dirname, join, posix, resolve, sep } from 'node:path'
import type { SFTPWrapper } from 'ssh2'
import type { TransferDirection, TransferInfo } from '../shared/types'
import { localPathKey, type TransferOptions } from '../shared/transferNames'
import type { SshSession } from './ssh/session'
import { commitUpload, createRemoteTemp, ensureRemoteDir, fastGet, fastPut, planDownload, planUpload, safeLocalName } from './ssh/sftp'

interface Job {
  info: TransferInfo
  sftp?: SFTPWrapper
  cancelled: boolean
  target: string
  replace: boolean
  temp?: string
  lastEmit: number
  rateBytes: number
  rateAt: number
}

const MAX_PARALLEL = 3

/** Never follow an existing directory symlink while merging a downloaded folder. */
async function ensureLocalDir(dir: string, replace: boolean): Promise<void> {
  try {
    await fs.mkdir(dir)
  } catch (e) {
    if (!replace || (e as NodeJS.ErrnoException).code !== 'EEXIST' || !(await fs.lstat(dir)).isDirectory()) throw e
  }
}

async function commitDownload(tmp: string, dst: string, replace: boolean): Promise<void> {
  if (replace) {
    const current = await fs.lstat(dst).catch((e) => {
      if (e.code !== 'ENOENT') throw e
    })
    if (current?.isFile()) await fs.chmod(tmp, current.mode & 0o777)
    await fs.rename(tmp, dst)
    return
  }
  // No overwrite was confirmed. Publish without replacing a file created since the pane was listed.
  try {
    await fs.link(tmp, dst)
  } catch (e) {
    if (!['ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'EXDEV'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e
    // Volumes without hard links (e.g. FAT) still need exclusive creation.
    await fs.copyFile(tmp, dst, fs.constants.COPYFILE_EXCL)
  }
  await fs.unlink(tmp)
}

/**
 * Queues uploads/downloads. Each job uses its own SFTP channel, so cancelling a job simply
 * closes that channel without disturbing the file browser or other transfers.
 */
export class TransferManager {
  private jobs = new Map<string, Job>()
  private queue: Job[] = []
  private running = 0

  constructor(
    private getSession: (id: string) => SshSession | undefined,
    private emit: (t: TransferInfo) => void
  ) {}

  enqueue(sessionId: string, direction: TransferDirection, sources: string[], destDir: string, options?: TransferOptions): string[] {
    const ids: string[] = []
    const approved = new Set(options && 'replaceNames' in options ? options.replaceNames : [])
    const saveAs = options && 'saveAs' in options ? options.saveAs : undefined
    if (saveAs && saveAs.length !== sources.length) throw new Error('Expected one name per transfer')
    const download = direction === 'download'
    const key = (name: string): string => download ? localPathKey(resolve(destDir, name), process.platform) : posix.resolve('/', destDir, name)
    const reserved = new Set<string>()
    const parent = key('.')
    const separator = download ? sep : '/'
    const prefix = parent.endsWith(separator) ? parent : parent + separator
    for (const j of this.jobs.values()) {
      if (j.info.state !== 'queued' && j.info.state !== 'running') continue
      if (j.info.direction !== direction || (!download && j.info.sessionId !== sessionId)) continue
      if (prefix.startsWith(j.target + separator)) {
        throw new Error('A transfer to this folder is already in progress')
      }
      // A job in a child folder reserves that entire branch against a second folder merge.
      if (j.target.startsWith(prefix)) reserved.add(prefix + j.target.slice(prefix.length).split(separator)[0])
    }
    // Reject the entire selection before enqueueing anything if two names collapse to one path.
    const items = sources.map((source, index) => {
      const name = saveAs?.[index] ?? (download ? safeLocalName(posix.basename(source)) : basename(source))
      if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\0') || (download && safeLocalName(name) !== name)) {
        throw new Error('Invalid transfer name')
      }
      const target = key(name)
      if (reserved.has(target)) throw new Error(`Multiple transfers target ${name}. Rename one or wait for the previous transfer.`)
      reserved.add(target)
      return { source, name, target }
    })
    for (const { source, name, target } of items) {
      const job: Job = {
        info: {
          id: randomUUID(),
          sessionId,
          direction,
          name,
          source,
          destination: destDir,
          state: 'queued',
          bytesTotal: 0,
          bytesDone: 0,
          filesTotal: 0,
          filesDone: 0,
          bytesPerSec: 0,
          startedAt: Date.now()
        },
        target,
        replace: approved.has(name),
        cancelled: false,
        lastEmit: 0,
        rateBytes: 0,
        rateAt: 0
      }
      this.jobs.set(job.info.id, job)
      this.queue.push(job)
      ids.push(job.info.id)
      this.emit({ ...job.info })
    }
    this.pump()
    return ids
  }

  cancel(id: string): void {
    const job = this.jobs.get(id)
    if (!job || ['done', 'error', 'cancelled'].includes(job.info.state)) return
    job.cancelled = true
    if (job.info.state === 'queued') {
      this.queue = this.queue.filter((j) => j !== job)
      this.finish(job, 'cancelled')
    } else {
      job.sftp?.end()
    }
  }

  cancelSession(sessionId: string): void {
    for (const j of this.jobs.values()) if (j.info.sessionId === sessionId) this.cancel(j.info.id)
    this.clear(sessionId)
  }

  clear(sessionId: string): void {
    for (const [id, j] of this.jobs) {
      if (j.info.sessionId === sessionId && ['done', 'error', 'cancelled'].includes(j.info.state)) this.jobs.delete(id)
    }
  }

  private pump(): void {
    while (this.running < MAX_PARALLEL && this.queue.length) {
      const job = this.queue.shift()!
      this.running++
      this.run(job).finally(() => {
        this.running--
        this.pump()
      })
    }
  }

  private progress(job: Job, force = false): void {
    const now = Date.now()
    if (!force && now - job.lastEmit < 200) return
    if (job.rateAt && now - job.rateAt >= 500) {
      const inst = Math.max(0, ((job.info.bytesDone - job.rateBytes) / (now - job.rateAt)) * 1000)
      job.info.bytesPerSec = job.info.bytesPerSec ? job.info.bytesPerSec * 0.6 + inst * 0.4 : inst
      job.rateBytes = job.info.bytesDone
      job.rateAt = now
    } else if (!job.rateAt) {
      job.rateAt = now
      job.rateBytes = job.info.bytesDone
    }
    job.lastEmit = now
    this.emit({ ...job.info })
  }

  private finish(job: Job, state: TransferInfo['state'], error?: string): void {
    job.info.state = state
    job.info.error = error
    job.info.finishedAt = Date.now()
    job.info.bytesPerSec = 0
    this.emit({ ...job.info })
  }

  private async run(job: Job): Promise<void> {
    const session = this.getSession(job.info.sessionId)
    if (!session) return this.finish(job, 'error', 'Session closed')
    job.info.state = 'running'
    job.info.startedAt = Date.now()
    this.progress(job, true)
    try {
      const sftp = await session.openSftp()
      job.sftp = sftp
      sftp.on('close', () => {
        job.sftp = undefined
      })
      if (job.cancelled) throw new Error('cancelled')
      const plan =
        job.info.direction === 'download'
          ? await planDownload(sftp, job.info.source, job.info.destination, () => job.cancelled, job.info.name)
          : await planUpload(job.info.source, job.info.destination, () => job.cancelled, job.info.name)
      job.info.bytesTotal = plan.bytes
      job.info.filesTotal = plan.files.length
      this.progress(job, true)

      for (const d of plan.dirs) {
        if (job.cancelled) throw new Error('cancelled')
        if (job.info.direction === 'download') await ensureLocalDir(d, job.replace)
        else await ensureRemoteDir(sftp, d, job.replace)
      }
      for (const f of plan.files) {
        if (job.cancelled) throw new Error('cancelled')
        const base = job.info.bytesDone
        const step = (done: number): void => {
          job.info.bytesDone = base + done
          this.progress(job)
        }
        const name = `.sshbar-${randomUUID()}.part`
        if (job.info.direction === 'download') {
          const tmp = join(dirname(f.dst), name)
          const handle = await fs.open(tmp, 'wx', 0o600)
          job.temp = tmp
          await handle.close()
          if (job.cancelled) throw new Error('cancelled')
          await fastGet(sftp, f.src, tmp, step)
          if (job.cancelled) throw new Error('cancelled')
          await commitDownload(tmp, f.dst, job.replace)
        } else {
          const tmp = posix.join(posix.dirname(f.dst), name)
          const handle = await createRemoteTemp(sftp, tmp)
          job.temp = tmp
          await new Promise<void>((resolve, reject) => sftp.close(handle, (err) => err ? reject(err) : resolve()))
          if (job.cancelled) throw new Error('cancelled')
          await fastPut(sftp, f.src, tmp, f.mode, step)
          if (job.cancelled) throw new Error('cancelled')
          await commitUpload(sftp, tmp, f.dst, job.replace)
        }
        job.temp = undefined
        job.info.bytesDone = base + f.size
        job.info.filesDone++
        this.progress(job, true)
      }
      sftp.end()
      this.finish(job, 'done')
    } catch (e) {
      job.sftp?.end()
      // Only unlink files exclusively created for this job, never a user's destination.
      const partial = job.temp
      if (partial && job.info.direction === 'download') await fs.rm(partial, { force: true }).catch(() => undefined)
      if (partial && job.info.direction === 'upload') {
        await session
          .sftp()
          .then((s) => new Promise<void>((r) => s.unlink(partial, () => r())))
          .catch(() => undefined)
      }
      if (job.cancelled) this.finish(job, 'cancelled')
      else this.finish(job, 'error', (e as Error).message)
    }
  }
}
