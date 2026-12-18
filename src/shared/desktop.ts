// Remote desktop (VNC) over an SSH session: what the viewer asks the server to run or reach.
//
// Two ways to get a VM's screen:
//  * Proxmox VE: on the Proxmox host, `qm vncproxy <vmid>` connects stdin/stdout to the VM's own
//    VNC console (the one Proxmox's web UI shows), so nothing is installed in the VM. It requires a
//    one-time password in LC_PVE_TICKET, which it sets on the console for 30 seconds.
//  * Any VNC server (TigerVNC, x11vnc, wayvnc, a VM's VNC port…) at an address the server can reach,
//    through an SSH tunnel like `ssh -L`.
import type { StreamTarget } from './types'

export type DesktopTarget = { kind: 'proxmox'; vmid: number; name?: string } | { kind: 'vnc'; host: string; port: number }

const MAX_COMMAND = 4096

/** Checks a stream target coming over IPC / from the page before it reaches SSH. */
export function sanitizeStreamTarget(v: unknown): StreamTarget {
  const t = (v ?? {}) as Record<string, unknown>
  if (t.kind === 'exec' && typeof t.command === 'string' && t.command.length > 0 && t.command.length <= MAX_COMMAND) {
    return { kind: 'exec', command: t.command }
  }
  if (t.kind === 'tcp' && typeof t.host === 'string' && /^[A-Za-z0-9._:%\-[\]]{1,253}$/.test(t.host)) {
    const host = t.host.replace(/^\[|\]$/g, '')
    const port = Number(t.port)
    if (host.length > 0 && !/[\[\]]/.test(host) && Number.isInteger(port) && port >= 1 && port <= 65535) return { kind: 'tcp', host, port }
  }
  throw new Error('Invalid stream target')
}

export function isVmid(n: unknown): n is number {
  return Number.isInteger(n) && (n as number) >= 100 && (n as number) <= 999_999_999
}

// Proxmox's own commands need root: as another user, try sudo (only if it needs no password).
// Run by sh whatever the login shell is (fish, zsh…); the scripts contain no single quotes.
const qm = (sudoFlags: string): string => `if [ "$(id -u)" = 0 ]; then set -- qm; else set -- sudo -n ${sudoFlags}qm; fi;`
const sh = (script: string): string => `exec sh -c '${script}'`

/** Lists the VMs on this Proxmox node (`qm list` only shows the node's own VMs, which is what vncproxy can reach). */
export function proxmoxListCommand(): string {
  return sh(`${qm('')} exec "$@" list`)
}

/**
 * The VM's console on stdin/stdout. The one-time password is read from the first line of stdin, so
 * it is never on a command line where other users of the host could see it.
 */
export function proxmoxConsoleCommand(vmid: number): string {
  if (!isVmid(vmid)) throw new Error('Invalid VM id')
  return sh(`IFS= read -r LC_PVE_TICKET && export LC_PVE_TICKET && ${qm('--preserve-env=LC_PVE_TICKET ')} exec "$@" vncproxy ${vmid}`)
}

/** A one-time VNC password. VNC authentication only uses the first 8 characters. */
export function newTicket(random: (n: number) => Uint8Array = (n) => crypto.getRandomValues(new Uint8Array(n))): string {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'
  return [...random(8)].map((b) => abc[b % abc.length]).join('')
}

export interface ProxmoxVm {
  vmid: number
  name: string
  status: string
}

/** Parses `qm list`: VMID NAME STATUS MEM(MB) BOOTDISK(GB) PID */
export function parseQmList(out: string): ProxmoxVm[] {
  const vms: ProxmoxVm[] = []
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(\S+)\s+(\S+)\s/.exec(line + ' ')
    if (m && isVmid(Number(m[1]))) vms.push({ vmid: Number(m[1]), name: m[2], status: m[3] })
  }
  return vms
}

/** A readable reason why the Proxmox console or VM list could not be opened. */
export function proxmoxError(stderr: string, exitCode?: number): string {
  const e = stderr.trim()
  if (exitCode === 127 || /qm: (command )?not found|qm: not found/i.test(e)) {
    return 'This server is not a Proxmox VE host (the qm command was not found). Connect to the Proxmox host itself, not to the VM.'
  }
  if (/a password is required|sudo:.*(not allowed|password)|must be root|permission denied/i.test(e)) {
    return 'Opening VM consoles needs root on the Proxmox host. Log in as root, or allow this user to run `qm` with sudo without a password.'
  }
  if (/preserve the environment|not allowed to preserve/i.test(e)) {
    return 'sudo would not pass the console password to qm. Log in as root on the Proxmox host instead.'
  }
  if (/does not exist|no such VM|Configuration file .* does not exist/i.test(e)) return 'That VM does not exist on this Proxmox node.'
  if (/not running/i.test(e)) return 'The VM is not running. Start it first.'
  return e.split('\n').filter(Boolean).slice(-3).join(' ') || (exitCode ? `The command failed (exit status ${exitCode})` : 'The connection closed')
}

// ---------- keyboard ----------

/** X11 keysyms for the keys of the viewer's key row and the soft keyboard. */
export const KEYSYM = {
  BackSpace: 0xff08,
  Tab: 0xff09,
  Return: 0xff0d,
  Escape: 0xff1b,
  Delete: 0xffff,
  Home: 0xff50,
  Left: 0xff51,
  Up: 0xff52,
  Right: 0xff53,
  Down: 0xff54,
  PageUp: 0xff55,
  PageDown: 0xff56,
  End: 0xff57,
  Insert: 0xff63,
  F1: 0xffbe,
  Shift_L: 0xffe1,
  Control_L: 0xffe3,
  Alt_L: 0xffe9,
  Super_L: 0xffeb
} as const

/** The keysym of a typed character: Latin-1 maps to itself, other Unicode to 0x01000000 + code point. */
export function charKeysym(ch: string): number {
  const cp = ch.codePointAt(0) ?? 0
  if (ch === '\r' || ch === '\n') return KEYSYM.Return
  if (ch === '\t') return KEYSYM.Tab
  if (ch === '\x7f' || ch === '\b') return KEYSYM.BackSpace
  if (ch === '\x1b') return KEYSYM.Escape
  if ((cp >= 0x20 && cp <= 0x7e) || (cp >= 0xa0 && cp <= 0xff)) return cp
  return 0x01000000 + cp
}

/** Keysym for KeyboardEvent.key values that are not characters (hardware keyboards). */
export function namedKeysym(key: string): number | undefined {
  if (/^F([1-9]|1[0-2])$/.test(key)) return KEYSYM.F1 + Number(key.slice(1)) - 1
  const map: Record<string, number> = {
    Backspace: KEYSYM.BackSpace,
    Tab: KEYSYM.Tab,
    Enter: KEYSYM.Return,
    Escape: KEYSYM.Escape,
    Delete: KEYSYM.Delete,
    Home: KEYSYM.Home,
    End: KEYSYM.End,
    PageUp: KEYSYM.PageUp,
    PageDown: KEYSYM.PageDown,
    Insert: KEYSYM.Insert,
    ArrowLeft: KEYSYM.Left,
    ArrowUp: KEYSYM.Up,
    ArrowRight: KEYSYM.Right,
    ArrowDown: KEYSYM.Down
  }
  return Object.hasOwn(map, key) ? map[key] : undefined
}

// US layout positions of the printable ASCII characters, so a VNC server that takes scancodes
// (QEMU, i.e. Proxmox) gets the right key with Shift where needed. Other servers use the keysym.
const US_PLAIN = "`1234567890-=qwertyuiop[]\\asdfghjkl;'zxcvbnm,./ "
const US_SHIFT = '~!@#$%^&*()_+QWERTYUIOP{}|ASDFGHJKL:"ZXCVBNM<>? '
const US_CODES = [
  'Backquote', 'Digit1', 'Digit2', 'Digit3', 'Digit4', 'Digit5', 'Digit6', 'Digit7', 'Digit8', 'Digit9', 'Digit0', 'Minus', 'Equal',
  'KeyQ', 'KeyW', 'KeyE', 'KeyR', 'KeyT', 'KeyY', 'KeyU', 'KeyI', 'KeyO', 'KeyP', 'BracketLeft', 'BracketRight', 'Backslash',
  'KeyA', 'KeyS', 'KeyD', 'KeyF', 'KeyG', 'KeyH', 'KeyJ', 'KeyK', 'KeyL', 'Semicolon', 'Quote',
  'KeyZ', 'KeyX', 'KeyC', 'KeyV', 'KeyB', 'KeyN', 'KeyM', 'Comma', 'Period', 'Slash', 'Space'
]

/** The physical key (KeyboardEvent.code) for a character on a US keyboard, and whether it needs Shift. */
export function usKey(ch: string): { code: string; shift: boolean } | undefined {
  if (ch === '\r' || ch === '\n') return { code: 'Enter', shift: false }
  if (ch === '\t') return { code: 'Tab', shift: false }
  if (ch === '\x7f' || ch === '\b') return { code: 'Backspace', shift: false }
  if (ch === '\x1b') return { code: 'Escape', shift: false }
  let i = US_PLAIN.indexOf(ch)
  if (i >= 0) return { code: US_CODES[i], shift: false }
  i = US_SHIFT.indexOf(ch)
  if (i >= 0) return { code: US_CODES[i], shift: true }
  return undefined
}
