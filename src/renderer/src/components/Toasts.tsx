import { CircleCheck, Download, Info, RotateCw, TriangleExclamationPoint, X } from 'lucide-react'
import { api } from '../api'
import { useStore } from '../store'

export function Toasts() {
  const toasts = useStore((s) => s.toasts)
  const dismiss = useStore((s) => s.dismissToast)
  return (
    <div className="toasts">
      <UpdateNotice />
      {toasts.map((t) => (
        <div key={t.id} className={`toast toast-${t.kind}`}>
          {t.kind === 'error' ? <TriangleExclamationPoint size={16} /> : t.kind === 'success' ? <CircleCheck size={16} /> : <Info size={16} />}
          <span>{t.text}</span>
          <button className="icon-btn" onClick={() => dismiss(t.id)}>
            <X size={14} />
          </button>
        </div>
      ))}
    </div>
  )
}

/** Stays until dismissed (unlike toasts): found by the startup check, see store.init. */
function UpdateNotice() {
  const notice = useStore((s) => s.updateNotice)
  const canInstall = useStore((s) => s.canInstallUpdate)
  const install = useStore((s) => s.updateInstall)
  const dismissUpdate = useStore((s) => s.dismissUpdate)
  if (!notice) return null
  const state = install?.version === notice.latest ? install : null
  const download = (
    <button
      className={`btn sm${canInstall && state?.phase !== 'failed' ? '' : ' primary'}`}
      onClick={() => {
        void api.openExternal(notice.url)
        dismissUpdate(false)
      }}
    >
      <Download size={13} /> Download
    </button>
  )

  let body: React.ReactNode
  if (state?.phase === 'downloading')
    body = (
      <>
        <div>
          Downloading SSHbar {notice.latest}
          {state.percent !== null ? `: ${state.percent}%` : '…'}
        </div>
        <div className="update-progress" role="progressbar" aria-valuenow={state.percent ?? undefined} aria-valuemin={0} aria-valuemax={100}>
          <span style={{ width: `${state.percent ?? 0}%` }} />
        </div>
      </>
    )
  else if (state?.phase === 'ready')
    body = (
      <>
        <div>
          <b>SSHbar {notice.latest}</b> is installed. Restart to start using it, or it opens next time.
        </div>
        <div className="row gap">
          <button className="btn primary sm" onClick={() => void api.updates.restart()}>
            <RotateCw size={13} /> Restart now
          </button>
          <button className="btn sm" onClick={() => dismissUpdate(false)}>
            Later
          </button>
        </div>
      </>
    )
  else
    body = (
      <>
        {state?.phase === 'failed' ? (
          <div>
            Couldn’t update to {notice.latest}: {state.message}
          </div>
        ) : (
          <div>
            <b>SSHbar {notice.latest}</b> is available. You have {notice.current}.
          </div>
        )}
        <div className="row gap">
          {canInstall && (
            <button
              className={`btn sm${state?.phase === 'failed' ? '' : ' primary'}`}
              onClick={() => void useStore.getState().installUpdate()}
              title="Download the new version and put it in place of this AppImage"
            >
              {state?.phase === 'failed' ? <RotateCw size={13} /> : <Download size={13} />} {state?.phase === 'failed' ? 'Try again' : 'Update now'}
            </button>
          )}
          {(!canInstall || state?.phase === 'failed') && download}
          <button className="btn sm" onClick={() => dismissUpdate(true)} title="Don't remind me about this version">
            Skip this version
          </button>
        </div>
      </>
    )

  return (
    <div className="toast toast-update" role="status">
      <Download size={16} />
      <div className="update-body">{body}</div>
      {state?.phase !== 'downloading' && (
        <button className="icon-btn" onClick={() => dismissUpdate(false)} title="Remind me next time">
          <X size={14} />
        </button>
      )}
    </div>
  )
}
