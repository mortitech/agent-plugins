import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, Timer } from 'claude-code'

import type { Agent, Gauges, Warm } from '../types'
import { COLORS, sessionBody } from './rows'
import { findRuns, stem } from './shell'
import type { Found, Shell } from './shell'
import {
  agentParts,
  bar,
  cacheRow,
  cacheView,
  clockTime,
  claudeSessionMeta,
  codexActivity,
  codexHeader,
  codexLastRequest,
  codexSessionMeta,
  contextRow,
  firstLine,
  glyphs,
  groups,
  GUTTER,
  hitsRow,
  isEnded,
  KEEP_ALIVE,
  keepFinished,
  keepWarmNote,
  keptCache,
  LIFETIME,
  limitRow,
  mapRows,
  mapSummary,
  MINUTE,
  modelWithEffort,
  notice,
  pingDue,
  pingHeld,
  resumeHint,
  rootSvg,
  rowSvg,
  sameFolder,
  sessionStart,
  sessionTail,
  spark,
  timeline,
  toastDue,
  viewWidth,
  wakeWhen,
  warmPlan,
  withHeader,
} from './view'
import type { Renewal, SessionProps, Shown } from './view'

const gauges = atom({ plugin: 'cockpit', key: 'gauges' } as const, null)
const effort = atom({ plugin: 'cockpit', key: 'effort' } as const, null)
const agents = atom({ plugin: 'cockpit', key: 'agents' } as const, [])
const runs = atom({ plugin: 'cockpit', key: 'runs' } as const, [])
const wakes = atom({ plugin: 'cockpit', key: 'wakes' } as const, [])
// The minute the clock stands at: the row and the pane read it, so their countdowns move once a minute.
const minute = atom({ plugin: 'cockpit', key: 'minute' } as const, 0)
const warnedFor = atom({ plugin: 'cockpit', key: 'warnedFor' } as const, null)
const IDLE: Warm = { busy: false, pings: 0 }
const warm = atom({ plugin: 'cockpit', key: 'warm' } as const, IDLE)
const keepWarm = atom({ plugin: 'cockpit', key: 'keepWarm' } as const, false)
const opened = atom({ plugin: 'cockpit', key: 'opened' } as const, {})
const showFinished = atom({ plugin: 'cockpit', key: 'showFinished' } as const, false)
// The switch is one preference for the computer: every session reads it from the store shared across sessions.
const SWITCH = 'keepWarm'

const PANE = 'cockpit'
const TICK = 5_000
const ENDED = new Set(['completed', 'failed', 'killed'])
const COLOR = { claude: 'claude', codex: 'suggestion' } as const
// How much of a Codex run's output file is read: its header once, then its end on each tick it grew.
const HEAD = 4096
// A command's output can run to tens of kilobytes between two steps.
const TAIL = 32_768
// How much of a script a command runs is read to find the Codex runs inside it.
const SCRIPT = 65_536
let tick: Timer | undefined
// The session's starting folder, used if the shell's folder cannot be read.
let cwd = ''
// The runs one tool call started: one keeps the call's id, several add :1, :2 …
const ofCall = (id: string) => (r: { id: string }) => r.id === id || r.id.startsWith(`${id}:`)
// Calls that run scripts. A command may write the launcher it runs, so its scripts are read again on the ticks of the
// next half minute, and once more when a foreground call returns (`reread`). Kept in the module: a reload drops them.
type Watch = Call & {
  command: string
  cwd: string
  tool: Shell
  // Each script the call runs and what it last held (undefined: not there yet). A script a later call runs is frozen
  // at what it held when that call started: what the later call writes there is its own.
  texts: Map<string, string | undefined>
  frozen: Set<string>
  // The runs on the map for the call.
  found: Found[]
  isDenied?: true
  taskId?: string
  outputPath?: string
  // The task's own end, from its notice.
  ended?: { status: string; at: number; exitCode?: number }
  nextAt: number
  // One read at a time: the next waits for the one in flight.
  reading: Promise<void>
  isReading: boolean
}
let watches: Watch[] = []
const LATE = 30_000
const unwatch = (w: Watch) => (watches = watches.filter(x => x !== w))
// A keep-warm ping in flight: its own turn events, if the engine raises any, are not the person's.
let pinging = false
// The last values written, so an unchanged reading redraws nothing (a reload starts them over: one extra write).
const last = { gauges: '', agents: '' }
// When the context breakdown was last asked for: it names the window auto-compact empties, which moves only with the
// model or the settings, so a minute's ticks share one local estimate.
let windowReadAt = 0
// The desktop modules that failed in this pane: the engine draws it again, and those parts are drawn as text instead.
const faulted = new Set<string>()

const openPane = ($: EngineInterface) => $.ui.open({ id: PANE, title: 'Cockpit', closeOnEscape: true })

// Reads a watched call's scripts again. When the runs they start have changed, the call's cards are replaced by the new
// ones, which keep the call's task and its end. A script that went missing keeps what it held.
async function recheck($: EngineInterface, w: Watch) {
  w.isReading = true
  try {
    const found = await findRuns(w.command, w.cwd, async path => {
      if (!w.frozen.has(path)) {
        const text = await $.fs.read(path, { length: SCRIPT }).catch(() => undefined)
        // A later call may have frozen it while this read was in flight: what it read then is that call's.
        if (w.frozen.has(path)) return w.texts.get(path)
        if (text?.includes('\0')) return text
        if (text !== undefined || !w.texts.has(path)) w.texts.set(path, text)
      }
      return w.texts.get(path)
    }, w.tool)
    if (JSON.stringify(found) === JSON.stringify(w.found)) return
    w.found = found
    const ofThis = ofCall(w.id)
    // Its task and end are read as the cards go in: the call may have returned, or its notice come, during the read.
    await update($, runs, list => {
      if (w.isDenied) return list
      const was = list.find(r => ofThis(r) && r.endedAt !== undefined)
      const end = w.ended
        ? { status: w.ended.status, endedAt: w.ended.at, exitCode: w.ended.exitCode }
        : was && { status: was.status, endedAt: was.endedAt, exitCode: was.exitCode, ...(was.guessed ? { guessed: true as const } : {}) }
      const next = cards(found, w).map(r => ({ ...r, taskId: w.taskId, outputPath: r.outputPath ?? w.outputPath, ...end }))
      return [...list.filter(r => !ofThis(r)), ...next]
    })
  } finally {
    w.isReading = false
  }
}
const reread = ($: EngineInterface, w: Watch) => (w.reading = w.reading.then(() => recheck($, w)).catch(() => undefined))

// One shell call, and the cards for the runs it starts: one keeps the call's id and description, several are numbered.
type Call = { id: string; agentId?: string; description?: string; startedAt: number }
const cards = (found: Found[], call: Call): Agent[] =>
  found.map((f, i) => {
    const type = f.family === 'codex' ? 'Codex' : 'Claude CLI'
    return {
      id: found.length === 1 ? call.id : `${call.id}:${i + 1}`,
      parentId: call.agentId,
      family: f.family,
      type,
      model: f.model,
      effort: f.effort,
      label: (found.length === 1 && call.description ? firstLine(call.description) : (f.name ?? stem(f.output))) ?? `${type} run`,
      outputPath: f.output,
      status: 'running',
      startedAt: call.startedAt,
      samples: [],
      ...(f.session ? { session: f.session } : {}),
      ...(f.cwd !== undefined ? { cwd: f.cwd } : {}),
      ...(f.resumable === false ? { resumable: false as const } : {}),
    }
  })

// A shell call about to run: the runs its scripts start as they stand go on the map, and a call that runs scripts is
// watched, as it may write them itself.
type Start = { call: Call; watch?: Watch }
async function begin($: EngineInterface, e: { tool_use_id: string; agentId?: string; description?: string; command: string; tool: Shell }): Promise<Start | undefined> {
  const folder = await $.session.cwd().catch(() => cwd)
  const texts = new Map<string, string | undefined>()
  const found = await findRuns(e.command, folder, async path => {
    const text = await $.fs.read(path, { length: SCRIPT }).catch(() => undefined)
    // A program started as ./x, which findRuns skips, is not watched.
    if (!text?.includes('\0')) texts.set(path, text)
    return text
  }, e.tool).catch((): Found[] => [])
  for (const w of watches)
    for (const [path, text] of texts)
      if (w.texts.has(path) && !w.frozen.has(path)) {
        w.frozen.add(path)
        if (text !== undefined) w.texts.set(path, text)
      }
  if (found.length === 0 && texts.size === 0) return undefined
  const call: Call = { id: e.tool_use_id, agentId: e.agentId, description: e.description, startedAt: await $.clock.now() }
  if (found.length > 0) await update($, runs, list => [...list, ...cards(found, call)])
  if (texts.size === 0) return { call }
  const watch: Watch = { ...call, command: e.command, cwd: folder, tool: e.tool, texts, frozen: new Set(), found, nextAt: call.startedAt + TICK, reading: Promise.resolve(), isReading: false }
  watches.push(watch)
  return { call, watch }
}

// The call has run: a background run takes its task, a foreground one ends with the call once its scripts were read a
// last time.
async function finish($: EngineInterface, { call, watch }: Start, result: { result?: unknown; deny?: unknown; isError?: boolean }) {
  const ofThis = ofCall(call.id)
  if (result.deny !== undefined) {
    if (watch) {
      watch.isDenied = true
      unwatch(watch)
    }
    return update($, runs, list => list.filter(r => !ofThis(r)))
  }
  const out = result.result as { backgroundTaskId?: string; backgroundOutputPath?: string; stdout?: unknown; stderr?: unknown } | undefined
  const now = await $.clock.now()
  if (out?.backgroundTaskId) {
    const { backgroundTaskId: taskId, backgroundOutputPath } = out
    if (watch) Object.assign(watch, { taskId, outputPath: backgroundOutputPath })
    // A run's own output file, where the command names one, says more than the task's.
    return update($, runs, list => list.map(r => (ofThis(r) ? { ...r, taskId, outputPath: r.outputPath ?? backgroundOutputPath } : r)))
  }
  if (watch) {
    unwatch(watch)
    await reread($, watch)
  }
  // A foreground Codex run that wrote its header to the call's own output, as the call's only Codex run: what it names.
  const shown = [out?.stderr, out?.stdout].filter((s): s is string => typeof s === 'string').join('\n')
  const head = shown.includes('session id:') ? codexHeader(shown) : {}
  await update($, runs, list => {
    const mine = list.filter(r => ofThis(r) && r.family === 'codex')
    const only = mine.length === 1 && mine[0]?.outputPath === undefined && mine[0]?.session === undefined && head.session !== undefined ? mine[0] : undefined
    return endRun(ofThis, result.isError ? 'failed' : 'completed', now)(list.map(r => (r === only ? withHeader(r, head) : r)))
  })
}

// What makes a card the same run as when its output was read.
const sameRun = (r?: Agent) => (r ? [r.family, r.outputPath, r.model, r.effort, r.session].join('|') : '')

// A running background Codex run's output file: the model, effort and session its header names, and its latest step.
// A Claude CLI run writes its answer only at the end, so its file says nothing while it runs.
async function watchRun($: EngineInterface, r: Agent): Promise<Agent> {
  if (r.sessionPath !== undefined) return watchSession($, r, r.sessionPath)
  if (r.family !== 'codex' || r.outputPath === undefined) return r
  if (r.endedAt !== undefined) return r.endedAt < loadedAt || settled.has(version(r)) || settling.has(version(r)) ? r : settle($, r, r.outputPath, r.startedAt, r.endedAt)
  const { size } = await $.fs.stat(r.outputPath)
  if (size === r.outputSize) return r
  // The header is in the first few hundred bytes; read it until the file has grown past it, again if a retry started it over.
  const head = (r.outputSize ?? 0) < HEAD || size < (r.outputSize ?? 0) ? codexHeader(await $.fs.read(r.outputPath, { length: HEAD })) : {}
  const offset = Math.max(0, size - TAIL)
  const activity = codexActivity(await $.fs.read(r.outputPath, { offset, length: size - offset })) ?? r.activity
  return { ...withHeader(r, head), activity, outputSize: size }
}

// A run matched to its session file: its model, effort and latest step from the file's end, read when it grew. A Claude
// CLI run's model is the one its answers name; an alias it was launched with (`opus`) is no other model.
async function watchSession($: EngineInterface, r: Agent, path: string): Promise<Agent> {
  if (r.endedAt !== undefined) return r.endedAt < loadedAt || settled.has(version(r)) || settling.has(version(r)) ? r : settle($, r, r.outputPath ?? path, r.startedAt, r.endedAt)
  const { size } = await $.fs.stat(path)
  if (size === r.sessionSize) return r
  const read = await readSession($, r, path, size)
  return { ...read.card, activity: read.activity ?? r.activity, sessionSize: size }
}
async function readSession($: EngineInterface, r: Agent, path: string, size: number) {
  const offset = Math.max(0, size - ROLLOUT)
  const text = await $.fs.read(path, { offset, length: size - offset })
  const { model, effort, activity } = sessionTail(r.family, text)
  const card = r.family === 'codex' ? withHeader(r, { model, effort }) : { ...r, model: model ?? r.model }
  return { card, activity, text }
}

// A finished Codex run is read once per version of its card: once the map took a read of it, or after FAILS reads
// that failed. In flight it is not read again. A run that ended before the module loaded (a reload, or a newer
// version) keeps what the map had of it: its output file may hold a later run's by now.
const version = (r: Agent) => `${r.id}|${sameRun(r)}`
const settled = new Set<string>()
const settling = new Set<string>()
const failed = new Map<string, number>()
const FAILS = 3
// When session.start ran in this module; until then no finished run is read.
let loadedAt = Infinity
// A finished Codex run: its header if no tick read it, then its session file's last model request while it ran.
async function settle($: EngineInterface, r: Agent, outputPath: string, startedAt: number, endedAt: number): Promise<Agent> {
  const v = version(r)
  settling.add(v)
  let done = r
  try {
    if (r.sessionPath !== undefined) {
      const { card, text } = await readSession($, r, r.sessionPath, (await $.fs.stat(r.sessionPath)).size)
      return r.family === 'codex' && r.resumable !== false ? { ...card, ...codexLastRequest(text, startedAt, endedAt) } : card
    }
    if (r.session === undefined) done = withHeader(r, codexHeader(await $.fs.read(outputPath, { length: HEAD })))
    if (done.session === undefined || done.resumable === false) return done
    return { ...done, ...(await lastRequest($, done.session, startedAt, endedAt)) }
  } catch (e) {
    // A failed read is tried again on the next ticks, FAILS times in all; then the card keeps what was read.
    const n = (failed.get(v) ?? 0) + 1
    failed.set(v, n)
    if (n < FAILS) throw e
    settled.add(v)
    return done
  } finally {
    settling.delete(v)
  }
}

// How much of a Codex session file's end is read for its last token count.
const ROLLOUT = 65_536
// A Codex session's file, CODEX_HOME/sessions/YYYY/MM/DD/rollout-<time>-<session id>.jsonl, in the folder of the local
// day it started, which its id (a UUIDv7) carries: a resumed session goes on in the file it started.
async function lastRequest($: EngineInterface, session: string, from: number, until: number) {
  const started = sessionStart(session)
  if (started === undefined) return {}
  const dir = dayDir(await codexHome($), new Date(started))
  const file = (await $.fs.list(dir)).find(f => f.name.endsWith(`-${session}.jsonl`))
  // Not there yet: a failed read, tried again as one is.
  if (file === undefined) throw new Error(`no session file for ${session}`)
  const offset = Math.max(0, file.size - ROLLOUT)
  return codexLastRequest(await $.fs.read(`${dir}/${file.name}`, { offset, length: file.size - offset }), from, until)
}

const home = async ($: EngineInterface) => (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME'))
const codexHome = async ($: EngineInterface) => (await $.env.get('CODEX_HOME')) ?? `${await home($)}/.codex`
const dayDir = (root: string, d: Date) => `${root}/sessions/${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`

// The folders a run's session file can be in: Codex's for each local day from the run's start to now, the Claude CLI's
// for the folder it started in (every character but a letter or digit written as -).
async function sessionDirs($: EngineInterface, r: Agent, now: number): Promise<string[]> {
  if (r.family === 'claude') {
    const root = (await $.env.get('CLAUDE_CONFIG_DIR')) ?? `${await home($)}/.claude`
    return r.cwd === undefined ? [] : [`${root}/projects/${r.cwd.replace(/[^A-Za-z0-9]/g, '-')}`]
  }
  const root = await codexHome($)
  const dirs: string[] = []
  for (const d = new Date(r.startedAt); d.getTime() <= now || dirs.length === 0; d.setDate(d.getDate() + 1)) {
    d.setHours(0, 0, 0, 0)
    dirs.push(dayDir(root, d))
  }
  return dirs
}

// The clock difference allowed between a call's start and its run's first record, and how long after its call ended
// a run's session file may still be matched.
const SKEW = 2_000
const MATCH_FOR = 2 * MINUTE
// How much of a session file's start is read for its first record: Codex writes it in the first few hundred bytes, a
// Claude transcript ends it with its time, after the prompt it holds.
const META = { codex: 4096, claude: 65_536 }
type Meta = { id: string; startedAt: number; cwd: string; family: Agent['family']; path: string }
// Session files whose first record was read: it never changes.
const metas = new Map<string, Meta>()

// A run whose card has no session yet takes the session file its CLI writes: the one new file of its kind that started
// in the run's folder while its call ran. It is matched only when no other waiting card could own that file and no
// other such file fits the card; anything less sure leaves the card's details unknown. Another session's run in the
// same folder at the same moment could be the only fit, which is why a card needs its folder for certain.
async function matchSessions($: EngineInterface) {
  const now = await $.clock.now()
  const held: Agent[] = (await $.state.get({ plugin: 'cockpit', key: 'runs' })).value ?? []
  // A Codex run's own header names its session for sure: a card whose output file is known waits until that file was
  // read, or two ticks if it cannot be.
  const hadHeader = (r: Agent) => r.family === 'claude' || r.outputPath === undefined || r.outputSize !== undefined || now - r.startedAt >= 2 * TICK
  const waiting = held.filter(
    r =>
      r.session === undefined &&
      r.resumable !== false &&
      r.cwd !== undefined &&
      hadHeader(r) &&
      r.startedAt >= loadedAt - MATCH_FOR &&
      (r.endedAt === undefined || now - r.endedAt < MATCH_FOR),
  )
  if (waiting.length === 0) return
  const claimed = new Set(held.flatMap(r => (r.session ? [r.session] : [])))
  const own = await $.session.id().catch(() => undefined)
  if (own !== undefined) claimed.add(own)
  const files = new Map<string, Meta>()
  const listed = new Set<string>()
  // A file last written before the earliest waiting call started is no run of theirs.
  const since = Math.min(...waiting.map(r => r.startedAt)) - SKEW
  for (const r of waiting)
    for (const dir of await sessionDirs($, r, now)) {
      if (listed.has(dir)) continue
      listed.add(dir)
      for (const f of await $.fs.list(dir).catch(() => [])) {
        const path = `${dir}/${f.name}`
        const isName = r.family === 'codex' ? f.name.startsWith('rollout-') && f.name.endsWith('.jsonl') : /^[0-9a-f-]{36}\.jsonl$/i.test(f.name)
        if (f.kind !== 'file' || !isName || f.mtimeMs < since) continue
        let meta = metas.get(path)
        if (meta === undefined) {
          const head = await $.fs.read(path, { length: META[r.family] }).catch(() => undefined)
          const m = head === undefined ? undefined : r.family === 'codex' ? codexSessionMeta(head) : claudeSessionMeta(head)
          if (m === undefined) continue
          meta = { ...m, family: r.family, path }
          metas.set(path, meta)
        }
        files.set(path, meta)
      }
    }
  const fits = (r: Agent, m: Meta) =>
    m.family === r.family && !claimed.has(m.id) && r.cwd !== undefined && sameFolder(m.cwd, r.cwd) && m.startedAt >= r.startedAt - SKEW && m.startedAt <= (r.endedAt ?? now)
  const matched = new Map<string, Meta>()
  for (const r of waiting) {
    const mine = [...files.values()].filter(m => fits(r, m))
    const only = mine.length === 1 ? mine[0] : undefined
    if (only !== undefined && !waiting.some(o => o !== r && fits(o, only))) matched.set(r.id, only)
  }
  if (matched.size === 0) return
  await update($, runs, list =>
    list.map(r => {
      const m = matched.get(r.id)
      return m !== undefined && r.session === undefined ? { ...r, session: m.id, sessionPath: m.path } : r
    }),
  )
}

// Rereads the session's figures, its agents and its Codex runs' output, writes what changed, and sends the cache toast once per expiry.
async function refresh($: EngineInterface, readPct?: number) {
  const now = await $.clock.now()
  const isWindowDue = now - windowReadAt >= MINUTE
  if (isWindowDue) windowReadAt = now
  const usage = await $.session.usage(isWindowDue ? { breakdown: 'summary' } : undefined).catch(() => undefined)
  const b = usage?.context.breakdown
  const old = (await $.state.get({ plugin: 'cockpit', key: 'gauges' })).value ?? null
  const g: Gauges = {
    model: await $.session.model().catch(() => old?.model ?? ''),
    cache: usage?.promptCache ?? old?.cache ?? null,
    readPct: readPct ?? old?.readPct,
    contextTokens: usage?.context.tokens ?? old?.contextTokens,
    contextWindow: b?.rawMaxTokens ?? old?.contextWindow ?? usage?.context.window,
    compactAt: b === undefined ? old?.compactAt : b.isAutoCompactEnabled ? (b.autoCompactThreshold ?? b.rawMaxTokens) : null,
    limits: usage?.rateLimits.map(({ kind, percentUsed, resetsAt }) => ({ kind, percentUsed, resetsAt })) ?? old?.limits ?? [],
  }
  if (JSON.stringify(g) !== last.gauges) {
    last.gauges = JSON.stringify(g)
    await update($, gauges, () => g)
  }
  const m = Math.floor(now / MINUTE)
  if ((await $.state.get({ plugin: 'cockpit', key: 'minute' })).value !== m) await update($, minute, () => m)

  const listed = await $.agent.list().catch(() => [])
  const prev: Agent[] = (await $.state.get({ plugin: 'cockpit', key: 'agents' })).value ?? []
  const fresh: Agent[] = listed.map(a => {
    const before = prev.find(p => p.id === a.id)
    // Its end is a guess when the map first sees it already ended.
    const guessed = before ? before.guessed : ENDED.has(a.status)
    return {
      id: a.id,
      parentId: a.parentId,
      family: 'claude',
      type: a.type,
      model: a.model,
      effort: a.effort === undefined ? undefined : String(a.effort),
      label: firstLine(a.label),
      status: a.status,
      startedAt: a.startTime,
      // First seen already ended (between two ticks, or let go by the map while the engine still lists it): its last
      // request's start, else its own, so it keeps one time and an old agent never comes back as the newest.
      endedAt: ENDED.has(a.status) ? (before?.endedAt ?? (before ? now : (a.lastRequest?.at ?? a.startTime))) : undefined,
      ...(guessed ? { guessed: true as const } : {}),
      samples: a.tokenSamples,
      ...(a.lastRequest ? { lastAt: a.lastRequest.at } : {}),
      ...(a.lastRequest?.cacheTtl ? { ttl: a.lastRequest.cacheTtl } : {}),
      ...(a.tokenCount > 0 ? { contextTokens: a.tokenCount } : {}),
    }
  })
  // An agent gone from the engine's list stays as finished.
  const gone = prev
    .filter(p => !listed.some(a => a.id === p.id))
    .map(p => ({ ...p, endedAt: p.endedAt ?? now, status: ENDED.has(p.status) ? p.status : 'completed' }))
  const next = keepFinished([...fresh, ...gone])
  if (JSON.stringify(next) !== last.agents) {
    last.agents = JSON.stringify(next)
    await update($, agents, () => next)
  }

  // Watched calls' scripts, read once a tick at most (other events refresh too) and not while a read is in flight. A
  // background call past LATE is let go unread once no read is in flight, so its notice still finds it until then; a
  // foreground one waits for its return and its last read.
  for (const w of [...watches]) {
    if (w.isReading || now < w.nextAt) continue
    if (now - w.startedAt >= LATE) {
      if (w.taskId !== undefined) unwatch(w)
      continue
    }
    w.nextAt = now + TICK
    await reread($, w)
  }

  await matchSessions($).catch(() => undefined)
  const held: Agent[] = (await $.state.get({ plugin: 'cockpit', key: 'runs' })).value ?? []
  const watched = await Promise.all(held.map(r => watchRun($, r).catch(() => r)))
  const seen = new Map(watched.flatMap((r, i) => (r === held[i] ? [] : [[r.id, { read: r, from: sameRun(held[i]), isFinal: held[i]?.endedAt !== undefined }] as const])))
  // A card takes only what its files said; the rest (its task, its end) may have changed meanwhile. A card replaced
  // during the read (another run, file, model or effort under the same id) takes nothing from it.
  await update($, runs, list => {
    const kept = keepFinished(
      list.map(r => {
        const w = seen.get(r.id)
        if (w?.from !== sameRun(r)) return r
        const { model, effort, session, asked, lastAt, contextTokens } = w.read
        const { asked: _, ...was } = r
        const heard = { ...was, model, effort, ...(session ? { session } : {}), ...(asked ? { asked } : {}) }
        if (r.endedAt === undefined) return { ...heard, activity: w.read.activity, outputSize: w.read.outputSize, sessionSize: w.read.sessionSize }
        // A read begun while it ran, ended meanwhile: its header only; the next tick gives it its finished read.
        if (!w.isFinal) return heard
        // A finished card took its one read: neither it nor what it becomes is read again.
        const taken = { ...heard, ...(lastAt !== undefined ? { lastAt } : {}), ...(contextTokens !== undefined ? { contextTokens } : {}) }
        settled.add(version(r)).add(version(taken))
        return taken
      }),
    )
    return seen.size === 0 && kept.length === list.length ? list : kept
  })

  // Keep warm: follow the computer's switch (another session may have flipped it), and ping when one is due.
  const isOn = (await $.store.get(SWITCH)) === true
  if (((await $.state.get({ plugin: 'cockpit', key: 'keepWarm' })).value ?? false) !== isOn) await update($, keepWarm, () => isOn)
  const w = (await $.state.get({ plugin: 'cockpit', key: 'warm' })).value ?? IDLE
  const plan = warmPlan(g.cache, w, g.contextTokens, now)
  if (isOn && g.cache !== null && pingDue(plan, w, now) && 'expiry' in plan) void ping($, plan.expiry, g.cache.ttl).catch(() => undefined)

  // The toast warns of an expiry nothing will prevent; a planned ping prevents it.
  const shown = keptCache(g.cache, w)
  const at = shown?.expiresAt
  if (isOn && 'at' in plan) return
  if (at === undefined || !toastDue(shown, now, (await $.state.get({ plugin: 'cockpit', key: 'warnedFor' })).value)) return
  await update($, warnedFor, () => at)
  $.ui.toast(`The prompt cache expires at ${clockTime(at)}, in ${Math.ceil((at - now) / MINUTE)} min`)
}

// One keep-warm ping: a fork over the session's transcript reads the cached prefix, which renews it, and adds nothing to the chat.
async function ping($: EngineInterface, expiry: number, ttl: '5m' | '1h') {
  if (pinging) return
  pinging = true
  try {
    const start = await $.clock.now()
    await update($, warm, w => ({ ...w, pingedFor: expiry }))
    // No effort named: a level of its own would make the fork write the whole conversation to the cache again.
    const r = await $.model.fork({ prompt: KEEP_ALIVE })
    // An interrupted ping gives way to the new turn, whatever it used before it stopped.
    if (!r.isAnswered && r.reason === 'aborted') return
    const u = 'usage' in r ? r.usage : undefined
    if (u !== undefined && pingHeld(u)) await update($, warm, w => ({ ...w, pings: w.pings + 1, warmUntil: start + LIFETIME[ttl] }))
    // A ping that wrote the conversation again would do so each time: stop for this session.
    else if (u !== undefined && u.cache_creation_input_tokens > 0) await update($, warm, w => ({ ...w, stopped: 'stopped after a ping missed the cache' }))
    // Any other ping that renewed nothing stops too, so the toast (which a planned ping holds back) warns of the expiry.
    else await update($, warm, w => ({ ...w, stopped: `stopped after a ping failed${r.isAnswered ? '' : ` (${r.reason})`}` }))
  } finally {
    pinging = false
  }
}

// The switch: one preference for every session on this computer. Turning it on gives a stopped session a fresh try.
async function setKeepWarm($: EngineInterface, isOn: boolean) {
  await $.store.set(SWITCH, isOn)
  await update($, keepWarm, () => isOn)
  if (isOn) await update($, warm, ({ stopped: _, ...w }) => w)
}

// A run's end. The end a turn's close guesses, for a task it no longer lists, gives way to the task's own notice.
const endRun = (match: (r: Agent) => boolean, status: string, endedAt: number, exitCode?: number, isGuess = false) => (list: Agent[]) =>
  list.map(r => {
    if (!match(r) || (r.endedAt !== undefined && (r.guessed !== true || isGuess))) return r
    const { guessed: _, ...rest } = r
    return { ...rest, status, endedAt: r.endedAt ?? endedAt, exitCode: exitCode ?? r.exitCode, ...(isGuess ? { guessed: true as const } : {}) }
  })

// The main session's effort, from the hooks that carry it (a subagent's hooks name their agent_id).
const noteEffort = async ($: EngineInterface, e: { agent_id?: string; effort?: { level: string } }) => {
  const level = e.agent_id === undefined ? e.effort?.level : undefined
  if (level !== undefined && (await $.state.get({ plugin: 'cockpit', key: 'effort' })).value !== level) await update($, effort, () => level)
}

export const register: Register = on => {
  // A reload stops `every` and runs session.start again, which starts the tick anew.
  on('session.start', async ($, e, next) => {
    cwd = e.cwd
    loadedAt = await $.clock.now()
    await $.command.register({ name: 'cockpit', description: 'Open the Cockpit: the agents Claude runs, the prompt cache, context and plan usage' })
    tick?.cancel()
    tick = $.clock.every(TICK, () => void refresh($).catch(() => undefined))
    await refresh($).catch(() => undefined)
    return next(e)
  }).catch(($, e, next) => next(e))

  on('command.run', { command: 'cockpit' }, async $ => {
    await openPane($)
    return { text: 'Cockpit opened.' }
  }).catch(() => ({ text: 'The Cockpit could not open.' }))

  on('session.measure', async ($, e, next) => {
    await refresh($).catch(() => undefined)
    return next(e)
  }).catch(($, e, next) => next(e))

  // A main turn starting: the session is busy, and the next idle stretch counts its pings afresh.
  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined && !pinging) await update($, warm, w => ({ ...w, busy: true, pings: 0 }))
    return next(e)
  }).catch(($, e, next) => next(e))

  // The main turn's share of its prompt the cache served; subagents' turns are left out. Its end starts an idle stretch.
  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined && !pinging) {
      const now = await $.clock.now()
      await update($, warm, w => ({ ...w, busy: false, idleSince: now }))
    }
    const u = e.agentId === undefined ? e.usage : undefined
    const prompt = u ? u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens : 0
    await refresh($, u && prompt > 0 ? Math.round((100 * u.cache_read_input_tokens) / prompt) : undefined).catch(() => undefined)
    return next(e)
  }).catch(($, e, next) => next(e))

  // The Codex and Claude CLI runs a shell call starts, directly or through scripts it runs: on the map from the call
  // until it ends, or until its background task does. A call that starts several has one card per run. Heard once
  // the call is allowed, and for the shells alone: a hook on every tool would change how the others run.
  on('tool.run', { tool: ['Bash', 'PowerShell'] }, async ($, e, next) => {
    if (e.tool !== 'Bash' && e.tool !== 'PowerShell') return next(e)
    const start = await begin($, e).catch(() => undefined)
    const result = await next(e)
    if (start) await finish($, start, result).catch(() => undefined)
    return result
  }).catch(($, e, next) => next(e))

  // A background task's notice arrives as soon as the task ends: its run ends then, with its exit code.
  on('prompt.submit', async ($, e, next) => {
    if (e.origin.kind === 'task-notification') {
      const n = notice(e.text)
      if (n.taskId !== undefined || n.toolUseId !== undefined) {
        const now = await $.clock.now()
        const isIt = (r: { id: string; taskId?: string }) => (n.taskId !== undefined && r.taskId === n.taskId) || (n.toolUseId !== undefined && ofCall(n.toolUseId)(r))
        // A watched call keeps the end for the runs a read still in flight puts on the map, and within LATE its scripts
        // are read a last time, as they may have changed since the last tick.
        for (const w of watches.filter(isIt)) {
          w.ended = { status: n.status, at: now, exitCode: n.exitCode }
          unwatch(w)
          if (now - w.startedAt < LATE) await reread($, w)
          else await w.reading
        }
        await update($, runs, endRun(isIt, n.status, now, n.exitCode))
      }
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  on('classic.PostToolUse', async ($, e, next) => {
    await noteEffort($, e)
    return next(e)
  }).catch(($, e, next) => next(e))

  // At each turn's end the engine names the background work still in flight and the wakes it holds; a run whose notice was missed ends here.
  on('classic.Stop', async ($, e, next) => {
    await noteEffort($, e)
    const now = await $.clock.now()
    const inFlight = new Set((e.background_tasks ?? []).map(t => t.id))
    await update($, runs, endRun(r => r.taskId !== undefined && !inFlight.has(r.taskId), 'completed', now, undefined, true))
    const held = (e.session_crons ?? []).map(({ id, schedule, recurring, prompt }) => ({ id, schedule, recurring, prompt }))
    await update($, wakes, () => held)
    return next(e)
  }).catch(($, e, next) => next(e))

  // The desktop's switch posts its new value; the answer hands it the value back as its props.
  on('ui.message', async ($, e, next) => {
    const data = e.data as { keepWarm?: unknown } | null
    if (e.requestId !== PANE || e.element !== 'keepWarm' || typeof data !== 'object' || typeof data?.keepWarm !== 'boolean') return next(e)
    await setKeepWarm($, data.keepWarm)
    return { props: { isOn: data.keepWarm } }
  }).catch(($, e, next) => next(e))

  on('ui.fault', ($, e, next) => {
    if (e.requestId === PANE) faulted.add(e.element)
    return next(e)
  })

  // The row above the prompt: the cache draining, the main model and effort, running agents by model, and the Map button.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const g = await read($, gauges)
    if (e.props.hasSurvey || g === null) return next(e)
    await read($, minute)
    const all = [...(await read($, agents)), ...(await read($, runs))]
    const level = await read($, effort)
    const w = await read($, warm)
    const isOn = await read($, keepWarm)
    const { Box, Button, Text } = $.ui.resolve(e)
    const now = await $.clock.now()
    const kept = keptCache(g.cache, w)
    const cache = kept ? cacheView(kept, now) : null
    // While keep warm is on: ↻ in the cache's colour when a ping is planned, dim when it waits or stopped.
    const willPing = isOn && 'at' in warmPlan(g.cache, w, g.contextTokens, now)
    // The band gives each plugin a row of its own; this is the cockpit's.
    return (
      <Box flexDirection="row" gap={2}>
        {cache && (
          <Box flexDirection="row" gap={1}>
            <Text color={cache.tone}>{bar(cache.share)}</Text>
            <Text dimColor>{cache.short}</Text>
            {isOn && (willPing ? <Text color={cache.tone}>↻ warm</Text> : <Text dimColor>↻ warm</Text>)}
          </Box>
        )}
        <Text color={COLOR.claude}>◆ {modelWithEffort(g.model, level)}</Text>
        {groups(all).slice(0, 4).map(grp => (
          <Text color={COLOR[grp.family]}>
            {glyphs(grp)} {grp.name}
          </Text>
        ))}
        <Button key="map" label="Map" onPress={() => void openPane($)} />
      </Box>
    )
  }).catch(($, e, next) => next(e))

  // The pane: the Session section in the layout of the app's own panel (the Keep warm setting, then the cache, its
  // hits, the context, the plan's usage windows and the wakes), then the agent tree (drawn where the surface has
  // drawings, else text), each agent opened or closed with the button beside it.
  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const els = $.ui.resolve(e)
    const { Box, Button, Text } = els
    await read($, minute)
    const now = await $.clock.now()
    const g = await read($, gauges)
    const session = modelWithEffort(g?.model, await read($, effort))
    const all = [...(await read($, agents)), ...(await read($, runs))]
    const { shown, folded, foldable } = mapRows(all, await read($, opened), await read($, showFinished))
    const summary = mapSummary(all)
    const w = await read($, warm)
    const isOn = await read($, keepWarm)
    const kept = keptCache(g?.cache ?? null, w)
    const plan = warmPlan(g?.cache ?? null, w, g?.contextTokens, now)
    const renewal: Renewal = { isOn, ...(isOn && 'at' in plan ? { at: plan.at } : {}), ...(isOn && 'why' in plan ? { why: plan.why } : {}) }
    const figures: SessionProps = {
      now,
      cache: kept ? { figures: kept, renewal } : null,
      rows: [
        ...(g?.readPct === undefined ? [] : [hitsRow(g.readPct)]),
        ...(g?.contextTokens !== undefined && g.contextWindow ? [contextRow(g.contextTokens, g.contextWindow, g.compactAt)] : []),
        ...(g?.limits ?? []).map(l => limitRow(l, now)),
      ],
      wakes: (await read($, wakes)).map(h => ({ when: wakeWhen(h), text: firstLine(h.prompt) })),
    }
    // Every other surface draws the figures as text: each bar in glyphs across the pane, the rules in line glyphs.
    const across = Math.max(10, e.props.bodyColumns - 1)
    const asText = () =>
      sessionBody(els, [...(kept ? [cacheRow(kept, now, renewal)] : []), ...figures.rows], figures.wakes, {
        shareOf: r => r.share,
        bar: (r, share) => (
          <Text color={r.tone} wrap="clip" maxLines={1}>
            {bar(share, across)}
          </Text>
        ),
        rule: () => (
          <Text color={COLORS.rule} wrap="clip" maxLines={1}>
            {'─'.repeat(across)}
          </Text>
        ),
      })
    // Each drawn row is its own drawing beside its button, since a press inside a drawing never reaches the plugin.
    // Sizes are given: left out, the desktop's sandboxed frame shrinks a drawing to a sliver.
    const width = viewWidth(e.props.bodyColumns - GUTTER - 1)
    // Drawn at the minute, as their times read: the pane redraws on every reading that changed (a token count, the
    // context), and a drawing whose markup changes is loaded again, which blinks and restarts its motion.
    const drawnAt = Math.floor(now / MINUTE) * MINUTE
    const tl = timeline(shown.map(r => r.agent), drawnAt, width)
    const toggle = (r: Shown) => (
      <Box width={GUTTER} flexShrink={0}>
        <Button
          key={`open:${r.agent.id}`}
          label={`${r.isOpen ? 'Close' : 'Open'} ${r.agent.type} ${r.agent.label}`}
          plain
          dimColor
          onPress={() => update($, opened, m => ({ ...m, [r.agent.id]: !r.isOpen }))}
        >
          {r.isOpen ? '▾' : '▸'}
        </Button>
      </Box>
    )
    const agentsPart = (
      <Box flexDirection="column">
        <Box flexDirection="row" gap={1}>
          <Text weight="semibold">Agents</Text>
          <Text color={summary.tone} dimColor={summary.tone === undefined}>
            {summary.text}
          </Text>
        </Box>
        {e.surface !== 'terminal' && 'Svg' in els ? (
          <Box flexDirection="column">
            <Box flexDirection="row">
              <Box width={GUTTER} flexShrink={0} />
              <els.Svg {...rootSvg(session, width, shown.length > 0, tl)} isInteractive />
            </Box>
            {shown.map(r => (
              <Box flexDirection="row">
                {toggle(r)}
                <els.Svg {...rowSvg(r, drawnAt, width, tl, g?.cache?.ttl)} isInteractive />
              </Box>
            ))}
          </Box>
        ) : (
          <Box flexDirection="column">
            <Text color={COLOR.claude}>◆ Claude Code · {session}</Text>
            {shown.map(r => {
              const a = r.agent
              const isDone = isEnded(a)
              // An open finished agent says under its line how to resume it.
              const hint = r.isOpen ? resumeHint(a) : undefined
              return (
                <Box flexDirection="column">
                  <Box flexDirection="row">
                    {toggle(r)}
                    <Text dimColor>{r.prefix}</Text>
                    <Text color={isDone ? (a.status === 'completed' ? 'success' : 'inactive') : COLOR[a.family]}>
                      {isDone ? (a.status === 'completed' ? '✓' : '✕') : a.family === 'codex' ? '■' : '●'}{' '}
                    </Text>
                    <Text wrap="truncate-end">
                      {agentParts(a, now, g?.cache?.ttl).map((p, i) => (
                        <Text color={p.tone} dimColor={p.dim === true || (isDone && p.tone === undefined)}>
                          {(i > 0 ? ' · ' : '') + p.text}
                        </Text>
                      ))}
                      {isDone ? '' : `  ${spark(a.samples)}`}
                    </Text>
                  </Box>
                  {hint && (
                    <Box flexDirection="row">
                      <Box width={GUTTER} flexShrink={0} />
                      {/* It wraps, so the whole command can be read and copied. */}
                      <Text dimColor wrap="wrap">
                        {`${r.prefix.replace(/├─ $/, '│  ').replace(/└─ $/, '   ')}  ${hint}`}
                      </Text>
                    </Box>
                  )}
                </Box>
              )
            })}
          </Box>
        )}
        {foldable > 0 && (
          <Button key="finished" dimColor onPress={() => update($, showFinished, isOn => !isOn)}>
            {folded > 0 ? `Show ${folded} more finished` : 'Hide older finished'}
          </Button>
        )}
      </Box>
    )
    return (
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="column">
          {/* The Keep warm setting: its name and what it does, the switch at the right. One preference for every
              session on this computer. The desktop draws the switch and the figures live, in modules of their own;
              one that fails is drawn as text from then on. */}
          <Box flexDirection="row" justifyContent="space-between" alignItems="center" gap={2}>
            <Box flexDirection="column" flexShrink={1}>
              <Text>Keep warm</Text>
              <Text dimColor wrap="truncate-end">
                {keepWarmNote(isOn, w.pings, kept?.ttl)}
              </Text>
            </Box>
            {e.surface === 'desktop' && 'Client' in els && !faulted.has('keepWarm') ? (
              <els.Client key="keepWarm" module="./switch.tsx" props={{ isOn }} width={6} height={2} />
            ) : (
              <Button
                key="keepWarm"
                label={isOn ? 'Keep warm: on' : 'Keep warm: off'}
                onPress={async () => setKeepWarm($, (await $.store.get(SWITCH)) !== true)}
              >
                <Text color={isOn ? COLORS.on : undefined} dimColor={!isOn}>
                  {isOn ? '●' : '○'}
                </Text>
                {isOn ? ' On' : ' Off'}
              </Button>
            )}
          </Box>
          {e.surface === 'desktop' && 'Client' in els && !faulted.has('gauges') ? (
            <els.Client key="gauges" module="./gauges.tsx" props={figures} width="100%" />
          ) : (
            asText()
          )}
        </Box>
        {agentsPart}
      </Box>
    )
  }).catch(($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text dimColor>The Cockpit could not draw.</Text>
  })
}
