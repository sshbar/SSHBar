import { existsSync, mkdtempSync, promises as fs, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SFTPWrapper } from 'ssh2'
import type { EditEvent } from '../src/shared/types'
import { RemoteEdits, editorLauncher, safeLocalName, splitCommand } from '../src/main/remoteEdit'

/** A one-directory SFTP server in memory: enough for stat, readFile and writeFile. */
function fakeServer(files: Record<string, string>) {
  const store = new Map(Object.entries(files).map(([p, c]) => [p, { data: Buffer.from(c), mtime: 1000 }]))
  const sftp = {
    stat: (p: string, cb: (err: Error | undefined, st?: unknown) => void) => {
      const f = store.get(p)
      if (!f) return cb(new Error('No such file'))
      cb(undefined, { mtime: f.mtime, size: f.data.length, isFile: () => true })
    },
    readFile: (p: string, cb: (err: Error | undefined, d?: Buffer) => void) => {
      const f = store.get(p)
      f ? cb(undefined, Buffer.from(f.data)) : cb(new Error('No such file'))
    },
    writeFile: (p: string, d: Buffer, cb: (err?: Error) => void) => {
      store.set(p, { data: Buffer.from(d), mtime: (store.get(p)?.mtime ?? 0) + 1 })
      cb()
    }
  }
  return { sftp: sftp as unknown as SFTPWrapper, store, text: (p: string) => store.get(p)?.data.toString() }
}

describe('editing remote files', () => {
  let edits: RemoteEdits | undefined
  afterEach(async () => {
    await edits?.disposeAll()
    edits = undefined
  })

  const setup = (files: Record<string, string>, overwrite = true, tempRoot = join(mkdtempSync(join(tmpdir(), 'sshbar-edit-test-')), 'editing')) => {
    const server = fakeServer(files)
    const events: EditEvent[] = []
    const opened: string[] = []
    const confirm = vi.fn(async () => overwrite)
    edits = new RemoteEdits({
      tempRoot,
      sftp: async () => server.sftp,
      openInEditor: async (p) => {
        opened.push(p)
      },
      confirmOverwrite: confirm,
      emit: (ev) => events.push(ev)
    })
    return { server, events, opened, confirm, edits, tempRoot }
  }

  const saveLocally = async (path: string, text: string): Promise<void> => {
    await fs.writeFile(path, text)
    // make sure the modification time moves even on coarse file systems
    const t = new Date(Date.now() + 2000)
    await fs.utimes(path, t, t)
  }

  it('opens a private copy and uploads it when saved', async () => {
    const { server, events, opened, edits } = setup({ '/etc/app/app.conf': 'port=80\n' })
    await edits.open('s1', '/etc/app/app.conf')
    expect(opened).toHaveLength(1)
    expect(opened[0].endsWith('app.conf')).toBe(true)
    expect(await fs.readFile(opened[0], 'utf8')).toBe('port=80\n')
    if (process.platform !== 'win32') expect(statSync(opened[0]).mode & 0o777).toBe(0o600)

    await saveLocally(opened[0], 'port=8080\n')
    await edits.upload(edits.get('s1', '/etc/app/app.conf')!)
    expect(server.text('/etc/app/app.conf')).toBe('port=8080\n')
    expect(events.map((e) => e.state)).toEqual(['opened', 'saving', 'saved'])
  })

  it('asks before replacing changes made on the server meanwhile', async () => {
    const { server, events, opened, confirm, edits } = setup({ '/srv/a.txt': 'one' }, false)
    await edits.open('s1', '/srv/a.txt')
    server.store.set('/srv/a.txt', { data: Buffer.from('someone else'), mtime: 5000 })
    await saveLocally(opened[0], 'mine')
    await edits.upload(edits.get('s1', '/srv/a.txt')!)
    expect(confirm).toHaveBeenCalledOnce()
    expect(server.text('/srv/a.txt')).toBe('someone else')
    expect(events.at(-1)).toMatchObject({ state: 'error', message: expect.stringMatching(/changed on the server/) })
    await edits.closeSession('s1', true)
    expect(confirm).toHaveBeenCalledOnce()
    expect(await fs.readFile(opened[0], 'utf8')).toBe('mine')
  })

  it('reopens the same copy instead of downloading twice, and cleans up when the tab closes', async () => {
    const { opened, edits } = setup({ '/srv/a.txt': 'one' })
    await edits.open('s1', '/srv/a.txt')
    await edits.open('s1', '/srv/a.txt')
    expect(opened[0]).toBe(opened[1])
    await edits.closeSession('s1')
    expect(existsSync(opened[0])).toBe(false)
    expect(edits.get('s1', '/srv/a.txt')).toBeUndefined()
  })

  it('preserves a save followed immediately by closing the tab', async () => {
    const { server, edits, opened } = setup({ '/work/a.txt': 'original' })
    await edits.open('s1', '/work/a.txt')
    await saveLocally(opened[0], 'edited')
    await edits.closeSession('s1')
    const local = await fs.readFile(opened[0], 'utf8').catch(() => undefined)
    expect([server.text('/work/a.txt'), local]).toContain('edited')
  })

  it('ignores a late download after the tab and file path have been reused', async () => {
    const { server, edits, opened, events } = setup({ '/a.txt': 'old' })
    const read = server.sftp.readFile
    let finishOld!: () => void
    Object.assign(server.sftp, {
      readFile: (_path: string, cb: (err: undefined, data: Buffer) => void) => {
        finishOld = () => cb(undefined, Buffer.from('old'))
      }
    })
    const old = edits.open('s1', '/a.txt')
    await vi.waitFor(() => expect(finishOld).toBeTypeOf('function'))
    await edits.closeSession('s1')
    expect(edits.hasOpenEdits()).toBe(false)

    server.sftp.readFile = read
    server.store.set('/a.txt', { data: Buffer.from('new'), mtime: 2000 })
    await edits.open('s1', '/a.txt')
    finishOld()
    await old
    expect(opened).toHaveLength(1)
    expect(events.map((e) => e.state)).toEqual(['opened'])
    expect(edits.get('s1', '/a.txt')?.localPath).toBe(opened[0])
    expect(await fs.readFile(opened[0], 'utf8')).toBe('new')
  })

  it('flushes a pending save before a deliberate disconnect, including same-length edits', async () => {
    const { server, edits, opened } = setup({ '/a.txt': 'one' })
    await edits.open('s1', '/a.txt')
    expect(edits.hasOpenEdits()).toBe(true)
    await saveLocally(opened[0], 'two')
    await edits.closeSession('s1', true)
    expect(server.text('/a.txt')).toBe('two')
    expect(existsSync(opened[0])).toBe(false)
    expect(edits.hasOpenEdits()).toBe(false)
  })

  it('offers failed saves for recovery on subsequent launches', async () => {
    const { server, edits, opened, events, tempRoot } = setup({ '/a.txt': 'one' })
    await edits.open('s1', '/a.txt')
    await saveLocally(opened[0], 'kept')
    server.store.clear() // cannot verify the remote version
    await edits.disposeAll(true)
    expect(events.at(-1)?.message).toContain(opened[0])
    for (let i = 0; i < 2; i++) {
      const next = setup({}, true, tempRoot)
      expect(await next.edits.recoverOnStartup()).toEqual([opened[0]])
      expect(await fs.readFile(opened[0], 'utf8')).toBe('kept')
    }
  })

  it('resumes a dirty copy after reconnect', async () => {
    const { server, edits, opened } = setup({ '/a.txt': 'one' })
    await edits.open('s1', '/a.txt')
    await saveLocally(opened[0], 'two')
    edits.resumeSession('s1')
    await vi.waitFor(() => expect(server.text('/a.txt')).toBe('two'), { timeout: 2000 })
  })

  it('refuses files too large to edit', async () => {
    const { edits } = setup({ '/big.log': 'x'.repeat(21 * 1024 * 1024) })
    await expect(edits.open('s1', '/big.log')).rejects.toThrow(/Download it instead/)
  })
})

describe('editor command', () => {
  it('splits quoted paths without a shell', () => {
    expect(splitCommand('code --wait')).toEqual(['code', '--wait'])
    expect(splitCommand('"C:\\Program Files\\Notepad++\\notepad++.exe" -multiInst')).toEqual(['C:\\Program Files\\Notepad++\\notepad++.exe', '-multiInst'])
    expect(splitCommand("  'my editor'  ")).toEqual(['my editor'])
    expect(splitCommand('')).toEqual([])
  })

  it('makes remote names safe for a local file system', () => {
    expect(safeLocalName('/etc/nginx/sites-available/default')).toBe('default')
    expect(safeLocalName('/srv/what?:*.conf')).toBe('what___.conf')
    expect(safeLocalName('/tmp/trailing. ')).toBe('trailing')
  })

  it("uses the system's app, but never runs a script", async () => {
    const openPath = vi.fn(async () => '')
    const linux = editorLauncher({ command: '', platform: 'linux', runnable: async () => true, openPath })
    await linux('/x/deploy.sh')
    expect(openPath).toHaveBeenCalledWith('/x/deploy.sh')
    await expect(linux('/x/app.desktop')).rejects.toThrow(/would run/)
  })
})
