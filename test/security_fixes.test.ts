import { mkdtempSync, writeFileSync, promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { SFTPWrapper } from 'ssh2'
import { planDownload, remoteRemove, safeLocalName } from '../src/main/ssh/sftp'
import { KnownHostsStore, hostKeyName } from '../src/main/store/knownHosts'
import { checkKdf, normalizePayload, parseEnvelope } from '../src/shared/vaultSync'
import { RELEASES_PAGE, releaseFromJson } from '../src/shared/updateCheck'
import { namedKeysym, sanitizeStreamTarget } from '../src/shared/desktop'
import { cleanSmbDir, formatSmbPath, parseServerInput, parseSmbPath, smbSecretKey } from '../src/shared/smbPath'
import { InputLine } from '../src/shared/snippetSuggest'
import { isRunnable, localRename } from '../src/main/localfs'
import { editorLauncher, safeLocalName as safeEditName, splitCommand } from '../src/main/remoteEdit'
import { StatsParser, statsCommand } from '../src/main/ssh/stats'
import { convertTermix } from '../src/main/importers/termix'
import { readJsonSync } from '../src/main/store/jsonFile'
import { mergeRecords } from '../src/shared/merge'

function fakeKey(type: string, body: string): Buffer {
  const t = Buffer.from(type)
  const len = Buffer.alloc(4)
  len.writeUInt32BE(t.length)
  return Buffer.concat([len, t, Buffer.from(body)])
}

describe('SFTP path traversal & symlink safety', () => {
  it('strips path separators on all platforms and sanitizes Windows reserved names', () => {
    expect(safeLocalName('../../.ssh/authorized_keys', 'linux')).not.toContain('/')
    expect(safeLocalName('..\\..\\evil.exe', 'linux')).not.toContain('\\')
    expect(safeLocalName('..', 'linux')).toBe('_')
    expect(safeLocalName('CON.txt', 'win32')).toBe('_CON.txt')
    expect(safeLocalName('NUL', 'win32')).toBe('_NUL')
  })

  it('skips traversal filenames and nested symlinks during planDownload', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sb-sftp-'))
    const S_IFDIR = 0o040000
    const S_IFREG = 0o100000
    const S_IFLNK = 0o120000
    const sftp = {
      stat: (_p: string, cb: (err: Error | null, st?: unknown) => void) => cb(null, { mode: S_IFDIR | 0o755, size: 0, mtime: 0 }),
      lstat: (p: string, cb: (err: Error | null, st?: unknown) => void) => {
        if (p.endsWith('/loop')) return cb(null, { mode: S_IFLNK | 0o777, size: 0, mtime: 0 })
        return cb(null, { mode: S_IFREG | 0o644, size: 5, mtime: 0 })
      },
      readdir: (_p: string, cb: (err: Error | null, list?: unknown[]) => void) =>
        cb(null, [
          { filename: '../../../escape.txt' },
          { filename: 'loop' },
          { filename: 'ok.txt' }
        ])
    } as unknown as SFTPWrapper
    const plan = await planDownload(sftp, '/srv/data', dir)
    expect(plan.files.map((f) => f.src)).toEqual(['/srv/data/ok.txt'])
  })

  it('refuses normalized root paths in remoteRemove', async () => {
    const sftp = {} as SFTPWrapper
    await expect(remoteRemove(sftp, '//')).rejects.toThrow(/Refusing to delete/)
    await expect(remoteRemove(sftp, '/a/..')).rejects.toThrow(/Refusing to delete/)
  })
})

describe('KnownHostsStore hardening', () => {
  const ed = fakeKey('ssh-ed25519', 'ED-KEY')
  const rsa = fakeKey('ssh-rsa', 'RSA-KEY')

  it('enforces @revoked over local trust, normalizes case, and resists prototype keys', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sb-kh-sec-'))
    const sys = join(dir, 'known_hosts')
    writeFileSync(sys, `@revoked srv.example ssh-ed25519 ${ed.toString('base64')}\n`)
    const store = new KnownHostsStore(dir, [sys])
    await store.trust('SRV.EXAMPLE', 22, ed)
    expect(hostKeyName('SRV.EXAMPLE', 22)).toBe('srv.example')
    // @revoked in system known_hosts still warns even if previously trusted locally
    expect(store.check('srv.example', 22, ed).state).toBe('changed')
    // Prototype-named hosts must not crash
    expect(store.check('constructor', 22, ed).state).toBe('unknown')
    expect(store.check('toString', 22, ed).state).toBe('unknown')
    // Algorithm substitution warns as changed and knownKeyTypes reports the trusted algorithm
    const store2 = new KnownHostsStore(dir, [])
    expect(store2.knownKeyTypes('srv.example', 22)).toEqual(['ssh-ed25519'])
    expect(store2.check('srv.example', 22, rsa).state).toBe('changed')
  })
})

describe('vaultSync KDF & payload hardening', () => {
  it('rejects malformed envelopes, non-power-of-two N, NaN params, and huge scrypt memory', () => {
    expect(() => parseEnvelope(JSON.stringify({ format: 'sshbar-vault', version: 1, cipher: { name: 'aes-256-gcm', iv: 'a' }, tag: 'b', data: 'c' }))).toThrow(/damaged/)
    expect(() => checkKdf({ name: 'scrypt', N: 20000, r: 8, p: 1, salt: 'AAAA' })).toThrow(/Unsupported/)
    expect(() => checkKdf({ name: 'scrypt', N: 2 ** 14, r: NaN, p: 1, salt: 'AAAA' })).toThrow(/Unsupported/)
    expect(() => checkKdf({ name: 'scrypt', N: 2 ** 22, r: 32, p: 1, salt: 'AAAA' })).toThrow(/Unsupported/)
    expect(() => checkKdf({ name: 'scrypt', N: 2 ** 14, r: 8, p: 1, salt: '' })).toThrow(/Unsupported/)
  })

  it('sanitizes malformed/null secret maps and non-finite tombstones', () => {
    const p = normalizePayload({ secrets: { h1: null as never, h2: { password: 'ok' } }, passSecrets: [] as never, deleted: { a: Infinity, b: 100 } })
    expect(p.secrets).toEqual({ h2: { password: 'ok' } })
    expect(p.passSecrets).toEqual({})
    expect(p.deleted).toEqual({ b: 100 })
    const m = mergeRecords({ items: [], deleted: { x: Infinity } }, { items: [], deleted: {} }, 1000)
    expect(m.deleted.x).toBeUndefined()
  })
})

describe('updateCheck, desktop, smbPath, snippetSuggest', () => {
  it('blocks path traversal in GitHub release html_url', () => {
    const rel = releaseFromJson({
      tag_name: 'v1.2.3',
      html_url: 'https://github.com/sshbar/SSHBar/releases/../../../evil/repo',
      draft: false,
      prerelease: false
    })
    expect(rel?.url).toBe(RELEASES_PAGE)
  })

  it('rejects empty bracketed host in sanitizeStreamTarget and prototype keys in namedKeysym', () => {
    expect(() => sanitizeStreamTarget({ kind: 'tcp', host: '[]', port: 5900 })).toThrow()
    expect(namedKeysym('constructor')).toBeUndefined()
    expect(namedKeysym('toString')).toBeUndefined()
  })

  it('handles SMB traversal rejection, bare IPv6 round-trip, invalid encoding, and port 0 normalization', () => {
    expect(() => cleanSmbDir('a/../b')).toThrow(/\.\./)
    expect(() => parseSmbPath('smb://nas/share/%ZZ')).toThrow(/Not a NAS location/)
    const parsed = parseServerInput('fe80::1/share/dir')
    expect(parsed.host).toBe('[fe80::1]')
    const uri = formatSmbPath({ host: parsed.host, port: parsed.port, share: 'share', username: '', path: 'dir/sync.json' })
    expect(parseSmbPath(uri).host).toBe('[fe80::1]')
    expect(smbSecretKey({ host: 'nas', port: 0, share: 's', username: 'u' })).toBe(
      smbSecretKey({ host: 'nas', port: 445, share: 's', username: 'u' })
    )
  })

  it('handles large pastes and split bracketed paste end markers in InputLine', () => {
    const line = new InputLine()
    line.feed('\x1b[200~' + 'a'.repeat(100_000) + '\x1b[201~')
    expect(line.text).toBeNull()
    line.reset()
    line.feed('\x1b[200~abc\x1b[20')
    line.feed('1~def')
    expect(line.text).toBe('abcdef')
  })
})

describe('localfs, remoteEdit, stats, termix, jsonFile', () => {
  it('checks expanded runnable extensions and Windows trailing spaces', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sb-lfs-'))
    const p = join(dir, 'evil.msc')
    writeFileSync(p, 'x')
    expect(await isRunnable(p, 'win32')).toBe(true)
    expect(await isRunnable(join(dir, 'run.exe '), 'win32')).toBe(true)
    expect(await isRunnable(join(dir, 'script.scpt'), 'darwin')).toBe(true)

    const a = join(dir, 'a.txt')
    const b = join(dir, 'b.txt')
    writeFileSync(a, '1')
    writeFileSync(b, '2')
    await expect(localRename(a, b)).rejects.toThrow(/Already exists/)
    await fs.rm(b)
    await localRename(a, b)
    expect(await fs.readFile(b, 'utf8')).toBe('1')
  })

  it('fixes embedded quotes in splitCommand, Windows reserved names, and Linux .jar/.deb blocking', async () => {
    expect(splitCommand('code --user-data-dir="my dir"')).toEqual(['code', '--user-data-dir=my dir'])
    expect(safeEditName('/srv/CON.txt')).toBe('_CON.txt')
    const linux = editorLauncher({ command: '', platform: 'linux', runnable: async () => false, openPath: vi.fn(async () => '') })
    await expect(linux('/tmp/payload.jar')).rejects.toThrow(/would run/)
    await expect(linux('/tmp/pkg.deb')).rejects.toThrow(/would run/)
  })

  it('parses CRLF stats markers and handles NaN interval safely', () => {
    expect(statsCommand(NaN)).toContain('d=3;')
    const parser = new StatsParser()
    const got: unknown[] = []
    parser.push('@@info\r\nLinux 6.8\r\nweb\r\n@@end\r\n', (s) => got.push(s))
    expect(got).toHaveLength(1)
  })

  it('tolerates malformed Termix JSON and JSON null files', () => {
    const res = convertTermix({ credentials: 'bad' as never, hosts: [{ name: 123 as never, ip: '10.0.0.1', connectionType: 'ssh' }] })
    expect(res.hosts).toHaveLength(1)
    const dir = mkdtempSync(join(tmpdir(), 'sb-json-'))
    const f = join(dir, 'null.json')
    writeFileSync(f, 'null')
    expect(readJsonSync(f, { version: 1, hosts: [] })).toEqual({ version: 1, hosts: [] })
  })
})

it('keeps an existing destination when a replacement download is cancelled before writing', async () => {
  const { TransferManager } = await import('../src/main/transfers')
  const dir = mkdtempSync(join(tmpdir(), 'sb-replace-'))
  const dst = join(dir, 'file.txt')
  writeFileSync(dst, 'original')
  let started = false
  let cancelled = false
  let fail: ((err: Error) => void) | undefined
  const channel = {
    on: () => undefined,
    stat: (_path: string, cb: (err: null, st: unknown) => void) => cb(null, { mode: 0o100644, size: 10 }),
    fastGet: (_src: string, _dst: string, _opts: unknown, cb: (err: Error) => void) => {
      started = true
      fail = cb
    },
    end: () => {
      const done = fail
      fail = undefined
      done?.(new Error('channel closed'))
    }
  }
  const tm = new TransferManager(
    () => ({ openSftp: async () => channel }) as unknown as import('../src/main/ssh/session').SshSession,
    (event) => { if (event.state === 'cancelled') cancelled = true }
  )
  const [job] = tm.enqueue('s1', 'download', ['/remote/file.txt'], dir, { replaceNames: ['file.txt'] })
  await vi.waitFor(() => expect(started).toBe(true))
  tm.cancel(job)
  await vi.waitFor(() => expect(cancelled).toBe(true))
  expect(await fs.readFile(dst, 'utf8').catch(() => undefined)).toBe('original')
})
