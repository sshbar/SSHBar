import type { SyncResult, SyncSettings } from '../shared/types'

/** Debounce automatic Proton Pass writes. Manual sync is available even when automatic sync is off. */
export class SyncScheduler {
  private timer?: NodeJS.Timeout
  private running = false
  private pendingVault?: string

  constructor(
    private settings: () => SyncSettings,
    private sync: () => Promise<SyncResult>
  ) {}

  cancel(): void {
    clearTimeout(this.timer)
    this.timer = undefined
    this.pendingVault = undefined
  }

  schedule(delayMs = 3000): void {
    this.cancel()
    const { enabled, shareId } = this.settings()
    if (!enabled || !shareId) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      const current = this.settings()
      if (!current.enabled || current.shareId !== shareId) return
      if (this.running) this.pendingVault = shareId
      else void this.run()
    }, delayMs)
  }

  async run(): Promise<SyncResult> {
    const failed = (message: string): SyncResult => ({ ok: false, message, pulled: 0, pushed: 0, at: Date.now() })
    if (this.running) return failed('Sync already in progress')
    this.cancel()
    this.running = true
    try {
      return await this.sync()
    } catch (e) {
      return failed((e as Error).message)
    } finally {
      this.running = false
      // The debounce may have expired during a slow CLI call. Coalesce those edits into one more run.
      if (this.pendingVault && this.pendingVault === this.settings().shareId) this.schedule(0)
      this.pendingVault = undefined
    }
  }
}
