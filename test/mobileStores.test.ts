import { expect, it, vi } from 'vitest'
import { emptyHost } from '../src/shared/defaults'
import { snapshot } from '../src/shared/syncStore'
import { MobileHosts } from '../src/mobile/stores'
import { Native } from '../src/mobile/native'

vi.mock('../src/mobile/native', () => ({ Native: { writeText: vi.fn(async () => undefined) } }))

it('serializes Android file writes and distinguishes local changes from sync', async () => {
  const hosts = new MobileHosts()
  const events: boolean[] = []
  hosts.changed.on((_, fromSync) => events.push(fromSync))
  const write = vi.mocked(Native.writeText)
  let finish!: () => void
  write.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve }))

  const a = hosts.save({ ...emptyHost(), hostname: 'a.example' })
  const b = hosts.save({ ...emptyHost(), hostname: 'b.example' })
  await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(1))
  finish()
  await Promise.all([a, b])
  expect(JSON.parse(write.mock.calls[0][0].data).hosts).toHaveLength(1)
  expect(JSON.parse(write.mock.calls[1][0].data).hosts).toHaveLength(2)

  const pending = snapshot(hosts)
  await hosts.remove((await a).id)
  await expect(hosts.replaceAll([], {}, pending.check)).rejects.toThrow(/changed during sync/)
  expect(hosts.list()).toEqual([await b])
  await hosts.replaceAll([], {}, snapshot(hosts).check)
  expect(events).toEqual([false, false, false, true])
})
