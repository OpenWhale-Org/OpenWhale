import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { readExecutions } from '../executions.js'

/**
 * The execution log is ordered per executor per day and nothing else. These
 * pin the two things the Executions page depends on: newest-first ACROSS
 * executors, and a page size that is honoured after filtering rather than
 * before it.
 */

let dataDir: string

function write(executorId: string, day: string, records: Array<Record<string, unknown>>): void {
  const dir = path.join(dataDir, 'executions', executorId)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, `${day}.jsonl`), records.map(r => JSON.stringify(r)).join('\n') + '\n')
}

const record = (at: string, over: Record<string, unknown> = {}) => ({
  instruction: { messageId: at, action: 'place', instanceId: 'inst_a', runId: `run:inst_a:${at}` },
  status: 'success',
  executedAt: at,
  ...over,
})

beforeEach(() => { dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ow-exec-')) })
afterEach(() => { fs.rmSync(dataDir, { recursive: true, force: true }) })

describe('readExecutions', () => {
  it('merges executors into one newest-first list', async () => {
    write('ccxt', '2026-09-01', [record('2026-09-01T10:00:00.000Z'), record('2026-09-01T12:00:00.000Z')])
    write('boros', '2026-09-01', [record('2026-09-01T11:00:00.000Z')])

    const rows = await readExecutions(dataDir)
    expect(rows.map(r => r.executedAt)).toEqual([
      '2026-09-01T12:00:00.000Z',
      '2026-09-01T11:00:00.000Z',
      '2026-09-01T10:00:00.000Z',
    ])
    expect(rows[0]!.executorId).toBe('ccxt')
    expect(rows[1]!.executorId).toBe('boros')
  })

  it('carries the run id through, which is what links a row to its trace', async () => {
    write('ccxt', '2026-09-01', [record('2026-09-01T10:00:00.000Z')])
    expect((await readExecutions(dataDir))[0]!.instruction.runId).toBe('run:inst_a:2026-09-01T10:00:00.000Z')
  })

  it('merges operator account writes into the same list, no special case', async () => {
    write('ccxt', '2026-09-01', [record('2026-09-01T10:00:00.000Z')])
    // Shape as the runtime writes it: an instruction envelope with no
    // instanceId and no runId, because a person decided this one.
    write('account-actions', '2026-09-01', [{
      instruction: {
        action: 'closePosition', executorId: 'account-actions',
        params: { symbol: 'BTC/USDT:USDT', percent: 100 },
        accountNames: ['BN Main'], implementation: 'exchange/perp-account', actor: 'ja',
      },
      status: 'success', data: { orderId: 'ord-9' }, executedAt: '2026-09-01T11:00:00.000Z',
    }])

    const rows = await readExecutions(dataDir)
    expect(rows.map(r => r.executedAt)).toEqual(['2026-09-01T11:00:00.000Z', '2026-09-01T10:00:00.000Z'])
    // Everything the Executions page reads off a row is present, so the manual
    // write renders like any other rather than as a line of dashes.
    expect(rows[0]).toMatchObject({ executorId: 'account-actions', status: 'success' })
    expect(rows[0]!.instruction.action).toBe('closePosition')
  })

  it('an instance filter never picks up a manual write — no instance made it', async () => {
    write('ccxt', '2026-09-01', [record('2026-09-01T10:00:00.000Z')])
    write('account-actions', '2026-09-01', [{
      instruction: { action: 'closePosition', executorId: 'account-actions', params: {}, accountNames: ['BN Main'], implementation: 'x' },
      status: 'success', executedAt: '2026-09-01T11:00:00.000Z',
    }])

    const rows = await readExecutions(dataDir, { instanceId: 'inst_a' })
    expect(rows.map(r => r.executorId)).toEqual(['ccxt'])
  })

  it('filters by instance and by status', async () => {
    write('ccxt', '2026-09-01', [
      record('2026-09-01T10:00:00.000Z'),
      record('2026-09-01T11:00:00.000Z', { instruction: { instanceId: 'inst_b' } }),
      record('2026-09-01T12:00:00.000Z', { status: 'failed', error: 'venue said no' }),
    ])

    expect(await readExecutions(dataDir, { instanceId: 'inst_b' })).toHaveLength(1)
    const failed = await readExecutions(dataDir, { status: 'failed' })
    expect(failed).toHaveLength(1)
    expect(failed[0]!.error).toBe('venue said no')
  })

  it('fills the page with matching rows, not with rows it then discards', async () => {
    write('ccxt', '2026-09-01', Array.from({ length: 40 }, (_, i) =>
      record(`2026-09-01T10:${String(i).padStart(2, '0')}:00.000Z`, i % 2 ? { status: 'skipped' } : {})))

    const rows = await readExecutions(dataDir, { status: 'success', limit: 10 })
    expect(rows).toHaveLength(10)
    expect(rows.every(r => r.status === 'success')).toBe(true)
  })

  it('reads yesterday too, so the list is not empty just after UTC midnight', async () => {
    write('ccxt', '2026-08-31', [record('2026-08-31T23:59:00.000Z')])
    write('ccxt', '2026-09-01', [record('2026-09-01T00:01:00.000Z')])
    expect(await readExecutions(dataDir)).toHaveLength(2)
  })

  it('skips a torn tail write instead of failing the page', async () => {
    const dir = path.join(dataDir, 'executions', 'ccxt')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, '2026-09-01.jsonl'),
      JSON.stringify(record('2026-09-01T10:00:00.000Z')) + '\n{"instruction":{"act')

    expect(await readExecutions(dataDir)).toHaveLength(1)
  })

  it('is empty, not an error, before anything has executed', async () => {
    expect(await readExecutions(dataDir)).toEqual([])
  })

  /* 2026-12-05: a quiet instance's page made every poll parse the whole week
     of every executor's log. Lines are now found by substring before parsing —
     these pin that the shortcut returns exactly what the full scan did. */
  it('one instance among many: finds only its own, newest first, across days and executors', async () => {
    const other = (at: string) => record(at, { instruction: { messageId: at, action: 'place', instanceId: 'inst_b' } })
    write('engine', '2026-09-01', [other('2026-09-01T01:00:00.000Z'), record('2026-09-01T02:00:00.000Z'), other('2026-09-01T03:00:00.000Z')])
    write('engine', '2026-09-02', [record('2026-09-02T01:00:00.000Z'), other('2026-09-02T02:00:00.000Z'), record('2026-09-02T03:00:00.000Z')])
    write('timed', '2026-09-02', [other('2026-09-02T02:30:00.000Z'), record('2026-09-02T02:45:00.000Z')])

    const rows = await readExecutions(dataDir, { instanceId: 'inst_a' })
    expect(rows.map(r => r.executedAt)).toEqual([
      '2026-09-02T03:00:00.000Z',
      '2026-09-02T02:45:00.000Z',
      '2026-09-02T01:00:00.000Z',
      '2026-09-01T02:00:00.000Z',
    ])
  })

  it('a line that only mentions the instance elsewhere is not its execution', async () => {
    write('engine', '2026-09-01', [
      record('2026-09-01T01:00:00.000Z', { instruction: { messageId: 'x', action: 'place', instanceId: 'inst_b', note: 'hedges inst_a' } }),
      record('2026-09-01T02:00:00.000Z', { instruction: { messageId: 'y', action: 'place', instanceId: 'inst_ab' } }),
      record('2026-09-01T03:00:00.000Z'),
    ])
    const rows = await readExecutions(dataDir, { instanceId: 'inst_a' })
    expect(rows.map(r => r.executedAt)).toEqual(['2026-09-01T03:00:00.000Z'])
  })

  it('a torn last line and a file without a trailing newline do not hide the lines before them', async () => {
    const dir = path.join(dataDir, 'executions', 'engine')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, '2026-09-01.jsonl'),
      JSON.stringify(record('2026-09-01T01:00:00.000Z')) + '\n' + JSON.stringify(record('2026-09-01T02:00:00.000Z')) + '\n{"instruction":{"instanceId":"inst_a"')
    expect((await readExecutions(dataDir, { instanceId: 'inst_a' })).map(r => r.executedAt))
      .toEqual(['2026-09-01T02:00:00.000Z', '2026-09-01T01:00:00.000Z'])
    expect((await readExecutions(dataDir)).length).toBe(2)
  })

  it('the page size still counts matches, not lines', async () => {
    const rows = Array.from({ length: 30 }, (_, i) => record(`2026-09-01T00:${String(i).padStart(2, '0')}:00.000Z`, i % 3 ? { instruction: { messageId: String(i), action: 'place', instanceId: 'inst_b' } } : {}))
    write('engine', '2026-09-01', rows)
    const got = await readExecutions(dataDir, { instanceId: 'inst_a', limit: 4 })
    expect(got.map(r => r.executedAt)).toEqual(['2026-09-01T00:27:00.000Z', '2026-09-01T00:24:00.000Z', '2026-09-01T00:21:00.000Z', '2026-09-01T00:18:00.000Z'])
  })
})
