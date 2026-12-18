import { useCallback, useEffect, useRef, useState } from 'react'
import { ClipboardPaste, Keyboard, LoaderCircle, MonitorPlay, MonitorX, Play, Power, RefreshCw, Server, TriangleExclamationPoint } from 'lucide-react'
import type RFB from '@novnc/novnc'
import { api } from '../api'
import { useStore } from '../store'
import { errorText } from '../format'
import { StatusDot } from './StatusDot'
import { enableSoftKeyboardInput } from '../touchInput'
import { connectDesktop, typeKey, type HeldModifiers, type StreamChannel } from '../vnc'
import { KEYSYM, isVmid, namedKeysym, parseQmList, proxmoxError, proxmoxListCommand, type DesktopTarget, type ProxmoxVm } from '../../../shared/desktop'

type Scale = 'fit' | 'actual' | 'remote'
type Phase =
  | { at: 'pick' }
  | { at: 'connecting' }
  | { at: 'password'; username: boolean; error?: string }
  | { at: 'connected' }
  | { at: 'ended'; error?: string }

const lastKey = (hostId: string): string => `sshbar.desktop.${hostId}`
const SCALE_KEY = 'sshbar.desktop.scale'

function loadLast(hostId: string): DesktopTarget | null {
  try {
    const t = JSON.parse(localStorage.getItem(lastKey(hostId)) ?? 'null') as DesktopTarget | null
    if (t?.kind === 'proxmox' && isVmid(t.vmid)) return t
    if (t?.kind === 'vnc' && typeof t.host === 'string' && Number.isInteger(t.port)) return t
  } catch {
    /* ignore */
  }
  return null
}

export const describeTarget = (t: DesktopTarget): string =>
  t.kind === 'proxmox' ? `VM ${t.vmid}${t.name ? ` (${t.name})` : ''}` : `${t.host}:${t.port}`

const MAX_CMD_BYTES = 2 * 1024 * 1024
const CMD_TIMEOUT_MS = 20_000

/** Runs a command over the session and returns its output (the Proxmox VM list). */
function runCommand(sessionId: string, command: string): Promise<{ out: string; error?: string; exitCode?: number }> {
  return new Promise((resolve, reject) => {
    const id = crypto.randomUUID()
    const chunks: Uint8Array[] = []
    let bytes = 0
    let done = false
    const cleanup = (): void => {
      clearTimeout(timer)
      offData()
      offEnd()
    }
    const timer = setTimeout(() => {
      if (done) return
      done = true
      cleanup()
      api.streams.close(id)
      reject(new Error('Command timed out'))
    }, CMD_TIMEOUT_MS)
    const offData = api.streams.onData((sid, d) => {
      if (sid !== id || done) return
      if (bytes + d.length > MAX_CMD_BYTES) return
      bytes += d.length
      chunks.push(new Uint8Array(d))
    })
    const offEnd = api.streams.onEnd((sid, end) => {
      if (sid !== id || done) return
      done = true
      cleanup()
      const all = new Uint8Array(bytes)
      let o = 0
      for (const c of chunks) {
        all.set(c, o)
        o += c.length
      }
      resolve({ out: new TextDecoder().decode(all), ...end })
    })
    api.streams.open(sessionId, id, { kind: 'exec', command }).catch((e) => {
      if (done) return
      done = true
      cleanup()
      reject(e)
    })
  })
}

/** Session view: the screen of a VM (Proxmox console) or of a VNC server, through the SSH connection. */
export function DesktopPane({ sessionId, connected, visible }: { sessionId: string; connected: boolean; visible: boolean }) {
  const s = useStore((st) => st.sessions[sessionId])
  const host = useStore((st) => st.hosts.find((h) => h.id === s?.hostId))
  const isMobile = api.platform === 'android'
  const [phase, setPhase] = useState<Phase>({ at: 'pick' })
  const [target, setTarget] = useState<DesktopTarget | null>(null)
  const [title, setTitle] = useState('')
  const [scale, setScale] = useState<Scale>(() => (localStorage.getItem(SCALE_KEY) as Scale) || 'fit')
  const screenRef = useRef<HTMLDivElement>(null)
  const rfbRef = useRef<RFB | null>(null)
  const channelRef = useRef<StreamChannel | null>(null)
  const connectGenRef = useRef(0)
  const mountedRef = useRef(true)
  const kbdRef = useRef<HTMLDivElement>(null)
  const [mods, setMods] = useState<HeldModifiers>({ ctrl: false, alt: false, meta: false })
  const modsRef = useRef(mods)
  modsRef.current = mods

  const applyScale = useCallback((rfb: RFB, sc: Scale) => {
    rfb.scaleViewport = sc !== 'actual'
    rfb.resizeSession = sc === 'remote'
    rfb.clipViewport = false
  }, [])

  const stop = useCallback(() => {
    connectGenRef.current++
    const rfb = rfbRef.current
    const channel = channelRef.current
    rfbRef.current = null
    channelRef.current = null
    try {
      rfb?.disconnect()
    } catch {
      /* already gone */
    }
    try {
      channel?.close()
    } catch {
      /* already gone */
    }
  }, [])

  // the viewer goes with the tab
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      stop()
    }
  }, [stop])

  const connect = useCallback(
    async (t: DesktopTarget) => {
      stop()
      const gen = connectGenRef.current
      const screen = screenRef.current
      if (!screen || !host) return
      screen.replaceChildren()
      setTarget(t)
      setTitle(describeTarget(t))
      setPhase({ at: 'connecting' })
      localStorage.setItem(lastKey(host.id), JSON.stringify(t))
      try {
        await connectDesktop(sessionId, t, screen, (rfb, channel) => {
          if (!mountedRef.current || connectGenRef.current !== gen) {
            try {
              rfb.disconnect()
            } catch {
              /* ignore */
            }
            channel.close()
            return
          }
          rfbRef.current = rfb
          channelRef.current = channel
          applyScale(rfb, scale)
          rfb.background = '#0d1016'
          rfb.showDotCursor = isMobile
          rfb.qualityLevel = isMobile ? 5 : 7
          rfb.compressionLevel = isMobile ? 6 : 2
          // on phones the hidden input below holds the focus, so the soft keyboard stays up
          rfb.focusOnClick = !isMobile
          rfb.addEventListener('connect', () => {
            if (rfbRef.current !== rfb) return
            setPhase({ at: 'connected' })
            if (!isMobile) rfb.focus()
          })
          rfb.addEventListener('desktopname', (e) => {
            if (rfbRef.current !== rfb) return
            const name = (e as CustomEvent<{ name: string }>).detail.name
            if (name) setTitle(`${describeTarget(t)} · ${name}`)
          })
          rfb.addEventListener('credentialsrequired', (e) => {
            if (rfbRef.current !== rfb) return
            const types = (e as CustomEvent<{ types: string[] }>).detail.types ?? []
            setPhase({ at: 'password', username: types.includes('username') })
          })
          rfb.addEventListener('securityfailure', (e) => {
            const reason = (e as CustomEvent<{ reason?: string }>).detail.reason
            if (rfbRef.current === rfb) setPhase({ at: 'ended', error: `Authentication failed${reason ? `: ${reason}` : ''}` })
          })
          rfb.addEventListener('disconnect', (e) => {
            if (rfbRef.current !== rfb) return
            rfbRef.current = null
            channelRef.current = null
            const end = channel.end
            const clean = (e as CustomEvent<{ clean: boolean }>).detail.clean
            setPhase((p) => {
              if (p.at === 'ended') return p // securityfailure said why
              let error: string | undefined
              if (t.kind === 'proxmox' && (end?.error || (end?.exitCode ?? 0) !== 0)) error = proxmoxError(end?.error ?? '', end?.exitCode)
              else if (end?.error) error = t.kind === 'vnc' ? `${t.host}:${t.port}: ${end.error.trim()}` : end.error.trim()
              else if (!clean) error = p.at === 'connecting' ? 'The VNC server closed the connection during the handshake' : 'The connection was lost'
              return { at: 'ended', error }
            })
          })
        })
      } catch (e) {
        if (!mountedRef.current || connectGenRef.current !== gen) return
        setPhase({ at: 'ended', error: t.kind === 'vnc' ? `${t.host}:${t.port}: ${errorText(e)}` : errorText(e) })
      }
    },
    [host, sessionId, scale, isMobile, stop, applyScale]
  )

  // The SSH connection went away, and the stream with it. When the session reconnects (by itself after
  // a dropped connection, or by hand), the desktop that was open comes back too.
  const resumeRef = useRef<DesktopTarget | null>(null)
  useEffect(() => {
    if (!connected && rfbRef.current) {
      resumeRef.current = target
      stop()
      setPhase({ at: 'ended', error: 'The SSH connection closed' })
    } else if (connected && resumeRef.current) {
      const t = resumeRef.current
      resumeRef.current = null
      void connect(t)
    }
  }, [connected, stop, connect, target])

  useEffect(() => {
    if (rfbRef.current) applyScale(rfbRef.current, scale)
    localStorage.setItem(SCALE_KEY, scale)
  }, [scale, applyScale])

  // soft keyboard (phones): typing goes to a hidden input, and from there to the remote desktop
  const keysShown = isMobile && phase.at === 'connected'
  const sendText = useCallback((d: string) => {
    const rfb = rfbRef.current
    if (!rfb) return
    const m = modsRef.current
    for (const ch of d) typeKey(rfb, ch, m)
    if (m.ctrl || m.alt || m.meta) setMods({ ctrl: false, alt: false, meta: false })
  }, [])
  useEffect(() => {
    const el = kbdRef.current
    if (!el || !keysShown) return
    const off = enableSoftKeyboardInput(el, sendText, 'textarea')
    // real key presses (Backspace and Enter from many soft keyboards, hardware keyboards)
    const onKey = (e: KeyboardEvent): void => {
      if (e.keyCode === 229 || !rfbRef.current) return
      const named = namedKeysym(e.key)
      if (named === undefined && e.key.length !== 1) return
      e.preventDefault()
      const m = { ctrl: modsRef.current.ctrl || e.ctrlKey, alt: modsRef.current.alt || e.altKey, meta: modsRef.current.meta || e.metaKey }
      if (named !== undefined) typeKey(rfbRef.current, { keysym: named, code: e.code || '' }, m)
      else typeKey(rfbRef.current, e.key, m)
      if (modsRef.current.ctrl || modsRef.current.alt || modsRef.current.meta) setMods({ ctrl: false, alt: false, meta: false })
    }
    el.addEventListener('keydown', onKey)
    return () => {
      off()
      el.removeEventListener('keydown', onKey)
    }
  }, [keysShown, sendText])

  const showKeyboard = (): void => kbdRef.current?.querySelector('textarea')?.focus({ preventScroll: true })
  const pasteAsKeys = (): void => {
    void api.clipboard.read().then((text) => {
      const rfb = rfbRef.current
      if (!rfb || !text) return
      if (text.length > 2000) return useStore.getState().toast('error', 'The clipboard holds more than 2000 characters')
      for (const ch of text.replace(/\r\n/g, '\n')) typeKey(rfb, ch)
    })
  }

  // refit when the tab becomes visible again (the screen had no size while hidden)
  useEffect(() => {
    if (visible && rfbRef.current) applyScale(rfbRef.current, scale)
  }, [visible, scale, applyScale])

  if (!s || !host) return null
  const live = phase.at === 'connected' || phase.at === 'connecting' || phase.at === 'password'

  return (
    <div className={`desktop-pane ${isMobile ? 'mobile' : ''}`}>
      {phase.at !== 'pick' && (
        <div className="desktop-toolbar">
          <MonitorPlay size={15} />
          <span className="desktop-title" title={title}>
            {title}
          </span>
          <div className="grow" />
          {phase.at === 'connected' && (
            <>
              <select value={scale} onChange={(e) => setScale(e.target.value as Scale)} title="Screen size">
                <option value="fit">Fit</option>
                <option value="actual">Actual size</option>
                <option value="remote">Resize remote</option>
              </select>
              <button className="btn sm" title="Send Ctrl+Alt+Del" onClick={() => rfbRef.current?.sendCtrlAltDel()}>
                <Power size={13} /> {isMobile ? 'C+A+Del' : 'Ctrl+Alt+Del'}
              </button>
              <button className="btn sm" title="Type the clipboard's text on the remote desktop" onClick={pasteAsKeys}>
                <ClipboardPaste size={13} /> {isMobile ? '' : 'Type clipboard'}
              </button>
              {isMobile && (
                <button className="btn sm" title="Keyboard" onPointerDown={(e) => e.preventDefault()} onClick={showKeyboard}>
                  <Keyboard size={13} />
                </button>
              )}
            </>
          )}
          {live ? (
            <button
              className="btn sm"
              title="Close the desktop (the SSH session stays connected)"
              onClick={() => {
                resumeRef.current = null
                stop()
                setPhase({ at: 'pick' })
              }}
            >
              <MonitorX size={13} /> {isMobile ? '' : 'Close desktop'}
            </button>
          ) : (
            <button
              className="btn sm"
              onClick={() => {
                resumeRef.current = null
                setPhase({ at: 'pick' })
              }}
            >
              Back
            </button>
          )}
        </div>
      )}

      <div className="desktop-stage" style={{ display: phase.at === 'pick' ? 'none' : 'flex' }}>
        <div className="desktop-screen" ref={screenRef} />
        {phase.at === 'connecting' && (
          <div className="overlay">
            <div className="overlay-card">
              <LoaderCircle className="spin" size={26} />
              <div>Opening {target ? describeTarget(target) : 'the desktop'}…</div>
            </div>
          </div>
        )}
        {phase.at === 'password' && (
          <VncPasswordForm
            username={phase.username}
            onSubmit={(username, password) => {
              rfbRef.current?.sendCredentials({ username, password })
              setPhase({ at: 'connecting' })
            }}
            onCancel={() => {
              stop()
              setPhase({ at: 'pick' })
            }}
          />
        )}
        {phase.at === 'ended' && (
          <div className="overlay soft">
            <div className={`overlay-card ${phase.error ? 'err' : ''}`}>
              {phase.error ? <TriangleExclamationPoint size={26} /> : <MonitorX size={26} />}
              <div className="overlay-title">{phase.error ? 'Could not show the desktop' : 'Desktop closed'}</div>
              {phase.error && <div className="muted desktop-error">{phase.error}</div>}
              <div className="row gap">
                {target && (
                  <button className="btn primary" disabled={!connected} onClick={() => void connect(target)}>
                    <RefreshCw size={14} /> Reconnect
                  </button>
                )}
                <button
                  className="btn"
                  onClick={() => {
                    resumeRef.current = null
                    setPhase({ at: 'pick' })
                  }}
                >
                  Choose another
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      {keysShown && (
        <div className="desktop-keys" ref={kbdRef} onPointerDown={(e) => e.target instanceof HTMLButtonElement && e.preventDefault()}>
          <textarea className="desktop-kbd-input" autoCapitalize="off" autoComplete="off" spellCheck={false} aria-label="Keyboard for the remote desktop" />
          <div className="term-keys">
            {(['ctrl', 'alt', 'meta'] as const).map((k) => (
              <button key={k} className={mods[k] ? 'on' : ''} onMouseDown={(e) => e.preventDefault()} onClick={() => setMods((m) => ({ ...m, [k]: !m[k] }))}>
                {k === 'ctrl' ? 'Ctrl' : k === 'alt' ? 'Alt' : 'Win'}
              </button>
            ))}
            {DESKTOP_KEYS.map((k) => (
              <button
                key={k.label}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  if (!rfbRef.current) return
                  typeKey(rfbRef.current, { keysym: k.keysym, code: k.code }, modsRef.current)
                  setMods({ ctrl: false, alt: false, meta: false })
                }}
              >
                {k.label}
              </button>
            ))}
          </div>
        </div>
      )}

      {phase.at === 'pick' && <DesktopPicker sessionId={sessionId} hostId={host.id} hostLabel={host.label} connected={connected} onConnect={(t) => void connect(t)} />}
    </div>
  )
}

const DESKTOP_KEYS: { label: string; keysym: number; code: string }[] = [
  { label: 'Esc', keysym: KEYSYM.Escape, code: 'Escape' },
  { label: 'Tab', keysym: KEYSYM.Tab, code: 'Tab' },
  { label: '←', keysym: KEYSYM.Left, code: 'ArrowLeft' },
  { label: '↑', keysym: KEYSYM.Up, code: 'ArrowUp' },
  { label: '↓', keysym: KEYSYM.Down, code: 'ArrowDown' },
  { label: '→', keysym: KEYSYM.Right, code: 'ArrowRight' },
  { label: 'Del', keysym: KEYSYM.Delete, code: 'Delete' },
  { label: 'Home', keysym: KEYSYM.Home, code: 'Home' },
  { label: 'End', keysym: KEYSYM.End, code: 'End' },
  { label: 'PgUp', keysym: KEYSYM.PageUp, code: 'PageUp' },
  { label: 'PgDn', keysym: KEYSYM.PageDown, code: 'PageDown' },
  ...Array.from({ length: 12 }, (_, i) => ({ label: `F${i + 1}`, keysym: KEYSYM.F1 + i, code: `F${i + 1}` }))
]

function VncPasswordForm({ username, onSubmit, onCancel }: { username: boolean; onSubmit: (u: string, p: string) => void; onCancel: () => void }) {
  const [u, setU] = useState('')
  const [p, setP] = useState('')
  return (
    <div className="overlay">
      <form
        className="overlay-card form desktop-login"
        onSubmit={(e) => {
          e.preventDefault()
          onSubmit(u, p)
        }}
      >
        <div className="overlay-title">The VNC server asks for a password</div>
        {username && (
          <label className="field">
            <span>Username</span>
            <input value={u} onChange={(e) => setU(e.target.value)} autoFocus autoCapitalize="off" />
          </label>
        )}
        <label className="field">
          <span>Password</span>
          <input type="password" value={p} onChange={(e) => setP(e.target.value)} autoFocus={!username} />
        </label>
        <div className="row gap">
          <button className="btn primary" type="submit">
            Connect
          </button>
          <button className="btn" type="button" onClick={onCancel}>
            Cancel
          </button>
        </div>
      </form>
    </div>
  )
}

/** Choose what to show: a Proxmox VM's console, or a VNC server reached through the SSH connection. */
function DesktopPicker({
  sessionId,
  hostId,
  hostLabel,
  connected,
  onConnect
}: {
  sessionId: string
  hostId: string
  hostLabel: string
  connected: boolean
  onConnect: (t: DesktopTarget) => void
}) {
  const last = loadLast(hostId)
  const [vms, setVms] = useState<ProxmoxVm[] | null>(null)
  const [listing, setListing] = useState(false)
  const [listError, setListError] = useState('')
  const [vmid, setVmid] = useState(last?.kind === 'proxmox' ? String(last.vmid) : '')
  const [vncHost, setVncHost] = useState(last?.kind === 'vnc' ? last.host : 'localhost')
  const [vncPort, setVncPort] = useState(last?.kind === 'vnc' ? String(last.port) : '5900')

  const listVms = async (): Promise<void> => {
    setListing(true)
    setListError('')
    try {
      const r = await runCommand(sessionId, proxmoxListCommand())
      const found = parseQmList(r.out)
      if (!found.length && (r.error || r.exitCode)) setListError(proxmoxError(r.error ?? '', r.exitCode))
      else if (!found.length) setListError('There are no VMs on this Proxmox node.')
      setVms(found)
    } catch (e) {
      setListError(errorText(e))
    } finally {
      setListing(false)
    }
  }

  const portNum = Number(vncPort)
  const vncValid = /^[A-Za-z0-9._:%\-[\]]{1,253}$/.test(vncHost.trim()) && Number.isInteger(portNum) && portNum > 0 && portNum < 65536

  return (
    <div className="page desktop-picker">
      <div className="page-head">
        <h1>Remote desktop</h1>
        <span className="muted">through {hostLabel}</span>
      </div>
      {!connected && <p className="muted">Connect the session first: the desktop is shown through its SSH connection.</p>}

      {last && (
        <button className="btn primary desktop-last" disabled={!connected} onClick={() => onConnect(last)}>
          <Play size={14} /> Open {describeTarget(last)} again
        </button>
      )}

      <section className="desktop-section">
        <h2>
          <Server size={15} /> Proxmox VM
        </h2>
        <p className="muted small">
          The VM's own console, like in the Proxmox web interface: nothing needs to be installed in the VM. Connect this session to the Proxmox host
          (as root, or a user who may run <code>sudo qm</code> without a password).
        </p>
        <div className="row gap wrap">
          <button className="btn" disabled={!connected || listing} onClick={() => void listVms()}>
            {listing ? <LoaderCircle className="spin" size={14} /> : <RefreshCw size={14} />} {vms ? 'Refresh VMs' : 'Find VMs on this host'}
          </button>
          <span className="muted small">or VM ID</span>
          <input
            className="desktop-vmid"
            inputMode="numeric"
            placeholder="100"
            value={vmid}
            onChange={(e) => setVmid(e.target.value.replace(/\D/g, ''))}
          />
          <button className="btn" disabled={!connected || !isVmid(Number(vmid))} onClick={() => onConnect({ kind: 'proxmox', vmid: Number(vmid) })}>
            <MonitorPlay size={14} /> Open console
          </button>
        </div>
        {listError && <div className="form-error">{listError}</div>}
        {vms && vms.length > 0 && (
          <div className="fwd-list desktop-vms">
            {vms.map((vm) => {
              const running = vm.status === 'running'
              return (
                <div key={vm.vmid} className={`fwd-row ${running ? 'active' : ''}`}>
                  <StatusDot status={running ? 'connected' : 'closed'} />
                  <div className="fwd-info">
                    <b>{vm.name}</b> <span className="muted small mono">{vm.vmid}</span>
                    <div className="muted small">{vm.status}</div>
                  </div>
                  <button className="btn sm" disabled={!connected || !running} title={running ? '' : 'Start the VM first'} onClick={() => onConnect({ kind: 'proxmox', vmid: vm.vmid, name: vm.name })}>
                    <MonitorPlay size={13} /> Open
                  </button>
                </div>
              )
            })}
          </div>
        )}
      </section>

      <section className="desktop-section">
        <h2>
          <MonitorPlay size={15} /> VNC server
        </h2>
        <p className="muted small">
          A VNC server (TigerVNC, x11vnc, wayvnc, a VM's VNC display…) at an address {hostLabel} can reach, tunnelled through SSH like <code>ssh -L</code>.
          Use <code>localhost</code> for one running on {hostLabel} itself.
        </p>
        <form
          className="row gap wrap"
          onSubmit={(e) => {
            e.preventDefault()
            if (vncValid) onConnect({ kind: 'vnc', host: vncHost.trim(), port: portNum })
          }}
        >
          <label className="field">
            <span>Address</span>
            <input value={vncHost} onChange={(e) => setVncHost(e.target.value)} autoCapitalize="off" spellCheck={false} />
          </label>
          <label className="field desktop-port">
            <span>Port</span>
            <input inputMode="numeric" value={vncPort} onChange={(e) => setVncPort(e.target.value.replace(/\D/g, ''))} />
          </label>
          <button className="btn" type="submit" disabled={!connected || !vncValid}>
            <MonitorPlay size={14} /> Connect
          </button>
        </form>
      </section>
    </div>
  )
}
