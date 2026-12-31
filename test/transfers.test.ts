import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { SshSession } from '../src/main/ssh/session'
import { TransferManager } from '../src/main/transfers'
import { commitUpload } from '../src/main/ssh/sftp'
import type { SFTPWrapper } from 'ssh2'
import { transferConflicts } from '../src/shared/transferNames'
import type { TransferInfo } from '../src/shared/types'

type Done = (err?: Error) => void
const file = { mode: 0o100644, size: 3 }
const folder = { mode: 0o040755, size: 0 }

function setup(methods: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'sb-transfer-'))
  const channel = {
    on: () => undefined,
    end: () => undefined,
    stat: (_path: string, cb: (err: null, st: unknown) => void) => cb(null, file),
    ...methods
  }
  const session = { openSftp: async () => channel, sftp: async () => channel } as unknown as SshSession
  const events: TransferInfo[] = []
  const tm = new TransferManager(() => session, (event) => events.push(event))
  const finished = (state: string) => vi.waitFor(() => expect(events.at(-1)?.state).toBe(state))
  return { dir, tm, events, finished }
}

describe('staged SFTP transfers', () => {
  it('reserves selected and existing names when numbering copies', () => {
    const plan = transferConflicts(['a.txt', 'A.TXT', 'a (2).txt', '.env'], ['a.TXT', 'A (3).txt', '.env'], 'win32')
    expect(plan.conflicts).toEqual([true, true, false, true])
    expect(plan.canReplace).toBe(false)
    expect(plan.saveAs).toEqual(['a (4).txt', 'A (5).TXT', 'a (2).txt', '.env (2)'])
    expect(transferConflicts(['a.txt', 'b.txt'], ['a.txt'], 'posix')).toMatchObject({ conflicts: [true, false], canReplace: true })
  })

  it('publishes a numbered copy without overwriting the original', async () => {
    const { dir, tm, finished } = setup({
      fastGet: (_src: string, dst: string, _opts: unknown, cb: Done) => {
        writeFileSync(dst, 'new')
        cb()
      }
    })
    writeFileSync(join(dir, 'a'), 'original')
    tm.enqueue('s', 'download', ['/a'], dir, { saveAs: ['a (2)'] })
    await finished('done')
    expect(readFileSync(join(dir, 'a'), 'utf8')).toBe('original')
    expect(readFileSync(join(dir, 'a (2)'), 'utf8')).toBe('new')
  })

  it('only accepts one safe destination name per source', () => {
    const { dir, tm, events } = setup({})
    for (const saveAs of [[], ['.'], ['..'], ['../a'], ['a/b'], ['a\\b'], ['a', 'b']]) {
      expect(() => tm.enqueue('s', 'download', ['/a'], dir, { saveAs })).toThrow()
    }
    expect(() => tm.enqueue('s', 'upload', [join(dir, 'a')], '/srv', { saveAs: ['../a'] })).toThrow()
    expect(events).toEqual([])
  })

  it('keeps the original and removes partial downloads after failure', async () => {
    const { dir, tm, finished } = setup({
      fastGet: (_src: string, dst: string, _opts: unknown, cb: Done) => {
        writeFileSync(dst, 'partial')
        cb(new Error('interrupted'))
      }
    })
    writeFileSync(join(dir, 'a'), 'original')
    tm.enqueue('s', 'download', ['/a'], dir, { replaceNames: ['a'] })
    await finished('error')
    expect(readdirSync(dir)).toEqual(['a'])
    expect(readFileSync(join(dir, 'a'), 'utf8')).toBe('original')
  })

  it('never overwrites files that appeared after the destination was listed', async () => {
    const { dir, tm, finished } = setup({
      fastGet: (_src: string, dst: string, _opts: unknown, cb: Done) => {
        writeFileSync(dst, 'new')
        writeFileSync(join(dir, 'a_b'), 'original')
        cb()
      }
    })
    tm.enqueue('s', 'download', ['/a\\b'], dir)
    await finished('error')
    expect(readdirSync(dir)).toEqual(['a_b'])
    expect(readFileSync(join(dir, 'a_b'), 'utf8')).toBe('original')
  })

  it('keeps existing uploads and cleans up only the staged path on cancellation', async () => {
    const remote = new Map([['/srv/a', 'original']])
    let pending: Done | undefined
    const { dir, tm, finished } = setup({
      open: (path: string, _flags: string, _attrs: number, cb: (err: null, handle: Buffer) => void) => {
        remote.set(path, '')
        cb(null, Buffer.alloc(1))
      },
      close: (_handle: Buffer, cb: Done) => cb(),
      fastPut: (_src: string, dst: string, _opts: unknown, cb: Done) => {
        remote.set(dst, 'partial')
        pending = cb
      },
      end: () => pending?.(new Error('cancelled')),
      unlink: (path: string, cb: Done) => {
        remote.delete(path)
        cb()
      }
    })
    const src = join(dir, 'a')
    writeFileSync(src, 'new')
    const [id] = tm.enqueue('s', 'upload', [src], '/srv', { replaceNames: ['a'] })
    await vi.waitFor(() => expect(pending).toBeDefined())
    tm.cancel(id)
    await finished('cancelled')
    expect([...remote]).toEqual([['/srv/a', 'original']])
  })

  it('never unlinks the destination when a server refuses a replacement', async () => {
    const unlink = vi.fn()
    const rename = vi.fn((_from: string, _to: string, cb: Done) => cb(new Error('File exists')))
    const channel = {
      ext_openssh_rename: (_from: string, _to: string, cb: Done) => cb(Object.assign(new Error('Permission denied'), { code: 3 })),
      rename,
      unlink
    }
    await expect(commitUpload(channel as unknown as SFTPWrapper, '/tmp', '/dst', true)).rejects.toThrow(/Permission denied/)
    expect(rename).not.toHaveBeenCalled()
    await expect(commitUpload({ rename, unlink } as unknown as SFTPWrapper, '/tmp', '/dst', true)).rejects.toThrow(/atomic replacement/)
    expect(unlink).not.toHaveBeenCalled()
  })

  it('rejects ambiguous or overlapping transfer roots before scheduling', async () => {
    const { dir, tm, events, finished } = setup({ fastGet: (_src: string, _dst: string, _opts: unknown, cb: Done) => cb(new Error('interrupted')) })
    expect(() => tm.enqueue('s', 'download', ['/a\\b', '/a_b'], dir)).toThrow(/Multiple transfers/)
    expect(events).toEqual([])
    tm.enqueue('s', 'download', ['/a'], dir)
    expect(() => tm.enqueue('other', 'download', ['/b'], join(dir, 'a'))).toThrow(/in progress/)
    await finished('error')
  })

  it('checks nested names after conversion before creating any local files', async () => {
    const { dir, tm, events, finished } = setup({
      stat: (_path: string, cb: (err: null, st: unknown) => void) => cb(null, folder),
      lstat: (_path: string, cb: (err: null, st: unknown) => void) => cb(null, file),
      readdir: (_path: string, cb: (err: null, entries: unknown[]) => void) => cb(null, [{ filename: 'a\\b' }, { filename: 'a_b' }])
    })
    tm.enqueue('s', 'download', ['/folder'], dir)
    await finished('error')
    expect(events.at(-1)?.error).toMatch(/Multiple remote items/)
    expect(readdirSync(dir)).toEqual([])
  })

  it('protects an existing child with a different original name during a folder merge', async () => {
    const { dir, tm, events, finished } = setup({
      stat: (_path: string, cb: (err: null, st: unknown) => void) => cb(null, folder),
      lstat: (_path: string, cb: (err: null, st: unknown) => void) => cb(null, file),
      readdir: (_path: string, cb: (err: null, entries: unknown[]) => void) => cb(null, [{ filename: 'a\\b' }])
    })
    mkdirSync(join(dir, 'folder'))
    const dst = join(dir, 'folder', 'a_b')
    writeFileSync(dst, 'original')
    tm.enqueue('s', 'download', ['/folder'], dir, { replaceNames: ['folder'] })
    await finished('error')
    expect(events.at(-1)?.error).toMatch(/would overwrite/)
    expect(readFileSync(dst, 'utf8')).toBe('original')
  })
})
