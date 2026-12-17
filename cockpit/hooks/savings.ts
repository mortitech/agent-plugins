import type { EngineInterface, ModelUsage, PromptCacheMissCause, TurnUsage } from 'claude-code'
import type { CacheFigures, ReturnStretch, TokenTotals } from '../types'
import { estimatedUsd, readSaving, requestUsd, usageTotals, writePremium, writeTokens } from './prices'
import { IDLE_CAP, MIN_CONTEXT, NOT_WORTH_A_PING, pausedFor } from './view'

type Tier = CacheFigures['ttl']
type Usage = ModelUsage & Partial<TurnUsage>
const CAUSES = ['off', 'stopped', 'small', 'cap', 'asleep-or-closed', 'prefix-changed', 'unknown'] as const
type Cause = typeof CAUSES[number]
type Cold = { cause: Cause; why?: string }
const CACHE_CHANGES = new Set<PromptCacheMissCause>([
  'system_prompt_changed', 'tools_changed', 'model_changed', 'fast_mode_changed', 'cache_scope_or_ttl_changed',
  'betas_changed', 'effort_changed', 'thinking_mode_changed', 'thinking_display_changed', 'auto_mode_changed',
  'overage_changed', 'extra_body_changed', 'defer_loading_changed', 'messages_rewritten',
])

export const changedPrefix = (causes?: readonly PromptCacheMissCause[]) => causes?.some(c => CACHE_CHANGES.has(c)) ?? false

export function coldCause(s: ReturnStretch, at: number, causes?: readonly PromptCacheMissCause[]): Cold {
  if (!s.isOn) return { cause: 'off' }
  if (s.stopped) return { cause: 'stopped', why: s.stopped }
  if (s.tokens !== undefined && s.tokens < MIN_CONTEXT) return { cause: 'small' }
  if (s.ttl && at - s.idleSince >= IDLE_CAP[s.ttl]) return { cause: 'cap' }
  if (s.plannedExpiry !== undefined && at >= s.plannedExpiry) return { cause: 'asleep-or-closed' }
  return changedPrefix(causes) ? { cause: 'prefix-changed' } : { cause: 'unknown', ...(s.why ? { why: s.why } : {}) }
}

const emptyUsage: ModelUsage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
const logUsage = (u: Usage) => ({ ...usageTotals(u), ...(u.cache_creation_input_tokens === 0 ? { write5m: 0, write1h: 0 }
  : { write5m: u.ephemeral_5m_input_tokens, write1h: u.ephemeral_1h_input_tokens }) })
type Base = { id: string; at: number; session: string; model: string }
type Request = Base & { ttl?: Tier; usage: TokenTotals & { write5m?: number; write1h?: number } }
type Outcome = { result: 'kept'; saved?: number } | ({ result: 'cold'; missed: number } & Cold) | ({ result: 'compacted'; written: number } & Partial<Cold>)
export type SavingsEvent =
  | (Request & { kind: 'ping'; held: boolean; sent: boolean; usd?: number })
  | (Request & Outcome & { kind: 'return'; idleMin: number; pings: number; renewals: number; pingUsd?: number; usd?: number })
  | (Request & Outcome & { kind: 'in-turn'; gapMin: number; usd?: number })
  | (Base & { kind: 'reuse'; agent: string; family: 'claude' | 'codex'; cacheRead: number; cacheWrite: number; usd?: number })

export function pingEvent(base: Base, ttl: Tier, u: Usage | undefined, held: boolean, sent = u !== undefined): SavingsEvent & { kind: 'ping' } {
  return { ...base, kind: 'ping', ttl, held, sent, usage: logUsage(u ?? emptyUsage), usd: requestUsd(base.model, u ?? emptyUsage, ttl) }
}

function prefixHeld(u: Usage, prefix?: number) {
  const read = u.cache_read_input_tokens
  if (!prefix) return read > 0 && u.cache_creation_input_tokens === 0
  const tolerance = Math.min(256, Math.floor(prefix / 100))
  return read >= prefix - tolerance
}

function missedPrefix(model: string, u: Usage, prefix?: number, tier?: Tier) {
  const missed = Math.min(u.cache_creation_input_tokens, Math.max((prefix ?? 0) - u.cache_read_input_tokens, 0))
  return { missed, usd: missed > 0 ? writePremium(model, u, tier, missed) : undefined }
}

function compactedWrite(model: string, u: Usage, tier: Tier | undefined, cold: Cold) {
  const written = u.cache_creation_input_tokens
  return { result: 'compacted' as const, written, usd: written > 0 ? writePremium(model, u, tier) : undefined,
    ...(u.cache_read_input_tokens === 0 ? cold : {}) }
}

export function returnEvent(base: Base, stretch: ReturnStretch, u: Usage, causes?: readonly PromptCacheMissCause[], writeTier = stretch.ttl, compacted = false): SavingsEvent {
  const { ttl, pings, renewals = 0, pingUsd, idleSince, tokens: prefix } = stretch
  const details = { ...base, kind: 'return' as const, ttl, pings, renewals, pingUsd, idleMin: (base.at - idleSince) / 60_000, usage: logUsage(u) }
  if (compacted) return { ...details, ...compactedWrite(base.model, u, writeTier, coldCause(stretch, base.at, causes)) }
  if (prefixHeld(u, prefix)) {
    const saved = renewals > 0 ? Math.min(u.cache_read_input_tokens, prefix ?? 0) : 0
    return { ...details, result: 'kept', saved, usd: saved > 0 ? readSaving(base.model, saved, ttl) : undefined }
  }
  return { ...details, result: 'cold', ...coldCause(stretch, base.at, causes), ...missedPrefix(base.model, u, prefix, writeTier) }
}

export function inTurnEvent(base: Base, gap: number, ttl: Tier | undefined, u: Usage, prefix: number, causes?: readonly PromptCacheMissCause[], writeTier = ttl, compacted = false): SavingsEvent {
  const details = { ...base, kind: 'in-turn' as const, gapMin: gap / 60_000, ttl, usage: logUsage(u) }
  const cause = changedPrefix(causes) ? 'prefix-changed' : 'unknown'
  if (compacted) return { ...details, ...compactedWrite(base.model, u, writeTier, { cause }) }
  return prefixHeld(u, prefix) ? { ...details, result: 'kept' }
    : { ...details, result: 'cold', cause, ...missedPrefix(base.model, u, prefix, writeTier) }
}

export type Totals = {
  saved: number; missed: number; reuse: number
  savedUsd?: number; pingUsd?: number; missedUsd?: number; reuseUsd?: number
  kept: number; cold: number; inTurn: number; pings: number; reused: number; savedCount: number; missedCount: number
  compacted?: number; compactedUsd?: number; compactedCount?: number; noCacheRead?: number; unpriced?: number
  causes: Partial<Record<Cause, number>>
}
// Each session's newest long break of the day, for the line under the switch.
type Break = { at: number; idleMin: number; result: Outcome['result']; cause?: Cause; why?: string; ttl?: Tier; pings: number; renewals: number; pingUsd?: number; usd?: number }
type Day = Totals & { ids: string[]; breaks?: Record<string, Break> }
export type Savings = Record<string, Day>
const KEY = 'savings'
const ATTEMPTS = 16
const MAX_LOG_BYTES = 2 * 1024 * 1024
const encoder = new TextEncoder()

const blank = (): Totals => ({ saved: 0, missed: 0, reuse: 0, kept: 0, cold: 0, inTurn: 0, pings: 0, reused: 0, savedCount: 0, missedCount: 0, causes: {} })
function addUsd(a?: number, b?: number) {
  return a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0)
}

function addEvent(day: Day, event: SavingsEvent) {
  day.ids.push(event.id)
  if (event.kind === 'ping') {
    if (event.sent) day.pings++
    if (event.sent && event.usd === undefined) day.unpriced = (day.unpriced ?? 0) + 1
    day.pingUsd = addUsd(day.pingUsd, event.usd)
  } else if (event.kind === 'reuse') {
    day.reused++
    day.reuse += event.cacheRead
    day.reuseUsd = addUsd(day.reuseUsd, event.usd)
  } else {
    const last = event.kind === 'return' ? day.breaks?.[event.session] : undefined
    if (event.kind === 'return' && (!last || event.at >= last.at)) {
      const { at, idleMin, result, ttl, pings, renewals, pingUsd } = event
      day.breaks = { ...day.breaks, [event.session]: { at, idleMin, result, ttl, pings, renewals, pingUsd,
        ...(event.result === 'kept' ? { usd: event.usd } : { cause: event.cause, why: event.why }) } }
    }
    if (event.kind === 'in-turn') day.inTurn++
    else if (event.result === 'kept') day.kept++
    else if (event.result === 'cold') day.cold++
    if (event.result !== 'kept' && event.cause) day.causes[event.cause] = (day.causes[event.cause] ?? 0) + 1
    if (event.result === 'cold') {
      day.missedCount++
      day.missed += event.missed
      day.missedUsd = addUsd(day.missedUsd, event.usd)
    } else if (event.result === 'compacted') {
      day.compacted = (day.compacted ?? 0) + event.written
      day.compactedUsd = addUsd(day.compactedUsd, event.usd)
      day.compactedCount = (day.compactedCount ?? 0) + 1
      if (event.cause) day.noCacheRead = (day.noCacheRead ?? 0) + 1
    } else if (event.kind === 'return' && event.saved) {
      day.savedCount++
      day.saved += event.saved
      day.savedUsd = addUsd(day.savedUsd, event.usd)
      if (event.usd === undefined) day.unpriced = (day.unpriced ?? 0) + 1
    }
  }
}

export function dayKey(at: number, offset = 0) {
  const date = new Date(at)
  date.setDate(date.getDate() + offset)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

export const savingsValue = (value: unknown): Savings => value && typeof value === 'object' && !Array.isArray(value) ? value as Savings : {}

export function updateSavings(value: unknown, event: SavingsEvent, now: number): Savings | undefined {
  const earliest = dayKey(now, -29)
  const key = dayKey(event.at)
  if (key < earliest) return
  const days = Object.fromEntries(Object.entries(savingsValue(value)).filter(([day]) => day >= earliest))
  if (Object.values(days).some(day => day.ids.includes(event.id))) return
  const day = days[key]
  const next = day ? { ...day, ids: [...day.ids], causes: { ...day.causes } } : { ...blank(), ids: [] }
  addEvent(next, event)
  days[key] = next
  return days
}

export async function recordSavings($: EngineInterface, event: SavingsEvent) {
  const now = await $.clock.now()
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const { value, version } = await $.store.get(KEY, { isVersioned: true })
    const days = updateSavings(value, event, now)
    if (!days) return
    if (!(await $.store.set(KEY, days, { ifVersion: version })).isSet) continue
    await appendSavings($, event).catch(() => undefined)
    $.ui.invalidate('ui.render')
    return
  }
  throw new Error('Savings totals changed during every write')
}

async function fileVersion($: EngineInterface, path: string) {
  try {
    if (!await $.fs.exists(path)) return 0
    const stat = await $.fs.stat(path)
    if (stat.kind !== 'file' || stat.isLink || stat.version === undefined) throw new Error('Savings log has no file version')
    return stat.version
  } catch (error) {
    if (error instanceof Error && (('code' in error && error.code === 'ENOENT') || /\bENOENT\b/.test(error.message))) return 0
    throw error
  }
}

function validLines(content: string) {
  return content.split('\n').filter(line => {
    try { return typeof JSON.parse(line)?.id === 'string' } catch { return false }
  }).map(line => `${line}\n`).join('')
}

async function appendSavings($: EngineInterface, event: SavingsEvent) {
  const folder = (await $.process.hookEnv()).CLAUDE_PLUGIN_DATA
  if (!folder) return
  const path = `${folder}/savings.jsonl`
  const archive = `${folder}/savings.1.jsonl`
  const line = `${JSON.stringify(event)}\n`
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    try {
      const version = await fileVersion($, path)
      const content = version === 0 ? '' : validLines(await $.fs.read(path))
      if (encoder.encode(content + line).length >= MAX_LOG_BYTES && content) {
        const previous = await fileVersion($, archive)
        if (version !== await fileVersion($, path)) continue
        // The archive lands first. The active file's CAS starts the new log only while that same snapshot stands.
        if (!(await $.fs.write(archive, content, { ifVersion: previous })).isSet) continue
        if ((await $.fs.write(path, line, { ifVersion: version })).isSet) return
      } else if ((await $.fs.write(path, content + line, { ifVersion: version })).isSet) return
    } catch (error) {
      if (!(error instanceof Error) || !/\b(?:ELOCKED|EBUSY|ENOENT)\b/.test(error.message)) throw error
    }
  }
  throw new Error('Savings log changed during every write')
}

function sum(days: Totals[]) {
  const total = blank()
  for (const day of days) {
    for (const key of ['saved', 'missed', 'reuse', 'kept', 'cold', 'inTurn', 'savedCount', 'missedCount', 'pings', 'reused'] as const) total[key] += day[key]
    for (const key of ['compacted', 'compactedCount', 'noCacheRead', 'unpriced'] as const) total[key] = (total[key] ?? 0) + (day[key] ?? 0)
    for (const key of ['savedUsd', 'missedUsd', 'reuseUsd', 'pingUsd', 'compactedUsd'] as const) total[key] = addUsd(total[key], day[key])
    for (const cause of CAUSES) if (day.causes[cause]) total.causes[cause] = (total.causes[cause] ?? 0) + day.causes[cause]
  }
  return total
}

const netUsd = ({ savedUsd, pingUsd }: Totals) => addUsd(savedUsd, pingUsd === undefined ? undefined : -pingUsd)
const estimate = (n?: number) => n === undefined ? '' : ` (list est. ${estimatedUsd(n)})`
const exact = (n: number) => n.toLocaleString('en-US')

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`
// The words under the Keep warm switch, one rule per outcome.
// Line 1, this session's newest long break (an idle stretch longer than the cache's lifetime):
//   kept, every ping renewed it      → kept warm by N pings ($cost) · <net>
//   kept, R of N pings renewed it    → kept warm by R of N pings ($cost) · <net>, the cost of all N
//   kept, pings sent, none renewed   → stayed warm without a confirmed renewal · N pings ($cost)
//   kept, no ping                    → stayed warm without pings
//   compacted, the cache still read  → rewritten after a compaction [· N pings ($cost)]
//   cold, or compacted reading none  → went cold: <cause> [· N pings ($cost)]
// Line 2, the week on this computer  → R of B long breaks kept warm · <money>, R the breaks a ping renewed
//   a ping or saving without prices  → no money: the total would be incomplete
//   no saving yet                    → pings cost $P, nothing saved yet ("so far" before any break; nothing that rounds to $0.00)
//   otherwise                        → <net>, a loss as "pings cost $P, saved only $S"
// <net>, saving minus ping costs: within a cent of even (rounding could show either sign) → about even after ping costs;
//   above → saved about $N after ping costs; below → the line's loss words. Never a negative saving or "$0.00".
function net(saved: number, pings: number, loss: string) {
  const n = saved - pings
  return Math.abs(n) < 0.01 ? 'about even after ping costs' : n > 0 ? `saved about ${estimatedUsd(n)} after ping costs` : loss
}
// A break's length: 45 min, 2 h 10 min, 44 h.
function away(min: number) {
  const m = Math.round(min)
  const h = Math.floor(m / 60)
  return m < 60 ? `${m} min` : h >= 10 || m % 60 === 0 ? `${h} h` : `${h} h ${m % 60} min`
}
// Why a break went cold, in plain words.
function coldWords(b: Break) {
  switch (b.cause) {
    case 'off': return 'Keep warm was off'
    case 'stopped': return b.why ? b.why.replace(pausedFor(''), 'paused after ') : 'paused'
    case 'small': return NOT_WORTH_A_PING
    case 'cap': return `past the ${IDLE_CAP[b.ttl ?? '1h'] / 3_600_000}-hour limit`
    case 'asleep-or-closed': return "the cache wasn't renewed in time (likely sleep or Claude Code closed)"
    case 'prefix-changed': return 'the conversation or its settings changed'
    default: return 'reason unknown'
  }
}
const pingCost = (b: Break) => b.pings > 0 ? `${plural(b.pings, 'ping')}${b.pingUsd === undefined ? '' : ` (${estimatedUsd(b.pingUsd)})`}` : ''

function breakLine(b: Break) {
  const parts = [`Last break: ${away(b.idleMin)} away`]
  if (b.result === 'kept' && b.renewals > 0) {
    parts.push(`kept warm by ${b.renewals < b.pings ? `${b.renewals} of ` : ''}${pingCost(b)}`)
    if (b.usd !== undefined) parts.push(net(b.usd, b.pingUsd ?? 0, 'pings cost more than they saved'))
  } else {
    // A compaction rewrites the conversation; with nothing read from the cache, it had gone cold before.
    parts.push(b.result === 'kept' ? (b.pings > 0 ? 'stayed warm without a confirmed renewal' : 'stayed warm without pings') : b.result === 'compacted' && !b.cause ? 'rewritten after a compaction' : `went cold: ${coldWords(b)}`)
    if (b.pings > 0) parts.push(pingCost(b))
  }
  return parts.join(' · ')
}

function weekLine(s: Totals, breaks: number) {
  const pings = s.pingUsd ?? 0
  const saved = s.savedUsd ?? 0
  const cost = s.unpriced ? ''
    : !s.savedCount ? (pings >= 0.005 ? `pings cost ${estimatedUsd(pings)}${breaks ? ', nothing saved yet' : ' so far'}` : '')
    : net(saved, pings, `pings cost ${estimatedUsd(pings)}, saved only ${estimatedUsd(saved)}`)
  const parts = [...(breaks ? [`${s.savedCount} of ${plural(breaks, 'long break')} kept warm`] : []), ...(cost ? [cost] : [])]
  return parts.length ? `This week: ${parts.join(' · ')}` : ''
}

// The two lines under the Keep warm switch: this session's last long break, and this week on this computer.
export function savingsLines(days: Savings, now: number, session?: string) {
  const monday = dayKey(now, -((new Date(now).getDay() + 6) % 7))
  const week = Object.entries(days).filter(([day]) => day >= monday && day <= dayKey(now)).map(([, value]) => value)
  // Each return event's id ends in /return, also in day records older than the per-session breaks.
  const breaks = week.reduce((n, day) => n + day.ids.filter(id => id.endsWith('/return')).length, 0)
  const last = session === undefined ? undefined : Object.entries(days).filter(([day]) => day >= dayKey(now, -29))
    .flatMap(([, day]) => day.breaks?.[session] ?? []).reduce<Break | undefined>((a, b) => !a || b.at > a.at ? b : a, undefined)
  return [...(last ? [breakLine(last)] : []), weekLine(sum(week), breaks)].filter(Boolean)
}

export function savingsReport(days: Savings, now: number) {
  const report = ['Cockpit savings · last 14 days', 'Saved tokens are avoided writes. Net dollars deduct every ping. Dollar figures cover priced usage at list price and are estimates. Your subscription covers usage within its plan.']
  const rows = Array.from({ length: 14 }, (_, i) => dayKey(now, i - 13))
  const values = rows.map(day => days[day] ?? blank())
  const row = (label: string, t: Totals) => {
    const causes = CAUSES.flatMap(cause => t.causes[cause] ? [`${cause} ${t.causes[cause]}`] : []).join(', ')
    const compacted = t.compacted || t.noCacheRead ? ` · after compaction ${exact(t.compacted ?? 0)} tok${estimate(t.compactedUsd)}` : ''
    const noRead = t.noCacheRead ? `, ${exact(t.noCacheRead)} with no cache read` : ''
    return `${label}  net saved ${exact(t.saved)} tok${estimate(netUsd(t))} · missed ${exact(t.missed)} tok${estimate(t.missedUsd)} · reuse ${exact(t.reuse)} tok${estimate(t.reuseUsd)}${compacted}${noRead} · kept ${t.kept}, cold ${t.cold}, in-turn ${t.inTurn}${causes ? ` · ${causes}` : ''}`
  }
  return [...report, ...rows.map((day, i) => row(day, values[i] ?? blank())), row('Total', sum(values))].join('\n')
}
