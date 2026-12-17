import type { Agent, KeptCache, KeptCard, KeptMap } from '../types'
import { UUID } from './shell'
import { isEnded, LIFETIME } from './view'

const MAP_BYTES = 90_000
const encoder = new TextEncoder()
const bytes = (value: unknown) => encoder.encode(JSON.stringify(value)).length
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const integer = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value)
const count = (value: unknown): value is number => integer(value) && value >= 0
const time = (value: unknown): value is number => count(value) && value <= 8.64e15
const ttl = (value: unknown): value is KeptCache['ttl'] => value === '5m' || value === '1h'
const CONTROLS = /[\x00-\x1f\x7f-\x9f]+/g
const text = (value: unknown): value is string => typeof value === 'string' && value.search(CONTROLS) === -1
const clean = (value: unknown) =>
  typeof value === 'string' && value.search(CONTROLS) !== -1 ? value.replace(CONTROLS, ' ').trim() : value
const id = (value: unknown): value is string => typeof value === 'string' && /^[\w.:-]+(?:@[\w.:-]+)?$/.test(value) && !(value in Object.prototype)
const bool = (value: unknown): value is boolean => typeof value === 'boolean'
const guessed = (value: unknown): value is true => value === true
const noResume = (value: unknown): value is false => value === false
const sessionId = (value: unknown): value is string => typeof value === 'string' && UUID.test(value)
const optional = <T>(value: unknown, valid: (value: unknown) => value is T): value is T | undefined => value === undefined || valid(value)
const STATUS = new Set(['pending', 'running', 'waiting', 'idle', 'completed', 'failed', 'killed'])

function card(value: unknown): KeptCard | undefined {
  if (!record(value)) return undefined
  const { id: key, parentId, family, type, model, effort, label, status, startedAt, endedAt, guessed: estimate,
    lastAt, ttl: tier, contextTokens, session, resumable, exitCode, asked, launchModel, launchEffort, resolvedModel, open,
    tokens, cost, sandbox, bypassSandbox, approveForMe, resumeSession } = value
  if (!id(key) || !optional(parentId, id) || parentId === key ||
      (family !== 'claude' && family !== 'codex' && family !== 'antigravity') ||
      !text(type) || !text(label) || !text(status) || !STATUS.has(status) ||
      !time(startedAt) || !optional(endedAt, time) || !optional(lastAt, time) ||
      !optional(model, text) || !optional(effort, text) || !optional(asked, text) ||
      !optional(launchModel, text) || !optional(launchEffort, text) || !optional(resolvedModel, text) ||
      !optional(estimate, guessed) || !optional(tier, ttl) || !optional(contextTokens, count) ||
      !optional(session, sessionId) || !optional(resumable, noResume) || !optional(exitCode, integer) || !optional(open, bool)) return undefined
  return { id: key, parentId, family, type, model, effort, label, status, startedAt, endedAt, guessed: estimate,
    lastAt, ttl: tier, contextTokens, session, resumable, exitCode, asked, launchModel, launchEffort, resolvedModel, open,
    ...(family !== 'antigravity' && record(tokens) && count(tokens.input) && count(tokens.read) && count(tokens.write) && count(tokens.output)
      ? { tokens: { input: tokens.input, read: tokens.read, write: tokens.write, output: tokens.output } } : {}),
    ...(family === 'claude' && record(cost) && typeof cost.usd === 'number' && Number.isFinite(cost.usd) && cost.usd >= 0
      && (cost.source === 'list' || cost.source === 'engine') ? { cost: { source: cost.source, usd: cost.usd } } : {}),
    ...(sandbox === 'read-only' || sandbox === 'workspace-write' || sandbox === 'danger-full-access' ? { sandbox } : {}),
    ...(bypassSandbox === true ? { bypassSandbox } : {}), ...(approveForMe === true ? { approveForMe } : {}),
    ...(family === 'codex' && sessionId(resumeSession) ? { resumeSession } : {}),
  }
}

const recent = (entry: KeptCard) => entry.endedAt ?? entry.lastAt ?? entry.startedAt
export function snapshot(agents: Agent[], opened: Record<string, boolean>, finishedShown: number): KeptMap {
  const result: KeptMap = { entries: [], finishedShown }
  const entries = agents.flatMap(agent => {
    const entry = card({
      ...agent, open: Object.hasOwn(opened, agent.id) ? opened[agent.id] : undefined,
      type: clean(agent.type), label: clean(agent.label), model: clean(agent.model), effort: clean(agent.effort),
      asked: clean(agent.asked), launchModel: clean(agent.launchModel), launchEffort: clean(agent.launchEffort), resolvedModel: clean(agent.resolvedModel),
    })
    return entry === undefined ? [] : [entry]
  }).sort((a, b) => Number(isEnded(a)) - Number(isEnded(b)) || recent(b) - recent(a))
  const header = bytes(result)
  let size = header
  for (const entry of entries) {
    const entryBytes = bytes(entry)
    if (entryBytes + header > MAP_BYTES) continue
    const added = entryBytes + (result.entries.length ? 1 : 0)
    if (size + added > MAP_BYTES) {
      if (isEnded(entry)) break
      continue
    }
    result.entries.push(entry)
    size += added
  }
  result.entries.sort((a, b) => recent(b) - recent(a))
  return result
}

// A card still running when the map was kept ends at a guess (~), its own last request, and `stopped` lists it.
export function restoreMap(value: unknown) {
  if (!record(value) || !Array.isArray(value.entries) || bytes(value) > MAP_BYTES) return undefined
  const agents = new Map<string, Agent>()
  const choices: [string, boolean][] = []
  const stopped: string[] = []
  for (const raw of value.entries) {
    const entry = card(raw)
    if (!entry || agents.has(entry.id)) continue
    const { open, ...agent } = entry
    const wasFinished = isEnded({ status: entry.status })
    if (entry.endedAt !== undefined && (!wasFinished || entry.endedAt < entry.startedAt)) continue
    const end = entry.endedAt !== undefined ? {}
      : { status: wasFinished ? entry.status : 'killed', endedAt: Math.max(entry.startedAt, entry.lastAt ?? 0), guessed: true as const }
    agents.set(agent.id, { ...agent, ...end, samples: [] })
    if (!wasFinished) stopped.push(agent.id)
    if (open !== undefined) choices.push([entry.id, open])
  }
  // A cycle would leave all its cards unreachable from the tree's root.
  for (const agent of agents.values()) {
    const seen = new Set([agent.id])
    let parent = agent.parentId
    while (parent !== undefined && !seen.has(parent)) {
      seen.add(parent)
      parent = agents.get(parent)?.parentId
    }
    if (parent !== undefined) delete agent.parentId
  }
  return { agents: [...agents.values()], stopped, opened: Object.fromEntries(choices),
    finishedShown: count(value.finishedShown) ? Math.min(value.finishedShown, agents.size) : 0 }
}

export function restoreCache(value: unknown, now: number): KeptCache | undefined {
  if (!record(value)) return undefined
  const { ttl: tier, expiresAt, requestAt, tokens, idleSince, stretch } = value
  if (!ttl(tier) || !time(requestAt) || requestAt > now || !optional(expiresAt, time) || !optional(tokens, count)) return undefined
  if (!optional(idleSince, time) || (idleSince !== undefined && idleSince > requestAt)) return undefined
  if (expiresAt !== undefined && expiresAt !== requestAt + LIFETIME[tier]) return undefined
  const result: KeptCache = { ttl: tier, expiresAt, requestAt, tokens, idleSince }
  if (record(stretch) && time(stretch.idleSince) && stretch.idleSince <= now && count(stretch.pings)
      && optional(stretch.plannedExpiry, time) && optional(stretch.stopped, text)
      && (stretch.pingUsd === undefined || (typeof stretch.pingUsd === 'number' && Number.isFinite(stretch.pingUsd) && stretch.pingUsd >= 0))) {
    const renewals = count(stretch.renewals) && stretch.renewals <= stretch.pings ? stretch.renewals : undefined
    result.stretch = { idleSince: stretch.idleSince, pings: stretch.pings, renewals, pingUsd: stretch.pingUsd,
      plannedExpiry: stretch.plannedExpiry, stopped: stretch.stopped, why: text(stretch.why) ? stretch.why : undefined }
  }
  return result
}
