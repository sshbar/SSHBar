import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { DirListing } from '../../../shared/types'
import { downloadName, transferConflicts, type TransferOptions } from '../../../shared/transferNames'
import { api } from '../api'
import { useStore } from '../store'
import { errorText } from '../format'
import { FilePane, type FileSource } from './FilePane'
import { TransfersList } from './TransfersList'
import { Modal } from './Modal'

const posixJoin = (dir: string, name: string): string => (dir.endsWith('/') ? dir + name : `${dir}/${name}`)

export function FileManager({ sessionId, connected }: { sessionId: string; connected: boolean }) {
  const toast = useStore((s) => s.toast)
  const transfers = useStore((s) => s.transfers)
  const [localKey, setLocalKey] = useState(0)
  const [remoteKey, setRemoteKey] = useState(0)
  const local = useRef<DirListing | null>(null)
  const remote = useRef<DirListing | null>(null)
  const [confirm, setConfirm] = useState<null | {
    names: string[]
    example: string
    keepBoth: () => void
    replace?: () => void
    skip?: () => void
  }>(null)

  const onError = useCallback((msg: string) => toast('error', msg), [toast])

  const startTransfer = useCallback(
    (direction: 'upload' | 'download', paths: string[]) => {
      const target = direction === 'upload' ? remote.current : local.current
      if (!target) return
      const download = direction === 'download'
      const names = paths.map((path) => {
        const separators = !download && api.platform === 'win32' ? /[\\/]/ : /\//
        const name = path.split(separators).filter(Boolean).pop() ?? path
        return download ? downloadName(name, api.platform) : name
      })
      const plan = transferConflicts(names, target.entries.map((e) => e.name), download ? api.platform : 'posix')
      const clashes = names.filter((_, i) => plan.conflicts[i])
      const run = (sources: string[], options?: TransferOptions): void => {
        setConfirm(null)
        const p =
          direction === 'upload'
            ? api.sftp.upload(sessionId, sources, target.path, options)
            : api.sftp.download(sessionId, sources, target.path, options)
        p.catch((e) => toast('error', errorText(e)))
      }
      if (!clashes.length) return run(paths)
      const remaining = paths.filter((_, i) => !plan.conflicts[i])
      setConfirm({
        names: clashes,
        example: plan.saveAs.find((name, i) => name !== names[i])!,
        keepBoth: () => run(paths, { saveAs: plan.saveAs }),
        replace: plan.canReplace ? () => run(paths, { replaceNames: clashes }) : undefined,
        skip: remaining.length ? () => run(remaining) : undefined
      })
    },
    [sessionId, toast]
  )

  const localSource = useMemo<FileSource>(
    () => ({
      kind: 'local',
      title: 'This computer',
      home: async () => (await api.local.roots()).home,
      list: (p) => api.local.list(p),
      mkdir: (p) => api.local.mkdir(p),
      rename: (a, b) => api.local.rename(a, b),
      remove: (paths) => api.local.trash(paths),
      join: (d, n) => api.local.join(d, n),
      open: (e) => void api.local.open(e.path).catch((err) => toast('error', errorText(err)))
    }),
    [toast]
  )

  const remoteSource = useMemo<FileSource>(
    () => ({
      kind: 'remote',
      title: 'Remote',
      home: () => api.sftp.home(sessionId),
      list: (p) => api.sftp.list(sessionId, p),
      mkdir: (p) => api.sftp.mkdir(sessionId, p),
      rename: (a, b) => api.sftp.rename(sessionId, a, b),
      remove: (paths) => api.sftp.remove(sessionId, paths),
      join: posixJoin,
      open: (e) => startTransfer('download', [e.path]),
      edit: (e) => void api.sftp.edit(sessionId, e.path).catch((err) => toast('error', errorText(err)))
    }),
    [sessionId, startTransfer, toast]
  )

  // Refresh the destination pane when a transfer into it finishes.
  const seen = useRef(new Set<string>())
  useEffect(() => {
    for (const t of Object.values(transfers)) {
      if (t.sessionId !== sessionId || seen.current.has(t.id)) continue
      if (t.state === 'done' || t.state === 'error' || t.state === 'cancelled') {
        seen.current.add(t.id)
        if (t.state === 'error') toast('error', `${t.name}: ${t.error}`)
        if (t.direction === 'download' && local.current?.path === t.destination) setLocalKey((k) => k + 1)
        if (t.direction === 'upload' && remote.current?.path === t.destination) setRemoteKey((k) => k + 1)
      }
    }
  }, [transfers, sessionId, toast])

  const onLocalListing = useCallback((l: DirListing) => {
    local.current = l
  }, [])
  const onRemoteListing = useCallback((l: DirListing) => {
    remote.current = l
  }, [])

  return (
    <div className="file-manager">
      <div className="fm-panes">
        <FilePane
          source={localSource}
          refreshKey={localKey}
          onListing={onLocalListing}
          onTransfer={(paths) => startTransfer('upload', paths)}
          onDropFromPane={(paths) => startTransfer('download', paths)}
          transferLabel="Upload"
          onError={onError}
        />
        <FilePane
          source={remoteSource}
          refreshKey={remoteKey}
          disabled={!connected}
          onListing={onRemoteListing}
          onTransfer={(paths) => startTransfer('download', paths)}
          onDropFromPane={(paths) => startTransfer('upload', paths)}
          onDropFromOs={(paths) => startTransfer('upload', paths)}
          transferLabel="Download"
          onError={onError}
        />
      </div>
      <TransfersList sessionId={sessionId} />
      {confirm && (
        <Modal
          title="File name conflict"
          onClose={() => setConfirm(null)}
          footer={
            <>
              <button className="btn" onClick={() => setConfirm(null)}>Cancel</button>
              {confirm.skip && <button className="btn" onClick={confirm.skip}>Skip conflicts</button>}
              <button className="btn primary" onClick={confirm.keepBoth} autoFocus>Keep both</button>
              {confirm.replace && <button className="btn danger" onClick={confirm.replace}>Replace</button>}
            </>
          }
        >
          <div className="confirm-msg">
            {confirm.replace ? (
              <>
                {confirm.names.length === 1 ? <><b>{confirm.names[0]}</b> already exists</> : <>{confirm.names.length} items already exist</>} in the destination.
                Replacing merges folders and overwrites files with matching names.
              </>
            ) : (
              <>Multiple selected items would use the same name in the destination.</>
            )}{' '}
            Choose <b>Keep both</b> to number incoming copies, for example <b>{confirm.example}</b>.
          </div>
        </Modal>
      )}
    </div>
  )
}
