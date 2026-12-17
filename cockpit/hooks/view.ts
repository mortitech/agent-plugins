import type { ModelUsage } from 'claude-code'

import type { Agent, CacheFigures, Limit, Wake, Warm } from '../types'
import { estimatedUsd } from './prices'
import { antigravityModel, UUID } from './shell'

export type Tone = 'success' | 'warning' | 'error' | 'inactive'

export const MINUTE = 60_000
// Only a 1-hour cache gets the toast: a 5-minute one would warn after every short pause.
export const TOAST_AT = 5 * MINUTE
export const LIFETIME = { '1h': 60 * MINUTE, '5m': 5 * MINUTE }
// A 1-hour cache turns amber with 10 minutes left; a 5-minute one with 2.
const amberAt = (ttl: CacheFigures['ttl']) => (ttl === '1h' ? 10 : 2) * MINUTE
const ENDED = new Set(['completed', 'failed', 'killed'])

const two = (n: number) => String(n).padStart(2, '0')
export const clockTime = (ms: number) => {
  const d = new Date(ms)
  return `${two(d.getHours())}:${two(d.getMinutes())}`
}
// A token count in k or M, to the nearest unit, or up where it is a bound (Math.ceil).
export const tokens = (n: number, round = Math.round) => (n >= 1_000_000 ? `${round(n / 100_000) / 10}M` : n >= 1000 ? `${round(n / 1000)}k` : String(n))
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)
export const firstLine = (s: string) => (s.split('\n', 1)[0] ?? '').trim()

// How many of a glyph bar's cells are filled.
export const filled = (share: number, width = 8) => Math.round(Math.min(1, Math.max(0, share)) * width)

// What keep warm will do for the cache: renew it at `at`, or why it will not while the switch is on.
export type Renewal = { isOn: boolean; at?: number; why?: string }

// The cache as the row and the pane draw it: tone, the share of its lifetime left, the row's short text, and the
// pane's figure and details; `tick`, while keep warm will renew it, the share of its lifetime left when it does.
export function cacheView(cache: CacheFigures, now: number, renewal?: Renewal) {
  const at = cache.expiresAt
  const left = at === undefined ? 0 : at - now
  const why = renewal?.isOn && renewal.why !== undefined && renewal.why !== COLD ? `keep warm: ${renewal.why}` : undefined
  if (at !== undefined && left > 0) {
    const min = Math.ceil(left / MINUTE)
    const renews = renewal?.at
    const keep = renews !== undefined ? `renews ${clockTime(renews)}` : (why ?? 'goes cold if idle')
    const tone: Tone = left <= amberAt(cache.ttl) ? 'warning' : 'success'
    const tick = renews === undefined ? undefined : Math.max(0, (at - renews) / LIFETIME[cache.ttl])
    return { tone, share: left / LIFETIME[cache.ttl], short: `${min}m`, figure: `${min} min`, detail: `until ${clockTime(at)} · ${keep}`, tick }
  }
  const recache = cache.recacheTokens ? `re-caches ${tokens(cache.recacheTokens)}` : undefined
  const parts = at === undefined ? [] : [`at ${clockTime(at)}`]
  if (recache) parts.push(`next message ${recache} tokens`)
  if (cache.lastMissCauses?.length) parts.push(`last miss: ${cache.lastMissCauses.map(c => c.replace(/_/g, ' ')).join(', ')}`)
  if (why) parts.push(why)
  const tone: Tone = 'inactive'
  const figure = at === undefined ? 'cold' : 'expired'
  return { tone, share: 0, short: recache ? `cold · ${recache}` : 'cold', figure, detail: parts.join(' · '), tick: undefined }
}

// One figure of the Session section, plain data so the desktop's live module and the text rows draw the same: a
// label, a bar's share and tone, the figure (absent: the share as a percentage, counted along as the bar moves),
// details, and on the cache bar the tick where keep warm renews it.
export type GaugeRow = { key: string; label: string; share: number; tone: Tone; figure?: string; detail: string; tick?: number }
export type WakeRow = { when: string; text: string }
// What the desktop's live Session module is handed: the plugin's clock, the cache to drain from it, the other figures
// and the wakes. Plain data: a key left out, never set to undefined.
export type SessionProps = { now: number; cache: { figures: CacheFigures; renewal: Renewal } | null; rows: GaugeRow[]; wakes: WakeRow[] }

export function cacheRow(cache: CacheFigures, now: number, renewal?: Renewal): GaugeRow {
  const { share, tone, figure, detail, tick } = cacheView(cache, now, renewal)
  return { key: 'cache', label: 'Cache', share, tone, figure, detail, ...(tick === undefined ? {} : { tick }) }
}

// The last turn's share of its prompt read from the cache: below 80% a turn paid to write much of it again.
export const hitsRow = (readPct: number): GaugeRow => ({
  key: 'hits',
  label: 'Cache hits',
  share: readPct / 100,
  tone: readPct >= 80 ? 'success' : 'warning',
  detail: "of the last turn's prompt",
})

// The context as /context and the app's Context panel count it: the fill of the window auto-compact empties (the
// model's own while auto-compact is off), and where it compacts; `compactAt` null when it is off, absent when unknown.
export function contextRow(used: number, window: number, compactAt?: number | null): GaugeRow {
  const pct = Math.round((used / window) * 100)
  const compacts = compactAt === null ? 'auto-compact off' : compactAt === undefined ? undefined : `compacts at ${tokens(compactAt)}`
  const detail = [`${tokens(used)} / ${tokens(window)}`, compacts].filter(Boolean).join(' · ')
  // The tick marks where auto-compact empties the context, as the cache bar's marks its renewal.
  const tick = typeof compactAt === 'number' ? Math.min(1, compactAt / window) : undefined
  return { key: 'context', label: 'Context', share: pct / 100, tone: percentTone(pct), detail, ...(tick === undefined ? {} : { tick }) }
}

// The line under the Keep warm switch: what it does, and how often it renewed the cache this idle stretch.
export function keepWarmNote(isOn: boolean, pings: number, ttl: CacheFigures['ttl'] = '1h') {
  if (!isOn) return `Off: an idle session's cache expires after ${ttl === '1h' ? '1 h' : '5 min'}`
  return `Renews an idle session's cache before it expires${pings > 0 ? ` · renewed ${pings}×` : ''}`
}

// Whether the toast is due now: a 1-hour cache within 5 minutes of expiring, once per expiry.
export const toastDue = (cache: CacheFigures | null, now: number, warnedFor?: number | null) => {
  const at = cache?.expiresAt
  return cache?.ttl === '1h' && at !== undefined && at > now && at - now <= TOAST_AT && warnedFor !== at
}

// Keep warm: one cache read shortly before an idle session's cache expires renews it at a small share of a re-cache.
export const KEEP_ALIVE = 'Keep-alive check from the cockpit plugin. Reply with the single word ok. You have no tools; answer straight away without thinking it over.'
const LEAD = { '1h': 3 * MINUTE, '5m': MINUTE }
// How long an idle stretch is kept warm, so that its pings cost less than the one re-cache they save.
// On Opus 5.5 and Sonnet 5.5 a 1-hour read costs about 1/40 of its re-cache; a 5-minute one is read every 4 minutes, so it stops sooner.
export const IDLE_CAP = { '1h': 16 * 60 * MINUTE, '5m': 60 * MINUTE }
export const MIN_CONTEXT = 20_000
export const pausedFor = (why: string) => `paused until your next message: ${why}`
export const NOT_WORTH_A_PING = `under ${MIN_CONTEXT / 1000}k tokens, not worth a ping`

// When the cache expires. The latest request decides: the engine's figure, or a ping's while no later request has been answered.
// The engine gives no expiry when its last request cached nothing. That is the later one too, as a ping needs a warm cache.
export const warmExpiry = (cache: CacheFigures | null, { renewed }: Warm) =>
  renewed && cache?.expiresAt !== undefined && cache.expiresAt - LIFETIME[cache.ttl] < renewed.at ? renewed.until : cache?.expiresAt
// The cache figures with a ping's expiry, for the row and the pane.
export const keptCache = (cache: CacheFigures | null, w: Warm): CacheFigures | null =>
  cache === null || warmExpiry(cache, w) === cache.expiresAt ? cache : { ...cache, expiresAt: warmExpiry(cache, w) }

export type WarmPlan = { at: number; expiry: number } | { why: string }
// Why keep warm waits on a cold cache; the cache row says so already, so it shows no reason for it.
const COLD = 'the cache is cold; the next message warms it'
// When the next ping fires, or why none will.
export function warmPlan(cache: CacheFigures | null, w: Warm, contextTokens: number | undefined, now: number): WarmPlan {
  if (w.stopped) return { why: w.stopped }
  if (w.busy) return { why: 'waiting while Claude works' }
  if (w.waitingForTurn || w.idleSince === undefined) return { why: 'starts after Claude replies' }
  const expiry = warmExpiry(cache, w)
  if (cache === null || expiry === undefined || expiry <= now) return { why: COLD }
  if ((cache.recacheTokens ?? contextTokens ?? 0) < MIN_CONTEXT) return { why: NOT_WORTH_A_PING }
  const at = expiry - LEAD[cache.ttl]
  if (at - w.idleSince >= IDLE_CAP[cache.ttl]) return { why: pausedFor(cache.ttl === '1h' ? '16 idle hours' : '1 idle hour') }
  return { at, expiry }
}
export const pingDue = (plan: WarmPlan, w: Warm, now: number) => 'at' in plan && now >= plan.at && w.pingedFor !== plan.expiry

// Whether a ping renewed the cache: most of what it sent was read from it, not written again.
export const pingHeld = (u: ModelUsage) => u.cache_read_input_tokens > 0 && u.cache_read_input_tokens >= u.cache_creation_input_tokens + u.input_tokens

export const percentTone = (pct: number): Tone => (pct >= 90 ? 'error' : pct >= 70 ? 'warning' : 'success')

// A model's name for the row: claude-opus-5-5 → Opus, gpt-6.2-sol → Sol, gemini-4-carbon → Carbon; anything else as it is.
export function shortModel(id?: string): string {
  if (!id) return '?'
  const claude = /^(?:claude-)?(opus|sonnet|haiku|fable)\b/.exec(id)
  if (claude) return cap(claude[1] ?? '')
  // An Antigravity model may carry its effort as a suffix: gemini-4-neon-xhigh → Neon.
  const named = /^gpt-[\d.]+-([a-z]+)$/.exec(id) ?? /^gemini-[\d.]+-([a-z]+)(?:-(?:low|medium|high|xhigh))?$/.exec(id)
  return named ? cap(named[1] ?? '') : id
}

// A model's name for the map: claude-sonnet-5-5 → Sonnet 5.5; anything else as it is.
export function modelName(id?: string): string {
  if (!id) return 'model unknown'
  const claude = /^claude-([a-z]+)-(\d+)-(\d+)/.exec(id)
  return claude ? `${cap(claude[1] ?? '')} ${claude[2]}.${claude[3]}` : id
}

// A model with its effort: Opus 5.5 · xhigh.
export const modelWithEffort = (model?: string, effort?: string | null) => [modelName(model), effort].filter(Boolean).join(' · ')

// The model, effort and session id a Codex run reports in the header it writes first: read only above the prompt
// (its `user` line), and only plain names and a UUID, as they go into the resume command the map suggests.
export function codexHeader(head: string): { model?: string; effort?: string; session?: string } {
  const header = head.split(/^user\s*$/m)[0] ?? ''
  const session = /^session id:\s*(\S+)\s*$/m.exec(header)?.[1]
  return {
    model: /^model:\s*([\w.:-]+)\s*$/m.exec(header)?.[1],
    effort: /^reasoning effort:\s*(\w+)\s*$/m.exec(header)?.[1],
    session: session !== undefined && UUID.test(session) ? session : undefined,
  }
}

// Which family ran, from the start of a log that a Codex branch and a Claude CLI branch of one call both write: Codex
// opens it with its banner and header, or under --json with its thread event, perhaps after warnings; the Claude CLI
// writes only its answer. While the call runs only Codex's header or event decides; anything else waits for the call's
// end, when a Codex banner line says Codex started and an empty log or any other text that the Claude CLI ran.
export function sharedLogFamily(head: string, isOver: boolean, candidates: Agent['family'][] = []): Agent['family'] | undefined {
  if (codexHeader(head).session !== undefined || /^\{"type":"thread\.started"/m.test(head)) return 'codex'
  if (candidates.includes('antigravity') && /^[IWEF]\d{4} [\d:.]+\s+\d+\s+\w+\.go:\d+\][^\S\r\n]*Print mode: starting\b/m.test(head)) return 'antigravity'
  if (!isOver) return undefined
  return /^(?:OpenAI Codex v[\w.+-]+|Reading prompt from stdin\.\.\.)[^\S\n]*$/m.test(head) ? 'codex' : 'claude'
}

// Only these fields may leave an Antigravity log; never carry the log's text into a card.
export type AntigravityLog = { model?: string; effort?: string; resolvedModel?: string; session?: string; started?: true; sending?: true; requests: number; activity: string }
export function antigravityLog(text: string, previous?: AntigravityLog): AntigravityLog {
  let state: AntigravityLog = previous ? { ...previous } : { requests: 0, activity: 'starting' }
  for (const line of text.split(/\r?\n/)) {
    const message = /^[IWEF]\d{4} [\d:.]+\s+\d+\s+\w+\.go:\d+\]\s*(.*)$/.exec(line)?.[1]
    if (!message) continue
    if (/^Print mode: starting\b/.test(message)) {
      const resolvedModel = /(?:^|[ ,(])model="([\w.:[\]-]+)"/.exec(message)?.[1]
      const id = /(?:^|[ ,(])conversationID="([\da-f-]+)"/i.exec(message)?.[1]
      state = { started: true, resolvedModel, ...antigravityModel(resolvedModel), session: id && UUID.test(id) ? id : undefined, requests: 0, activity: 'starting' }
    }
    const label = /^Propagating selected model override to backend: label="([\w.-]+(?: [\w.-]+)*)(?: \((Low|Medium|High|XHigh|Max)\))?"/i.exec(message)
    if (label) {
      const model = label[1]?.toLowerCase().replace(/ /g, '-')
      if (!state.resolvedModel) { state.model = model; state.effort = label[2]?.toLowerCase() }
      else if (state.model === model && state.effort === undefined) state.effort = label[2]?.toLowerCase()
    }
    const id = /^Print mode: conversation=([\da-f-]+), sending message/i.exec(message)?.[1]
    if (id && UUID.test(id)) { state.session = id; state.sending = true; state.requests = 0 }
    else if (state.sending && message.includes('streamGenerateContent') && message.includes('ResponseID:')) state.requests++
  }
  state.activity = state.sending ? `${state.requests} model request${state.requests === 1 ? '' : 's'}` : 'starting'
  return state
}

// A Codex run with what its header says. The model its launch asked for is kept as asked while the header names
// another, and dropped once a retry's header names it again.
export function withHeader(r: Agent, head: ReturnType<typeof codexHeader>): Agent {
  const { asked: _, ...rest } = r
  const launched = r.asked ?? r.model
  const model = head.model ?? r.model
  const asked = launched !== undefined && model !== undefined && model !== launched ? launched : undefined
  return { ...rest, model, effort: head.effort ?? r.effort, session: head.session ?? r.session, ...(asked ? { asked } : {}) }
}

// When a Codex session started, from its id where that is a UUIDv7 (its first 48 bits, milliseconds since the epoch).
export const sessionStart = (id: string) => (/^[0-9a-f]{8}-[0-9a-f]{4}-7/i.test(id) ? parseInt(id.replace(/-/g, '').slice(0, 12), 16) : undefined)

type CodexUsage = { input_tokens: number; cached_input_tokens: number; output_tokens: number }
type CodexRequest = { lastAt: number; contextTokens: number }
function codexUsage(value: unknown): CodexUsage | undefined {
  if (!value || typeof value !== 'object') return
  const { input_tokens, cached_input_tokens, output_tokens } = value as Partial<CodexUsage>
  const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
  if (count(input_tokens) && count(cached_input_tokens) && count(output_tokens) && cached_input_tokens <= input_tokens)
    return { input_tokens, cached_input_tokens, output_tokens }
}

export function codexRunUsage(text: string, from: number, until: number, whole: boolean) {
  let baseline = whole ? { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 } : undefined
  let latest = baseline
  let last: CodexUsage | undefined
  let first: { at: number; cacheRead: number } | undefined
  let lastRequest: CodexRequest | undefined
  let previousRequest: CodexRequest | undefined
  for (const line of text.split('\n')) {
    if (!line.includes('"token_count"')) continue
    try {
      const event = JSON.parse(line)
      if (event.payload?.type !== 'token_count') continue
      const at = Date.parse(event.timestamp)
      if (!Number.isFinite(at) || at > until) continue
      const total = codexUsage(event.payload.info?.total_token_usage)
      if (!total) continue
      const before = latest
      if (before && (total.input_tokens < before.input_tokens || total.output_tokens < before.output_tokens)) continue
      latest = total
      if (at < from) baseline = total
      else last = total
      // Repeated totals can be emitted without a request, including at the start of a failed resume.
      if (!before || (total.input_tokens === before.input_tokens && total.output_tokens === before.output_tokens)) continue
      const usage = codexUsage(event.payload.info?.last_token_usage)
      const contextTokens = usage ? usage.input_tokens + usage.output_tokens
        : (total.input_tokens - before.input_tokens) + (total.output_tokens - before.output_tokens)
      const request = { lastAt: at, contextTokens }
      if (at < from) previousRequest = request
      else {
        lastRequest = request
        const read = usage?.cached_input_tokens ?? total.cached_input_tokens - before.cached_input_tokens
        if (!first && read >= 0) first = { at, cacheRead: read }
      }
    } catch { /* A tail can start mid-record. */ }
  }
  const requests = { first, lastRequest, previousRequest }
  if (!last || !baseline) return { baseline: baseline !== undefined, ...requests, tokens: undefined }
  const read = last.cached_input_tokens - baseline.cached_input_tokens
  const input = last.input_tokens - baseline.input_tokens - read
  const output = last.output_tokens - baseline.output_tokens
  return { baseline: true, ...requests, tokens: read >= 0 && input >= 0 && output >= 0 ? { input, read, write: 0, output } : undefined }
}

// A model's name as a session file gives it: a plain id, as the header's.
const MODEL = /^[\w.:-]+$/

// What a run's session file says of it, from its end: the model and effort of its latest turn and its latest step.
// A Codex file names them in `turn_context` records and logs each step; a Claude transcript names the model on each
// answer. Only records written between `from` and `until` (the run's start and end, or now) are its own: an earlier
// run and a later resume write in the same file. The first line of a tail may start mid-record.
// The records that can name a model, effort or step; the rest are not parsed.
const READ = { claude: /"type":"assistant"/, codex: /"type":"(?:turn_context|response_item|event_msg)"/ }
export function sessionTail(family: 'codex' | 'claude', tail: string, from: number, until: number): { model?: string; effort?: string; activity?: string; isPastStart?: true } {
  const out: { model?: string; effort?: string; activity?: string; isPastStart?: true } = {}
  const lines = tail.split('\n')
  for (let i = lines.length - 1; i >= 0 && (out.model === undefined || (family === 'codex' && out.activity === undefined)); i--) {
    if (!READ[family].test(lines[i] ?? '')) continue
    let e: { timestamp?: unknown; type?: string; payload?: Record<string, unknown>; message?: { model?: unknown; role?: unknown } }
    try {
      e = JSON.parse(lines[i] ?? '')
    } catch {
      continue
    }
    const at = Date.parse(String(e?.timestamp))
    // The file is written in order: a record from before the run means the rest above it are too.
    if (at < from) {
      out.isPastStart = true
      break
    }
    if (!(at <= until)) continue
    if (family === 'claude') {
      const model = e.type === 'assistant' ? e.message?.model : undefined
      if (typeof model === 'string' && MODEL.test(model)) out.model ??= model
      continue
    }
    const p = e.payload ?? {}
    if (e.type === 'turn_context' && out.model === undefined) {
      if (typeof p.model === 'string' && MODEL.test(p.model)) out.model = p.model
      if (typeof p.effort === 'string' && /^\w+$/.test(p.effort)) out.effort = p.effort
    }
    if (out.activity !== undefined) continue
    if (e.type === 'event_msg' && p.type === 'task_complete') out.activity = 'finishing'
    else if (e.type !== 'response_item') continue
    else if (p.type === 'reasoning') out.activity = 'thinking'
    else if (p.type === 'message' && p.role === 'assistant') out.activity = 'writing its answer'
    else if ((p.type === 'custom_tool_call' || p.type === 'function_call') && typeof (p.input ?? p.arguments) === 'string') {
      const input = String(p.input ?? p.arguments)
      // The command an exec tool's code runs (`const r = await tools.exec_command({cmd:"ls", …})`) is the step.
      const cmd = /\bcmd"?\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(input)?.[1]
      const step = cmd === undefined ? (firstLine(input.replace(/^await\s+|Promise\.allSettled\(\[|^\s*\{"cmd":/g, '')) ?? '').replace(/^["'[]+/, '') : (firstLine(unquoted(cmd)) ?? '')
      out.activity = p.name === 'apply_patch' ? 'editing files' : `running ${clip(step.trim(), 60)}`
    }
  }
  return out
}

export const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)
// A quoted string's text, its escapes read as JSON's; left as written when they are not.
const unquoted = (s: string) => {
  try {
    return String(JSON.parse(`"${s}"`))
  } catch {
    return s
  }
}
// What a Codex run is doing, from the end of its output: the last step it wrote (a command, a thought, a file edit).
export function codexActivity(tail: string): string | undefined {
  const lines = tail.split(/\r?\n/).map(l => l.replace(/^\[[^\]]*\]\s*/, '').trim())
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] ?? ''
    const after = lines.slice(i + 1).find(l => l !== '') ?? ''
    if (line === 'exec' || line.startsWith('exec ')) {
      const cmd = (line === 'exec' ? after : line.slice(5)).replace(/\s+in\s+[^\s'"]+$/, '')
      // The shell's quoted script, also when a long one wraps past this line, or PowerShell's unquoted one.
      const shell = /(?:-Command|-lc|-c)\s+(["'])(.*?)(?:\1\s*$|$)|-Command\s+(.+)/.exec(cmd)
      const inner = shell?.[2] ?? shell?.[3] ?? cmd
      return `running ${clip(inner.trim(), 60)}`
    }
    if (line === 'thinking') return after ? `thinking · ${clip(after.replace(/\*\*/g, ''), 60)}` : 'thinking'
    if (line === 'file update' || line.startsWith('apply_patch')) {
      const file = lines.slice(i + 1).find(l => /^[MADR] \S/.test(l))
      return file ? `editing ${clip(file.slice(2), 60)}` : 'editing files'
    }
    if (line === 'codex') return 'writing its answer'
    if (line === 'tokens used') return 'finishing'
  }
  return undefined
}

// A background task's notice (the engine's task-notification text): which task, how it ended, its exit code.
export function notice(text: string) {
  const tag = (name: string) => new RegExp(`<${name}>([^<]*)</${name}>`).exec(text)?.[1]?.trim()
  const exit = /exit code (-?\d+)/i.exec(text)
  const exitCode = exit ? Number(exit[1]) : undefined
  const said = tag('status')
  const status = said === 'killed' ? 'killed' : said === 'failed' || (exitCode !== undefined && exitCode !== 0) ? 'failed' : 'completed'
  return { taskId: tag('task-id'), toolUseId: tag('tool-use-id'), status, exitCode }
}

const TICKS = '▁▂▃▄▅▆▇█'
// Activity from an agent's token readings: the growth between readings, scaled to the largest.
export function spark(samples: number[]): string {
  const steps = samples.slice(1).map((n, i) => Math.max(0, n - (samples[i] ?? n)))
  const top = Math.max(0, ...steps)
  return top === 0 ? '' : steps.map(s => TICKS[Math.round((s / top) * (TICKS.length - 1))]).join('')
}

export function since(ms: number): string {
  const m = Math.floor(ms / MINUTE)
  if (m < 1) return '<1m'
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${two(m % 60)}m`
}

export const isActive = (a: Agent) => a.endedAt === undefined && !ENDED.has(a.status) && a.status !== 'idle'
export const isEnded = (a: Pick<Agent, 'endedAt' | 'status'>) => a.endedAt !== undefined || ENDED.has(a.status)

// An agent's state and time: running · 3m, waiting · 1m, done 2m ago · took 11m (without took where room is short).
export function agentState(a: Agent, now: number, withTook = true): string {
  if (!isEnded(a)) return `${a.status === 'pending' ? 'starting' : a.status} · ${since(now - a.startedAt)}`
  const end = a.endedAt ?? now
  const word = a.status === 'failed' ? 'failed' : a.status === 'killed' ? 'stopped' : 'done'
  // A guessed end reads ~.
  const t = a.guessed ? '~' : ''
  return `${word} ${t}${since(now - end)} ago${withTook ? ` · took ${t}${since(end - a.startedAt)}` : ''}`
}

// What an agent works on, and for a finished Codex run its exit code.
export const agentDetail = (a: Agent) =>
  [a.label, isEnded(a) ? (a.exitCode === undefined ? undefined : `exit ${a.exitCode}`) : a.activity].filter(Boolean).join(' · ')

// An agent's model and effort, and the model its launch asked for where another answered.
export const agentModel = (a: Agent) => [modelName(a.model), a.effort, a.asked && `asked ${a.asked}`].filter(Boolean).join(' · ')
// Who runs an agent, first on its card: a subagent of this session, a Claude CLI run or a Codex run.
export const familyName = (a: Agent) => (a.family === 'codex' ? 'Codex' : a.family === 'antigravity' ? 'Antigravity' : a.type === 'Claude CLI' ? 'Claude CLI' : 'Claude')
// A subagent's type (Explore, general-purpose), drawn dim after its model; CLI runs have none.
export const kindOf = (a: Agent) => (a.family === 'claude' && a.type !== 'Claude CLI' ? a.type : '')

// How long a finished agent's prompt cache stays warm: from its last model request on the tier the engine says that
// request's cache holds, exactly; otherwise an estimate (~) from what is known, its last request or its end, on the
// session's tier `ttl` for a Claude agent and an hour for a Codex run. With its last context size: a Claude agent's
// figure counts all its output on top of its last input, so it is at most that (≤).
export type Warmth = { text: string; textWithoutContext: string; state: 'warm' | 'cooling' | 'cold' | 'gone' }
export function agentExpiry(a: Agent, ttl: CacheFigures['ttl'] = '1h') {
  if (!isEnded(a) || a.family === 'antigravity') return undefined
  const from = a.lastAt ?? (a.resumeSession === undefined ? a.endedAt : undefined)
  const tier = a.ttl ?? (a.family === 'codex' ? '1h' : ttl)
  return from === undefined ? undefined : { until: from + LIFETIME[tier], tier }
}

export function warmth(a: Agent, now: number, ttl: CacheFigures['ttl'] = '1h'): Warmth | undefined {
  if (!isEnded(a) || a.family === 'antigravity') return undefined
  if (a.resumable === false) return { text: 'not resumable', textWithoutContext: 'not resumable', state: 'gone' }
  const expiry = agentExpiry(a, ttl)
  if (!expiry) return undefined
  const isExact = a.lastAt !== undefined && a.ttl !== undefined
  const { tier, until } = expiry
  const ctx = a.contextTokens ? ` · ${a.family === 'claude' ? `≤${tokens(a.contextTokens, Math.ceil)}` : tokens(a.contextTokens)} ctx` : ''
  if (until <= now) return { text: `cold${ctx}`, textWithoutContext: 'cold', state: 'cold' }
  // Its last minutes, while a resume still finds the cache: 10 of an hour's cache, 1 of a 5-minute one.
  const isCooling = until - now <= COOLING[tier]
  const textWithoutContext = `${isCooling ? 'cooling' : 'warm'} until ${isExact ? '' : '~'}${clockTime(until)}`
  return { text: `${textWithoutContext}${ctx}`, textWithoutContext, state: isCooling ? 'cooling' : 'warm' }
}
const COOLING = { '1h': 10 * MINUTE, '5m': MINUTE }
// A finished agent's cache as a part of its line: warm green, cooling amber, cold plain, not resumable dim.
export const warmPart = (w: Warmth): Part =>
  w.state === 'warm' ? { text: w.text, tone: 'success' } : w.state === 'cooling' ? { text: w.text, tone: 'warning' } : w.state === 'cold' ? { text: w.text } : { text: w.text, dim: true }

// How to continue a finished agent in its own session, on its own model and effort: a Codex or Claude CLI run by its
// session id, a Claude subagent by SendMessage to its id. It is a command to paste, so it is given only for a session
// UUID and plain model and effort names, and not at all rather than without the model or effort it ran on.
const PLAIN = /^[\w.:[\]-]+$/
export function resumeHint(a: Agent): string | undefined {
  if (!isEnded(a) || a.resumable === false) return undefined
  const isCodex = a.family === 'codex'
  if (a.family === 'claude' && a.type !== 'Claude CLI') return `SendMessage to ${a.id}`
  if (a.session === undefined || !UUID.test(a.session) || ![a.model, a.effort].every(v => v === undefined || PLAIN.test(v))) return undefined
  if (a.family === 'antigravity') {
    const model = a.launchModel ?? a.resolvedModel
    if (![model, a.launchEffort].every(v => v === undefined || PLAIN.test(v))) return undefined
    return ['agy --conversation', a.session, model && `--model ${model}`, a.launchEffort && `--effort ${a.launchEffort}`].filter(Boolean).join(' ')
  }
  return isCodex
    ? ['codex', a.sandbox && `--sandbox ${a.sandbox}`, a.approveForMe && '--approve-for-me',
      a.bypassSandbox && '--dangerously-bypass-approvals-and-sandbox', 'exec resume', a.session, a.model && `-m ${a.model}`,
      a.effort && `-c model_reasoning_effort="${a.effort}"`].filter(Boolean).join(' ')
    : ['claude -p --resume', a.session, a.model && `--model ${a.model}`, a.effort && `--effort ${a.effort}`].filter(Boolean).join(' ')
}

export function agentTokenLines(a: Agent, columns = Infinity) {
  if (!a.tokens || a.family === 'antigravity') return []
  const { input, read, write, output } = a.tokens
  const n = (value: number) => value.toLocaleString('en-US')
  const pair = (left: string, right: string) => left.length + right.length + 3 <= columns ? [`${left} · ${right}`] : [left, right]
  const lines = [...pair(`${n(input)} input`, `${n(read)} cache read`), ...pair(`${n(write)} cache write`, `${n(output)} output`)]
  if (a.cost) lines.push(`${a.cost.source === 'engine' ? 'Engine estimate' : 'List price estimate'} ${estimatedUsd(a.cost.usd)}`)
  return lines
}

// One agent's line on the map in parts: family, model and effort (the warning tone where the launch asked for another),
// a subagent's kind, state and time, for a finished one how long its cache stays warm, then task and activity.
export type Part = { text: string; tone?: 'warning' | 'success' | Agent['family']; dim?: true }
export function agentParts(a: Agent, now: number, ttl?: CacheFigures['ttl']): Part[] {
  const w = warmth(a, now, ttl)
  const parts: Part[] = [
    { text: familyName(a), tone: a.family },
    { text: agentModel(a), ...(a.asked ? { tone: 'warning' as const } : {}) },
    { text: kindOf(a), dim: true },
    { text: agentState(a, now) },
    ...(w ? [warmPart(w)] : []),
    { text: agentDetail(a) },
  ]
  return parts.filter(p => p.text !== '')
}
export const agentLine = (a: Agent, now: number, ttl?: CacheFigures['ttl']) =>
  agentParts(a, now, ttl)
    .map(p => p.text)
    .join(' · ')

export type Row = { prefix: string; depth: number; parentId?: string; agent: Agent }
// The agents as a tree under the main session: each under its parent, one whose parent is not on the map under the main session.
export function treeRows(agents: Agent[]): Row[] {
  const ids = new Set(agents.map(a => a.id))
  const parentOf = (a: Agent) => (a.parentId !== undefined && ids.has(a.parentId) ? a.parentId : undefined)
  const rows: Row[] = []
  const walk = (parent: string | undefined, indent: string, depth: number) => {
    const kids = agents.filter(a => parentOf(a) === parent).sort((a, b) => a.startedAt - b.startedAt)
    kids.forEach((a, i) => {
      const isLast = i === kids.length - 1
      rows.push({ prefix: `${indent}${isLast ? '└─' : '├─'} `, depth, parentId: parent, agent: a })
      if (depth < 8) walk(a.id, `${indent}${isLast ? '   ' : '│  '}`, depth + 1)
    })
  }
  walk(undefined, '', 0)
  return rows
}

const esc = (s: string) => s.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)
const HUE = { claude: '#D85A30', codex: '#378ADD', antigravity: '#7F77DD', ended: '#888780', done: '#639922', failed: '#E24B4A' }
// Rough glyph widths of the 13 px and 12 px text, to clip lines before they run past their card.
const GLYPH = { t: 7.4, s: 6.8 }
const fit = (s: string, px: number, glyph: number) => clip(s, Math.max(4, Math.floor(px / glyph)))
// The least a closed card's line keeps for its type, model and task beside its state.
const LEFT_MIN = 120
// Parts drawn as one line joined by ' · ', clipped as fit clips it, each part in its tone's colour or dim.
const spans = (parts: Part[], px: number, glyph: number) => {
  let left = Math.max(4, Math.floor(px / glyph))
  let out = ''
  for (const [i, p] of parts.entries()) {
    // The separator stays plain; only the part takes its tone.
    if (i > 0) {
      if (left <= 3) break
      out += ' · '
      left -= 3
    }
    const shown = esc(clip(p.text, left))
    left -= p.text.length
    out += p.tone ? `<tspan class="${p.tone}">${shown}</tspan>` : p.dim ? `<tspan class="dim">${shown}</tspan>` : shown
  }
  return out
}
// Past this many finished agents the map folds the older ones into a count, until the person shows them.
export const FOLD_AFTER = 3
// How many folded finished agents to reveal at a time.
export const FINISHED_PAGE = 20
// Finished agents stay on the map for the session: the ones that ended last, up to this many in each list (subagents,
// shell-started runs), so a session that runs for days stays light. Running agents always stay.
export const KEEP_FINISHED = 500
export function keepFinished(list: Agent[]): Agent[] {
  const ended = list.filter(isEnded)
  if (ended.length <= KEEP_FINISHED) return list
  const kept = new Set(ended.sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0)).slice(0, KEEP_FINISHED))
  return list.filter(a => !isEnded(a) || kept.has(a))
}
// Cells left of each drawn row for its open/close button.
export const GUTTER = 4
// A pane's width in CSS pixels from its columns (a desktop column is about 8 px), within what a drawing can use.
export const viewWidth = (columns: number) => Math.round(Math.min(2000, Math.max(340, columns * 8)))
// From this drawing width the map has room for a timeline beside the tree.
export const TIMELINE_FROM = 960

export type Shown = Row & { isOpen: boolean; showsKids: boolean }
// What the map draws. An agent is open, with its details and the agents it started, while the person opened it or,
// until they choose, while it or one below it runs. Agents under a closed one are left out, and finished agents shown
// closed (with what they started, all finished) past the FOLD_AFTER that ended last fold into a count unless
// shownBeyond includes them.
export function mapRows(agents: Agent[], opened: Record<string, boolean>, shownBeyond: number, now: number, ttl: CacheFigures['ttl'] = '1h') {
  const all = treeRows(agents)
  const kids = new Map<string | undefined, Row[]>()
  for (const r of all) kids.set(r.parentId, [...(kids.get(r.parentId) ?? []), r])
  const isBusy = (id: string): boolean => (kids.get(id) ?? []).some(k => !isEnded(k.agent) || isBusy(k.agent.id))
  const isOpen = (a: Agent) => opened[a.id] ?? (!isEnded(a) || isBusy(a.id))
  const byId = new Map(all.map(r => [r.agent.id, r.agent]))
  const reached = new Set<string>()
  for (const r of all) {
    const parent = r.parentId === undefined ? undefined : byId.get(r.parentId)
    if (parent === undefined || (reached.has(parent.id) && isOpen(parent))) reached.add(r.agent.id)
  }
  const foldable = all
    .filter(r => reached.has(r.agent.id) && isEnded(r.agent) && (!kids.has(r.agent.id) || (!isOpen(r.agent) && !isBusy(r.agent.id))))
    .sort((a, b) => (b.agent.endedAt ?? 0) - (a.agent.endedAt ?? 0))
    .slice(FOLD_AFTER)
  const warm = foldable.filter(r => ['warm', 'cooling'].includes(warmth(r.agent, now, ttl)?.state ?? '')).slice(0, FINISHED_PAGE - FOLD_AFTER)
  const warmIds = new Set(warm.map(r => r.agent.id))
  const pageable = foldable.filter(r => !warmIds.has(r.agent.id))
  const hide = new Set(pageable.slice(Math.max(0, shownBeyond)).map(r => r.agent.id))
  // Drawn again from what stays, so each branch ends where its last shown agent is.
  const rows = treeRows(agents.filter(a => reached.has(a.id) && !hide.has(a.id)))
  const parents = new Set(rows.map(r => r.parentId))
  const shown: Shown[] = rows.map(r => ({ ...r, isOpen: isOpen(r.agent), showsKids: parents.has(r.agent.id) }))
  return { shown, folded: hide.size, foldable: foldable.length }
}

// The map's heading: how many agents run and have finished, and once none runs, that all have.
export function mapSummary(agents: Agent[]): { text: string; tone?: 'success' | 'error' } {
  if (agents.length === 0) return { text: 'No agents running yet.' }
  const running = agents.filter(a => !isEnded(a)).length
  const done = agents.length - running
  const failed = agents.filter(a => a.status === 'failed').length
  const fails = failed > 0 ? ` · ${failed} failed` : ''
  if (running > 0) return { text: `${running} running${done > 0 ? ` · ${done} finished` : ''}${fails}` }
  return { text: `${done === 1 ? '1' : `All ${done}`} finished${fails || ' ✓'}`, tone: failed > 0 ? 'error' : 'success' }
}

// The timeline beside the tree: one time axis for every drawn row, from the first start (at least 5 minutes back)
// to now; x0 and x1 are where it starts and ends in each row's drawing.
export type Timeline = { t0: number; now: number; x0: number; x1: number; step: number }
// The timeline's tick spacing: the first step that keeps it to 8 ticks or fewer; past that, whole days, labelled by
// date, as a session's finished agents can span days.
const DAY = 24 * 60 * MINUTE
const tickStep = (span: number) =>
  [1, 2, 5, 10, 15, 30, 60, 120, 240, 480].map(m => m * MINUTE).find(s => span / s <= 8) ?? Math.ceil(span / (8 * DAY)) * DAY
const tickLabel = (tl: Timeline, t: number) =>
  tl.step >= DAY ? new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) : clockTime(t)
export function timeline(agents: Agent[], now: number, width: number): Timeline | undefined {
  if (width < TIMELINE_FROM || agents.length === 0) return undefined
  const t0 = Math.min(now - 5 * MINUTE, ...agents.map(a => a.startedAt))
  return { t0, now, x0: Math.round(Math.min(560, Math.max(360, width * 0.45))) + 28, x1: width - 24, step: tickStep(now - t0) }
}
const at = (tl: Timeline, t: number) => tl.x0 + ((t - tl.t0) / (tl.now - tl.t0)) * (tl.x1 - tl.x0)
const ticks = (tl: Timeline) => {
  const out: number[] = []
  for (let t = Math.ceil(tl.t0 / tl.step) * tl.step; t <= tl.now; t += tl.step) out.push(t)
  return out
}
const grid = (tl: Timeline, from: number, to: number) =>
  ticks(tl).map(t => `<path class="tick" d="M${at(tl, t)} ${from} V${to}"/>`).join('') + `<path class="now" d="M${tl.x1} ${from} V${to}"/>`
const treeWidth = (width: number, tl?: Timeline) => (tl ? tl.x0 - 28 : width)

// A spring's step response from 0 to 1, at rest at the start, mass 1, as the motion studio's engine computes it.
// shortcut: the underdamped form only; both springs here are at or just under critical damping. Add the overdamped form before using a stiffer one.
const spring = (t: number, stiffness: number, damping: number) => {
  if (t <= 0) return 0
  const w = Math.sqrt(stiffness)
  const z = damping / (2 * w)
  const wd = w * Math.sqrt(Math.max(1e-9, 1 - z * z))
  return 1 - Math.exp(-z * w * t) * (Math.cos(wd * t) + ((z * w) / wd) * Math.sin(wd * t))
}
// Keyframes sampled from a function of time every 20 ms up to `until`, held there to the end of a `cycle`-second loop.
const sampled = (name: string, cycle: number, until: number, frame: (t: number) => string) =>
  `@keyframes ${name}{${Array.from({ length: Math.round(until / 0.02) + 1 }, (_, i) => `${((i * 0.02 * 100) / cycle).toFixed(2)}%{${frame(i * 0.02)}}`).join('')}100%{${frame(until)}}}`
// motion: concentric-rings. A running agent's mark pings: each ring rides the library's spring (stiffness 13,
// damping 7.2) out to its radius and is gone by 0.78 of it, the next 0.14 s later, the mark kicking to 1.45 on the
// snappy spring as they start, every 1.6 s. Two rings, the calm end of its range.
const RING = sampled('ring', 1.6, 0.9, t => {
  const k = spring(t, 13, 7.2)
  return `transform:scale(${k.toFixed(3)});opacity:${(Math.max(0, 1 - k / 0.78) ** 0.8).toFixed(3)}`
})
const KICK = sampled('kick', 1.6, 0.6, t => `transform:scale(${(1 + 0.45 * (spring(t - 0.1, 320, 30) - spring(t - 0.18, 320, 30))).toFixed(3)})`)
const STYLE =
  'text{font-family:system-ui,-apple-system,"Segoe UI",sans-serif}.t{fill:#2C2C2A;font-size:13px;font-weight:500}.s{fill:#5F5E5A;font-size:12px;font-weight:400}' +
  '.card{fill:none;stroke:#D3D1C7}.card.ended{stroke-opacity:.55}.root{stroke:#B4B2A9}.rail{fill:none;stroke:#B4B2A9}' +
  `.ok{fill:none;stroke:${HUE.done};stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}.no{fill:none;stroke:${HUE.ended};stroke-width:1.6;stroke-linecap:round}.no.failed{stroke:${HUE.failed}}` +
  '.tick{stroke:#D3D1C7;stroke-dasharray:2 4}.now{stroke:#D85A30}.success{fill:#3B6D11}.warning{fill:#BA7517}.claude{fill:#993C1D}.codex{fill:#185FA5}.antigravity{fill:#534AB7}.dim{fill-opacity:.6}' +
  `.ring{transform-box:fill-box;transform-origin:center;opacity:0;animation:ring 1.6s linear infinite}${RING}` +
  `.kick{transform-box:fill-box;transform-origin:center;animation:kick 1.6s linear infinite}${KICK}` +
  // motion: dash-flow. The link to a running agent streams toward it at a constant speed, two dash periods a
  // second, dash and gap in the library's 3.2 : 2.2 for a 1.5 px line.
  '.flow{fill:none;stroke-width:1.5;stroke-dasharray:4 2.75;animation:flow .5s linear infinite}@keyframes flow{to{stroke-dashoffset:-6.75}}' +
  '@media (prefers-reduced-motion:reduce){.ring{display:none}.kick,.flow{animation:none}.flow{stroke-dasharray:none}}' +
  '@media (prefers-color-scheme:dark){.t{fill:#F1EFE8}.s{fill:#B4B2A9}.card{stroke:#5F5E5A}.root{stroke:#888780}.rail{stroke:#5F5E5A}.tick{stroke:#444441}.success{fill:#97C459}.warning{fill:#EF9F27}.claude{fill:#F0997B}.codex{fill:#85B7EB}.antigravity{fill:#AFA9EC}}'
const svg = (width: number, height: number, body: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><style>${STYLE}</style>${body}</svg>`
const cardX = (depth: number) => 40 + Math.min(depth, 4) * 28
const railX = (depth: number) => cardX(depth) - 18

// The session's card at the top of the map, with the timeline's heading and clock ticks beside it when there is one.
export function rootSvg(session: string, width: number, hasRows: boolean, tl?: Timeline) {
  const height = hasRows ? 64 : 54
  const head = tl
    ? `<text class="t" x="${tl.x0}" y="22">Timeline</text>` +
      ticks(tl)
        .filter(t => tl.x1 - at(tl, t) > 40)
        .map(t => `<text class="s" x="${at(tl, t)}" y="38" text-anchor="middle">${tickLabel(tl, t)}</text>`)
        .join('') +
      `<text class="s" x="${tl.x1}" y="38" text-anchor="middle">now</text>${grid(tl, 44, height)}`
    : ''
  const body =
    `<rect class="card root" x="4" y="4" width="${treeWidth(width, tl) - 8}" height="46" rx="6"/><circle cx="22" cy="27" r="5" fill="${HUE.claude}"/>` +
    `<text class="t" x="34" y="24">Claude Code · this session</text><text class="s" x="34" y="41">${esc(session)}</text>` +
    (hasRows ? `<path class="rail" d="M${railX(0)} 50 V${height}"/>` : '') +
    head
  return { source: svg(width, height, body), alt: `This session (${session}).`, width, height }
}

// One agent's row of the map: the tree's lines through it, its card (one line closed; open, its model and task, its
// step or exit code, how to resume it and its output file; at the right its state and, once finished, how long its
// cache stays warm), and its bar on the timeline when there is one. `ttl` is the session's cache tier.
export function rowSvg(r: Shown, now: number, width: number, tl?: Timeline, ttl?: CacheFigures['ttl']) {
  const { depth: d, agent: a, isOpen } = r
  const ended = isEnded(a)
  const x = cardX(d)
  const w = treeWidth(width, tl) - x - 4
  const hue = HUE[a.family]
  // The title: family in its colour, model and effort, a subagent's kind dim.
  const title: Part[] = [{ text: familyName(a), tone: a.family }, { text: agentModel(a), ...(a.asked ? { tone: 'warning' as const } : {}) }, { text: kindOf(a), dim: true as const }].filter(p => p.text !== '')
  const warm = warmth(a, now, ttl)
  const cache = warm && warmPart(warm)
  // The state at the right leaves the left at least LEFT_MIN: a closed card's line trades how long it took for the
  // warm time where both fit, and drops how long it took where even that does not; the open card gives the warm time
  // a line of its own. The timeline and the tip keep both.
  const leaves = (parts: Part[]) => w - 38 - parts.map(p => p.text).join(' · ').length * GLYPH.s >= LEFT_MIN
  const short: Part = { text: agentState(a, now, false) }
  const full: Part = { text: agentState(a, now) }
  const left = [...title, { text: agentDetail(a) }].filter(p => p.text !== '')
  const fitsLeft = (parts: Part[]) => w - 38 - parts.map(p => p.text).join(' · ').length * GLYPH.s >= left.map(p => p.text).join(' · ').length * GLYPH.s
  const right: Part[] = !isOpen && warm
    ? [
        [short, cache!],
        [short, { ...cache!, text: warm.textWithoutContext }],
        [{ ...cache!, text: warm.textWithoutContext }],
      ].find(fitsLeft) ?? [{ ...cache!, text: warm.textWithoutContext }]
    : !isOpen && cache && leaves([short, cache]) ? [short, cache] : [leaves([full]) ? full : short]
  const room = w - 38 - right.map(p => p.text).join(' · ').length * GLYPH.s
  const hint = resumeHint(a)
  const details: Part[][] = isOpen
    ? [
        [{ text: a.label }],
        [{ text: ended ? (a.exitCode === undefined ? '' : `exit ${a.exitCode}`) : (a.activity ?? '') }],
        cache ? [cache] : [],
        ...agentTokenLines(a, Math.floor((w - 38) / GLYPH.s)).map(text => [{ text, dim: true as const }]),
        [{ text: hint ?? '' }],
        [{ text: a.outputPath ? `output ${a.outputPath}` : '' }],
      ]
        .map(line => line.filter(p => p.text !== ''))
        .filter(line => line.length > 0)
    : []
  const h = isOpen ? 32 + 18 * details.length : 28
  const height = h + (isOpen ? 10 : 6)
  const my = isOpen ? 18 : 14
  // The tree's lines: an ancestor's branch passing by, this agent's link from its parent (streaming while it runs),
  // the branch going on to its next sibling, and the start of the branch to the agents it started.
  const chunks = r.prefix.match(/.{3}/g) ?? []
  const lines =
    chunks
      .slice(0, d)
      .map((c, i) => (c.startsWith('│') ? `<path class="rail" d="M${railX(i)} 0 V${height}"/>` : ''))
      .join('') +
    (ended ? `<path class="rail" d="M${railX(d)} 0 V${my} H${x}"/>` : `<path class="flow" stroke="${hue}" d="M${railX(d)} 0 V${my} H${x}"/>`) +
    (chunks[d]?.startsWith('└') ? '' : `<path class="rail" d="M${railX(d)} ${my} V${height}"/>`) +
    (r.showsKids ? `<path class="rail" d="M${railX(d + 1)} ${h} V${height}"/>` : '')
  const mark = !ended
    ? [0, 1].map(i => `<circle class="ring" cx="${x + 14}" cy="${my}" r="16" fill="none" stroke="${hue}" stroke-width="1.2" vector-effect="non-scaling-stroke" style="animation-delay:${(0.1 + i * 0.14).toFixed(2)}s"/>`).join('') +
      (a.family === 'codex'
        ? `<rect class="kick" x="${x + 10}" y="${my - 4}" width="8" height="8" fill="${hue}"/>`
        : a.family === 'antigravity'
          ? `<path class="kick" d="M${x + 14} ${my - 5} l5 5 -5 5 -5 -5 Z" fill="${hue}"/>`
          : `<circle class="kick" cx="${x + 14}" cy="${my}" r="4.5" fill="${hue}"/>`)
    : a.status === 'completed'
      ? `<path class="ok" d="M${x + 9.5} ${my} l3 3 l5.5 -6"/>`
      : `<path class="no${a.status === 'failed' ? ' failed' : ''}" d="M${x + 10.5} ${my - 3.5} l7 7 m0 -7 l-7 7"/>`
  const tip = `<title>${esc([title.map(p => p.text).join(' · '), agentState(a, now), warm?.text, a.label, a.activity, hint, a.outputPath].filter(Boolean).join('\n'))}</title>`
  const text = isOpen
    ? `<text class="t${ended ? ' s' : ''}" x="${x + 26}" y="22">${spans(title, room, GLYPH.t)}</text>` +
      details.map((line, i) => `<text class="s" x="${x + 26}" y="${41 + i * 18}">${spans(line, w - 38, GLYPH.s)}</text>`).join('')
    : `<text class="s" x="${x + 26}" y="18">${spans(left, room, GLYPH.s)}</text>`
  let bar = ''
  if (tl) {
    // Drawn at the minute, an agent may have started or ended since: it is held at now.
    const bx0 = at(tl, Math.min(a.startedAt, tl.now))
    const bx1 = Math.max(bx0 + 3, at(tl, Math.min(a.endedAt ?? tl.now, tl.now)))
    const took = `${ended && a.guessed ? '~' : ''}${since((a.endedAt ?? now) - a.startedAt)}`
    const fill = a.status === 'failed' ? HUE.failed : hue
    bar =
      grid(tl, 0, height) +
      `<rect x="${bx0}" y="${my - 6}" width="${bx1 - bx0}" height="12" rx="3" fill="${fill}"${ended ? ` opacity="${a.status === 'failed' ? '.75' : '.4'}"` : ''}/>` +
      (tl.x1 - bx1 > 40 ? `<text class="s" x="${bx1 + 6}" y="${my + 4}">${took}</text>` : '')
  }
  const body =
    `${bar}${lines}<g>${tip}<rect class="card${ended ? ' ended' : ''}" x="${x}" y="0.5" width="${w}" height="${h - 1}" rx="6"/>${mark}` +
    `${text}<text class="s" x="${x + w - 12}" y="${isOpen ? 22 : 18}" text-anchor="end">${spans(right, Infinity, GLYPH.s)}</text></g>`
  return { source: svg(width, height, body), alt: agentLine(a, now, ttl), width, height }
}

export type Group = { family: Agent['family']; name: string; count: number }
// The row's agent marks: running agents grouped by family and model, in the order they started.
export function groups(agents: Agent[]): Group[] {
  const out: Group[] = []
  for (const a of agents.filter(isActive).sort((x, y) => x.startedAt - y.startedAt)) {
    const name = shortModel(a.model)
    const g = out.find(o => o.family === a.family && o.name === name)
    if (g) g.count += 1
    else out.push({ family: a.family, name, count: 1 })
  }
  return out
}
export const familyGlyph = (family: Agent['family']) => family === 'codex' ? '■' : family === 'antigravity' ? '◆' : '●'
export const glyphs = (g: Group) => familyGlyph(g.family).repeat(Math.min(g.count, 4)) + (g.count > 4 ? `+${g.count - 4}` : '')

// A plan usage window as a figure: its name, its share used, and when it resets.
export function limitRow(l: Limit, now: number): GaugeRow {
  const name = ({ five_hour: '5 h', seven_day: '7 days' } as Record<string, string>)[l.kind] ?? l.kind.replace(/_/g, ' ')
  const at = l.resetsAt ? Date.parse(l.resetsAt) : NaN
  const day = at - now >= 20 * 60 * MINUTE ? `${new Date(at).toLocaleDateString('en-GB', { weekday: 'short' })} ` : ''
  const share = l.percentUsed / 100
  return { key: `plan:${l.kind}`, label: `Plan · ${name}`, share, tone: percentTone(l.percentUsed), detail: Number.isNaN(at) ? '' : `resets ${day}${clockTime(at)}` }
}

// When a wake fires, in words: a one-shot's time, every hour or every N hours at a minute, daily at a time; else its cron expression.
export function wakeWhen(w: Wake): string {
  const [m, h, dom, mon, dow] = w.schedule.trim().split(/\s+/)
  const isNum = (s?: string) => /^\d+$/.test(s ?? '')
  if (!isNum(m)) return w.schedule
  const at = `:${two(Number(m))}`
  if (!w.recurring && isNum(h)) return `${two(Number(h))}${at}`
  if (dom !== '*' || mon !== '*' || dow !== '*') return w.schedule
  const every = /^\*\/(\d+)$/.exec(h ?? '')
  if (h === '*') return `every hour at ${at}`
  if (every) return `every ${every[1]} h at ${at}`
  return isNum(h) ? `daily at ${two(Number(h))}${at}` : w.schedule
}
