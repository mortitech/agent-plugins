import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, Timer } from 'claude-code'

import type { Agent, Gauges, Warm } from '../types'
import { COLORS, sessionBody } from './rows'
import { findRuns } from './shell'
import type { Found } from './shell'
import {
  agentLine,
  bar,
  cacheRow,
  cacheView,
  clockTime,
  codexActivity,
  codexHeader,
  contextRow,
  firstLine,
  glyphs,
  groups,
  GUTTER,
  hitsRow,
  isEnded,
  KEEP_ALIVE,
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
  rootSvg,
  rowSvg,
  spark,
  timeline,
  toastDue,
  viewWidth,
  wakeWhen,
  warmPlan,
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
// Finished agents stay on the map this long.
const KEEP = 60 * MINUTE
const ENDED = new Set(['completed', 'failed', 'killed'])
const COLOR = { claude: 'claude', codex: 'suggestion' } as const
// How much of a Codex run's output file is read: its header once, then its end on each tick it grew.
const HEAD = 4096
// A command's output can run to tens of kilobytes between two steps.
const TAIL = 32_768
// How much of a script a command runs is read to find the Codex runs inside it.
const SCRIPT = 65_536
let tick: Timer | undefined
// The session's working folder, where a command's relative script paths start (session.start sets it, a reload too).
let cwd = ''
// The runs one tool call started: one keeps the call's id, several add :1, :2 …
const ofCall = (id: string) => (r: { id: string }) => r.id === id || r.id.startsWith(`${id}:`)
// Calls that write a launcher they run: their runs go on the map together once it is written (`settle`). Kept in the
// module, so a reload drops what still waits.
type Pending = Call & {
  command: string
  // Each held launcher and what it held when the call started (undefined: not there yet).
  before: Map<string, string | undefined>
  taskId?: string
  outputPath?: string
  // The task's own end, when its notice came first.
  ended?: { status: string; at: number; exitCode?: number }
  nextAt: number
}
let late: Pending[] = []
// A launcher still missing is looked for this long; one that stands unchanged this long is taken as it is.
const LATE = 30_000
const GRACE = 5_000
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

// The runs a command starts, leaving out the launchers it writes itself, which come back held with what they hold now.
async function look($: EngineInterface, command: string) {
  const held = new Map<string, string | undefined>()
  const read = async (path: string) => {
    const text = await $.fs.read(path, { length: SCRIPT }).catch(() => undefined)
    if (text !== undefined && !isWritten(command, path)) return text
    held.set(path, text)
    return undefined
  }
  return { found: await findRuns(command, cwd, read).catch((): Found[] => []), held }
}

// A launcher the command writes: one not there yet, or one the command names again, as a write to it does.
const isWritten = (command: string, path: string) => {
  const name = path.split('/').pop() ?? ''
  return name !== '' && command.split(name).length > 2
}

// Reads a call's held launchers again. Once each is written (it appeared or changed) or has stood unchanged for GRACE,
// or the call has ended or run past LATE, the call's runs go on the map together; until then it answers false.
async function settle($: EngineInterface, p: Pending, now: number): Promise<boolean> {
  const isFinal = p.taskId === undefined || p.ended !== undefined || now - p.startedAt >= LATE
  let isWaiting = false
  const read = async (path: string) => {
    const text = await $.fs.read(path, { length: SCRIPT }).catch(() => undefined)
    const was = p.before.get(path)
    if (!isFinal && p.before.has(path) && (text === undefined || (text === was && now - p.startedAt < GRACE))) isWaiting = true
    return text
  }
  const found = await findRuns(p.command, cwd, read).catch((): Found[] => [])
  if (isWaiting) return false
  if (found.length === 0) return true
  // Its end is read as the cards go in: a notice may have come while the launchers were read.
  await update($, runs, list => [
    ...list,
    ...cards(found, p).map(r => ({
      ...r,
      taskId: p.taskId,
      outputPath: r.outputPath ?? p.outputPath,
      ...(p.ended ? { status: p.ended.status, endedAt: p.ended.at, exitCode: p.ended.exitCode } : {}),
    })),
  ])
  return true
}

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
      label: (found.length === 1 && call.description ? firstLine(call.description) : f.name) ?? `${type} run`,
      outputPath: f.output,
      status: 'running',
      startedAt: call.startedAt,
      samples: [],
    }
  })

// A shell call about to run: its runs go on the map, unless it writes a launcher it runs; those runs wait for it.
type Start = { call: Call; command: string; held: Map<string, string | undefined> }
async function begin($: EngineInterface, e: { tool_use_id: string; agentId?: string; description?: string; command: string }): Promise<Start | undefined> {
  const { found, held } = await look($, e.command)
  if (found.length === 0 && held.size === 0) return undefined
  const call: Call = { id: e.tool_use_id, agentId: e.agentId, description: e.description, startedAt: await $.clock.now() }
  if (held.size === 0) await update($, runs, list => [...list, ...cards(found, call)])
  return { call, command: e.command, held }
}

// The call has run: a background run takes its task, a foreground one ends with the call. A call that wrote its
// launcher shows its runs now if they can be read, or from a later tick.
async function finish($: EngineInterface, { call, command, held }: Start, result: { result?: unknown; deny?: unknown; isError?: boolean }) {
  const ofThis = ofCall(call.id)
  if (result.deny !== undefined) return update($, runs, list => list.filter(r => !ofThis(r)))
  const out = result.result as { backgroundTaskId?: string; backgroundOutputPath?: string } | undefined
  const now = await $.clock.now()
  if (held.size > 0) {
    const p: Pending = { ...call, command, before: held, taskId: out?.backgroundTaskId, outputPath: out?.backgroundOutputPath, nextAt: now + TICK }
    if (!(await settle($, p, now))) late.push(p)
    if (p.taskId !== undefined) return
  } else if (out?.backgroundTaskId) {
    const { backgroundTaskId: taskId, backgroundOutputPath } = out
    // A run's own output file, where the command names one, says more than the task's.
    return update($, runs, list => list.map(r => (ofThis(r) ? { ...r, taskId, outputPath: r.outputPath ?? backgroundOutputPath } : r)))
  }
  await update($, runs, endRun(ofThis, result.isError ? 'failed' : 'completed', now))
}

// A running background Codex run's output file: the model and effort its header names, and its latest step. A Claude
// CLI run writes its answer only at the end, so its file says nothing while it runs.
async function watchRun($: EngineInterface, r: Agent): Promise<Agent> {
  if (r.family !== 'codex' || r.outputPath === undefined || r.endedAt !== undefined) return r
  const { size } = await $.fs.stat(r.outputPath)
  if (size === r.outputSize) return r
  // The header is in the first few hundred bytes; read it until the file has grown past it, again if a retry started it over.
  const head = (r.outputSize ?? 0) < HEAD || size < (r.outputSize ?? 0) ? codexHeader(await $.fs.read(r.outputPath, { length: HEAD })) : {}
  const offset = Math.max(0, size - TAIL)
  const activity = codexActivity(await $.fs.read(r.outputPath, { offset, length: size - offset })) ?? r.activity
  return { ...r, model: head.model ?? r.model, effort: head.effort ?? r.effort, activity, outputSize: size }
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
      endedAt: ENDED.has(a.status) ? (before?.endedAt ?? now) : undefined,
      samples: a.tokenSamples,
    }
  })
  // An agent gone from the engine's list stays as finished until KEEP has passed.
  const gone = prev
    .filter(p => !listed.some(a => a.id === p.id))
    .map(p => ({ ...p, endedAt: p.endedAt ?? now, status: ENDED.has(p.status) ? p.status : 'completed' }))
  const next = [...fresh, ...gone].filter(a => a.endedAt === undefined || now - a.endedAt < KEEP)
  if (JSON.stringify(next) !== last.agents) {
    last.agents = JSON.stringify(next)
    await update($, agents, () => next)
  }

  // Calls whose launchers are awaited, each read once a tick at most (other events refresh too); one past LATE is read
  // a last time and let go.
  for (const p of [...late]) {
    if (now < p.nextAt) continue
    p.nextAt = now + TICK
    if (await settle($, p, now).catch(() => true)) late = late.filter(x => x !== p)
  }

  const held: Agent[] = (await $.state.get({ plugin: 'cockpit', key: 'runs' })).value ?? []
  const watched = await Promise.all(held.map(r => watchRun($, r).catch(() => r)))
  const seen = new Map(watched.filter((r, i) => r !== held[i]).map(r => [r.id, r]))
  // A still-running card takes only what its output said; the rest (its task, its end) may have changed meanwhile.
  await update($, runs, list => {
    const kept = list
      .map(r => {
        const w = seen.get(r.id)
        return r.endedAt === undefined && w ? { ...r, model: w.model, effort: w.effort, activity: w.activity, outputSize: w.outputSize } : r
      })
      .filter(r => r.endedAt === undefined || now - r.endedAt < KEEP)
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
    const u = 'usage' in r ? r.usage : undefined
    if (u !== undefined && pingHeld(u)) await update($, warm, w => ({ ...w, pings: w.pings + 1, warmUntil: start + LIFETIME[ttl] }))
    // A ping that wrote the conversation again would do so each time: stop for this session.
    else if (u !== undefined && u.cache_creation_input_tokens > 0) await update($, warm, w => ({ ...w, stopped: 'stopped after a ping missed the cache' }))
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
        // A call whose launcher is still awaited keeps the end for the runs it shows once that is read.
        for (const p of late) if (isIt(p)) p.ended = { status: n.status, at: now, exitCode: n.exitCode }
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
                <els.Svg {...rowSvg(r, drawnAt, width, tl)} isInteractive />
              </Box>
            ))}
          </Box>
        ) : (
          <Box flexDirection="column">
            <Text color={COLOR.claude}>◆ Claude Code · {session}</Text>
            {shown.map(r => {
              const a = r.agent
              const isDone = isEnded(a)
              return (
                <Box flexDirection="row">
                  {toggle(r)}
                  <Text dimColor>{r.prefix}</Text>
                  <Text color={isDone ? (a.status === 'completed' ? 'success' : 'inactive') : COLOR[a.family]}>
                    {isDone ? (a.status === 'completed' ? '✓' : '✕') : a.family === 'codex' ? '■' : '●'}{' '}
                  </Text>
                  <Text dimColor={isDone} wrap="truncate-end">
                    {agentLine(a, now)}
                    {isDone ? '' : `  ${spark(a.samples)}`}
                  </Text>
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
