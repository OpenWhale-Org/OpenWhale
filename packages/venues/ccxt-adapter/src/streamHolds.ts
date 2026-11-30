import { createLogger } from '@openwhaleorg/core'

/**
 * A public stream stays subscribed only while someone is reading it.
 *
 * ccxt's `watchX` subscribes on first call and keeps the subscription for the
 * life of the connection: a caller that stops calling it stops READING, while
 * the venue keeps sending and ccxt keeps parsing every frame on the main
 * thread. 2026-11-30: a monitor that opens one order book per settling
 * contract had left 185 Binance depth streams behind after eight days. Half
 * the gateway's CPU went to merging deltas nobody read, the event loop stalled
 * 3–10s at a time, and orders that used to leave in milliseconds left seconds
 * late.
 *
 * Readers are counted per (exchange, stream, symbol), because one ccxt
 * subscription serves all of them — a ticker built from the trade stream and a
 * trade recorder on the same contract share it, and the first to finish must
 * not cut the other off. The last one out unsubscribes.
 */

type StreamKind = 'orderBook' | 'trades'

const UNWATCH: Record<StreamKind, string> = { orderBook: 'unWatchOrderBook', trades: 'unWatchTrades' }

/** How long an unsubscribe may hold up the next subscriber before we stop waiting on the venue. */
const RELEASE_TIMEOUT_MS = 5_000

interface Hold { readers: number; releasing?: Promise<void> }

const holds = new WeakMap<object, Map<string, Hold>>()

interface WatchingExchange {
  id?: string
  has?: Record<string, unknown>
}

/**
 * Run `read` as one reader of `kind` for `symbol`; unsubscribe when the last
 * reader returns or throws.
 *
 * A reader that arrives while the previous unsubscribe is still in flight
 * waits for it: ccxt answers an unsubscribe by rejecting whatever is waiting
 * on that stream, and a fresh subscriber caught by it would die at birth.
 */
export async function holdStream<T>(exchange: WatchingExchange, kind: StreamKind, symbol: string, read: () => Promise<T>): Promise<T> {
  let perExchange = holds.get(exchange)
  if (!perExchange) holds.set(exchange, perExchange = new Map())
  const key = `${kind}::${symbol}`

  let hold = perExchange.get(key)
  while (hold?.releasing) {
    await hold.releasing
    hold = perExchange.get(key)
  }
  if (!hold) perExchange.set(key, hold = { readers: 0 })
  hold.readers++

  try {
    return await read()
  } finally {
    hold.readers--
    if (hold.readers === 0) {
      const mine = hold
      mine.releasing = unsubscribe(exchange, kind, symbol).finally(() => {
        delete mine.releasing
        if (mine.readers === 0 && perExchange.get(key) === mine) perExchange.delete(key)
      })
    }
  }
}

/** Readers currently holding `kind` for `symbol` — for tests and diagnostics. */
export function streamReaders(exchange: object, kind: StreamKind, symbol: string): number {
  return holds.get(exchange)?.get(`${kind}::${symbol}`)?.readers ?? 0
}

async function unsubscribe(exchange: WatchingExchange, kind: StreamKind, symbol: string): Promise<void> {
  const name = UNWATCH[kind]
  const method = (exchange as Record<string, unknown>)[name]
  // Same rule as watching: the method decides, `has` only gets to veto
  if (typeof method !== 'function' || exchange.has?.[name] === false) return

  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      Promise.resolve().then(() => (method as (symbol: string) => Promise<unknown>).call(exchange, symbol)),
      new Promise<void>(resolve => { timer = setTimeout(resolve, RELEASE_TIMEOUT_MS); timer.unref?.() }),
    ])
  } catch (err) {
    // A venue that cannot unsubscribe costs what it always did; it must not
    // fail the reader that has already finished its work.
    createLogger('CcxtAdapter').debug({ venue: exchange.id, symbol, stream: kind, err }, 'Unsubscribe failed — the stream stays open')
  } finally {
    if (timer) clearTimeout(timer)
  }
}
