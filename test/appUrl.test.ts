import { describe, expect, it } from 'vitest'
import { isOwnPage } from '../src/main/appUrl'

describe("which pages may use the app's API", () => {
  const file = 'file:///opt/SSHbar/resources/app.asar/out/renderer/index.html'

  it('the packaged app: only its own index.html', () => {
    expect(isOwnPage(file, undefined, file)).toBe(true)
    expect(isOwnPage(`${file}#/settings`, undefined, file)).toBe(true)
    expect(isOwnPage('file:///home/u/Downloads/evil.html', undefined, file)).toBe(false)
    expect(isOwnPage('file:///opt/SSHbar/resources/app.asar/out/renderer/index.html.evil', undefined, file)).toBe(false)
    expect(isOwnPage('https://example.com/', undefined, file)).toBe(false)
    expect(isOwnPage('', undefined, file)).toBe(false)
  })

  it('development: the dev server origin exactly', () => {
    const dev = 'http://localhost:5173'
    expect(isOwnPage('http://localhost:5173/', dev, file)).toBe(true)
    expect(isOwnPage('http://localhost:5173/src/main.tsx?t=1', dev, file)).toBe(true)
    expect(isOwnPage('http://localhost:5173.evil.com/', dev, file)).toBe(false)
    expect(isOwnPage('http://localhost:51730/', dev, file)).toBe(false)
    expect(isOwnPage(file, dev, file)).toBe(false)
  })
})
