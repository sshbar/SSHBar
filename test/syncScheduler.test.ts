import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SyncScheduler } from '../src/main/syncScheduler'
import { DEFAULT_SETTINGS } from '../src/shared/defaults'

describe('automatic Proton Pass sync', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  function setup() {
    const settings = { ...DEFAULT_SETTINGS.sync, enabled: true, shareId: 'first' }
    const result = { ok: true, message: 'done', pulled: 0, pushed: 0, at: 1 }
    const sync = vi.fn(async () => result)
    const scheduler = new SyncScheduler(() => settings, sync)
    return { settings, sync, scheduler, result }
  }

  it('checks the destination and enabled flag again before a delayed run', async () => {
    const { settings, sync, scheduler } = setup()
    scheduler.schedule(1500)
    settings.shareId = 'second'
    await vi.runAllTimersAsync()
    scheduler.schedule()
    settings.enabled = false
    await vi.runAllTimersAsync()
    expect(sync).not.toHaveBeenCalled()
    await scheduler.run()
    expect(sync).toHaveBeenCalledOnce() // manual sync still works
  })

  it('coalesces changes during a slow sync and runs again after it finishes', async () => {
    const { result, sync, scheduler } = setup()
    let finish!: () => void
    sync.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve(result) }))
    const running = scheduler.run()
    scheduler.schedule()
    scheduler.schedule()
    await vi.runAllTimersAsync()
    expect(sync).toHaveBeenCalledOnce()
    finish()
    await running
    await vi.runAllTimersAsync()
    expect(sync).toHaveBeenCalledTimes(2)
  })

  it('does not replay queued changes after automatic sync is turned off', async () => {
    const { settings, result, sync, scheduler } = setup()
    let finish!: () => void
    sync.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve(result) }))
    const running = scheduler.run()
    scheduler.schedule()
    await vi.runAllTimersAsync()
    settings.enabled = false
    finish()
    await running
    await vi.runAllTimersAsync()
    expect(sync).toHaveBeenCalledOnce()
  })
})
