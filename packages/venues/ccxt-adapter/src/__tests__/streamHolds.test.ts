import { describe, it, expect } from 'vitest'
import { holdStream, streamReaders } from '../streamHolds.js'

/**
 * A stream nobody reads is unsubscribed.
 *
 * 2026-11-30: readers stopped, subscriptions did not. 185 Binance depth
 * streams were still being parsed on the gateway's main thread eight days
 * after their two-minute sessions ended, and orders left seconds late.
 */

function fakeExchange() {
  const ex = {
    id: 'binanceusdm',
    has: {} as Record<string, unknown>,
    unwatched: [] as string[],
    answer: undefined as undefined | (() => void),
    async unWatchOrderBook(symbol: string) {
      ex.unwatched.push(`book ${symbol}`)
      if (ex.slow) await new Promise<void>(resolve => { ex.answer = resolve })
    },
    async unWatchTrades(symbol: string) { ex.unwatched.push(`trades ${symbol}`) },
    slow: false,
  }
  return ex
}

/** A reader that runs until told to stop — a watch loop, minus the venue. */
function reader() {
  let stop!: () => void
  const done = new Promise<void>(resolve => { stop = resolve })
  return { read: () => done, stop }
}

const settle = () => new Promise(resolve => setTimeout(resolve, 0))

describe('the last reader out unsubscribes', () => {
  it('a single reader unsubscribes when it returns', async () => {
    const ex = fakeExchange()
    const a = reader()
    const running = holdStream(ex, 'orderBook', 'BTC/USDT:USDT', a.read)
    expect(streamReaders(ex, 'orderBook', 'BTC/USDT:USDT')).toBe(1)
    expect(ex.unwatched).toEqual([])
    a.stop()
    await running
    await settle()
    expect(ex.unwatched).toEqual(['book BTC/USDT:USDT'])
    expect(streamReaders(ex, 'orderBook', 'BTC/USDT:USDT')).toBe(0)
  })

  it('a reader that throws still unsubscribes', async () => {
    const ex = fakeExchange()
    await expect(holdStream(ex, 'trades', 'ETH/USDT:USDT', async () => { throw new Error('socket closed') })).rejects.toThrow('socket closed')
    await settle()
    expect(ex.unwatched).toEqual(['trades ETH/USDT:USDT'])
  })

  it('two readers of one stream share it — the first to finish does not cut the other off', async () => {
    const ex = fakeExchange()
    const a = reader(), b = reader()
    const ra = holdStream(ex, 'trades', 'BTC/USDT:USDT', a.read)
    const rb = holdStream(ex, 'trades', 'BTC/USDT:USDT', b.read)
    a.stop()
    await ra
    await settle()
    expect(ex.unwatched).toEqual([])
    b.stop()
    await rb
    await settle()
    expect(ex.unwatched).toEqual(['trades BTC/USDT:USDT'])
  })

  it('streams, symbols and exchanges are counted apart', async () => {
    const ex = fakeExchange(), other = fakeExchange()
    const a = reader(), b = reader(), c = reader()
    const ra = holdStream(ex, 'orderBook', 'BTC/USDT:USDT', a.read)
    const rb = holdStream(ex, 'trades', 'BTC/USDT:USDT', b.read)
    const rc = holdStream(other, 'orderBook', 'BTC/USDT:USDT', c.read)
    a.stop()
    await ra
    await settle()
    expect(ex.unwatched).toEqual(['book BTC/USDT:USDT'])
    expect(other.unwatched).toEqual([])
    b.stop(); c.stop()
    await Promise.all([rb, rc])
  })
})

describe('a new reader and an unsubscribe in flight', () => {
  it('the new reader waits for the unsubscribe to be answered before it subscribes', async () => {
    const ex = fakeExchange()
    ex.slow = true
    const a = reader()
    const ra = holdStream(ex, 'orderBook', 'SOL/USDT:USDT', a.read)
    a.stop()
    await ra
    await settle()
    expect(ex.unwatched).toEqual(['book SOL/USDT:USDT'])

    let started = false
    const b = reader()
    const rb = holdStream(ex, 'orderBook', 'SOL/USDT:USDT', () => { started = true; return b.read() })
    await settle()
    expect(started).toBe(false)

    ex.answer!()
    await settle()
    expect(started).toBe(true)
    expect(streamReaders(ex, 'orderBook', 'SOL/USDT:USDT')).toBe(1)
    ex.slow = false
    b.stop()
    await rb
    await settle()
    expect(ex.unwatched).toEqual(['book SOL/USDT:USDT', 'book SOL/USDT:USDT'])
  })
})

describe('venues that cannot unsubscribe', () => {
  it('a missing method is not called and nothing fails', async () => {
    const ex = { id: 'somevenue', has: {} }
    await expect(holdStream(ex, 'orderBook', 'X/USDT:USDT', async () => 7)).resolves.toBe(7)
  })

  it('`has` can veto a method the class inherited', async () => {
    const ex = fakeExchange()
    ex.has.unWatchTrades = false
    await holdStream(ex, 'trades', 'X/USDT:USDT', async () => undefined)
    await settle()
    expect(ex.unwatched).toEqual([])
  })

  it('a failing unsubscribe does not fail the reader', async () => {
    const ex = { id: 'somevenue', has: {}, async unWatchOrderBook() { throw new Error('NotSupported') } }
    await expect(holdStream(ex, 'orderBook', 'X/USDT:USDT', async () => 'done')).resolves.toBe('done')
    await settle()
  })
})
