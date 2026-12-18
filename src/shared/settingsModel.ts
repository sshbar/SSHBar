import type { Settings } from './types'
import { DEFAULT_SETTINGS } from './defaults'

function clampInt(v: unknown, min: number, max: number, fallback: number): number {
  const n = Math.round(Number(v))
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback
}

export function sanitizeSettings(raw: Partial<Settings> | null | undefined): Settings {
  const d = DEFAULT_SETTINGS
  const r = raw && typeof raw === 'object' ? raw : {}
  const sync = { ...d.sync, ...(r.sync && typeof r.sync === 'object' ? r.sync : {}) }
  const fs = { ...d.fileSync, ...(r.fileSync && typeof r.fileSync === 'object' ? r.fileSync : {}) }
  return {
    protonPassCli: typeof r.protonPassCli === 'string' && r.protonPassCli.trim() ? r.protonPassCli.trim() : d.protonPassCli,
    protonPassAgentSocket: typeof r.protonPassAgentSocket === 'string' ? r.protonPassAgentSocket.trim() : d.protonPassAgentSocket,
    terminalFontSize: clampInt(r.terminalFontSize, 8, 32, d.terminalFontSize),
    terminalFontFamily:
      typeof r.terminalFontFamily === 'string' && r.terminalFontFamily.trim() ? r.terminalFontFamily : d.terminalFontFamily,
    terminalScrollback: clampInt(r.terminalScrollback, 500, 200_000, d.terminalScrollback),
    terminalCursorStyle: ['block', 'bar', 'underline'].includes(r.terminalCursorStyle as string)
      ? (r.terminalCursorStyle as Settings['terminalCursorStyle'])
      : d.terminalCursorStyle,
    terminalRightClick: r.terminalRightClick === 'copyPaste' ? 'copyPaste' : 'menu',
    statsIntervalSec: clampInt(r.statsIntervalSec, 1, 60, d.statsIntervalSec),
    snippetSuggestions: r.snippetSuggestions !== false,
    autoReconnect: r.autoReconnect !== false,
    confirmClose: r.confirmClose !== false,
    editorCommand: typeof r.editorCommand === 'string' ? r.editorCommand.trim().slice(0, 1000) : '',
    checkForUpdates: r.checkForUpdates !== false,
    skippedUpdate: typeof r.skippedUpdate === 'string' ? r.skippedUpdate.slice(0, 64) : '',
    sync: {
      enabled: Boolean(sync.enabled),
      shareId: String(sync.shareId ?? ''),
      vaultName: String(sync.vaultName ?? ''),
      itemId: String(sync.itemId ?? ''),
      lastSyncAt: Number(sync.lastSyncAt) || 0,
      lastError: String(sync.lastError ?? '')
    },
    fileSync: {
      enabled: Boolean(fs.enabled),
      path: typeof fs.path === 'string' ? fs.path : '',
      includeSecrets: fs.includeSecrets !== false,
      sharePassSecrets: fs.sharePassSecrets === true,
      pathLabel: typeof fs.pathLabel === 'string' ? fs.pathLabel.slice(0, 300) : '',
      rememberPassword: fs.rememberPassword !== false,
      lastSyncAt: Number(fs.lastSyncAt) || 0,
      lastError: String(fs.lastError ?? '')
    }
  }
}
