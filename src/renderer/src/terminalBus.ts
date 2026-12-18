// Terminal output bypasses React state: chunks go straight to the xterm instance,
// buffered until the terminal for a session has mounted.

type Sink = (data: Uint8Array) => void

const sinks = new Map<string, Sink>()
const pending = new Map<string, Uint8Array[]>()
const disposed = new Set<string>()
const MAX_PENDING_CHUNKS = 512

export function pushTerminalData(sessionId: string, data: Uint8Array): void {
  if (disposed.has(sessionId)) return
  const sink = sinks.get(sessionId)
  if (sink) return sink(data)
  const buf = pending.get(sessionId) ?? []
  if (buf.length < MAX_PENDING_CHUNKS) buf.push(data)
  pending.set(sessionId, buf)
}

export function attachTerminal(sessionId: string, sink: Sink): () => void {
  disposed.delete(sessionId)
  sinks.set(sessionId, sink)
  for (const chunk of pending.get(sessionId) ?? []) sink(chunk)
  pending.delete(sessionId)
  return () => {
    if (sinks.get(sessionId) === sink) sinks.delete(sessionId)
  }
}

export function disposeTerminal(sessionId: string): void {
  disposed.add(sessionId)
  if (disposed.size > 500) {
    const first = disposed.values().next().value
    if (first !== undefined) disposed.delete(first)
  }
  sinks.delete(sessionId)
  pending.delete(sessionId)
}

/** Controls of a mounted terminal, used by the snippet palette and keyboard shortcuts. */
export interface TerminalControls {
  paste(text: string): void
  write(data: string): void
  focus(): void
  /** current size in character cells (sent when reconnecting, as the terminal doesn't resize then) */
  size(): { cols: number; rows: number }
}

const controls = new Map<string, TerminalControls>()

export function registerTerminalControls(sessionId: string, c: TerminalControls): () => void {
  controls.set(sessionId, c)
  return () => {
    if (controls.get(sessionId) === c) controls.delete(sessionId)
  }
}

export function terminalControls(sessionId: string): TerminalControls | undefined {
  return controls.get(sessionId)
}
