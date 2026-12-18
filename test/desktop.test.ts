import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  charKeysym,
  namedKeysym,
  usKey,
  newTicket,
  parseQmList,
  proxmoxConsoleCommand,
  proxmoxError,
  proxmoxListCommand,
  sanitizeStreamTarget
} from '../src/shared/desktop'

/** Runs a command the way sshd does (`$SHELL -c`), with fake `qm`/`id`/`sudo` first on the PATH. */
function runRemote(command: string, stdin: string, uid = 0): string {
  const bin = mkdtempSync(join(tmpdir(), 'sshbar-qm-'))
  const script = (name: string, body: string): void => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`)
    chmodSync(join(bin, name), 0o755)
  }
  script('qm', 'echo "qm $*"; echo "ticket=[$LC_PVE_TICKET]"; cat')
  script('id', `echo ${uid}`)
  script('sudo', 'echo "sudo $*"')
  return execFileSync('/bin/sh', ['-c', command], { input: stdin, encoding: 'utf8', env: { PATH: `${bin}:/usr/bin:/bin` } })
}

describe('Proxmox console', () => {
  it('reads the one-time password from stdin, then hands the rest of the stream to qm vncproxy', () => {
    const out = runRemote(proxmoxConsoleCommand(105), 'Tk3x9aBc\nRFB 003.008\n')
    expect(out).toBe('qm vncproxy 105\nticket=[Tk3x9aBc]\nRFB 003.008\n')
  })

  it('uses sudo when not logged in as root, keeping the password out of the command line', () => {
    const cmd = proxmoxConsoleCommand(105)
    expect(cmd).not.toContain('Tk3x9aBc')
    expect(runRemote(cmd, 'Tk3x9aBc\n', 1000)).toBe('sudo -n --preserve-env=LC_PVE_TICKET qm vncproxy 105\n')
    expect(runRemote(proxmoxListCommand(), '', 1000)).toBe('sudo -n qm list\n')
  })

  it('accepts only real VM ids', () => {
    expect(() => proxmoxConsoleCommand(42)).toThrow()
    expect(() => proxmoxConsoleCommand(Number('100; rm -rf /'))).toThrow()
    expect(() => proxmoxConsoleCommand(100.5)).toThrow()
  })

  it('parses qm list', () => {
    const out = `      VMID NAME                 STATUS     MEM(MB)    BOOTDISK(GB) PID
       100 ubuntu-desktop       running    8192              64.00 1234
       101 win11                stopped    16384            128.00 0
`
    expect(parseQmList(out)).toEqual([
      { vmid: 100, name: 'ubuntu-desktop', status: 'running' },
      { vmid: 101, name: 'win11', status: 'stopped' }
    ])
    expect(parseQmList('')).toEqual([])
  })

  it('explains the usual failures', () => {
    expect(proxmoxError('sh: 1: qm: not found', 127)).toMatch(/not a Proxmox VE host/)
    expect(proxmoxError('sudo: a password is required', 1)).toMatch(/needs root/)
    expect(proxmoxError('VM 105 not running', 255)).toMatch(/not running/)
  })

  it('makes 8-character passwords from an unambiguous alphabet', () => {
    const t = newTicket()
    expect(t).toMatch(/^[A-Za-z2-9]{8}$/)
    expect(newTicket()).not.toBe(t)
  })
})

describe('stream targets', () => {
  it('passes valid targets', () => {
    expect(sanitizeStreamTarget({ kind: 'tcp', host: 'localhost', port: 5900 })).toEqual({ kind: 'tcp', host: 'localhost', port: 5900 })
    expect(sanitizeStreamTarget({ kind: 'tcp', host: '[::1]', port: '5901' })).toEqual({ kind: 'tcp', host: '::1', port: 5901 })
    expect(sanitizeStreamTarget({ kind: 'exec', command: 'qm list' })).toEqual({ kind: 'exec', command: 'qm list' })
  })

  it('rejects anything else', () => {
    for (const bad of [null, {}, { kind: 'tcp', host: 'a b', port: 1 }, { kind: 'tcp', host: 'x', port: 70000 }, { kind: 'exec', command: '' }, { kind: 'shell' }]) {
      expect(() => sanitizeStreamTarget(bad)).toThrow()
    }
  })
})

describe('keysyms', () => {
  it('maps characters and keys', () => {
    expect(charKeysym('a')).toBe(0x61)
    expect(charKeysym('é')).toBe(0xe9)
    expect(charKeysym('ă')).toBe(0x01000103)
    expect(charKeysym('\r')).toBe(0xff0d)
    expect(charKeysym('\x7f')).toBe(0xff08)
    expect(namedKeysym('ArrowLeft')).toBe(0xff51)
    expect(namedKeysym('F5')).toBe(0xffc2)
    expect(namedKeysym('a')).toBeUndefined()
  })

  it('knows the US key and Shift for every printable ASCII character', () => {
    expect(usKey('a')).toEqual({ code: 'KeyA', shift: false })
    expect(usKey('A')).toEqual({ code: 'KeyA', shift: true })
    expect(usKey('\\')).toEqual({ code: 'Backslash', shift: false })
    expect(usKey('|')).toEqual({ code: 'Backslash', shift: true })
    expect(usKey('"')).toEqual({ code: 'Quote', shift: true })
    expect(usKey(' ')).toEqual({ code: 'Space', shift: false })
    expect(usKey('?')).toEqual({ code: 'Slash', shift: true })
    for (let c = 0x20; c < 0x7f; c++) expect(usKey(String.fromCharCode(c)), String.fromCharCode(c)).toBeDefined()
    expect(usKey('é')).toBeUndefined()
  })
})
