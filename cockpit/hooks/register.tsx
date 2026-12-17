import { atom, read, update } from 'claude-code'
import type { AgentInfo, EngineInterface, Register, StateRead, Timer, TurnStepInput, TurnStepResult } from 'claude-code'

import type { Agent, Gauges, KeptCache, MainTurn, ResumeCache, ReturnStretch, Stretch, Warm } from '../types'
import { restoreCache, restoreMap, snapshot } from './history'
import { readInstallation } from './installation'
import type { Installation } from './installation'
import { COLORS, glyphBar, sessionBody } from './rows'
import { antigravityModel, findRuns, outputKey, parseLaunchers, stem, UUID } from './shell'
import type { Found, Launchers, Shell } from './shell'
import { readSaving, requestUsd, usageTotals } from './prices'
import { inTurnEvent, pingEvent, recordSavings, returnEvent, savingsLines, savingsReport, savingsValue } from './savings'
import {
  agentParts,
  agentExpiry,
  agentTokenLines,
  antigravityLog,
  familyGlyph,
  familyName,
  cacheRow,
  cacheView,
  clockTime,
  clip,
  codexActivity,
  codexHeader,
  codexRunUsage,
  contextRow,
  firstLine,
  glyphs,
  groups,
  GUTTER,
  FINISHED_PAGE,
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
  pausedFor,
  pingDue,
  pingHeld,
  resumeHint,
  rootSvg,
  rowSvg,
  sessionStart,
  sessionTail,
  sharedLogFamily,
  spark,
  timeline,
  toastDue,
  viewWidth,
  wakeWhen,
  warmPlan,
  withHeader,
} from './view'
import type { AntigravityLog, Renewal, SessionProps, Shown } from './view'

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
const pendingTurn = atom({ plugin: 'cockpit', key: 'mainTurn' } as const, null)
const resumed = atom({ plugin: 'cockpit', key: 'resumeCache' } as const, null)
const keepWarm = atom({ plugin: 'cockpit', key: 'keepWarm' } as const, false)
const opened = atom({ plugin: 'cockpit', key: 'opened' } as const, {})
const finishedShown = atom({ plugin: 'cockpit', key: 'finishedShown' } as const, 0)
const history = atom({ plugin: 'cockpit', key: 'history' } as const, [])
const mapRef = { plugin: 'cockpit', key: 'keptMap' } as const
const cacheRef = { plugin: 'cockpit', key: 'keptCache' } as const
// The switch is one preference for the computer: every session reads it from the store shared across sessions.
const SWITCH = 'keepWarm'

const PANE = 'cockpit'
const TICK = 5_000
// How far a file's time may sit before a call's start and still be its write: the two clocks round differently.
const SKEW = 1_000
const ENDED = new Set(['completed', 'failed', 'killed'])
const COLOR = { claude: 'claude', codex: 'suggestion', antigravity: 'merged' } as const
// How much of a Codex run's output file is read on each tick it changed: its header, and its end.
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
  launchers: Launchers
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
let conversationGeneration = 0
const returningAgents = new Map<string, Agent>()
// The last values written, so an unchanged reading redraws nothing (a reload starts them over: one extra write).
let last = { gauges: '', agents: '', runsVersion: -1 }
// When the context breakdown was last asked for: it names the window auto-compact empties, which moves only with the
// model or the settings, so a minute's ticks share one local estimate.
let windowReadAt = 0
// The desktop modules that failed in this pane: the engine draws it again, and those parts are drawn as text instead.
const faulted = new Set<string>()
const drawingRetries = new Map<string, number>()

let installation: Installation = { title: 'Cockpit' }
let installationRead: Promise<Installation> | undefined
let paneOpenSequence = 0
async function refreshInstallation($: EngineInterface) {
  const reading = readInstallation($)
  installationRead = reading
  const info = await reading
  if (installationRead === reading) installation = info
  return info
}
async function openPane($: EngineInterface) {
  const sequence = ++paneOpenSequence
  const { title } = await refreshInstallation($)
  if (sequence !== paneOpenSequence) return
  return $.ui.open({ id: PANE, title, closeOnEscape: true })
}

const switched = Symbol('conversation switched')
type GuardChange = <T>(change: (value: T) => T) => (value: T) => T
// Keep each atom at its update call so the host can validate its address.
async function updateFor<T>(generation: number, write: (guard: GuardChange) => Promise<T>) {
  if (generation !== conversationGeneration) return
  try {
    return await write(change => value => {
      // The state read and any compare-and-set retry can cross a conversation change.
      if (generation !== conversationGeneration) throw switched
      return change(value)
    })
  } catch (error) {
    if (error !== switched) throw error
  }
}

function withHistory(live: Agent[], past: Agent[]) {
  const restored = new Map(past.map(a => [a.id, a]))
  const cards = live.map(a => {
    const old = restored.get(a.id)
    restored.delete(a.id)
    // The engine's live ledger starts over after a process restart. The restored card is the baseline.
    if (a.family !== 'claude' || a.type === 'Claude CLI' || old?.family !== 'claude' || !old.tokens) return a
    if (!a.tokens) return { ...a, tokens: old.tokens, cost: old.cost }
    const { input, read, write, output } = old.tokens
    const cost = a.cost && old.cost?.source === a.cost.source ? { ...a.cost, usd: a.cost.usd + old.cost.usd } : undefined
    return { ...a, tokens: { input: input + a.tokens.input, read: read + a.tokens.read,
      write: write + a.tokens.write, output: output + a.tokens.output }, cost }
  })
  return [...cards, ...restored.values()]
}

async function saveMap($: EngineInterface, generation: number) {
  // Read the live map again after a competing save, so a late writer cannot put back an earlier snapshot.
  while (generation === conversationGeneration) {
    const held = await $.state.get(mapRef)
    const [listed, shell, past, choices, folded] = await Promise.all([
      read($, agents), read($, runs), read($, history), read($, opened), read($, finishedShown),
    ])
    if (generation !== conversationGeneration) return
    const kept = snapshot(withHistory([...listed, ...shell.filter(r => !r.conditional)], past), choices, folded)
    if (JSON.stringify(held.value) === JSON.stringify(kept) || (held.value === undefined && kept.entries.length === 0)) return
    if ((await $.state.set(mapRef, kept, { lasts: 'transcript', ifVersion: held.version })).isSet) return
  }
}

// The cards a restore ended because they were still running when the map was kept. They stopped no earlier than the
// conversation's last request, which the kept cache holds and which can come back before, during or after the map.
let stoppedByRestore = new Set<string>()

async function loadMap($: EngineInterface, generation: number, value: unknown) {
  if (generation !== conversationGeneration || value === undefined) return
  const [listed, shell, past] = await Promise.all([read($, agents), read($, runs), read($, history)])
  if (listed.length || shell.length || past.length) return
  const kept = restoreMap(value)
  if (!kept?.agents.length || generation !== conversationGeneration) return
  stoppedByRestore = new Set(kept.stopped)
  // History is drawn on the map but never enters the live lists that readers and task notices follow.
  await updateFor(generation, guard => update($, opened, guard(() => kept.opened)))
  await updateFor(generation, guard => update($, finishedShown, guard(() => kept.finishedShown)))
  await updateFor(generation, guard => update($, history, guard(() => kept.agents)))
  await liftStopped($, generation)
}

async function liftStopped($: EngineInterface, generation: number) {
  if (generation !== conversationGeneration || !stoppedByRestore.size) return
  const [cache, now] = await Promise.all([$.state.get(cacheRef), $.clock.now()])
  const at = restoreCache(cache.value, now)?.requestAt
  if (at === undefined) return
  const later = (a: Agent) => stoppedByRestore.has(a.id) && a.endedAt !== undefined && a.endedAt < at
  await updateFor(generation, guard => update($, history, guard(list =>
    list.some(later) ? list.map(a => (later(a) ? { ...a, endedAt: at } : a)) : list)))
}

async function saveCache($: EngineInterface, generation: number, held: StateRead<KeptCache>, kept: KeptCache) {
  if (generation === conversationGeneration && JSON.stringify(held.value) !== JSON.stringify(kept))
    await $.state.set(cacheRef, kept, { lasts: 'transcript', ifVersion: held.version })
}

function idleStart(g: Gauges | null, w: Warm) {
  return w.idleSince ?? g?.keptCache?.stretch?.idleSince ?? g?.keptCache?.idleSince ?? g?.keptCache?.requestAt
}

function planWarm(g: Gauges | null, w: Warm, now: number) {
  const cache = g?.cache ?? null
  const idleSince = idleStart(g, w) ?? (cache?.expiresAt === undefined ? undefined : cache.expiresAt - LIFETIME[cache.ttl])
  return warmPlan(cache, { ...w, idleSince }, g?.keptCache?.tokens ?? g?.contextTokens, now)
}

const isCurrent = (generation: number) => generation === conversationGeneration

async function currentCards($: EngineInterface) {
  const [listed, shell, past] = await Promise.all([
    $.state.get({ plugin: 'cockpit', key: 'agents' }), $.state.get({ plugin: 'cockpit', key: 'runs' }),
    $.state.get({ plugin: 'cockpit', key: 'history' }),
  ])
  return withHistory([...(listed.value ?? []), ...(shell.value ?? []).filter(r => !r.conditional)], past.value ?? [])
}

const finishedSubagent = async ($: EngineInterface, id: string) =>
  (await currentCards($)).find(a => a.id === id && a.family === 'claude' && a.type !== 'Claude CLI' && isEnded(a))

function agentUsage(a: AgentInfo, ttl?: KeptCache['ttl']): Pick<Agent, 'tokens' | 'cost'> {
  if (!a.usage?.length) return {}
  const tokens = { input: 0, read: 0, write: 0, output: 0 }
  let usd = 0
  let priced = true
  for (const use of a.usage) {
    const u = usageTotals(use)
    for (const key of ['input', 'read', 'write', 'output'] as const) tokens[key] += u[key]
    const estimate = requestUsd(use.model, use, a.lastRequest?.cacheTtl ?? ttl)
    if (estimate === undefined) priced = false
    else usd += estimate
  }
  const cost = a.cost && !a.cost.hasUnknownPrice ? { usd: a.cost.usd, source: 'engine' as const }
    : priced ? { usd, source: 'list' as const } : undefined
  return { tokens, cost }
}

// Reads a watched call's scripts again. When the runs they start have changed, the call's cards are replaced by the new
// ones, which keep the call's task and its end. A script that went missing keeps what it held.
async function recheck($: EngineInterface, generation: number, w: Watch) {
  if (generation !== conversationGeneration || w.isDenied) return
  w.isReading = true
  try {
    const found = await findRuns(w.command, w.cwd, async path => {
      if (!w.frozen.has(path)) {
        const text = await $.fs.read(path, { length: SCRIPT }).catch(() => undefined)
        if (generation !== conversationGeneration) return
        // A later call may have frozen it while this read was in flight: what it read then is that call's.
        if (w.frozen.has(path)) return w.texts.get(path)
        if (text?.includes('\0')) return text
        if (text !== undefined || !w.texts.has(path)) w.texts.set(path, text)
      }
      return w.texts.get(path)
    }, w.tool, w.launchers)
    if (generation !== conversationGeneration || JSON.stringify(found) === JSON.stringify(w.found)) return
    const ofThis = ofCall(w.id)
    const previous = (await $.state.get({ plugin: 'cockpit', key: 'runs' })).value ?? []
    // A newly discovered append may already have written its header; starting now leaves it unknown, not the old run's.
    const nextCards = await cards($, found, w, previous)
    if (generation !== conversationGeneration) return
    w.found = found
    // Its task and end are read as the cards go in: the call may have returned, or its notice come, during the read.
    await updateFor(generation, guard => update($, runs, guard(list => {
      if (w.isDenied) return list
      const was = list.find(r => ofThis(r) && r.endedAt !== undefined)
      const end = w.ended
        ? { status: w.ended.status, endedAt: w.ended.at, exitCode: w.ended.exitCode }
        : was && { status: was.status, endedAt: was.endedAt, exitCode: was.exitCode, ...(was.guessed ? { guessed: true as const } : {}) }
      const next = nextCards.map(r => ({ ...taskOutput(r, w.outputPath), taskId: w.taskId, ...end }))
      return addCards(list.filter(r => !ofThis(r)), next)
    })))
  } finally {
    if (generation === conversationGeneration) w.isReading = false
  }
}
const reread = ($: EngineInterface, generation: number, w: Watch) =>
  (w.reading = w.reading.then(() => recheck($, generation, w)).catch(() => undefined))

// One shell call, and the cards for the runs it starts: one keeps the call's id and description, several are numbered.
type Call = { id: string; agentId?: string; description?: string; startedAt: number }
const sameOutput = (a?: string, b?: string) => a !== undefined && b !== undefined && outputKey(a) === outputKey(b)
const taskOutput = (r: Agent, path?: string): Agent =>
  !r.toCall || path === undefined || (r.family === 'codex' && r.shared) ? r : r.outputPath === undefined ? { ...r, outputPath: path } : { ...r, callOutputPath: path }
const readPath = (r: Agent) => (r.outputFileShared ? undefined : r.outputPath) ?? r.callOutputPath
const readFrom = (r: Agent, path: string) => sameOutput(path, r.outputPath) ? r.outputFrom ?? 0 : 0
async function outputStat($: EngineInterface, r: Agent, path: string) {
  try {
    return { path, ...await $.fs.stat(path) }
  } catch (e) {
    // A tee whose named file is absent can still have its separate captured output.
    if (r.callOutputPath === undefined || sameOutput(path, r.callOutputPath)) throw e
    return { path: r.callOutputPath, ...await $.fs.stat(r.callOutputPath) }
  }
}
// Keep fingerprints only: these windows may contain private text from another CLI's log.
const fingerprint = async (bytes: Uint8Array) =>
  'sha256:' + Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), b => b.toString(16).padStart(2, '0')).join('')
const readBytes = async ($: EngineInterface, path: string, offset: number, length: number) =>
  Uint8Array.from(atob((await $.fs.read(path, { as: 'bytes', offset, length })).base64), c => c.charCodeAt(0))
const readMark = ($: EngineInterface, path: string, from: number, window: 'head' | 'tail') => {
  const length = Math.min(window === 'head' ? 512 : 64, from)
  return readBytes($, path, window === 'head' ? 0 : from - length, length).then(fingerprint).catch(() => undefined)
}
async function appendStart($: EngineInterface, path: string, size: number, from: number, marks: Pick<Agent, 'outputMark' | 'outputHeadMark'>): Promise<number> {
  if (size < from) return 0
  if (from > 0) {
    const [tail, head] = await Promise.all([
      marks.outputMark === undefined ? undefined : readMark($, path, from, 'tail'),
      marks.outputHeadMark === undefined ? undefined : readMark($, path, from, 'head'),
    ])
    if ((tail !== undefined && tail !== marks.outputMark) || (head !== undefined && head !== marks.outputHeadMark)) return 0
  }
  return from
}

// Overlapping writers of one file cannot safely read that file again.
function addCards(list: Agent[], next: Agent[]): Agent[] {
  const shared = new Set<string>()
  const logShared = new Set<string>()
  for (const r of next) {
    if (r.endedAt !== undefined) continue
    for (const other of list) {
      if (other.endedAt === undefined && (sameOutput(r.logPath, other.logPath) || sameOutput(r.logPath, other.outputPath) || sameOutput(r.outputPath, other.logPath))) {
        logShared.add(r.id)
        logShared.add(other.id)
      }
      if (other.endedAt === undefined && sameOutput(r.outputPath, other.outputPath)) {
        shared.add(r.id)
        shared.add(other.id)
      }
    }
  }
  // A tee can still read its separate call output; suppress its shared named file while that output is not available.
  return protectLogOutputs([...list, ...next].map(r => shared.has(r.id)
    ? r.toCall ? { ...r, outputFileShared: true as const, outputSize: r.outputFileShared ? r.outputSize : undefined } : { ...r, outputShared: true as const }
    : r).map(r => logShared.has(r.id) ? { ...r, logShared: true as const } : r))
}
// A named Antigravity log is not another run's output, even if it was discovered after that run.
function protectLogOutputs(list: Agent[]): Agent[] {
  const logs = list.filter(r => r.logPath !== undefined)
  const overlaps = (r: Agent, o: Agent) => r.id !== o.id && (ofCall(r.id.replace(/:\d+$/, ''))(o) || (r.endedAt === undefined && o.endedAt === undefined))
  return list.map(r => {
    // Another run's card marked as sharing an Antigravity log keeps that protection after the log's run ends.
    const named = (r.logPath === undefined && r.logShared === true) || logs.some(o => overlaps(r, o) && sameOutput(o.logPath, r.outputPath))
    const captured = logs.some(o => overlaps(r, o) && sameOutput(o.logPath, r.callOutputPath))
    const logShared = r.logPath !== undefined && list.some(o => overlaps(r, o) && sameOutput(o.callOutputPath, r.logPath))
    if (!named && !captured && !logShared) return r
    const shares = captured || (named && !r.toCall)
    const own = shares ? { outputShared: true as const } : named ? { outputFileShared: true as const, outputSize: r.outputFileShared ? r.outputSize : undefined } : {}
    // A step read before the protection may hold the log's text.
    const fresh = (shares && !r.outputShared) || (!shares && named && !r.outputFileShared) ? { activity: undefined } : {}
    return { ...r, ...own, ...fresh, ...(logShared ? { logShared: true as const } : {}) }
  })
}
const cards = ($: EngineInterface, found: Found[], call: Call, previous: Agent[] = []): Promise<Agent[]> =>
  Promise.all(found.map(async (f, i) => {
    const type = f.family === 'codex' ? 'Codex' : f.family === 'antigravity' ? 'Antigravity' : 'Claude CLI'
    const id = found.length === 1 ? call.id : `${call.id}:${i + 1}`
    const was = previous.find(r => r.id === id && sameOutput(r.outputPath, f.output))
    const wasLog = previous.find(r => r.id === id && sameOutput(r.logPath, f.log))
    const outputFrom = f.append && f.output !== undefined && !found.some(g => sameOutput(g.log, f.output))
      ? was?.outputFrom ?? (await $.fs.stat(f.output).then(s => s.size, () => 0))
      : undefined
    const [outputMark, outputHeadMark] = outputFrom !== undefined && outputFrom > 0 && f.output !== undefined
      ? was?.outputFrom !== undefined
        ? [was.outputMark, was.outputHeadMark]
        : await Promise.all([readMark($, f.output, outputFrom, 'tail'), readMark($, f.output, outputFrom, 'head')])
      : []
    return {
      id,
      parentId: call.agentId,
      family: f.family,
      type,
      model: f.model,
      effort: f.effort,
      ...(f.family === 'antigravity' ? { launchModel: f.launchModel, launchEffort: f.launchEffort, launchSession: f.session } : {}),
      ...(f.family === 'codex' ? { sandbox: f.sandbox, bypassSandbox: f.bypassSandbox, approveForMe: f.approveForMe, resumeSession: f.resumeSession } : {}),
      label: (found.length === 1 && call.description ? firstLine(call.description) : (f.name ?? stem(f.output))) ?? `${type} run`,
      outputPath: f.output,
      ...(f.log ? { logPath: f.log } : {}),
      ...(wasLog?.logShared || (f.log && found.some(g => g !== f && (sameOutput(f.log, g.log) || (sameOutput(f.log, g.output) && !(f.conditional && g.conditional))))) ? { logShared: true as const } : {}),
      ...(f.family === 'antigravity' && f.log ? { activity: 'starting' } : {}),
      ...(outputFrom !== undefined ? { outputFrom } : {}),
      ...(outputMark !== undefined ? { outputMark } : {}),
      ...(outputHeadMark !== undefined ? { outputHeadMark } : {}),
      ...(f.toCall ? { toCall: true as const } : {}),
      ...(was?.outputFileShared && f.toCall ? { outputFileShared: true as const } : {}),
      ...(was?.outputShared || (was?.outputFileShared && !f.toCall) || (f.family === 'codex' && found.some(g => g !== f && g.family === 'codex' && sameOutput(f.output, g.output))) ? { outputShared: true as const } : {}),
      status: 'running',
      startedAt: call.startedAt,
      samples: [],
      ...(f.session ? { session: f.session } : {}),
      ...(f.resumable === false ? { resumable: false as const } : {}),
      ...(f.conditional && (f.output !== undefined || f.log !== undefined) ? { conditional: true as const } : {}),
      ...(found.filter(g => g.family === f.family).length > 1 ? { shared: true as const } : {}),
    }
  }))

// A shell call about to run: the runs its scripts start as they stand go on the map, and a call that runs scripts is
// watched, as it may write them itself.
type Start = { call: Call; watch?: Watch }
async function begin($: EngineInterface, generation: number, e: { tool_use_id: string; agentId?: string; description?: string; command: string; tool: Shell }, launchers: Launchers): Promise<Start | undefined> {
  const folder = await $.session.cwd().catch(() => cwd)
  const texts = new Map<string, string | undefined>()
  const found = await findRuns(e.command, folder, async path => {
    const text = await $.fs.read(path, { length: SCRIPT }).catch(() => undefined)
    // A program started as ./x, which findRuns skips, is not watched.
    if (!text?.includes('\0')) texts.set(path, text)
    return text
  }, e.tool, launchers).catch((): Found[] => [])
  if (generation !== conversationGeneration) return
  for (const w of watches)
    for (const [path, text] of texts)
      if (w.texts.has(path) && !w.frozen.has(path)) {
        w.frozen.add(path)
        if (text !== undefined) w.texts.set(path, text)
      }
  if (found.length === 0 && texts.size === 0) return undefined
  const call: Call = { id: e.tool_use_id, agentId: e.agentId, description: e.description, startedAt: await $.clock.now() }
  if (found.length > 0) {
    const next = await cards($, found, call)
    await updateFor(generation, guard => update($, runs, guard(list => addCards(list, next))))
  }
  if (generation !== conversationGeneration) return
  if (texts.size === 0) return { call }
  const watch: Watch = { ...call, command: e.command, cwd: folder, tool: e.tool, launchers, texts, frozen: new Set(), found, nextAt: call.startedAt + TICK, reading: Promise.resolve(), isReading: false }
  watches.push(watch)
  return { call, watch }
}

// The call has run: a background run takes its task, a foreground one ends with the call once its scripts were read a
// last time.
async function finish($: EngineInterface, generation: number, { call, watch }: Start, result: { result?: unknown; deny?: unknown; isError?: boolean }) {
  if (generation !== conversationGeneration) return
  const ofThis = ofCall(call.id)
  if (result.deny !== undefined) {
    if (watch) {
      watch.isDenied = true
      unwatch(watch)
    }
    return updateFor(generation, guard => update($, runs, guard(list => list.filter(r => !ofThis(r)))))
  }
  const out = result.result as { backgroundTaskId?: string; backgroundOutputPath?: string; stdout?: unknown; stderr?: unknown } | undefined
  const now = await $.clock.now()
  if (generation !== conversationGeneration) return
  if (out?.backgroundTaskId) {
    const { backgroundTaskId: taskId, backgroundOutputPath } = out
    if (watch) Object.assign(watch, { taskId, outputPath: backgroundOutputPath })
    // Only a sole Codex card may take the task output; multiple runs keep their own named files.
    return updateFor(generation, guard => update($, runs, guard(list =>
      protectLogOutputs(list.map(r => ofThis(r) ? { ...taskOutput(r, backgroundOutputPath), taskId } : r)),
    )))
  }
  if (watch) {
    unwatch(watch)
    await reread($, generation, watch)
    if (generation !== conversationGeneration) return
  }
  // Only a call with one Codex run may attribute its shown header. A named, unshared file written by that run
  // takes precedence when it has a session header; the combined output can contain other commands' headers.
  const shown = [out?.stderr, out?.stdout].filter((s): s is string => typeof s === 'string').join('\n')
  const head = shown.includes('session id:') ? codexHeader(shown) : {}
  const mine = ((await $.state.get({ plugin: 'cockpit', key: 'runs' })).value ?? []).filter(r => ofThis(r) && r.family === 'codex')
  const candidate = mine.length === 1 && mine[0]?.toCall ? mine[0] : undefined
  let own: ReturnType<typeof codexHeader> | undefined
  if (candidate?.outputPath !== undefined && !candidate.outputFileShared && !candidate.outputShared) {
    const path = candidate.outputPath
    const stat = await $.fs.stat(path).catch(() => undefined)
    if (stat && stat.mtimeMs >= candidate.startedAt && stat.mtimeMs <= now + SKEW) {
      const offset = await appendStart($, path, stat.size, candidate.outputFrom ?? 0, candidate)
      own = codexHeader(await $.fs.read(path, { offset, length: HEAD }).catch(() => ''))
    }
  }
  await updateFor(generation, guard => update($, runs, guard(list => {
    const mine = list.filter(r => ofThis(r) && r.family === 'codex')
    const only = mine.length === 1 && mine[0]?.toCall ? mine[0] : undefined
    return endRun(ofThis, result.isError ? 'failed' : 'completed', now)(list.map(r => {
      if (r !== only) return r
      // The read may have overlapped a new writer: a now-shared file no longer belongs to this run alone.
      const preferred = own?.session !== undefined && candidate !== undefined && r.id === candidate.id && sameOutput(r.outputPath, candidate.outputPath) && !r.outputFileShared && !r.outputShared ? own : head
      if (preferred.session === undefined) return r
      // A session file linked by an earlier header belongs to that session, not the one the selected header names.
      return withHeader(r.session === preferred.session ? r : { ...r, sessionPath: undefined, sessionSize: undefined }, preferred)
    }))
  })))
  await confirm($, generation)
}

// What makes a card the same run as when its output was read.
const sameRun = (r?: Agent) => (r ? [r.family, r.logPath, r.logShared, r.launchModel, r.launchEffort, r.launchSession, r.resolvedModel, r.outputPath, r.callOutputPath, r.outputFrom, r.outputMark, r.outputHeadMark, r.toCall, r.outputFileShared, r.outputShared, r.model, r.effort, r.session, r.resumeSession, r.sandbox, r.bypassSandbox, r.approveForMe].join('|') : '')

// A run in a branch that may not have run: its output written while its call ran shows it ran; a call that ended
// without that never started it. Where a Codex run and a Claude CLI run of one call write the same file, its start says
// which ran. Each file is read once a pass, so runs that share it are decided alike; branches of one family there both
// show. A call's end decides its runs at once, before a later call can write the same file.
async function confirm($: EngineInterface, generation: number) {
  if (generation !== conversationGeneration) return
  const list = (await $.state.get({ plugin: 'cockpit', key: 'runs' })).value ?? []
  const decided = new Map<string, { same: string; ran: boolean }>()
  const times = new Map<string, Promise<{ mtimeMs: number; size: number } | undefined>>()
  const heads = new Map<string, Promise<string | undefined>>()
  const checked = new Map<string, { same: string; from: number; offset: number }>()
  const startOf = async (r: Agent, path: string, size: number) => {
    const previous = checked.get(r.id)
    if (previous !== undefined) return previous.offset
    const from = sameOutput(r.outputPath, path) ? r.outputFrom ?? 0 : 0
    const offset = await appendStart($, path, size, from, r)
    checked.set(r.id, { same: sameRun(r), from, offset })
    return offset
  }
  const branchPath = (r: Agent) => r.logPath ?? r.outputPath
  for (const r of list.filter(r => r.conditional)) {
    const path = branchPath(r) ?? ''
    const file = outputKey(path)
    if (!times.has(file)) times.set(file, $.fs.stat(path).catch(() => undefined))
    const stat = await times.get(file)
    const at = stat?.mtimeMs
    const written = at !== undefined && at >= r.startedAt - SKEW && (r.endedAt === undefined || at <= r.endedAt + SKEW)
    const call = ofCall(r.id.replace(/:\d+$/, ''))
    const writers = list.filter(o => sameOutput(branchPath(o), path) && call(o))
    // An appended fallback cannot be classified by the preceding, unconditional writer's header.
    const outsideAppend = sameOutput(r.outputPath, path) && r.outputFrom !== undefined && writers.some(o => !o.conditional && o.family !== r.family)
    if (!written || stat === undefined || outsideAppend || !writers.some(o => o.family !== r.family)) {
      if (written || r.endedAt !== undefined) decided.set(r.id, { same: sameRun(r), ran: written })
      continue
    }
    // A truncate arm cannot claim an old header if an append arm's original marks are still present. Both arms
    // classify the bytes written during this call; distinct observed append offsets must agree to classify a truncate arm.
    const sources = sameOutput(r.outputPath, path) && r.outputFrom !== undefined ? [r] : writers.filter(o => sameOutput(o.outputPath, path) && (o.outputFrom === 0 || o.outputMark !== undefined || o.outputHeadMark !== undefined))
    const offsets = new Set(await Promise.all(sources.map(o => startOf(o, path, stat.size))))
    if (offsets.size > 1) continue
    const offset = offsets.values().next().value ?? 0
    const key = JSON.stringify([file, offset])
    if (!heads.has(key)) heads.set(key, $.fs.read(path, { offset, length: HEAD }).catch(() => undefined))
    const head = await heads.get(key)
    const family = head === undefined ? undefined : sharedLogFamily(head, r.endedAt !== undefined, writers.map(o => o.family))
    // The other family's text from a run outside the branches says nothing of this one, which may still run after it
    // (a fallback): it waits for the call's end, when the log holds the last writer's text.
    const isOutside = r.endedAt === undefined && list.some(o => !o.conditional && o.family === family && sameOutput(branchPath(o), path) && call(o))
    if (family !== undefined && (family === r.family || !isOutside)) decided.set(r.id, { same: sameRun(r), ran: family === r.family })
  }
  if (decided.size === 0 && ![...checked.values()].some(c => c.offset !== c.from)) return
  // A card replaced meanwhile (another run, file, model or effort under the same id) waits for the next pass.
  await updateFor(generation, guard => update($, runs, guard(now =>
    now.flatMap(r => {
      const same = sameRun(r)
      const c = checked.get(r.id)
      const card = c?.same === same && c.offset !== c.from ? { ...r, outputFrom: 0, outputMark: undefined, outputHeadMark: undefined } : r
      const d = decided.get(r.id)
      if (!r.conditional || d === undefined || d.same !== same) return [card]
      const { conditional: _, ...sure } = card
      return d.ran ? [sure] : []
    }),
  )))
}

// A running run: a background Codex run's output file first, for the model, effort and session its header names and
// its latest step, read again if a retry started it over; then, once its session is known, its own session file (not
// for a run that shares its call with another of its family). A Claude CLI run without a known session writes its
// answer only at the end, so its file says nothing while it runs.
async function watchRun($: EngineInterface, generation: number, r: Agent): Promise<Agent> {
  const output = readPath(r)
  if (r.family === 'antigravity') {
    if (!r.logPath || r.logShared || readingLogs.has(logKey(r))) return r
    if (r.endedAt !== undefined) {
      const v = version(r)
      return r.endedAt < loadedAt || settled.has(v) || settling.has(v) ? r : settle($, generation, r)
    }
    return watchAntigravity($, generation, r, r.logPath)
  }
  if (r.endedAt !== undefined) {
    const v = version(r)
    const readable = r.session !== undefined || (r.family === 'codex' && !r.outputShared && output !== undefined)
    return r.endedAt < loadedAt || settled.has(v) || settling.has(v) || !readable ? r : settle($, generation, r)
  }
  const card = r.family === 'codex' && !r.outputShared && output !== undefined ? await watchOutput($, r, output) : r
  if (card.session === undefined || card.resumable === false || card.shared) return card
  // A retry whose header names another session leaves the file of the session before. A session file that cannot be
  // found or read yet leaves what the output said; the next tick tries again.
  const { sessionPath: was, sessionSize: _, ...rest } = card
  const path = (card.session === r.session ? was : undefined) ?? (await sessionFile($, card.family, card.session).catch(() => undefined))
  if (path === undefined) return was === undefined ? card : rest
  const linked = path === was ? card : { ...rest, sessionPath: path }
  return watchSession($, generation, linked, path).catch(() => linked)
}
// Per-card read cursors stay in memory, not in rendered state. The incomplete last record is reread, not stored.
type LogCursor = { size: number; mtime: number; offset: number; head: string; parsed: AntigravityLog }
const logCursors = new Map<string, LogCursor>()
const readingLogs = new Set<string>()
const logKey = (r: Agent) => JSON.stringify([r.id, r.startedAt, r.logPath, r.launchModel, r.launchEffort, r.launchSession])
async function watchAntigravity($: EngineInterface, generation: number, r: Agent, path: string): Promise<Agent> {
  const key = logKey(r)
  readingLogs.add(key)
  try {
    const { size, mtimeMs } = await $.fs.stat(path)
    if (generation !== conversationGeneration) return r
    if (mtimeMs < r.startedAt - SKEW || mtimeMs > (r.endedAt ?? Infinity) + SKEW) return r
    let cursor = logCursors.get(key)
    if (!cursor || size !== cursor.size || mtimeMs !== cursor.mtime || (r.endedAt !== undefined && cursor.offset < size)) {
      const head = await readBytes($, path, 0, Math.min(512, size))
      // A log that shrank, was rewritten at its size, or changed its first bytes is read again from the start.
      if (cursor && (size < cursor.size || (size === cursor.size && mtimeMs !== cursor.mtime) || await fingerprint(head.subarray(0, Math.min(512, cursor.size))) !== cursor.head)) cursor = undefined
      const from = cursor?.offset ?? 0
      const added: Uint8Array[] = []
      let length = 0
      for (let at = from; at < size;) {
        const bytes = await readBytes($, path, at, Math.min(1_048_576, size - at))
        if (bytes.length === 0) break
        added.push(bytes)
        length += bytes.length
        at += bytes.length
      }
      const bytes = new Uint8Array(length)
      let at = 0
      for (const part of added) { bytes.set(part, at); at += part.length }
      const complete = r.endedAt === undefined ? bytes.lastIndexOf(10) + 1 : bytes.length
      const parsed = antigravityLog(new TextDecoder().decode(bytes.subarray(0, complete)), cursor?.parsed)
      cursor = { size, mtime: mtimeMs, offset: from + complete, head: await fingerprint(head), parsed }
      if (generation !== conversationGeneration) return r
      logCursors.set(key, cursor)
    }
    const { model, effort } = antigravityModel(r.launchModel, r.launchEffort)
    const parsed = cursor.parsed
    const next = { model: model ?? parsed.model, effort: effort ?? parsed.effort, session: parsed.session ?? r.launchSession, resolvedModel: r.launchModel === undefined ? parsed.resolvedModel : undefined, activity: parsed.activity }
    return (Object.keys(next) as (keyof typeof next)[]).every(k => r[k] === next[k]) ? r : { ...r, ...next }
  } finally {
    if (generation === conversationGeneration) readingLogs.delete(key)
  }
}
async function watchOutput($: EngineInterface, r: Agent, outputPath: string): Promise<Agent> {
  const { path, size, mtimeMs } = await outputStat($, r, outputPath)
  if (mtimeMs < r.startedAt - SKEW) return r
  const from = readFrom(r, path)
  const start = await appendStart($, path, size, from, r)
  if (start === from && (size === r.outputSize || size <= start)) return r
  if (start !== from) r = { ...r, outputFrom: 0, outputMark: undefined, outputHeadMark: undefined }
  if (size === 0) return { ...r, outputSize: sameOutput(path, outputPath) ? size : undefined }
  // The header is in the first few hundred bytes, read whenever the file changed: a retry may have started it over
  // with another session. The header of the session the card has is not applied again once that session's file is
  // linked, so a model the file named since stays; the file logs a resume on another model as a turn of its own.
  const head = codexHeader(await $.fs.read(path, { offset: start, length: HEAD }))
  const card = head.session !== undefined && head.session === r.session && r.sessionPath !== undefined ? r : withHeader(r, head)
  const offset = Math.max(start, size - TAIL)
  const activity = codexActivity(await $.fs.read(path, { offset, length: size - offset })) ?? r.activity
  return { ...card, activity, outputSize: sameOutput(path, outputPath) ? size : undefined }
}

// A running run's session file: its model, effort and latest step from the file's end, read when it grew.
async function watchSession($: EngineInterface, generation: number, r: Agent, path: string): Promise<Agent> {
  const { size } = await $.fs.stat(path)
  if (size === r.sessionSize) return r
  const read = await readSession($, generation, r, path, size)
  return { ...read.card, activity: read.activity ?? r.activity, sessionSize: size }
}

// The engine caps each read at 4 MiB. A long run can put its first request and preceding total beyond that tail.
async function codexCountsByRanges($: EngineInterface, path: string, size: number) {
  const counts: string[] = []
  let carry = ''
  for (let offset = 0; offset < size; offset += BACK) {
    const text = carry + await $.fs.read(path, { offset, length: Math.min(BACK, size - offset) })
    const lines = text.split('\n')
    carry = lines.pop() ?? ''
    for (const line of lines) if (line.includes('"token_count"')) counts.push(line)
  }
  if (carry.includes('"token_count"')) counts.push(carry)
  return counts.join('\n')
}
// What the run's own records in its session file say: those written while it ran. A Claude CLI run's model is the
// one its answers name; an alias it was launched with (`opus`) is no other model, and a context suffix it was launched
// with (`opus[1m]`), which the answers leave out, stays on the model they name. A finished run's read goes further
// back while it finds no model, up to BACK bytes: a CLI can write a large record after the answer (a Claude CLI
// attachment of over 100 KB).
async function readSession($: EngineInterface, generation: number, r: Agent, path: string, size: number) {
  for (let length = ROLLOUT; ; length *= 4) {
    const offset = Math.max(0, size - length)
    const text = await $.fs.read(path, { offset, length: size - offset })
    const until = r.endedAt ?? Infinity
    const { model, effort, activity, isPastStart } = sessionTail(r.family === 'codex' ? 'codex' : 'claude', text, r.startedAt, until)
    let use = r.family === 'codex' ? codexRunUsage(text, r.startedAt, until, offset === 0) : undefined
    if (use && offset > 0 && (!use.baseline || (r.resumeSession && !use.lastRequest && !use.previousRequest))) {
      if (length < BACK) continue
      use = codexRunUsage(await codexCountsByRanges($, path, size), r.startedAt, until, true)
    }
    if (model === undefined && r.endedAt !== undefined && offset > 0 && length < BACK && !isPastStart) continue
    const suffix = r.model?.match(/\[[^\]]*\]$/)?.[0] ?? ''
    if (r.family !== 'codex') return { card: { ...r, model: model === undefined ? r.model : model + suffix }, activity }
    let request: Pick<Agent, 'lastAt' | 'contextTokens'> = use?.lastRequest ?? {}
    if (r.resumeSession && r.session === r.resumeSession && isCurrent(generation)) {
      const past = (await currentCards($)).filter(a => a.family === 'codex' && a.id !== r.id && a.session === r.resumeSession
        && a.resumable !== false && isEnded(a) && a.endedAt !== undefined && a.endedAt <= r.startedAt)
        .sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))[0]
      if (!use?.lastRequest) request = use?.previousRequest ?? { lastAt: past?.lastAt, contextTokens: past?.contextTokens }
      if (use?.first && past && isCurrent(generation)) {
        const { at, cacheRead } = use.first
        const session = await $.session.id()
        if (isCurrent(generation)) await recordSavings($, { id: `${session}/reuse/${r.id}`, at, session, kind: 'reuse',
          family: 'codex', agent: past.id, model: model ?? r.model ?? '', cacheRead, cacheWrite: 0 }).catch(() => undefined)
      }
    }
    return { card: { ...withHeader(r, { model, effort }), tokens: use?.tokens, ...request }, activity }
  }
}

// A finished run is read once per version of its card: once the map took a read of it, or after FAILS reads
// that failed. In flight it is not read again. A run that ended before the module loaded (a reload, or a newer
// version) keeps what the map had of it: its output file may hold a later run's by now.
const version = (r: Agent) => `${r.id}|${sameRun(r)}`
const settled = new Set<string>()
const settling = new Set<string>()
const failed = new Map<string, number>()
const FAILS = 3
// When session.start ran in this module; until then no finished run is read.
let loadedAt = Infinity
// A finished run: a Codex run's header if no tick read one, then its session file: the model and effort it ran on and,
// for a Codex run, its last model request while it ran. A session a tick read is kept: once the run ended, a later call
// may write the same output file.
async function settle($: EngineInterface, generation: number, r: Agent): Promise<Agent> {
  const v = version(r)
  settling.add(v)
  let done = r
  try {
    if (r.family === 'antigravity') {
      const card = await watchAntigravity($, generation, r, r.logPath!)
      if (generation === conversationGeneration && card === r) settled.add(v)
      return card
    }
    const output = readPath(r)
    if (r.session === undefined && r.family === 'codex' && !r.outputShared && output !== undefined) {
      const { path, size, mtimeMs } = await outputStat($, r, output)
      if (generation !== conversationGeneration) return r
      if (mtimeMs < r.startedAt - SKEW) {
        settled.add(v)
        return done
      }
      const from = readFrom(r, path)
      const start = await appendStart($, path, size, from, r)
      if (start !== from) done = { ...done, outputFrom: 0, outputMark: undefined, outputHeadMark: undefined }
      done = withHeader(done, codexHeader(await $.fs.read(path, { offset: start, length: HEAD })))
    }
    if (generation !== conversationGeneration) return r
    if (done.session === undefined || done.resumable === false || done.shared) {
      settled.add(v)
      return done
    }
    const path = done.sessionPath ?? (await sessionFile($, done.family, done.session))
    // Not there yet: a failed read, tried again as one is.
    if (path === undefined) throw new Error(`no session file for ${done.session}`)
    return (await readSession($, generation, { ...done, sessionPath: path }, path, (await $.fs.stat(path)).size)).card
  } catch (e) {
    if (generation !== conversationGeneration) return r
    // A failed read is tried again on the next ticks, FAILS times in all; then the card keeps what was read.
    const n = (failed.get(v) ?? 0) + 1
    failed.set(v, n)
    if (n < FAILS) throw e
    settled.add(v)
    return done
  } finally {
    if (generation === conversationGeneration) settling.delete(v)
  }
}

// How much of a session file's end is read for its model, effort, latest step and last token count.
const ROLLOUT = 65_536
// How far back a finished run's read goes for its model.
const BACK = 4 * 1_048_576
const home = async ($: EngineInterface) => (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME'))
const codexHome = async ($: EngineInterface) => (await $.env.get('CODEX_HOME')) ?? `${await home($)}/.codex`
const dayDir = (root: string, d: Date) => `${root}/sessions/${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`

// A session's own file, found by its id alone. Codex writes CODEX_HOME/sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl in
// the folder of the local day it started, which its id (a UUIDv7) carries: a resumed session goes on in the file it
// started. The Claude CLI writes <config>/projects/<the folder it ran in>/<id>.jsonl.
async function sessionFile($: EngineInterface, family: Agent['family'], id: string): Promise<string | undefined> {
  if (!UUID.test(id) || family === 'antigravity') return undefined
  if (family === 'codex') {
    const started = sessionStart(id)
    if (started === undefined) return undefined
    const dir = dayDir(await codexHome($), new Date(started))
    const file = (await $.fs.list(dir).catch(() => [])).find(f => f.name.endsWith(`-${id}.jsonl`))
    return file && `${dir}/${file.name}`
  }
  const root = `${(await $.env.get('CLAUDE_CONFIG_DIR')) ?? `${await home($)}/.claude`}/projects`
  for (const d of await $.fs.list(root).catch(() => [])) {
    const path = `${root}/${d.name}/${id}.jsonl`
    if (d.kind === 'dir' && (await $.fs.exists(path).catch(() => false))) return path
  }
  return undefined
}

// Rereads the session's figures, its agents and its Codex runs' output, writes what changed, and sends the cache toast once per expiry.
async function refresh($: EngineInterface, generation: number, readPct?: number) {
  if (generation !== conversationGeneration) return
  const reading = last
  const now = await $.clock.now()
  if (generation !== conversationGeneration) return
  const isWindowDue = now - windowReadAt >= MINUTE
  if (isWindowDue) windowReadAt = now
  const usage = await $.session.usage(isWindowDue ? { breakdown: 'summary' } : undefined).catch(() => undefined)
  const b = usage?.context.breakdown
  const old = (await $.state.get({ plugin: 'cockpit', key: 'gauges' })).value ?? null
  const liveCache = usage?.promptCache
  const heldCache = await $.state.get(cacheRef)
  const saved = restoreCache(heldCache.value, now)
  const kept = liveCache || (old?.cache && !old.keptCache) ? undefined : saved
  const g: Gauges = {
    model: await $.session.model().catch(() => old?.model ?? ''),
    cache: liveCache ?? (kept ? { ttl: kept.ttl, expiresAt: kept.expiresAt, isWarm: (kept.expiresAt ?? 0) > now } : old?.keptCache ? null : old?.cache ?? null),
    keptCache: kept,
    readPct: readPct ?? old?.readPct,
    contextTokens: usage?.context.tokens ?? old?.contextTokens,
    contextWindow: b?.rawMaxTokens ?? old?.contextWindow ?? usage?.context.window,
    compactAt: b === undefined ? old?.compactAt : b.isAutoCompactEnabled ? b.autoCompactThreshold : null,
    limits: usage?.rateLimits.map(({ kind, percentUsed, resetsAt }) => ({ kind, percentUsed, resetsAt })) ?? old?.limits ?? [],
  }
  if (generation !== conversationGeneration) return
  const gaugesJson = JSON.stringify(g)
  if (gaugesJson !== reading.gauges) {
    reading.gauges = gaugesJson
    await updateFor(generation, guard => update($, gauges, guard<Gauges | null>(() => g)))
  }
  if (generation !== conversationGeneration) return
  if (liveCache) {
    const { expiresAt, ttl } = liveCache
    const tokens = liveCache.recacheTokens ?? g.contextTokens
    // The engine can still report the original expiry after a fork renewed it.
    const requestAt = expiresAt === undefined ? saved?.requestAt ?? now : expiresAt - LIFETIME[ttl]
    const keepRenewal = saved?.idleSince !== undefined && saved.ttl === ttl && requestAt < saved.requestAt
      && expiresAt === old?.cache?.expiresAt
    // The engine reports a ping's renewal a few milliseconds after cockpit's own time: the same idle stretch, so it keeps its pings.
    const w = (await $.state.get({ plugin: 'cockpit', key: 'warm' })).value ?? IDLE
    const isSameIdle = !w.busy && (w.idleSince ?? saved?.stretch?.idleSince) === saved?.stretch?.idleSince
    const record = keepRenewal ? { ...saved, tokens } : { expiresAt, ttl, requestAt, tokens,
      ...(saved?.stretch && saved.ttl === ttl && (isSameIdle || saved.requestAt === requestAt) ? { stretch: saved.stretch } : {}) }
    if (!saved || record.requestAt !== saved.requestAt || record.expiresAt !== saved.expiresAt || record.ttl !== saved.ttl || record.tokens !== saved.tokens)
      await saveCache($, generation, heldCache, record).catch(() => undefined)
  }
  const m = Math.floor(now / MINUTE)
  if ((await $.state.get({ plugin: 'cockpit', key: 'minute' })).value !== m)
    await updateFor(generation, guard => update($, minute, guard(() => m)))

  const listed = await $.agent.list().catch(() => [])
  const prev: Agent[] = (await $.state.get({ plugin: 'cockpit', key: 'agents' })).value ?? []
  if (generation !== conversationGeneration) return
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
      ...agentUsage(a, g.cache?.ttl),
    }
  })
  // An agent gone from the engine's list stays as finished.
  const gone = prev
    .filter(p => !listed.some(a => a.id === p.id))
    .map(p => ({ ...p, endedAt: p.endedAt ?? now, status: ENDED.has(p.status) ? p.status : 'completed' }))
  const next = keepFinished([...fresh, ...gone])
  const agentsJson = JSON.stringify(next)
  const changedAgents = agentsJson !== reading.agents
  if (changedAgents) {
    reading.agents = agentsJson
    await updateFor(generation, guard => update($, agents, guard(() => next)))
  }

  // Watched calls' scripts, read once a tick at most (other events refresh too) and not while a read is in flight. A
  // background call past LATE is let go unread once no read is in flight, so its notice still finds it until then; a
  // foreground one waits for its return and its last read.
  for (const w of [...watches]) {
    if (generation !== conversationGeneration) return
    if (w.isReading || now < w.nextAt) continue
    if (now - w.startedAt >= LATE) {
      if (w.taskId !== undefined) unwatch(w)
      continue
    }
    w.nextAt = now + TICK
    await reread($, generation, w)
  }

  await confirm($, generation)
  const { value: allRuns = [], version: runVersion } = await $.state.get({ plugin: 'cockpit', key: 'runs' })
  if (generation !== conversationGeneration) return
  const held = allRuns.filter(r => !r.conditional)
  const logKeys = new Set(held.filter(r => r.family === 'antigravity' && r.logPath && !r.logShared && (r.endedAt === undefined || (r.endedAt >= loadedAt && !settled.has(version(r))))).map(logKey))
  for (const key of logCursors.keys()) if (!logKeys.has(key) && !readingLogs.has(key)) logCursors.delete(key)
  const watched = await Promise.all(held.map(r => watchRun($, generation, r).catch(() => r)))
  if (generation !== conversationGeneration) return
  const seen = new Map(watched.flatMap((r, i) => (r === held[i] ? [] : [[r.id, { read: r, from: sameRun(held[i]), isFinal: held[i]?.endedAt !== undefined }] as const])))
  // A card takes only what its files said; the rest (its task, its end) may have changed meanwhile. A card replaced
  // during the read (another run, file, model or effort under the same id) takes nothing from it.
  const changedRuns = seen.size !== 0 || keepFinished(allRuns).length !== allRuns.length
  if (changedRuns) await updateFor(generation, guard => update($, runs, guard(list => {
    const kept = keepFinished(
      list.map(r => {
        const w = seen.get(r.id)
        if (w?.from !== sameRun(r)) return r
        if (r.family === 'antigravity') {
          if (r.endedAt !== undefined && !w.isFinal) return r
          const { model, effort, session, resolvedModel, activity } = w.read
          const card = { ...r, model, effort, session, resolvedModel, activity }
          if (r.endedAt !== undefined) settled.add(version(r)).add(version(card))
          return card
        }
        const { model, effort, session, asked, lastAt, contextTokens, tokens } = w.read
        const { asked: _, sessionPath: _linked, ...was } = r
        const heard = { ...was, model, effort, tokens, outputFrom: w.read.outputFrom, outputMark: w.read.outputMark, outputHeadMark: w.read.outputHeadMark, ...(session ? { session } : {}), ...(asked ? { asked } : {}), ...(w.read.sessionPath ? { sessionPath: w.read.sessionPath } : {}) }
        if (r.endedAt === undefined) return { ...heard, activity: w.read.activity, outputSize: w.read.outputSize, sessionSize: w.read.sessionSize }
        // A read begun while it ran, ended meanwhile, may hold what was written after its end: the next tick gives it
        // its finished read, bounded by that end.
        if (!w.isFinal) return r
        // A finished card took its one read: neither it nor what it becomes is read again.
        const taken = { ...heard, ...(lastAt !== undefined ? { lastAt } : {}), ...(contextTokens !== undefined ? { contextTokens } : {}) }
        settled.add(version(r)).add(version(taken))
        return taken
      }),
    )
    return seen.size === 0 && kept.length === list.length ? list : kept
  })))
  if (generation !== conversationGeneration) return
  if (changedAgents || changedRuns || runVersion !== reading.runsVersion) {
    const savedVersion = await saveMap($, generation).then(() => runVersion, () => -1)
    if (generation !== conversationGeneration) return
    reading.runsVersion = savedVersion
  }

  // Keep warm: follow the computer's switch (another session may have flipped it), and ping when one is due.
  const isOn = (await $.store.get(SWITCH)) === true
  if (((await $.state.get({ plugin: 'cockpit', key: 'keepWarm' })).value ?? false) !== isOn)
    await updateFor(generation, guard => update($, keepWarm, guard(() => isOn)))
  const w = (await $.state.get({ plugin: 'cockpit', key: 'warm' })).value ?? IDLE
  if (generation !== conversationGeneration) return
  const plan = planWarm(g, { ...w, idleSince: w.idleSince ?? saved?.stretch?.idleSince ?? saved?.idleSince }, now)
  if (!w.busy) await rememberStretch($, generation, w, now, isOn ? plan : undefined).catch(() => undefined)
  if (isOn && pingDue(plan, w, now) && 'expiry' in plan) void ping($, generation, plan.expiry, g).catch(() => undefined)

  // The toast warns of an expiry nothing will prevent; a planned ping prevents it.
  const shown = keptCache(g.cache, w)
  const at = shown?.expiresAt
  if (isOn && 'at' in plan) return
  if (at === undefined || !toastDue(shown, now, (await $.state.get({ plugin: 'cockpit', key: 'warnedFor' })).value)) return
  await updateFor(generation, guard => update($, warnedFor, guard<number | null>(() => at)))
  if (generation !== conversationGeneration) return
  $.ui.toast(`The prompt cache expires at ${clockTime(at)}, in ${Math.ceil((at - now) / MINUTE)} min`)
}

async function changeStretch($: EngineInterface, generation: number, now: number,
  change: (saved: KeptCache) => KeptCache | undefined) {
  for (let attempt = 0; attempt < 16 && isCurrent(generation); attempt++) {
    const held = await $.state.get(cacheRef)
    const saved = restoreCache(held.value, now)
    const next = saved && change(saved)
    if (!next || JSON.stringify(held.value) === JSON.stringify(next) || !isCurrent(generation)) return
    if ((await $.state.set(cacheRef, next, { lasts: 'transcript', ifVersion: held.version })).isSet) return
  }
}

async function rememberStretch($: EngineInterface, generation: number, w: Warm, now: number, plan?: ReturnType<typeof warmPlan>) {
  const why = plan && 'why' in plan ? plan.why : undefined
  const plannedExpiry = plan && 'expiry' in plan ? plan.expiry : undefined
  // There may be no cache record yet in a resumed conversation.
  if (why !== undefined && why !== w.why)
    await updateFor(generation, guard => update($, warm, guard(current =>
      current.busy || current.idleSince !== w.idleSince ? current : { ...current, why })))
  await changeStretch($, generation, now, saved => {
    const idleSince = w.idleSince ?? saved.stretch?.idleSince ?? saved.idleSince ?? saved.requestAt
    const prior = saved.stretch?.idleSince === idleSince ? saved.stretch : undefined
    const stretch: Stretch = { idleSince, pings: prior?.renewals === undefined ? 0 : prior.pings,
      renewals: prior?.renewals ?? 0, pingUsd: prior?.pingUsd,
      plannedExpiry: plannedExpiry ?? prior?.plannedExpiry, stopped: w.stopped ?? prior?.stopped, why: why ?? w.why ?? prior?.why }
    return { ...saved, stretch }
  })
}

// One keep-warm ping: a fork over the session's transcript reads the cached prefix, which renews it, and adds nothing to the chat.
async function ping($: EngineInterface, generation: number, expiry: number, g: Gauges) {
  if (generation !== conversationGeneration || pinging || g.cache === null) return
  const { ttl } = g.cache
  pinging = true
  let event: ReturnType<typeof pingEvent> | undefined
  try {
    const [start, session] = await Promise.all([$.clock.now(), $.session.id().catch(() => undefined)])
    const marked = await updateFor(generation, guard => update($, warm, guard(w => ({ ...w, pingedFor: expiry }))))
    if (!marked || !isCurrent(generation)) return
    const idleSince = idleStart(g, marked) ?? restoreCache((await $.state.get(cacheRef)).value, start)?.stretch?.idleSince
    if (!isCurrent(generation)) return
    const base = session === undefined ? undefined : { id: `${session}/ping/${expiry}/${start}`, at: start, session, model: g.model }
    if (base) event = pingEvent(base, ttl, undefined, false)
    // No effort named: a level of its own would make the fork write the whole conversation to the cache again.
    const r = await $.model.fork({ prompt: KEEP_ALIVE })
    const u = 'usage' in r ? r.usage : undefined
    const waiting = !r.isAnswered && r.reason === 'nothing-to-fork'
    const aborted = !r.isAnswered && r.reason === 'aborted'
    const sent = r.isAnswered || r.reason === 'empty-reply' || (u !== undefined &&
      (u.input_tokens + u.output_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens > 0))
    const held = !aborted && u !== undefined && pingHeld(u)
    if (base) event = pingEvent(base, ttl, u, held, sent)
    if (!isCurrent(generation)) return
    // A ping that misses writes the conversation to the cache again, which renews it too. Two in a row: pings don't help here.
    const missed = !held && !aborted && u !== undefined && u.cache_creation_input_tokens > 0
    const renewed = held || missed
    const expired = renewed ? start + LIFETIME[ttl] : undefined
    const stopped = missed && marked.missed ? pausedFor('two missed pings')
      : renewed || waiting || aborted ? undefined : pausedFor(`a ping failed${r.isAnswered ? '' : ` (${r.reason})`}`)
    // A turn may have started meanwhile: the renewal still stands, but the count and the pause belong to an idle stretch that is over.
    const w = await updateFor(generation, guard => update($, warm, guard(w => ({ ...w,
      ...(expired !== undefined ? { renewed: { at: start, until: expired } } : {}),
      ...(w.idleSince !== marked.idleSince ? {} : {
        ...(expired !== undefined && !w.busy ? { pings: w.pings + 1, missed } : {}),
        ...(stopped && !w.busy ? { stopped } : {}),
        ...(waiting ? { waitingForTurn: true as const } : {}),
      }),
    }))))
    if (!w) return
    if (idleSince === undefined) return
    const cost = event?.usd
    const takePing = (s?: Stretch): Stretch => ({ idleSince, pings: (s?.renewals === undefined ? 0 : s.pings) + Number(sent),
      renewals: (s?.renewals ?? 0) + Number(sent && renewed),
      pingUsd: cost === undefined ? s?.pingUsd : (s?.pingUsd ?? 0) + cost,
      plannedExpiry: stopped || waiting ? undefined : expired ?? s?.plannedExpiry, stopped: stopped ?? s?.stopped, why: s?.why })
    await changeStretch($, generation, await $.clock.now(), saved => {
      if (saved.stretch ? saved.stretch.idleSince !== idleSince : saved.requestAt > start) return
      const stretch = takePing(saved.stretch)
      return expired === undefined || saved.requestAt > start ? { ...saved, stretch } : { ttl, expiresAt: expired, requestAt: start, idleSince, tokens: saved.tokens, stretch }
    })
    if (w.busy) await updateFor(generation, guard => update($, pendingTurn, guard<MainTurn | null>(turn =>
      turn?.stretch?.idleSince === idleSince ? { ...turn, stretch: { ...turn.stretch, ...takePing(turn.stretch) } } : turn)))
  } finally {
    if (generation === conversationGeneration) pinging = false
    if (event) await recordSavings($, event).catch(() => undefined)
  }
}

// The switch: one preference for every session on this computer. Turning it on gives a stopped session a fresh try.
async function setKeepWarm($: EngineInterface, generation: number, isOn: boolean) {
  if (generation !== conversationGeneration) return
  await $.store.set(SWITCH, isOn)
  await updateFor(generation, guard => update($, keepWarm, guard(() => isOn)))
  if (isOn) {
    await updateFor(generation, guard => update($, warm, guard(({ stopped: _, missed: _missed, ...w }) => w)))
    await changeStretch($, generation, await $.clock.now(), saved => saved.stretch?.stopped
      ? { ...saved, stretch: { ...saved.stretch, stopped: undefined } } : undefined)
  }
}

async function snapshotStretch($: EngineInterface, now: number): Promise<ReturnStretch | undefined> {
  const [cache, live, resume, enabled] = await Promise.all([
    $.state.get(cacheRef), $.state.get({ plugin: 'cockpit', key: 'warm' }),
    $.state.get({ plugin: 'cockpit', key: 'resumeCache' }), $.store.get(SWITCH),
  ])
  const saved = restoreCache(cache.value, now)
  const hint = resume.value
  const w = live.value ?? IDLE
  const old = saved?.stretch
  const idleSince = old?.idleSince ?? w.idleSince ?? saved?.idleSince ?? hint?.idleSince ?? saved?.requestAt
  if (idleSince === undefined) return undefined
  const ttl = saved?.ttl ?? (hint?.expired && now - hint.idleSince <= LIFETIME['1h'] ? '5m' : undefined)
  const expiry = saved?.expiresAt
  const tokens = saved?.tokens ?? hint?.tokens
  const isOn = enabled === true
  const stopped = w.stopped ?? old?.stopped
  // An older transcript has the expiry but never recorded its planned ping.
  const plan = !old && isOn && ttl && expiry !== undefined
    ? warmPlan({ ttl, expiresAt: expiry, isWarm: true }, { ...w, idleSince, stopped }, tokens, expiry - 1) : undefined
  return { idleSince, isOn, ttl, tokens, stopped, why: w.why ?? old?.why, expired: hint?.expired,
    pings: old?.renewals === undefined ? 0 : old.pings, renewals: old?.renewals ?? 0,
    pingUsd: old?.pingUsd, plannedExpiry: old?.plannedExpiry ?? (plan && 'expiry' in plan ? plan.expiry : undefined) }
}

async function trackMainStep($: EngineInterface, generation: number, e: TurnStepInput, result: TurnStepResult, began: number) {
  if ((!result.usage && result.stopReason === null) || !isCurrent(generation)) return
  const [reading, session, ended, state, warmState] = await Promise.all([
    $.session.usage().catch(() => undefined), $.session.id(), $.clock.now(), $.state.get({ plugin: 'cockpit', key: 'mainTurn' }),
    $.state.get({ plugin: 'cockpit', key: 'warm' }),
  ])
  if (!isCurrent(generation)) return
  const report = reading?.promptCache
  const started = report?.expiresAt === undefined ? undefined : report.expiresAt - LIFETIME[report.ttl]
  // The main loop does not expose AgentRequest. Its cache expiry carries the start of the answered attempt.
  const at = started !== undefined && started >= began && started <= ended ? started : began
  // The first request consumes the compaction even if this step has no savings event.
  let compacted = false
  const mark = warmState.value?.compactedAt
  if (mark !== undefined && mark <= at) await updateFor(generation, guard => update($, warm, guard(w => {
    const { compactedAt, ...rest } = w
    compacted = compactedAt !== undefined && compactedAt <= at
    return compacted ? rest : w
  })))
  if (!result.usage) return
  const turn = state.value?.turnId === e.turnId ? state.value : undefined
  const u = result.usage
  const ttl = report?.ttl ?? turn?.previous?.ttl ?? turn?.stretch?.ttl
  const tokens = report?.recacheTokens ?? (u.cache_read_input_tokens + u.cache_creation_input_tokens)
  const previous = turn?.previous
  if (!previous || previous.index < e.index) await updateFor(generation, guard => update($, pendingTurn, guard<MainTurn | null>(current => {
    if (current && (current.turnId !== e.turnId || (current.previous?.index ?? -1) >= e.index)) return current
    return { ...current, turnId: e.turnId, previous: { index: e.index, at, ttl, tokens } }
  })))
  if (!isCurrent(generation)) return
  const base = { id: `${session}/${e.turnId}/return`, at, session, model: result.usage.model }
  if (e.index === 0 && turn?.stretch) {
    const s = turn.stretch
    if (at - s.idleSince > LIFETIME[s.ttl ?? '1h'] || (s.ttl === undefined && s.expired))
      await recordSavings($, returnEvent(base, s, u, report?.lastMissCauses, report?.ttl, compacted))
  } else if (e.index > 0 && previous?.index === e.index - 1 && previous.ttl && at - previous.at > LIFETIME[previous.ttl]) {
    await recordSavings($, inTurnEvent({ ...base, id: `${session}/${e.turnId}/step/${e.index}` }, at - previous.at,
      previous.ttl, u, previous.tokens, report?.lastMissCauses, report?.ttl, compacted))
  }
}

async function logAgentReuse($: EngineInterface, generation: number, e: TurnStepInput, at: number, card: Agent, result: TurnStepResult) {
  if (!result.usage || !isCurrent(generation)) return
  const [session, gauge] = await Promise.all([$.session.id(), $.state.get({ plugin: 'cockpit', key: 'gauges' })])
  if (!isCurrent(generation)) return
  const { model, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheWrite } = result.usage
  await recordSavings($, { id: `${session}/${e.turnId}/reuse/${card.id}`, at, session, kind: 'reuse',
    family: 'claude', agent: card.id, model, cacheRead, cacheWrite, usd: readSaving(model, cacheRead, card.ttl ?? gauge.value?.cache?.ttl) })
}

const WARM_AGENTS = 'warm_agents'
async function warmAgents($: EngineInterface) {
  const [all, now, gauge] = await Promise.all([currentCards($), $.clock.now(), $.state.get({ plugin: 'cockpit', key: 'gauges' })])
  return all.flatMap(a => {
    const expires = agentExpiry(a, gauge.value?.cache?.ttl)
    if (!expires || expires.until <= now || a.endedAt === undefined) return []
    return [{ kind: a.family === 'claude' && a.type !== 'Claude CLI' ? a.type : familyName(a), model: a.model ?? null,
      effort: a.effort ?? null, label: a.label, finished: new Date(a.endedAt).toISOString(), warmUntil: new Date(expires.until).toISOString(),
      contextTokens: a.contextTokens ?? null, continueWith: resumeHint(a) ?? 'not resumable' }]
  })
}

// A run's end. The end a turn's close guesses, for a task it no longer lists, gives way to the task's own notice.
const endRun = (match: (r: Agent) => boolean, status: string, endedAt: number, exitCode?: number, isGuess = false) => (list: Agent[]) =>
  list.map(r => {
    if (!match(r) || (r.endedAt !== undefined && (r.guessed !== true || isGuess))) return r
    const { guessed: _, ...rest } = r
    return { ...rest, status, endedAt: r.endedAt ?? endedAt, exitCode: exitCode ?? r.exitCode, ...(isGuess ? { guessed: true as const } : {}) }
  })

// The main session's effort, from the hooks that carry it (a subagent's hooks name their agent_id).
const noteEffort = async ($: EngineInterface, generation: number, e: { agent_id?: string; effort?: { level: string } }) => {
  const level = e.agent_id === undefined ? e.effort?.level : undefined
  if (level !== undefined && (await $.state.get({ plugin: 'cockpit', key: 'effort' })).value !== level)
    await updateFor(generation, guard => update($, effort, guard<string | null>(() => level)))
}

export const register: Register = (on, options) => {
  const launchers = parseLaunchers(options.launchers)
  on('session.end', (_, e, next) => {
    if (e.reason === 'clear' || e.reason === 'resume') {
      // The host clears atoms after this event. The loaded module and its tick stay.
      conversationGeneration++
      last = { gauges: '', agents: '', runsVersion: -1 }
      windowReadAt = 0
      pinging = false
      returningAgents.clear()
      for (const w of watches) w.isDenied = true
      watches = []
      logCursors.clear()
      readingLogs.clear()
      stoppedByRestore = new Set()
      settled.clear()
      settling.clear()
      failed.clear()
    }
    return next(e)
  })

  on('state.set', { plugin: 'cockpit', key: 'keptMap' }, async ($, e, next) => {
    const generation = conversationGeneration
    const result = await next(e)
    // A restore that fails leaves the write as it landed: the catch below would make it again.
    if (next.origin.plugin === 'engine' && result.value?.isSet)
      await $.state.get(mapRef).then(held => loadMap($, generation, held.value)).catch(() => undefined)
    return result
  }).catch(($, e, next) => next(e))

  on('state.set', { plugin: 'cockpit', key: 'keptCache' }, async ($, e, next) => {
    const generation = conversationGeneration
    const result = await next(e)
    if (next.origin.plugin === 'engine' && result.value?.isSet) await liftStopped($, generation).catch(() => undefined)
    return result
  }).catch(($, e, next) => next(e))

  // A reload stops `every` and runs session.start again, which starts the tick anew.
  on('session.start', async ($, e, next) => {
    const generation = conversationGeneration
    cwd = e.cwd
    void refreshInstallation($).catch(() => undefined)
    const now = await $.clock.now()
    if (generation !== conversationGeneration) return next(e)
    loadedAt = now
    const prior = (await $.state.get({ plugin: 'cockpit', key: 'runs' })).value ?? []
    const oldMarks = new Map<string, string>()
    for (const r of prior) for (const mark of [r.outputMark, r.outputHeadMark])
      if (mark !== undefined && !/^sha256:[0-9a-f]{64}$/.test(mark) && !oldMarks.has(mark)) oldMarks.set(mark, await fingerprint(new TextEncoder().encode(mark)))
    const mark = (m?: string) => (m === undefined ? m : oldMarks.get(m) ?? m)
    // Cards saved by an earlier version keep no log text and never read an Antigravity run's log as their output. A card
    // whose output reader is off drops the step it kept: it may hold another run's log, and nothing would refresh it.
    const readerOff = (r: Agent) => r.logPath === undefined && (r.logShared || r.outputShared || r.outputFileShared) === true
    if (oldMarks.size || prior.some(r => r.logPath !== undefined || readerOff(r)))
      await updateFor(generation, guard => update($, runs, guard(list =>
        protectLogOutputs(list.map(r => ({ ...r, outputMark: mark(r.outputMark), outputHeadMark: mark(r.outputHeadMark) })))
          .map(r => readerOff(r) ? { ...r, activity: undefined } : r),
      )))
    await loadMap($, generation, (await $.state.get(mapRef)).value).catch(() => undefined)
    if (generation !== conversationGeneration) return next(e)
    await $.command.register({ name: 'cockpit', argumentHint: '[savings]', description: 'Open the Cockpit: the agents Claude runs, the prompt cache, context and plan usage' })
    await $.tool.register({ name: WARM_AGENTS, isDeferred: false, isReadOnly: true, isConcurrencySafe: true,
      description: 'List finished agents whose prompt caches are expected to be warm. Call this before starting a new agent for follow-up work on the same files or topic. A warm agent may hold out-of-date file contents, so tell it what changed.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false } }).catch(() => undefined)
    if (generation !== conversationGeneration) return next(e)
    tick?.cancel()
    tick = $.clock.every(TICK, () => void refresh($, conversationGeneration).catch(() => undefined))
    await refresh($, generation).catch(() => undefined)
    return next(e)
  }).catch(($, e, next) => next(e))

  // A plugin tool without an output schema answers with text: the engine refuses a bare array.
  on('tool.call', { tool: 'mcp__cockpit__warm_agents' }, async $ => ({ result: JSON.stringify(await warmAgents($)) }))

  on('command.run', { command: 'cockpit' }, async ($, e) => {
    if (e.args.trim() === 'savings') return {
      text: savingsReport(savingsValue(await $.store.get('savings')), await $.clock.now()), isTextDisplayOnly: true as const,
    }
    await openPane($)
    return { text: 'Cockpit opened.' }
  }).catch((_, e) => e.args.trim() === 'savings'
    ? { text: 'The savings report could not open.', isTextDisplayOnly: true } : { text: 'The Cockpit could not open.' })

  on('classic.SessionStart', async ($, e, next) => {
    if ((e.source === 'resume' || e.source === 'fork') && e.seconds_since_last_response !== undefined && e.seconds_since_last_response >= 0) {
      const generation = conversationGeneration
      const idleSince = (await $.clock.now()) - e.seconds_since_last_response * 1_000
      await updateFor(generation, guard => update($, resumed, guard<ResumeCache | null>(() => ({ idleSince,
        tokens: e.context_tokens, expired: e.prompt_cache_likely_expired }))))
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  on('session.measure', async ($, e, next) => {
    await refresh($, conversationGeneration).catch(() => undefined)
    return next(e)
  }).catch(($, e, next) => next(e))

  on('session.compact', async ($, e, next) => {
    if (e.agentId !== undefined || e.trigger === 'precompute') return next(e)
    const generation = conversationGeneration
    const result = await next(e)
    if (result.messages !== undefined) {
      const at = await $.clock.now().catch(() => undefined)
      if (at !== undefined) await updateFor(generation, guard => update($, warm, guard(w => ({
        ...w, compactedAt: Math.max(w.compactedAt ?? at, at),
      }))))
    }
    return result
  }).catch(($, e, next) => next(e))

  // A main turn starting: the session is busy, and the next idle stretch counts its pings and misses afresh.
  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      const generation = conversationGeneration
      const stretch = await snapshotStretch($, await $.clock.now()).catch(() => undefined)
      await updateFor(generation, guard => update($, pendingTurn, guard<MainTurn | null>(turn => turn?.turnId === e.turnId
        ? turn : { turnId: e.turnId, stretch })))
      await updateFor(generation, guard => update($, resumed, guard<ResumeCache | null>(() => null)))
      await updateFor(generation, guard => update($, warm, guard(({ stopped: _, missed: _missed, ...w }) => ({ ...w, busy: true, pings: 0 }))))
    } else {
      const generation = conversationGeneration
      const card = await finishedSubagent($, e.agentId)
      if (card && isCurrent(generation)) returningAgents.set(e.turnId, card)
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  on('turn.step', async function* ($, e, next) {
    const generation = conversationGeneration
    const began = await $.clock.now().catch(() => undefined)
    const prior = e.agentId !== undefined && e.index === 0
      ? returningAgents.get(e.turnId) ?? await finishedSubagent($, e.agentId).catch(() => undefined)
      : undefined
    const result = yield* next(e)
    if (began !== undefined && isCurrent(generation)) {
      if (prior) await logAgentReuse($, generation, e, began, prior, result).catch(() => undefined)
      else if (e.agentId === undefined) await trackMainStep($, generation, e, result, began).catch(() => undefined)
    }
    return result
  })

  // The main turn's share of its prompt the cache served; subagents' turns are left out. Its end starts an idle stretch.
  on('turn.complete', async ($, e, next) => {
    const generation = conversationGeneration
    returningAgents.delete(e.turnId)
    if (e.agentId === undefined) {
      const now = await $.clock.now()
      await updateFor(generation, guard => update($, warm, guard(({ waitingForTurn, why: _, ...w }) => ({
        ...w, busy: false, idleSince: now, ...(waitingForTurn ? { pingedFor: undefined } : {}),
      }))))
    }
    const u = e.agentId === undefined ? e.usage : undefined
    const prompt = u ? u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens : 0
    await refresh($, generation, u && prompt > 0 ? Math.round((100 * u.cache_read_input_tokens) / prompt) : undefined).catch(() => undefined)
    return next(e)
  }).catch(($, e, next) => next(e))

  // The Codex and Claude CLI runs a shell call starts, directly or through scripts it runs: on the map from the call
  // until it ends, or until its background task does. A call that starts several has one card per run. Heard once
  // the call is allowed, and for the shells alone: a hook on every tool would change how the others run.
  on('tool.run', { tool: ['Bash', 'PowerShell'] }, async ($, e, next) => {
    if (e.tool !== 'Bash' && e.tool !== 'PowerShell') return next(e)
    const generation = conversationGeneration
    const start = await begin($, generation, e, launchers).catch(() => undefined)
    if (start) await saveMap($, generation).catch(() => undefined)
    const result = await next(e)
    if (start) {
      await finish($, generation, start, result).catch(() => undefined)
      await saveMap($, generation).catch(() => undefined)
    }
    return result
  }).catch(($, e, next) => next(e))

  // A background task's notice arrives as soon as the task ends: its run ends then, with its exit code.
  on('prompt.submit', async ($, e, next) => {
    const generation = conversationGeneration
    if (e.origin.kind === 'task-notification') {
      const n = notice(e.text)
      if (n.taskId !== undefined || n.toolUseId !== undefined) {
        const now = await $.clock.now()
        const isIt = (r: { id: string; taskId?: string }) => (n.taskId !== undefined && r.taskId === n.taskId) || (n.toolUseId !== undefined && ofCall(n.toolUseId)(r))
        // A watched call keeps the end for the runs a read still in flight puts on the map, and within LATE its scripts
        // are read a last time, as they may have changed since the last tick.
        for (const w of watches.filter(isIt)) {
          if (generation !== conversationGeneration) return next(e)
          w.ended = { status: n.status, at: now, exitCode: n.exitCode }
          unwatch(w)
          if (now - w.startedAt < LATE) await reread($, generation, w)
          else await w.reading
        }
        await updateFor(generation, guard => update($, runs, guard(endRun(isIt, n.status, now, n.exitCode))))
        await confirm($, generation)
        await saveMap($, generation).catch(() => undefined)
      }
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  on('classic.PostToolUse', async ($, e, next) => {
    await noteEffort($, conversationGeneration, e)
    return next(e)
  }).catch(($, e, next) => next(e))

  // At each turn's end the engine names the background work still in flight and the wakes it holds; a run whose notice was missed ends here.
  on('classic.Stop', async ($, e, next) => {
    const generation = conversationGeneration
    await noteEffort($, generation, e)
    const now = await $.clock.now()
    const inFlight = new Set((e.background_tasks ?? []).map(t => t.id))
    const end = endRun(r => r.taskId !== undefined && !inFlight.has(r.taskId), 'completed', now, undefined, true)
    await updateFor(generation, guard => update($, runs, guard(end)))
    const held = (e.session_crons ?? []).map(({ id, schedule, recurring, prompt }) => ({ id, schedule, recurring, prompt }))
    await updateFor(generation, guard => update($, wakes, guard(() => held)))
    await saveMap($, generation).catch(() => undefined)
    return next(e)
  }).catch(($, e, next) => next(e))

  // The desktop's switch posts its new value; the answer hands it the value back as its props.
  on('ui.message', async ($, e, next) => {
    const generation = conversationGeneration
    const data = e.data as { keepWarm?: unknown } | null
    if (e.requestId !== PANE || e.element !== 'keepWarm' || typeof data !== 'object' || typeof data?.keepWarm !== 'boolean') return next(e)
    await setKeepWarm($, generation, data.keepWarm)
    if (generation !== conversationGeneration) return next(e)
    return { props: { isOn: data.keepWarm } }
  }).catch(($, e, next) => next(e))

  on('ui.fault', ($, e, next) => {
    if (e.requestId === PANE) {
      faulted.add(e.element)
      const retries = drawingRetries.get(e.element) ?? 0
      if (retries < 3) {
        drawingRetries.set(e.element, retries + 1)
        $.clock.after(60_000, () => {
          faulted.delete(e.element)
          $.ui.invalidate('ui.render')
        })
      }
    }
    return next(e)
  })

  // The row above the prompt: the cache draining, the main model and effort, running agents by model, and the Cockpit button.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const g = await read($, gauges)
    if (e.props.hasSurvey || g === null) return next(e)
    await read($, minute)
    const all = [...(await read($, agents)), ...(await read($, runs)).filter(r => !r.conditional)]
    const level = await read($, effort)
    const w = await read($, warm)
    const isOn = await read($, keepWarm)
    const { Box, Button, Text } = $.ui.resolve(e)
    const now = await $.clock.now()
    const kept = keptCache(g.cache, w)
    const cache = kept ? cacheView(kept, now) : null
    // While keep warm is on: ↻ in the cache's colour when a ping is planned, dim when it waits or stopped.
    const willPing = isOn && 'at' in planWarm(g, w, now)
    // The band gives each plugin a row of its own; this is the cockpit's.
    return (
      <Box flexDirection="row" gap={2}>
        {cache && (
          <Box flexDirection="row" gap={1}>
            {glyphBar(Text, cache.share, 5, cache.tone)}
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
        <Button key="map" label="Cockpit" onPress={async () => { await openPane($) }} />
      </Box>
    )
  }).catch(($, e, next) => next(e))

  // The pane: the Session section in the layout of the app's own panel (the Keep warm setting, then the cache, its
  // hits, the context, the plan's usage windows and the wakes), then the agent tree (drawn where the surface has
  // drawings, else text), each agent opened or closed with the button beside it.
  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const generation = conversationGeneration
    const els = $.ui.resolve(e)
    const { Box, Button, Text } = els
    await read($, minute)
    const now = await $.clock.now()
    const g = await read($, gauges)
    const session = modelWithEffort(g?.model, await read($, effort))
    const all = withHistory([...(await read($, agents)), ...(await read($, runs)).filter(r => !r.conditional)], await read($, history))
    const finishedCount = await read($, finishedShown)
    // Drawn at the minute, as their times read: the pane redraws on every reading that changed (a token count, the
    // context), and a drawing whose markup changes is loaded again, which blinks and restarts its motion. Which finished
    // agents stay warm on the map is judged at the time the cards are drawn with, so a card never says cold while it stays.
    const drawnAt = Math.floor(now / MINUTE) * MINUTE
    const drawsSvg = e.surface !== 'terminal' && 'Svg' in els
    const { shown, folded } = mapRows(all, await read($, opened), finishedCount, drawsSvg ? drawnAt : now, g?.cache?.ttl)
    const summary = mapSummary(all)
    const w = await read($, warm)
    const isOn = await read($, keepWarm)
    const kept = keptCache(g?.cache ?? null, w)
    const savedLines = savingsLines(savingsValue(await $.store.get('savings').catch(() => undefined)), now,
      await $.session.id().catch(() => undefined))
    const plan = planWarm(g, w, now)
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
        bar: (r, share) => glyphBar(Text, share, across, r.tone === 'error' && e.surface === 'desktop' ? COLORS.full : r.tone, r.tick),
        rule: () => (
          <Text color={COLORS.rule} wrap="clip" maxLines={1}>
            {'─'.repeat(across)}
          </Text>
        ),
      })
    // Each drawn row is its own drawing beside its button, since a press inside a drawing never reaches the plugin.
    // Sizes are given: left out, the desktop's sandboxed frame shrinks a drawing to a sliver.
    const width = viewWidth(e.props.bodyColumns - GUTTER - 1)
    const tl = timeline(shown.map(r => r.agent), drawnAt, width)
    // At the top of its row, beside the card's first line, whether the card is open or closed.
    const toggle = (r: Shown) => (
      <Box width={GUTTER} flexShrink={0} paddingTop="xs">
        <Button
          key={`open:${r.agent.id}`}
          // shortcut: VS Code (2.1.339) draws a Button's label in place of its children, on one line over the card,
          // so there the arrow goes without its spoken name; give it back once VS Code draws the children.
          label={e.surface === 'vscode' ? undefined : `${r.isOpen ? 'Close' : 'Open'} ${r.agent.type} ${r.agent.label}`}
          plain
          dimColor
          onPress={async () => {
            await updateFor(generation, guard => update($, opened, guard(m => ({ ...m, [r.agent.id]: !r.isOpen }))))
            await saveMap($, generation).catch(() => undefined)
          }}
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
        {drawsSvg && 'Svg' in els ? (
          <Box flexDirection="column">
            <Box flexDirection="row">
              <Box width={GUTTER} flexShrink={0} />
              <els.Svg {...rootSvg(session, width, shown.length > 0, tl)} isInteractive />
            </Box>
            {shown.map(r => (
              <Box flexDirection="row" alignItems="flex-start">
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
                    <Text color={isDone ? (a.status === 'completed' ? 'success' : a.status === 'failed' ? 'error' : 'inactive') : COLOR[a.family]}>
                      {isDone ? (a.status === 'completed' ? '✓' : '✕') : familyGlyph(a.family)}{' '}
                    </Text>
                    <Text wrap="truncate-end">
                      {/* The separators stay plain; only each part takes its tone. */}
                      {agentParts(a, now, g?.cache?.ttl).flatMap((p, i) => [
                        ...(i > 0 ? [<Text dimColor={isDone}> · </Text>] : []),
                        <Text color={p.tone === 'claude' || p.tone === 'codex' || p.tone === 'antigravity' ? COLOR[p.tone] : p.tone} dimColor={p.dim === true || (isDone && p.tone === undefined)}>
                          {p.text}
                        </Text>,
                      ])}
                      {isDone ? '' : `  ${spark(a.samples)}`}
                    </Text>
                  </Box>
                  {r.isOpen && agentTokenLines(a).map(line => (
                    <Box flexDirection="row">
                      <Box width={GUTTER} flexShrink={0} />
                      <Text dimColor wrap="wrap">{`${' '.repeat(r.prefix.length + 2)}${line}`}</Text>
                    </Box>
                  ))}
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
        {/* One quiet line under the last card: how many are folded, then plain text buttons, as the cards' arrows. */}
        {(folded > 0 || finishedCount > 0) && (
          <Box flexDirection="row" gap={1}>
            {folded > 0 && <Text dimColor>{`${folded} older finished ·`}</Text>}
            {folded > 0 && (
              <Button
                key="finished-more"
                label={`Show ${Math.min(FINISHED_PAGE, folded)} more finished`}
                plain
                dimColor
                onPress={async () => {
                  await updateFor(generation, guard => update($, finishedShown, guard(n => n + Math.min(FINISHED_PAGE, folded))))
                  await saveMap($, generation).catch(() => undefined)
                }}
              >
                {`Show ${Math.min(FINISHED_PAGE, folded)} more`}
              </Button>
            )}
            {folded > 0 && finishedCount > 0 && <Text dimColor>·</Text>}
            {finishedCount > 0 && (
              <Button key="finished-hide" label="Hide older finished" plain dimColor onPress={async () => {
                await updateFor(generation, guard => update($, finishedShown, guard(() => 0)))
                await saveMap($, generation).catch(() => undefined)
              }}>
                {folded > 0 ? 'Hide' : 'Hide older finished'}
              </Button>
            )}
          </Box>
        )}
      </Box>
    )
    return (
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="column">
          {/* The Keep warm setting: its name and what it does, the switch at the right. One preference for every
              session on this computer. The desktop draws the switch and the figures live, in modules of their own;
              one that fails is drawn as text until its retry, up to three times. */}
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
                onPress={async () => setKeepWarm($, generation, (await $.store.get(SWITCH)) !== true)}
              >
                <Text color={isOn ? COLORS.on : undefined} dimColor={!isOn}>
                  {isOn ? '●' : '○'}
                </Text>
                {isOn ? ' On' : ' Off'}
              </Button>
            )}
          </Box>
          {/* They wrap: in a narrow pane the end of each line, the money or the reason, is what matters. */}
          {savedLines.map(line => <Text dimColor wrap="wrap">{line}</Text>)}
          {e.surface === 'desktop' && 'Client' in els && !faulted.has('gauges') ? (
            <els.Client key="gauges" module="./gauges.tsx" props={figures} width="100%" />
          ) : (
            asText()
          )}
        </Box>
        {agentsPart}
        {installation.footer && e.props.bodyColumns > 0 && (
          <Text dimColor wrap="truncate-end">{clip(installation.footer, e.props.bodyColumns)}</Text>
        )}
      </Box>
    )
  }).catch(($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text dimColor>The Cockpit could not draw.</Text>
  })
}
