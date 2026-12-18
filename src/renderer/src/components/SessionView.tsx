import { ArrowRightLeft, Braces, FolderOpen, LoaderCircle, MonitorPlay, Pencil, RotateCw, SquareTerminal, TriangleExclamationPoint, Unplug } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useStore } from '../store'
import { TerminalPane } from './TerminalPane'
import { FileManager } from './FileManager'
import { PortsPanel } from './PortsPanel'
import { DesktopPane } from './DesktopPane'
import { api } from '../api'

/** Seconds until `at`, ticking down once a second. */
function useCountdown(at: number | undefined): number {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    if (!at) return
    setNow(Date.now()) // start from the real time, not when the tab was opened
    const t = setInterval(() => setNow(Date.now()), 500)
    return () => clearInterval(t)
  }, [at])
  return at ? Math.max(0, Math.ceil((at - now) / 1000)) : 0
}

export function SessionView({ id, visible }: { id: string; visible: boolean }) {
  const s = useStore((st) => st.sessions[id])
  const setView = useStore((st) => st.setView)
  const reconnect = useStore((st) => st.reconnect)
  const host = useStore((st) => st.hosts.find((h) => h.id === s?.hostId))
  const retryIn = useCountdown(s?.retry?.at || undefined)
  if (!s) return null
  // a deliberate disconnect or cancel also ends automatic reconnection (asks first when connected)
  const disconnect = (): void => useStore.getState().requestClose(id, 'disconnect')

  const connected = s.status === 'connected'
  const busy = s.status === 'connecting' || s.status === 'authenticating'
  const ended = s.status === 'closed' || s.status === 'error'

  return (
    <div className="session" style={{ display: visible ? 'flex' : 'none' }}>
      <div className="session-toolbar">
        <div className="segmented">
          <button className={s.view === 'terminal' ? 'on' : ''} onClick={() => setView(id, 'terminal')}>
            <SquareTerminal size={14} /> Terminal
          </button>
          {api.platform !== 'android' && (
            <>
              <button className={s.view === 'files' ? 'on' : ''} onClick={() => setView(id, 'files')} disabled={!connected && !s.filesOpened}>
                <FolderOpen size={14} /> Files
              </button>
              <button className={s.view === 'ports' ? 'on' : ''} onClick={() => setView(id, 'ports')}>
                <ArrowRightLeft size={14} /> Ports
                {s.forwards.some((f) => f.status === 'active') && <span className="count">{s.forwards.filter((f) => f.status === 'active').length}</span>}
              </button>
            </>
          )}
          <button className={s.view === 'desktop' ? 'on' : ''} onClick={() => setView(id, 'desktop')} disabled={!connected && !s.desktopOpened}>
            <MonitorPlay size={14} /> Desktop
          </button>
        </div>
        <div className="session-title">
          <b>{s.label}</b> <span className="muted">{s.subtitle}</span>
        </div>
        <div className="grow" />
        <button
          className="btn sm"
          disabled={!connected}
          title={`Snippets (${api.platform === 'darwin' ? '⌘' : 'Ctrl'}+Shift+S)`}
          onClick={() => {
            setView(id, 'terminal')
            useStore.getState().openPalette(id)
          }}
        >
          <Braces size={13} /> Snippets
        </button>
        {ended ? (
          <button className="btn sm primary" onClick={() => void reconnect(id)}>
            <RotateCw size={13} /> Reconnect
          </button>
        ) : (
          <button className="btn sm" onClick={disconnect} disabled={!connected && !busy}>
            <Unplug size={13} /> Disconnect
          </button>
        )}
      </div>

      <div className="session-body">
        <div className="pane-stack" style={{ display: s.view === 'terminal' ? 'flex' : 'none' }}>
          <TerminalPane sessionId={id} visible={visible && s.view === 'terminal'} />
        </div>
        {s.filesOpened && (
          <div className="pane-stack" style={{ display: s.view === 'files' ? 'flex' : 'none' }}>
            <FileManager sessionId={id} connected={connected} />
          </div>
        )}

        {s.desktopOpened && (
          <div className="pane-stack" style={{ display: s.view === 'desktop' ? 'flex' : 'none' }}>
            <DesktopPane sessionId={id} connected={connected} visible={visible && s.view === 'desktop'} />
          </div>
        )}

        {s.view === 'ports' && (
          <div className="pane-stack" style={{ display: 'flex' }}>
            <PortsPanel sessionId={id} connected={connected} />
          </div>
        )}

        {busy && (
          <div className="overlay">
            <div className="overlay-card">
              <LoaderCircle className="spin" size={26} />
              <div>{s.message ?? 'Connecting…'}</div>
              {s.retry && <div className="muted small">Attempt {s.retry.attempt}</div>}
              <button className="btn sm" onClick={disconnect}>
                Cancel
              </button>
            </div>
          </div>
        )}
        {ended && s.retry && (
          <div className="overlay soft">
            <div className="overlay-card">
              <RotateCw size={26} />
              <div className="overlay-title">Connection lost</div>
              {s.message && <div className="muted">{s.message}</div>}
              <div>
                Reconnecting in {retryIn} s{s.retry.attempt > 1 ? ` (attempt ${s.retry.attempt})` : ''}
              </div>
              <div className="row gap">
                <button className="btn primary" onClick={() => void reconnect(id, true)}>
                  <RotateCw size={14} /> Reconnect now
                </button>
                <button className="btn" onClick={() => useStore.getState().stopRetry(id)}>
                  Stop trying
                </button>
              </div>
            </div>
          </div>
        )}
        {ended && !s.retry && (
          <div className="overlay soft">
            <div className={`overlay-card ${s.status === 'error' ? 'err' : ''}`}>
              {s.status === 'error' ? <TriangleExclamationPoint size={26} /> : <Unplug size={26} />}
              <div className="overlay-title">{s.status === 'error' ? 'Connection failed' : 'Disconnected'}</div>
              {s.message && <div className="muted">{s.message}</div>}
              <div className="row gap">
                <button className="btn primary" onClick={() => void reconnect(id)}>
                  <RotateCw size={14} /> Reconnect
                </button>
                {host && (
                  <button className="btn" onClick={() => useStore.getState().openEditor(host)}>
                    <Pencil size={14} /> Edit host
                  </button>
                )}
                <button className="btn" onClick={() => useStore.getState().closeTab(id)}>
                  Close tab
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
