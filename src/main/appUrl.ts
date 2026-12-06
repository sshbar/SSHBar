/**
 * Whether `url` is the app's own page: the bundled index.html (`file`), or in development the dev
 * server's exact origin. Origins are compared whole: a prefix test would also accept
 * http://localhost:5173.example.com for http://localhost:5173.
 */
export function isOwnPage(url: string, dev: string | undefined, file: string): boolean {
  try {
    const u = new URL(url)
    if (dev) return u.origin === new URL(dev).origin
    u.hash = ''
    u.search = ''
    return u.href === new URL(file).href
  } catch {
    return false
  }
}
