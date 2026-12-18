// The remote desktop viewer's connection: noVNC's RFB client running over a raw byte stream of the
// SSH session (api.streams) instead of a WebSocket.
import type RFB from '@novnc/novnc'
import { api } from './api'
import type { StreamEnd, StreamTarget } from '../../shared/types'
import { charKeysym, KEYSYM, proxmoxConsoleCommand, newTicket, usKey, type DesktopTarget } from '../../shared/desktop'

/**
 * Looks like a WebSocket to noVNC (it accepts any object with these members, see core/websock.js).
 * Bytes that arrive before noVNC is listening are held back until the stream counts as open.
 */
export class StreamChannel {
  binaryType = 'arraybuffer'
  protocol = ''
  readyState = 0 // CONNECTING, OPEN = 1, CLOSED = 3
  onopen: (() => void) | null = null
  onmessage: ((e: { data: ArrayBuffer }) => void) | null = null
  onclose: ((e: { code: number; reason: string; wasClean: boolean }) => void) | null = null
  onerror: ((e: unknown) => void) | null = null
  private early: Uint8Array[] = []
  private unsubscribe: (() => void)[] = []
  end?: StreamEnd

  constructor(readonly streamId: string) {
    this.unsubscribe.push(
      api.streams.onData((id, data) => {
        if (id !== this.streamId) return
        if (this.readyState !== 1) this.early.push(data)
        else this.deliver(data)
      }),
      api.streams.onEnd((id, end) => {
        if (id !== this.streamId) return
        this.end = end
        this.finish()
      })
    )
  }

  private deliver(data: Uint8Array): void {
    const copy = new Uint8Array(data) // own buffer: IPC / base64 buffers may be views of something larger
    this.onmessage?.({ data: copy.buffer })
  }

  /** The stream is set up: noVNC may start the VNC handshake. */
  open(): void {
    if (this.readyState !== 0) return
    this.readyState = 1
    this.onopen?.()
    for (const d of this.early.splice(0)) this.deliver(d)
  }

  send(data: ArrayBuffer | Uint8Array): void {
    if (this.readyState !== 1) return
    api.streams.write(this.streamId, data instanceof Uint8Array ? data.slice() : new Uint8Array(data.slice(0)))
  }

  close(): void {
    if (this.readyState === 3) return
    api.streams.close(this.streamId)
    this.finish()
  }

  private finish(): void {
    if (this.readyState === 3) return
    this.readyState = 3
    for (const u of this.unsubscribe.splice(0)) u()
    this.onclose?.({ code: 1000, reason: '', wasClean: true })
  }
}

/** The stream to open for a desktop target, and what to send first (the Proxmox one-time password). */
export function streamFor(target: DesktopTarget): { stream: StreamTarget; ticket?: string } {
  if (target.kind === 'proxmox') return { stream: { kind: 'exec', command: proxmoxConsoleCommand(target.vmid) }, ticket: newTicket() }
  return { stream: { kind: 'tcp', host: target.host, port: target.port } }
}

/** Opens the stream for `target` and starts noVNC on it, drawing into `screen`. */
export async function connectDesktop(
  sessionId: string,
  target: DesktopTarget,
  screen: HTMLElement,
  onRfb?: (rfb: RFB, channel: StreamChannel) => void
): Promise<{ rfb: RFB; channel: StreamChannel }> {
  const { default: RFBClass } = await import('@novnc/novnc') // loaded on first use
  const { stream, ticket } = streamFor(target)
  const channel = new StreamChannel(crypto.randomUUID())
  const rfb = new RFBClass(screen, channel, { shared: true, credentials: ticket ? { password: ticket } : undefined })
  onRfb?.(rfb, channel)
  try {
    await api.streams.open(sessionId, channel.streamId, stream)
  } catch (e) {
    channel.end = { error: e instanceof Error ? e.message : String(e) }
    channel.close()
    throw e
  }
  if (ticket) api.streams.write(channel.streamId, new TextEncoder().encode(`${ticket}\n`))
  channel.open()
  return { rfb, channel }
}

export interface HeldModifiers {
  ctrl: boolean
  alt: boolean
  meta: boolean
}

/**
 * Types one character or key on the remote desktop: with the scancode of its US key when there is
 * one (QEMU / Proxmox go by scancode), Shift where that key needs it, and any held modifiers.
 */
export function typeKey(rfb: RFB, ch: string | { keysym: number; code: string }, mods: HeldModifiers = { ctrl: false, alt: false, meta: false }): void {
  let keysym: number
  let code: string | null = null
  let shift = false
  if (typeof ch === 'string') {
    const us = usKey(ch)
    keysym = charKeysym(ch)
    if (us) {
      code = us.code
      shift = us.shift
      // with Ctrl held, letters go as lowercase (Ctrl+C, not Ctrl+Shift+C)
      if ((mods.ctrl || mods.alt) && /^[A-Z]$/.test(ch)) {
        keysym = ch.toLowerCase().charCodeAt(0)
        shift = false
      }
    }
  } else {
    keysym = ch.keysym
    code = ch.code
  }
  const held: [number, string][] = []
  if (mods.ctrl) held.push([KEYSYM.Control_L, 'ControlLeft'])
  if (mods.alt) held.push([KEYSYM.Alt_L, 'AltLeft'])
  if (mods.meta) held.push([KEYSYM.Super_L, 'MetaLeft'])
  if (shift) held.push([KEYSYM.Shift_L, 'ShiftLeft'])
  for (const [k, c] of held) rfb.sendKey(k, c, true)
  rfb.sendKey(keysym, code, true)
  rfb.sendKey(keysym, code, false)
  for (const [k, c] of held.reverse()) rfb.sendKey(k, c, false)
}
