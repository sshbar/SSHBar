// The sticky Ctrl / Alt keys of the Android key row: what a key typed after them sends to the server.

export interface Modifiers {
  ctrl: boolean
  alt: boolean
}

/** Ctrl shortcuts offered as buttons while Ctrl is on, with what they do in nano (and the shell). */
export const CTRL_COMBOS: { key: string; hint: string }[] = [
  { key: 'X', hint: 'Exit' },
  { key: 'O', hint: 'Save' },
  { key: 'S', hint: 'Save' },
  { key: 'C', hint: 'Cancel' },
  { key: 'W', hint: 'Find' },
  { key: 'K', hint: 'Cut' },
  { key: 'U', hint: 'Paste' },
  { key: 'Z', hint: 'Suspend' },
  { key: 'D', hint: 'EOF' },
  { key: 'R', hint: 'Search' },
  { key: 'L', hint: 'Clear' },
  { key: 'A', hint: 'Start' },
  { key: 'E', hint: 'End' },
  { key: 'G', hint: 'Help' },
  { key: '\\', hint: 'Replace' },
  { key: '_', hint: 'Go to' }
]

// Cursor keys and friends: xterm's modifier parameter (CSI 1;<m>X), m = 1 + Alt(2) + Ctrl(4)
const CSI_LETTER = /^\x1b\[([A-DHF])$/
const CSI_TILDE = /^\x1b\[(\d+)~$/

/**
 * What `d` becomes with the modifiers held, or null when they don't apply to it (they then stay on
 * for the next key). Letters become control characters (Ctrl+X = 0x18), Alt prefixes ESC, and
 * cursor keys get xterm's modifier parameter.
 */
export function applyModifiers(d: string, m: Modifiers): string | null {
  if (!m.ctrl && !m.alt) return null
  const csi = CSI_LETTER.exec(d) ?? CSI_TILDE.exec(d)
  if (csi) {
    const code = 1 + (m.alt ? 2 : 0) + (m.ctrl ? 4 : 0)
    return /\d/.test(csi[1]) ? `\x1b[${csi[1]};${code}~` : `\x1b[1;${code}${csi[1]}`
  }
  // one character typed (a letter from the soft keyboard, or Esc / Tab / Enter from the key row)
  if ([...d].length !== 1) return null
  let out = d
  if (m.ctrl) {
    const c = d.toUpperCase().charCodeAt(0)
    if (c >= 64 && c <= 95) out = String.fromCharCode(c - 64) // Ctrl+@, A..Z, [ \ ] ^ _
    else if (d === ' ' || d === '2') out = '\x00'
    else if (d === '/') out = '\x1f'
    else if (d === '?') out = '\x7f'
    else if (d >= '3' && d <= '7') out = String.fromCharCode(d.charCodeAt(0) - 51 + 0x1b) // Ctrl+3..7 like xterm
    else if (d === '8') out = '\x7f'
    // Ctrl does nothing to Backspace, Enter, Tab… (or a keyboard's own correction): keep it for the next key
    else if (!m.alt) return null
  }
  if (m.alt) out = '\x1b' + out
  return out
}
