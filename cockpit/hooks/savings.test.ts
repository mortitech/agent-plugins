import type { ReturnStretch } from '../types'
import { expect, test } from 'claude-code/testing'
import { readSaving, requestUsd, writePremium, writeTokens } from './prices'
import { coldCause, dayKey, inTurnEvent, pingEvent, returnEvent, savingsLines, savingsReport, updateSavings } from './savings'
import type { Savings } from './savings'
import { codexRunUsage, pausedFor } from './view'

const MIN = 60_000
const NOW = new Date(2026, 11, 14, 12).getTime()
const MODEL = 'claude-opus-5-5[1m]'
const BASE = { id: 'one/turn', at: NOW, session: 'one', model: MODEL }
const use = { input_tokens: 100, cache_read_input_tokens: 80_000, cache_creation_input_tokens: 6_000, output_tokens: 10 }
const split = { ...use, ephemeral_5m_input_tokens: 1_000, ephemeral_1h_input_tokens: 3_000 }
const stretch: ReturnStretch = { idleSince: NOW - 90 * MIN, pings: 1, ttl: '1h', isOn: true, tokens: 80_000 }

test('list rates price input, output, reads, both write tiers and provider remainder', () => {
  expect(writeTokens(split, '1h')).toEqual({ write5m: 3_000, write1h: 3_000 })
  expect(writeTokens(use, '1h')).toEqual({ write5m: 0, write1h: 6_000 })
  expect(writeTokens(use, '5m')).toEqual({ write5m: 6_000, write1h: 0 })
  expect(requestUsd(MODEL, split, '1h')?.toFixed(4)).toBe('0.0556')
  expect(writePremium(MODEL, split, '1h')?.toFixed(4)).toBe('0.0378')
  expect(writePremium(MODEL, use, '1h')?.toFixed(4)).toBe('0.0468')
  expect(readSaving('claude-sonnet-5-5', 100_000, '5m')?.toFixed(2)).toBe('0.24')
  expect(requestUsd('other-model', split, '1h')).toBeUndefined()
  expect(writePremium('other-model', split, '1h')).toBeUndefined()
  expect(readSaving('other-model', 100_000, '1h')).toBeUndefined()
  expect(returnEvent({ ...BASE, model: 'other-model' }, stretch, use)).toMatchObject({ usage: { read: 80_000 }, result: 'kept' })
})

test('a mixed-tier return prices the missed prefix at the one-hour write rate first', () => {
  const u = { ...use, cache_read_input_tokens: 0, cache_creation_input_tokens: 70_000,
    ephemeral_1h_input_tokens: 30_000, ephemeral_5m_input_tokens: 40_000 }
  expect(returnEvent(BASE, { ...stretch, tokens: 30_000 }, u)).toMatchObject({ result: 'cold', missed: 30_000, usd: 0.234 })
  expect(writePremium(MODEL, split, '1h', 4_000)?.toFixed(4)).toBe('0.0282')
})

test('cold cause precedence uses the missed expiry after a renewal and an engine prefix change', () => {
  const causes = ['effort_changed'] as const
  const missed = { ...stretch, plannedExpiry: NOW - MIN }
  const stopped = { ...missed, idleSince: NOW - 17 * 60 * MIN, stopped: 'fork missed', tokens: 100 }
  expect(coldCause({ ...stopped, isOn: false }, NOW, causes)).toEqual({ cause: 'off' })
  expect(coldCause(stopped, NOW, causes)).toEqual({ cause: 'stopped', why: 'fork missed' })
  expect(coldCause({ ...stopped, stopped: undefined }, NOW, causes)).toEqual({ cause: 'small' })
  expect(coldCause({ ...missed, idleSince: stopped.idleSince }, NOW, causes)).toEqual({ cause: 'cap' })
  expect(coldCause(missed, NOW, causes)).toEqual({ cause: 'asleep-or-closed' })
  expect(coldCause({ ...missed, plannedExpiry: NOW + MIN }, NOW, causes)).toEqual({ cause: 'prefix-changed' })
  expect(coldCause(stretch, NOW, ['ttl_expired_1h'])).toEqual({ cause: 'unknown' })
})

test('cumulative usage subtracts the last total before a resumed run and excludes the next run', () => {
  const usage = (input_tokens: number, cached_input_tokens: number, output_tokens: number) => ({ input_tokens, cached_input_tokens, output_tokens })
  const row = (at: number, total: ReturnType<typeof usage>, last: ReturnType<typeof usage>) => JSON.stringify({ timestamp: new Date(at).toISOString(),
    type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: total, last_token_usage: last } } })
  const prior = usage(1_000, 700, 100)
  const repeat = row(NOW, prior, prior)
  const first = row(NOW + MIN, usage(1_500, 1_100, 110), usage(500, 400, 10))
  const second = row(NOW + 2 * MIN, usage(2_000, 1_550, 120), usage(500, 450, 10))
  const repeatAfter = row(NOW + 2 * MIN + 1_000, usage(2_000, 1_550, 120), usage(500, 450, 10))
  const later = row(NOW + 3 * MIN, usage(10_000, 8_000, 450), usage(8_000, 6_450, 330))
  expect(codexRunUsage(['truncated', row(NOW - MIN, prior, prior), repeat, first, second, repeatAfter, later].join('\n'), NOW, NOW + 2 * MIN + 1_000, false))
    .toEqual({ baseline: true, first: { at: NOW + MIN, cacheRead: 400 }, previousRequest: undefined,
      lastRequest: { lastAt: NOW + 2 * MIN, contextTokens: 510 }, tokens: { input: 150, read: 850, write: 0, output: 20 } })
  expect(codexRunUsage([first, second].join('\n'), NOW, Infinity, false).tokens).toBeUndefined()
})

test('day totals deduct pings in a cold stretch, give no credit without pings, and show 14 days', () => {
  const prev = NOW - 24 * 60 * MIN
  const cold = returnEvent({ ...BASE, at: prev, id: 'cold' }, { ...stretch, idleSince: prev - 90 * MIN, stopped: 'fork missed', pingUsd: 0.05 }, { ...split, cache_read_input_tokens: 0 })
  const ping = pingEvent({ ...BASE, at: prev, id: 'ping' }, '1h', split, false)
  const noPings = returnEvent({ ...BASE, id: 'one/kept/return' }, { ...stretch, pings: 0 }, use)
  expect(returnEvent(BASE, { ...stretch, renewals: 0 }, use)).toMatchObject({ result: 'kept', pings: 1, saved: 0 })
  const days = [cold, ping, noPings,
    { ...BASE, id: 'one/reuse', kind: 'reuse' as const, agent: 'one', family: 'codex' as const, cacheRead: 500, cacheWrite: 0 },
    inTurnEvent({ ...BASE, id: 'step', model: 'other-model' }, 62 * MIN, '1h', { ...use, cache_read_input_tokens: 0 }, 80_000),
    returnEvent({ ...BASE, id: 'old', at: NOW - 30 * 24 * 60 * MIN }, stretch, use),
  ].reduce<Savings>((days, event) => updateSavings(days, event, NOW) ?? days, {})
  expect(days[dayKey(prev)]).toMatchObject({ pingUsd: ping.usd, missed: 6_000, cold: 1, causes: { stopped: 1 } })
  expect(days[dayKey(NOW)]).toMatchObject({ saved: 0, kept: 1, inTurn: 1, reuse: 500 })
  expect(Object.keys(days)).toHaveLength(2)
  const report = savingsReport(days, NOW).split('\n')
  expect(report).toHaveLength(17)
  expect(report[2]).toContain(dayKey(NOW, -13))
  expect(report.at(-1)).toContain('Total  net saved 0 tok (list est. -$0.06) · missed 12,000 tok (list est. $0.04) · reuse 500 tok')
  expect(savingsLines(days, NOW, 'one')).toEqual(['Last break: 1 h 30 min away · stayed warm without pings', 'This week: 0 of 1 long break kept warm'])
  expect(savingsLines(days, NOW, 'other')).toEqual(['This week: 0 of 1 long break kept warm'])
  expect(savingsLines({}, NOW, 'one')).toEqual([])
})

test('the report includes compaction writes on an older stored day and in the total', () => {
  const day = dayKey(NOW)
  const old = { saved: 0, missed: 42, reuse: 0, kept: 0, cold: 1, inTurn: 0, pings: 0, reused: 0,
    savedCount: 0, missedCount: 1, causes: { unknown: 1 }, ids: ['one/older/return'] }
  const days = updateSavings({ [day]: old }, { ...BASE, id: 'one/turn/return', kind: 'return', result: 'compacted', written: 103_507, usd: 0.8073546,
    usage: { input: 10, read: 0, write: 103_507, output: 5 }, idleMin: 71, pings: 0, renewals: 0 }, NOW) ?? {}
  const report = savingsReport(days, NOW).split('\n')
  expect(report.find(row => row.startsWith(day))).toContain('after compaction 103,507 tok (list est. $0.81)')
  expect(report.at(-1)).toContain('after compaction 103,507 tok (list est. $0.81)')
  expect(report.filter(row => row.includes('after compaction'))).toHaveLength(2)
  expect(days[day]).toMatchObject({ ...old, ids: ['one/older/return', 'one/turn/return'], compacted: 103_507, compactedCount: 1, compactedUsd: 0.8073546 })
  expect(savingsLines(days, NOW, 'one')).toEqual(['Last break: 1 h 11 min away · rewritten after a compaction', 'This week: 0 of 2 long breaks kept warm'])
})

test('zero cache reads at compaction keep their cause without adding missed tokens', () => {
  const u = { ...use, cache_read_input_tokens: 0, cache_creation_input_tokens: 103_507 }
  const returned = returnEvent(BASE, { ...stretch, plannedExpiry: NOW - MIN }, u, [], '1h', true)
  expect(returned).toMatchObject({ result: 'compacted', written: 103_507, cause: 'asleep-or-closed' })
  const inTurn = inTurnEvent({ ...BASE, id: 'step' }, 62 * MIN, '1h', u, 80_000, ['tools_changed'], '1h', true)
  expect(inTurn).toMatchObject({ result: 'compacted', written: 103_507, cause: 'prefix-changed' })
  const day = dayKey(NOW)
  const old = { saved: 0, missed: 42, reuse: 0, kept: 0, cold: 1, inTurn: 0, pings: 0, reused: 0,
    savedCount: 0, missedCount: 1, causes: { 'asleep-or-closed': 1 }, ids: ['older'] }
  const days = [returned, inTurn].reduce<Savings>((days, event) => updateSavings(days, event, NOW) ?? days, { [day]: old })
  expect(days[day]).toMatchObject({ missed: 42, missedCount: 1, cold: 1, causes: { 'asleep-or-closed': 2, 'prefix-changed': 1 } })
  const report = savingsReport(days, NOW).split('\n')
  expect(report.find(row => row.startsWith(day))).toContain('after compaction 207,014 tok (list est. $1.61), 2 with no cache read')
  expect(report.at(-1)).toContain('after compaction 207,014 tok (list est. $1.61), 2 with no cache read')
})

test("the lines under the switch say what this session's last break did and what the week saved", () => {
  const cold = { ...use, cache_read_input_tokens: 0, cache_creation_input_tokens: 80_000 }
  const at = (min: number) => NOW + min * MIN
  const ping = pingEvent({ ...BASE, id: 'ping', at: at(-60) }, '1h', split, true)
  const kept = returnEvent({ ...BASE, id: 'one/kept/return' }, { ...stretch, pings: 2, renewals: 2, pingUsd: 0.14 }, use)
  const lines = (events: Parameters<typeof updateSavings>[1][], session = 'one') =>
    savingsLines(events.reduce<Savings>((days, event) => updateSavings(days, event, at(5)) ?? days, {}), at(5), session)
  expect(lines([ping, kept])).toEqual([
    'Last break: 1 h 30 min away · kept warm by 2 pings ($0.14) · saved about $0.48 after ping costs',
    'This week: 1 of 1 long break kept warm · saved about $0.57 after ping costs',
  ])
  // A later break of this session replaces it; another session's break counts in the week only.
  const capped = returnEvent({ ...BASE, id: 'one/capped/return', at: at(1) }, { ...stretch, idleSince: at(1 - 44 * 60), pings: 3, renewals: 3, pingUsd: 0.18 }, cold)
  const other = returnEvent({ ...BASE, id: 'two/other/return', session: 'two', at: at(2) }, { ...stretch, isOn: false, pings: 0 }, cold)
  expect(lines([ping, kept, capped, other])).toEqual([
    'Last break: 44 h away · went cold: past the 16-hour limit · 3 pings ($0.18)',
    'This week: 1 of 3 long breaks kept warm · saved about $0.57 after ping costs',
  ])
  expect(lines([ping, kept, capped, other], 'two')[0]).toBe('Last break: 1 h 32 min away · went cold: Keep warm was off')
  const paused = returnEvent({ ...BASE, id: 'one/paused/return' }, { ...stretch, idleSince: at(-45), stopped: pausedFor('two missed pings'), pingUsd: 0.06 }, cold)
  expect(lines([ping, paused])).toEqual([
    'Last break: 45 min away · went cold: paused after two missed pings · 1 ping ($0.06)',
    'This week: 0 of 1 long break kept warm · pings cost $0.06, nothing saved yet',
  ])
  expect(lines([ping])).toEqual(['This week: pings cost $0.06 so far'])
  const costly = returnEvent({ ...BASE, id: 'one/costly/return' }, { ...stretch, tokens: 5_000, pings: 9, renewals: 9, pingUsd: 0.7 }, use)
  expect(lines([ping, costly])).toEqual([
    'Last break: 1 h 30 min away · kept warm by 9 pings ($0.70) · pings cost more than they saved',
    'This week: 1 of 1 long break kept warm · pings cost $0.06, saved only $0.04',
  ])
  const unpriced = returnEvent({ ...BASE, id: 'one/unpriced/return', model: 'other-model' }, { ...stretch, renewals: 1 }, use)
  expect(lines([unpriced])).toEqual(['Last break: 1 h 30 min away · kept warm by 1 ping', 'This week: 1 of 1 long break kept warm'])
  // A ping on a model without prices leaves the week's dollars incomplete: the line gives none.
  const unpricedPing = pingEvent({ ...BASE, id: 'two/ping', session: 'two', model: 'other-model' }, '1h', split, true)
  expect(lines([ping, kept, unpricedPing])[1]).toBe('This week: 1 of 1 long break kept warm')
  const even = returnEvent({ ...BASE, id: 'one/even/return' }, { ...stretch, pings: 1, renewals: 1, pingUsd: 0.62 }, use)
  expect(lines([even])[0]).toBe('Last break: 1 h 30 min away · kept warm by 1 ping ($0.62) · about even after ping costs')
  const small = returnEvent({ ...BASE, id: 'one/small/return' }, { ...stretch, tokens: 7_130, pings: 1, renewals: 1 }, use)
  expect(lines([ping, small])[1]).toBe('This week: 1 of 1 long break kept warm · about even after ping costs')
  // Within a cent of even, never a rounded "$0.62 … $0.62" or a cent saved.
  const near = returnEvent({ ...BASE, id: 'one/near/return' }, { ...stretch, tokens: 79_000, pings: 1, renewals: 1, pingUsd: 0.62206 }, use)
  expect(lines([pingEvent({ ...BASE, id: 'near/ping' }, '1h', { ...split, input_tokens: 141_715 }, true), near]).map(l => l.split(' · ').at(-1)))
    .toEqual(['about even after ping costs', 'about even after ping costs'])
  // Only the pings that renewed it kept it warm; every ping's cost counts.
  const partly = returnEvent({ ...BASE, id: 'one/partly/return' }, { ...stretch, pings: 2, renewals: 1, pingUsd: 0.03 }, use)
  expect(lines([partly])[0]).toBe('Last break: 1 h 30 min away · kept warm by 1 of 2 pings ($0.03) · saved about $0.59 after ping costs')
  const failed = returnEvent({ ...BASE, id: 'one/failed/return' }, { ...stretch, pings: 1, renewals: 0, pingUsd: 0.02 }, use)
  expect(lines([failed])[0]).toBe('Last break: 1 h 30 min away · stayed warm without a confirmed renewal · 1 ping ($0.02)')
  // A break older than the 30 days kept is not shown, even before a write prunes it.
  expect(savingsLines(updateSavings({}, kept, NOW) ?? {}, NOW + 31 * 24 * 60 * MIN, 'one')).toEqual([])
})
