import { describe, expect, it } from 'vitest'
import { CTRL_COMBOS, applyModifiers } from '../src/renderer/src/termKeys'

const ctrl = { ctrl: true, alt: false }
const alt = { ctrl: false, alt: true }
const both = { ctrl: true, alt: true }

describe('sticky Ctrl / Alt of the Android key row', () => {
  it('turns letters into control characters, whatever their case', () => {
    expect(applyModifiers('x', ctrl)).toBe('\x18') // nano: Exit
    expect(applyModifiers('X', ctrl)).toBe('\x18') // keyboard capitalised the first letter
    expect(applyModifiers('o', ctrl)).toBe('\x0f') // nano: Write Out
    expect(applyModifiers('c', ctrl)).toBe('\x03')
    expect(applyModifiers('\\', ctrl)).toBe('\x1c')
    expect(applyModifiers('_', ctrl)).toBe('\x1f')
    expect(applyModifiers(' ', ctrl)).toBe('\x00')
  })

  it('offers only combos that make a control character', () => {
    for (const c of CTRL_COMBOS) {
      const out = applyModifiers(c.key.toLowerCase(), ctrl)
      expect(out).toHaveLength(1)
      expect(out!.charCodeAt(0)).toBeLessThan(0x20)
    }
  })

  it('prefixes ESC for Alt', () => {
    expect(applyModifiers('b', alt)).toBe('\x1bb')
    expect(applyModifiers('x', both)).toBe('\x1b\x18')
  })

  it('gives cursor keys the xterm modifier parameter', () => {
    expect(applyModifiers('\x1b[D', ctrl)).toBe('\x1b[1;5D')
    expect(applyModifiers('\x1b[A', alt)).toBe('\x1b[1;3A')
    expect(applyModifiers('\x1b[H', both)).toBe('\x1b[1;7H')
    expect(applyModifiers('\x1b[5~', ctrl)).toBe('\x1b[5;5~')
  })

  it('keeps Ctrl for the next key when it means nothing to this one', () => {
    expect(applyModifiers('\x7f', ctrl)).toBeNull() // the keyboard revising a word
    expect(applyModifiers('\r', ctrl)).toBeNull()
    expect(applyModifiers('hello', ctrl)).toBeNull() // a whole suggested word
    expect(applyModifiers('x', { ctrl: false, alt: false })).toBeNull()
  })
})
