/**
 * Renderer store regression tests. React StrictMode (dev) runs effects twice, so init()
 * must be idempotent — otherwise every terminal chunk and every prompt arrives twice.
 */
import { describe, expect, it, vi } from 'vitest'
import type { PromptRequest, SessionEvent } from '../src/shared/types'

type Listener<T> = (v: T) => void
const listeners = { ssh: [] as Listener<SessionEvent>[], prompt: [] as Listener<PromptRequest>[] }
const noop = () => () => undefined
const sshOpen = vi.fn(async (_hostId: string, _cols: number, _rows: number, reuse?: string) => reuse ?? 'new-id')
const sshClose = vi.fn(async (_id: string) => undefined)
const settingsUpdate = vi.fn(async (patch: object) => ({ autoReconnect: true, confirmClose: true, ...patch }))
const progress = { cb: null as null | ((p: { received: number; total: number }) => void) }
const updatesInstall = vi.fn(async (_version: string) => undefined)

;(globalThis as unknown as { window: unknown }).window = {
  sshbar: {
    platform: 'linux',
    hosts: { list: async () => [], onChanged: noop },
    settings: { get: async () => ({}), update: settingsUpdate, onChanged: noop },
    ssh: {
      open: sshOpen,
      close: sshClose,
      onEvent: (cb: Listener<SessionEvent>) => {
        listeners.ssh.push(cb)
        return () => undefined
      }
    },
    prompts: {
      onRequest: (cb: Listener<PromptRequest>) => {
        listeners.prompt.push(cb)
        return () => undefined
      },
      onCancel: noop
    },
    sftp: { onTransfer: noop, onEdit: noop, clearTransfers: async () => undefined },
    fileSync: { status: async () => null, onStatus: noop },
    snippets: { list: async () => [], onChanged: noop },
    updates: {
      canInstall: async () => true,
      install: updatesInstall,
      onProgress: (cb: (p: { received: number; total: number }) => void) => {
        progress.cb = cb
        return () => {
          progress.cb = null
        }
      }
    }
  }
}

describe('renderer store', () => {
  it('subscribes to main-process events only once even if init() runs twice', async () => {
    const { useStore } = await import('../src/renderer/src/store')
    const { attachTerminal } = await import('../src/renderer/src/terminalBus')
    await Promise.all([useStore.getState().init(), useStore.getState().init()])
    await useStore.getState().init()

    expect(listeners.ssh).toHaveLength(1)
    expect(listeners.prompt).toHaveLength(1)

    const sink = vi.fn()
    attachTerminal('s1', sink)
    for (const l of listeners.ssh) l({ type: 'data', sessionId: 's1', data: new Uint8Array([104, 105]) })
    expect(sink).toHaveBeenCalledTimes(1)
  })

  it('ignores a prompt it is already showing', async () => {
    const { useStore } = await import('../src/renderer/src/store')
    const req: PromptRequest = { id: 'p1', kind: 'credentials', title: 't', message: '', fields: [], allowRemember: false }
    for (const l of listeners.prompt) l(req)
    for (const l of listeners.prompt) l(req)
    expect(useStore.getState().prompts.map((p) => p.id)).toEqual(['p1'])
  })

  describe('automatic reconnection', () => {
    const host = { id: 'h1', label: 'web', hostname: 'web.example', username: 'deploy' }
    const emit = (ev: SessionEvent): void => {
      for (const l of listeners.ssh) l(ev)
    }
    const setup = async (autoReconnect = true) => {
      const { useStore } = await import('../src/renderer/src/store')
      await useStore.getState().init()
      sshOpen.mockClear()
      useStore.setState({
        settings: { autoReconnect } as never,
        hosts: [host] as never,
        sessions: {
          s9: { id: 's9', hostId: 'h1', label: 'web', subtitle: '', status: 'connected', cpuHistory: [], netHistory: [], view: 'terminal', filesOpened: false, desktopOpened: false, forwards: [] }
        },
        tabs: ['s9']
      })
      return useStore
    }

    it('reconnects a dropped connection in the same tab, then stops counting once connected', async () => {
      vi.useFakeTimers()
      try {
        const useStore = await setup()
        emit({ type: 'status', sessionId: 's9', status: 'closed', message: 'Connection lost' })
        emit({ type: 'closed', sessionId: 's9', reason: 'Connection lost', lost: true })
        expect(useStore.getState().sessions.s9.retry?.attempt).toBe(1)
        expect(sshOpen).not.toHaveBeenCalled()

        await vi.advanceTimersByTimeAsync(1000)
        expect(sshOpen).toHaveBeenCalledWith('h1', 120, 32, 's9')
        expect(useStore.getState().tabs).toEqual(['s9'])

        // the server is still down: the next try waits longer
        emit({ type: 'status', sessionId: 's9', status: 'error', message: 'Connection refused' })
        emit({ type: 'closed', sessionId: 's9', reason: 'Connection refused (web.example:22)' })
        expect(useStore.getState().sessions.s9.retry?.attempt).toBe(2)
        await vi.advanceTimersByTimeAsync(1999)
        expect(sshOpen).toHaveBeenCalledTimes(1)
        await vi.advanceTimersByTimeAsync(1)
        expect(sshOpen).toHaveBeenCalledTimes(2)

        emit({ type: 'status', sessionId: 's9', status: 'connected' })
        expect(useStore.getState().sessions.s9.retry).toBeUndefined()
      } finally {
        vi.useRealTimers()
      }
    })

    it('stops when the retry needs the user (login refused or cancelled)', async () => {
      vi.useFakeTimers()
      try {
        const useStore = await setup()
        emit({ type: 'closed', sessionId: 's9', reason: 'Connection lost', lost: true })
        await vi.advanceTimersByTimeAsync(1000)
        emit({ type: 'closed', sessionId: 's9', reason: 'Authentication failed: wrong username or password' })
        expect(useStore.getState().sessions.s9.retry).toBeUndefined()
        await vi.advanceTimersByTimeAsync(60_000)
        expect(sshOpen).toHaveBeenCalledTimes(1)
      } finally {
        vi.useRealTimers()
      }
    })

    it("doesn't reconnect after exit, a deliberate disconnect, or when turned off", async () => {
      vi.useFakeTimers()
      try {
        let useStore = await setup()
        emit({ type: 'closed', sessionId: 's9', reason: 'Shell exited' })
        expect(useStore.getState().sessions.s9.retry).toBeUndefined()

        useStore = await setup()
        emit({ type: 'closed', sessionId: 's9', reason: 'Connection lost', lost: true })
        useStore.getState().stopRetry('s9')
        await vi.advanceTimersByTimeAsync(60_000)
        expect(sshOpen).not.toHaveBeenCalled()

        useStore = await setup(false)
        emit({ type: 'closed', sessionId: 's9', reason: 'Connection lost', lost: true })
        expect(useStore.getState().sessions.s9.retry).toBeUndefined()
        await vi.advanceTimersByTimeAsync(60_000)
        expect(sshOpen).not.toHaveBeenCalled()
      } finally {
        vi.useRealTimers()
      }
    })
  })

  describe('closing a tab', () => {
    const setup = async (status: 'connected' | 'closed', confirmClose = true) => {
      const { useStore } = await import('../src/renderer/src/store')
      await useStore.getState().init()
      sshClose.mockClear()
      settingsUpdate.mockClear()
      useStore.setState({
        settings: { confirmClose } as never,
        sessions: {
          s1: { id: 's1', hostId: 'h1', label: 'web', subtitle: '', status, cpuHistory: [], netHistory: [], view: 'terminal', filesOpened: false, desktopOpened: false, forwards: [] }
        },
        tabs: ['s1'],
        active: 's1',
        closing: null
      })
      return useStore
    }

    it('asks before closing a connected tab, and keeps it on Cancel', async () => {
      const useStore = await setup('connected')
      useStore.getState().requestClose('s1', 'close')
      expect(useStore.getState().closing).toEqual({ sessionId: 's1', action: 'close' })
      expect(useStore.getState().tabs).toEqual(['s1'])
      useStore.getState().answerClose(false)
      expect(useStore.getState().closing).toBeNull()
      expect(useStore.getState().tabs).toEqual(['s1'])
      expect(sshClose).not.toHaveBeenCalled()

      useStore.getState().requestClose('s1', 'close')
      useStore.getState().answerClose(true)
      expect(useStore.getState().tabs).toEqual([])
      expect(sshClose).toHaveBeenCalledWith('s1')
    })

    it("disconnect keeps the tab; don't ask again turns the question off", async () => {
      const useStore = await setup('connected')
      useStore.getState().requestClose('s1', 'disconnect')
      useStore.getState().answerClose(true, true)
      expect(sshClose).toHaveBeenCalledWith('s1')
      expect(useStore.getState().tabs).toEqual(['s1'])
      expect(settingsUpdate).toHaveBeenCalledWith({ confirmClose: false })
    })

    it("doesn't ask when nothing would be lost, or when turned off", async () => {
      let useStore = await setup('closed')
      useStore.getState().requestClose('s1', 'close')
      expect(useStore.getState().closing).toBeNull()
      expect(useStore.getState().tabs).toEqual([])

      useStore = await setup('connected', false)
      useStore.getState().requestClose('s1', 'close')
      expect(useStore.getState().closing).toBeNull()
      expect(useStore.getState().tabs).toEqual([])
    })
  })

  describe('updating the AppImage', () => {
    const info = { current: '1.0.1', latest: '1.1.0', url: 'https://github.com/sshbar/SSHBar/releases/tag/v1.1.0', available: true, dev: false }

    it('shows progress, then offers a restart; a second click does nothing', async () => {
      const { useStore } = await import('../src/renderer/src/store')
      let finish = (): void => undefined
      updatesInstall.mockImplementationOnce(() => new Promise<undefined>((r) => (finish = () => r(undefined))))
      await useStore.getState().offerUpdate(info)
      expect(useStore.getState().canInstallUpdate).toBe(true)

      const done = useStore.getState().installUpdate()
      expect(useStore.getState().updateInstall).toEqual({ version: '1.1.0', phase: 'downloading', percent: null })
      progress.cb?.({ received: 50, total: 200 })
      expect(useStore.getState().updateInstall).toEqual({ version: '1.1.0', phase: 'downloading', percent: 25 })
      void useStore.getState().installUpdate()
      expect(updatesInstall).toHaveBeenCalledTimes(1)

      finish()
      await done
      expect(updatesInstall).toHaveBeenCalledWith('1.1.0')
      expect(useStore.getState().updateInstall).toEqual({ version: '1.1.0', phase: 'ready' })
      expect(progress.cb).toBeNull()

      // checking again from Settings keeps "Restart now" instead of downloading again
      useStore.getState().dismissUpdate(false)
      await useStore.getState().offerUpdate(info)
      expect(useStore.getState().updateInstall?.phase).toBe('ready')
    })

    it('says why it failed, and lets you try again', async () => {
      const { useStore } = await import('../src/renderer/src/store')
      useStore.setState({ updateInstall: null })
      updatesInstall.mockClear()
      updatesInstall.mockRejectedValueOnce(new Error("Error invoking remote method 'updates:install': Error: Can't write to /opt"))
      await useStore.getState().offerUpdate(info)
      await useStore.getState().installUpdate()
      expect(useStore.getState().updateInstall).toEqual({ version: '1.1.0', phase: 'failed', message: "Can't write to /opt" })
      await useStore.getState().installUpdate()
      expect(updatesInstall).toHaveBeenCalledTimes(2)
      expect(useStore.getState().updateInstall?.phase).toBe('ready')
    })
  })
})
