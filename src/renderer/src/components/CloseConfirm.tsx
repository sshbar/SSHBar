import { useState } from 'react'
import { useStore } from '../store'
import { ConfirmDialog } from './Modal'

/** "Close this connection?" for a connected tab, so a stray click doesn't end a running session. */
export function CloseConfirm() {
  const closing = useStore((s) => s.closing)
  const s = useStore((st) => (st.closing ? st.sessions[st.closing.sessionId] : undefined))
  const transfers = useStore((st) =>
    st.closing ? Object.values(st.transfers).filter((t) => t.sessionId === st.closing?.sessionId && (t.state === 'running' || t.state === 'queued')).length : 0
  )
  const answer = useStore((st) => st.answerClose)
  const [dontAsk, setDontAsk] = useState(false)
  if (!closing || !s) return null

  const forwards = s.forwards.filter((f) => f.status === 'active').length
  const also = [
    forwards ? `${forwards} port forward${forwards > 1 ? 's' : ''} will stop` : '',
    transfers ? `${transfers} file transfer${transfers > 1 ? 's' : ''} will be cancelled` : ''
  ].filter(Boolean)
  const close = closing.action === 'close'

  return (
    <ConfirmDialog
      title={close ? `Close ${s.label}?` : `Disconnect ${s.label}?`}
      confirmLabel={close ? 'Close tab' : 'Disconnect'}
      danger
      focusCancel
      onClose={() => {
        setDontAsk(false)
        answer(false)
      }}
      onConfirm={() => {
        answer(true, dontAsk)
        setDontAsk(false)
      }}
      message={
        <>
          <p>
            This ends the connection to <b>{s.subtitle}</b>. Anything still running in its terminal stops.
            {also.length > 0 && ` Also, ${also.join(' and ')}.`}
          </p>
          <label className="check">
            <input type="checkbox" checked={dontAsk} onChange={(e) => setDontAsk(e.target.checked)} />
            Don&apos;t ask again
          </label>
        </>
      }
    />
  )
}
