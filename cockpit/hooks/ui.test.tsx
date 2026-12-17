import type { AgentInfo, EngineInterface, HookFor, Next, On, RenderElement, RenderInput, SessionPromptCache, StateSetEvent, TurnUsage } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'
import type { Engine, Mounted } from 'claude-code/testing'
import { register } from './register'
import type { Agent, KeptCache } from '../types'
import { dayKey, savingsValue } from './savings'
import { outputKey } from './shell'

const fileRead = (e: { as?: string }, text: string) => ({
  value: e.as === 'bytes' ? { base64: btoa(Array.from(new TextEncoder().encode(text), b => String.fromCharCode(b)).join('')) } : text,
})

const MIN = 60_000
const NOW = Date.UTC(2026, 11, 5, 13, 0, 0)
const BAND = {
  plugin: 'cockpit',
  component: 'AbovePrompt',
  props: { hasSurvey: false, isCollapsed: false, isWorking: true, maxRows: 10, bodyColumns: 100, scroll: { offset: 0, bodyRows: 10 }, view: {} },
} as const
const PANE = {
  plugin: 'cockpit',
  component: 'Pane',
  requestId: 'cockpit',
  props: { title: 'Cockpit', isFocused: false, bodyColumns: 70, placement: 'dock', scroll: { offset: 0, bodyRows: 30 }, view: {} },
} as const
const OUTPUT = 'model: gpt-6.2-sol\nreasoning effort: high\n--------\nuser\nfix\nexec\npwsh -Command \'npm test\' in D:\\repo\n'

const restartStart = { cwd: '/', surface: 'terminal', isInteractive: true } as const
const finishedRun = {
  id: 'toolu_finished', family: 'codex', type: 'Codex', label: 'Review imports', status: 'completed',
  startedAt: NOW - 10 * MIN, endedAt: NOW - 2 * MIN, lastAt: NOW - 3 * MIN,
  session: '01a24b4d-dd22-7000-8000-000000000002', exitCode: 0,
} as const
const foundButton = async (pane: Mounted<'terminal', 'Pane'>, label: string) =>
  (await pane.findAll({ type: 'Button' })).find(b => b.props.label === label)

const USAGE_MODEL = 'claude-opus-5-5'
const WARM_TOOL = 'mcp__cockpit__warm_agents'
const USAGE_NOW = new Date(2026, 11, 14, 12).getTime()
const CACHE_READ: TurnUsage = { model: USAGE_MODEL, input_tokens: 15, cache_read_input_tokens: 300_000, cache_creation_input_tokens: 0, output_tokens: 3 }
const CACHE_WRITE: TurnUsage = { ...CACHE_READ, cache_read_input_tokens: 0, cache_creation_input_tokens: 276_132, ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 276_132 }
const fixturePath = (path: string) => path.replace(/\\/g, '/').replace(/^[a-z]:/i, '')

function savingsFiles(on: On) {
  const active = '/plugin-data/savings.jsonl'
  const rotated = '/plugin-data/savings.1.jsonl'
  const files = new Map<string, { text: string; version: number }>()
  const writes: { path: string; ifVersion?: number; isSet: boolean }[] = []
  const conflicts = new Set<string>()
  let written: () => void = () => undefined
  const firstWrite = new Promise<void>(resolve => { written = resolve })
  let version = 0
  const put = (path: string, text: string) => files.set(path, { text, version: ++version })
  const events = (path = active) => (files.get(path)?.text ?? '').split('\n').filter(Boolean).map(line => JSON.parse(line))
  let hasFolder = true
  on('process.hookEnv', () => {
    const value: Record<string, string> = hasFolder ? { CLAUDE_PLUGIN_DATA: '/plugin-data' } : {}
    return { value }
  })
  on('fs.exists', (_, e, next) => {
    const path = fixturePath(e.path)
    return path.startsWith('/plugin-data/') ? { value: files.has(path) } : next(e)
  })
  on('fs.stat', (_, e, next) => {
    const path = fixturePath(e.path)
    if (!path.startsWith('/plugin-data/') && !files.has(path)) return next(e)
    const file = files.get(path)
    if (!file) throw new Error('ENOENT: missing file')
    return { value: { kind: 'file', isLink: false, size: new TextEncoder().encode(file.text).length, mtimeMs: USAGE_NOW, version: file.version } }
  })
  on('fs.read', (_, e, next) => {
    const path = fixturePath(e.path)
    if (!path.startsWith('/plugin-data/') && !files.has(path)) return next(e)
    const text = files.get(path)?.text ?? ''
    const offset = e.offset ?? 0
    return { value: text.slice(offset, e.length === undefined ? undefined : offset + e.length) }
  })
  on('fs.write', async (_, e, next) => {
    const path = fixturePath(e.path)
    if (!path.startsWith('/plugin-data/')) return next(e)
    await Promise.resolve()
    const old = files.get(path)
    if (old && conflicts.delete(path)) put(path, old.text)
    const current = files.get(path)?.version ?? 0
    const isSet = current === e.ifVersion
    writes.push({ path, ifVersion: e.ifVersion, isSet })
    if (!isSet) return { value: { isSet, version: current } }
    put(path, e.text)
    written()
    return { value: { isSet, version } }
  })
  return { active, rotated, put, events, writes, firstWrite, conflicts, disableFolder: () => { hasFolder = false } }
}

function savingsSession(on: On, options: { isOn?: boolean; agents?: AgentInfo[]; cache?: SessionPromptCache; prefix?: number;
  missCauses?: SessionPromptCache['lastMissCauses'] } = {}) {
  let now = USAGE_NOW
  let session = 'one'
  let u = CACHE_READ
  let latency = 0
  let cache = options.cache
  let hint: string | undefined
  const specs: { description: string; isDeferred?: boolean }[] = []
  const store = new Map<string, { value: unknown; version: number }>([['keepWarm', { value: options.isOn === true, version: 1 }]])
  on('store.get', (_, e) => {
    const item = store.get(e.key) ?? { value: undefined, version: 0 }
    return e.isVersioned ? item : { value: item.value }
  })
  const storeMisses: string[] = []
  on('store.set', async (_, e) => {
    await Promise.resolve()
    const version = store.get(e.key)?.version ?? 0
    if (e.ifVersion !== undefined && version !== e.ifVersion) {
      storeMisses.push(e.key)
      return { value: { isSet: false, version } }
    }
    store.set(e.key, { value: JSON.parse(JSON.stringify(e.value)), version: version + 1 })
    return { value: e.ifVersion === undefined ? undefined : { isSet: true, version: version + 1 } }
  })
  on('clock.now', () => ({ value: now }))
  on('clock.every', () => new Promise(() => undefined))
  on('ui.toast', () => ({ value: undefined }))
  on('command.register', (_, e) => { hint = e.argumentHint; return { value: { command: e.name } } })
  on('tool.register', (_, e) => { specs.push(e); return { value: { tool: WARM_TOOL } } })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
  on('session.id', () => ({ value: session }))
  on('session.model', () => ({ value: USAGE_MODEL }))
  on('session.usage', () => ({ value: { startedAt: USAGE_NOW, context: { tokens: 300_000, window: 1_000_000, percent: 30 }, rateLimits: [], promptCache: cache } }))
  on('agent.list', () => ({ value: options.agents ?? [] }))
  on('classic.SessionStart', () => ({}))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('turn.step', async function* (_, e) {
    if (!e.agentId) cache = { ttl: '1h', expiresAt: now + 60 * MIN, isWarm: true, recacheTokens: options.prefix ?? 300_000,
      ...(u.cache_creation_input_tokens ? { lastMissCauses: options.missCauses ?? ['system_prompt_changed'] } : {}) }
    now += latency
    return { turnId: e.turnId, index: e.index, answer: 'done', usage: u, stopReason: 'end_turn', toolUses: [] }
  })
  return { specs, storeMisses, days: () => savingsValue(store.get('savings')?.value),
    hint: () => hint, session: (value: string) => { session = value }, at: (value: number) => { now = value },
    latency: (ms: number) => { latency = ms }, usage: (usage: TurnUsage) => { u = usage },
    setCache: (value: SessionPromptCache) => { cache = value }, clearCache: () => { cache = undefined } }
}

async function savingsStep($: Engine, turnId: string, index = 0, agentId?: string) {
  const stream = $.turn.step({ turnId, index, model: USAGE_MODEL, messageCount: 2, agentId })
  for await (const _ of stream) { /* Forwarded to the caller. */ }
  return stream.result
}

const savingsStart = ($: Engine, turnId: string) => $.turn.start({ text: 'continue', turnId })
const savingsComplete = ($: Engine, turnId: string) => $.turn.complete({ turnId, answer: 'done', durationMs: 200, isAborted: false, reason: 'answer' })
const savingsMeasure = ($: Engine) => $.session.measure({ changed: ['promptCache'], context: { tokens: 300_000, window: 1_000_000, percent: 30 }, rateLimits: [] })

const compactedPrefix = { messages: [{ role: 'user' as const, text: 'Summary', toolUses: [] }] }
const compactWrite: TurnUsage = { ...CACHE_WRITE, cache_creation_input_tokens: 103_507, ephemeral_1h_input_tokens: 103_507 }

test('a long idle return after an installed compaction accounts for the new prefix separately', async ($, on) => {
  const files = savingsFiles(on)
  const env = savingsSession(on, { isOn: true, missCauses: [] })
  on('session.compact', () => compactedPrefix)
  await $.session.start(restartStart)
  await savingsStart($, 'before-idle')
  await savingsStep($, 'before-idle')
  await savingsComplete($, 'before-idle')

  env.at(USAGE_NOW + 54 * MIN)
  await $.session.compact({ trigger: 'precompute', ...compactedPrefix })
  env.setCache({ ttl: '1h', expiresAt: USAGE_NOW + 114 * MIN, isWarm: true, recacheTokens: 300_000 })
  await savingsMeasure($)
  env.at(USAGE_NOW + 71 * MIN)
  await $.session.compact({ trigger: 'auto', ...compactedPrefix })
  env.usage({ ...compactWrite, cache_read_input_tokens: 8_000 })
  await savingsStart($, 'after-idle')
  await savingsStep($, 'after-idle')
  expect(files.events()).toMatchObject([{ kind: 'return', result: 'compacted', written: 103_507, pings: 0 }])
  expect(files.events()[0]?.cause).toBeUndefined()
  expect(files.events()[0]?.usd.toFixed(5)).toBe('0.80735')
  expect(env.days()[dayKey(USAGE_NOW)]).toMatchObject({ missed: 0, missedCount: 0, cold: 0, causes: {}, compacted: 103_507, compactedCount: 1 })
})

test('a pending manual compaction survives a module reload until the first request', async ($, on) => {
  // The kit loads this test's import separately from the active plugin. Replay its fresh hook with the saved atoms.
  let step: HookFor<'turn.step'> | undefined
  const capture = (event: string, hook: HookFor<'turn.step'>) => {
    if (event === 'turn.step') step = hook
    return { catch: () => undefined }
  }
  register(capture as unknown as On, {})
  const state = new Map<string, { value: unknown; version: number }>()
  const env = savingsSession(on, { cache: { ttl: '1h', expiresAt: USAGE_NOW + MIN, isWarm: true, recacheTokens: 300_000 } })
  on('state.set', async (_, e, next) => {
    const result = await next(e)
    if (e.plugin === 'cockpit' && result.value?.isSet) state.set(e.key, { value: e.value, version: result.value.version })
    return result
  })
  on('session.compact', () => compactedPrefix)
  await $.session.start(restartStart)
  await $.session.compact({ trigger: 'manual', ...compactedPrefix })
  const now = USAGE_NOW + 2 * MIN
  env.at(now)
  await $.session.start(restartStart)
  const turnId = 'after-reload'
  await savingsStart($, turnId)
  const events: unknown[] = []
  const engine = {
    clock: { now: async () => now },
    session: { id: async () => 'one', usage: async () => undefined },
    state: {
      get: async (ref: { key: string }) => state.get(ref.key) ?? { value: undefined, version: 0 },
      set: async (ref: { key: string }, value: unknown) => {
        const version = (state.get(ref.key)?.version ?? 0) + 1
        state.set(ref.key, { value, version })
        return { isSet: true, version }
      },
    },
    store: { get: async () => ({ value: undefined, version: 0 }), set: async () => ({ isSet: true, version: 1 }) },
    process: { hookEnv: async () => ({ CLAUDE_PLUGIN_DATA: '/plugin-data' }) },
    fs: { exists: async () => false, write: async (_: string, text: string) => {
      events.push(JSON.parse(text))
      return { isSet: true, version: 1 }
    } },
    ui: { invalidate: () => undefined },
  } as unknown as EngineInterface
  const next = (async function* () {
    return { turnId, index: 0, answer: 'done', usage: compactWrite, stopReason: 'end_turn', toolUses: [] }
  }) as unknown as Parameters<HookFor<'turn.step'>>[2]
  for await (const _ of step!(engine, { turnId, index: 0, model: USAGE_MODEL, messageCount: 2 }, next)) { /* Consume the step. */ }
  expect(events).toMatchObject([{ kind: 'return', result: 'compacted', written: 103_507 }])
})

for (const name of ['precomputed', 'skipped', 'subagent'] as const) test(`a ${name} compaction leaves the main return cold`, async ($, on) => {
  const files = savingsFiles(on)
  const env = savingsSession(on, { cache: { ttl: '1h', expiresAt: USAGE_NOW + MIN, isWarm: true, recacheTokens: 300_000 } })
  on('session.compact', () => name === 'skipped' ? { skip: 'skipped' } : compactedPrefix)
  await $.session.start(restartStart)
  env.at(USAGE_NOW + 2 * MIN)
  await $.session.compact({ trigger: name === 'precomputed' ? 'precompute' : 'auto', ...compactedPrefix, ...(name === 'subagent' ? { agentId: 'side' } : {}) })
  env.usage(compactWrite)
  await savingsStart($, 'return')
  await savingsStep($, 'return')
  expect(files.events()).toMatchObject([{ kind: 'return', result: 'cold', missed: 103_507 }])
})

test('an installed compaction applies only to the first main request across in-turn gaps', async ($, on) => {
  const files = savingsFiles(on)
  const env = savingsSession(on)
  on('session.compact', () => compactedPrefix)
  await $.session.start(restartStart)
  await savingsStart($, 'long-turn')
  await savingsStep($, 'long-turn')
  env.at(USAGE_NOW + MIN)
  await $.session.compact({ trigger: 'plugin', ...compactedPrefix })
  await savingsStep($, 'long-turn', 1)
  env.at(USAGE_NOW + 65 * MIN)
  env.usage(compactWrite)
  await savingsStep($, 'long-turn', 2)
  env.at(USAGE_NOW + 66 * MIN)
  await $.session.compact({ trigger: 'auto', ...compactedPrefix })
  env.at(USAGE_NOW + 130 * MIN)
  await savingsStep($, 'long-turn', 3)
  env.at(USAGE_NOW + 195 * MIN)
  await savingsStep($, 'long-turn', 4)
  expect(files.events()).toMatchObject([
    { kind: 'in-turn', result: 'cold', gapMin: 64 },
    { kind: 'in-turn', result: 'compacted', gapMin: 65, written: 103_507 },
    { kind: 'in-turn', result: 'cold', gapMin: 65 },
  ])
})

test('an unknown cold return includes the latest reason no ping was planned', async ($, on) => {
  const files = savingsFiles(on)
  const env = savingsSession(on, { isOn: true, missCauses: [],
    cache: { ttl: '1h', expiresAt: USAGE_NOW - MIN, isWarm: false, recacheTokens: 300_000 } })
  await $.session.start(restartStart)
  env.usage(CACHE_WRITE)
  await savingsStart($, 'unknown-cold')
  await savingsStep($, 'unknown-cold')
  expect(files.events()).toMatchObject([{ kind: 'return', result: 'cold', cause: 'unknown', why: 'the cache is cold; the next message warms it' }])
})

const DEV_BRANCH = 'feat/cache-savings-and-warm-reuse'
const DEV_OID = `7314405${'a'.repeat(33)}`
const MANIFEST_PATH = '.claude-plugin/plugin.json'
const MARKETPLACE_PATH = '.claude-plugin/marketplace.json'
const marketplace = (source: string) => JSON.stringify({ plugins: [{ name: 'cockpit', source }] })
const installationProbe = (path: string) => {
  const key = outputKey(path)
  return key.endsWith(`/${MANIFEST_PATH}`) || key.endsWith(`/${MARKETPLACE_PATH}`) || key.endsWith('/.git')
}

function installationFiles(on: On, entries: Record<string, string | null>) {
  savingsSession(on)
  const files = new Map<string, string | null>(Object.entries({ [MANIFEST_PATH]: JSON.stringify({ version: '1.0.9' }), ...entries }))
  let root = ''
  const titles: string[] = []
  const fileAt = (path: string) => {
    const key = outputKey(path)
    for (const [file, contents] of files) if (outputKey(`${root}/${file}`) === key) return contents
    return undefined
  }
  on('fs.read', (_, e) => {
    const path = outputKey(e.path)
    if (path.endsWith(`/${MANIFEST_PATH}`)) root = path.slice(0, -MANIFEST_PATH.length - 1)
    const contents = fileAt(path)
    return typeof contents === 'string' ? fileRead(e, contents) : { deny: 'File unavailable' }
  })
  on('fs.stat', (_, e) => {
    const contents = fileAt(e.path)
    return contents === undefined ? { deny: 'File unavailable' }
      : { value: { kind: contents === null ? 'dir' : 'file', isLink: false, size: contents?.length ?? 0, mtimeMs: NOW } }
  })
  on('ui.open', (_, e) => {
    if (e.title) titles.push(e.title)
    return { value: { isPlaced: true } }
  })
  return { files, titles }
}

const openCockpit = ($: Engine) => $.command.run({ command: 'cockpit', args: '', origin: { kind: 'composer' }, presentation: { columns: 80, isFullscreen: false } })

const installationCases: { name: string; entries: Record<string, string | null>; title: string; footer?: string }[] = [
  { name: 'a release', entries: {}, title: 'Cockpit 1.0.9', footer: 'Cockpit 1.0.9' },
  { name: 'a release nested three folders inside another checkout', entries: {
    '../../../.git': null, '../../../.git/HEAD': 'ref: refs/heads/consumer', '../../../.git/refs/heads/consumer': DEV_OID,
  }, title: 'Cockpit 1.0.9', footer: 'Cockpit 1.0.9' },
  { name: 'a release under a marketplace that points elsewhere', entries: {
    '../../../.git': null, '../../../.git/HEAD': DEV_OID, [`../../../${MARKETPLACE_PATH}`]: marketplace('./cockpit'),
  }, title: 'Cockpit 1.0.9', footer: 'Cockpit 1.0.9' },
  { name: 'a loose ref in the checkout that lists this plugin', entries: { '../.git': null, '../.git/HEAD': `ref: refs/heads/${DEV_BRANCH}\n`,
    [`../${MARKETPLACE_PATH}`]: marketplace('./cockpit'), [`../.git/refs/heads/${DEV_BRANCH}`]: `${DEV_OID}\n` },
    title: 'Cockpit 1.0.9 · dev', footer: `Cockpit 1.0.9 · dev · ${DEV_BRANCH} @ 7314405` },
  { name: 'packed refs', entries: { [MARKETPLACE_PATH]: marketplace('.'), '.git': null, '.git/HEAD': 'ref: refs/heads/main',
    '.git/packed-refs': `# pack-refs with: peeled\r\n${'c'.repeat(40)} refs/heads/main-old\r\n${DEV_OID} refs/heads/main\r\n` },
    title: 'Cockpit 1.0.9 · dev', footer: 'Cockpit 1.0.9 · dev · main @ 7314405' },
  { name: 'a detached HEAD', entries: { [MARKETPLACE_PATH]: marketplace('.'), '.git': null, '.git/HEAD': `${DEV_OID}\n` },
    title: 'Cockpit 1.0.9 · dev', footer: 'Cockpit 1.0.9 · dev @ 7314405' },
  { name: 'a worktree with a common directory', entries: { [`../${MARKETPLACE_PATH}`]: marketplace('./cockpit'), '../.git': 'gitdir: ../git data/worktrees/pane\n',
    '../../git data/worktrees/pane/HEAD': 'ref: refs/heads/worktree', '../../git data/worktrees/pane/commondir': '../..\n',
    '../../git data/refs/heads/worktree': DEV_OID }, title: 'Cockpit 1.0.9 · dev', footer: 'Cockpit 1.0.9 · dev · worktree @ 7314405' },
  { name: 'a checkout with an unreadable manifest', entries: { [MARKETPLACE_PATH]: marketplace('.'), [MANIFEST_PATH]: null, '.git': null, '.git/HEAD': DEV_OID },
    title: 'Cockpit', footer: 'dev @ 7314405' },
  { name: 'a release with an unreadable manifest', entries: { [MANIFEST_PATH]: null }, title: 'Cockpit' },
  { name: 'an unreadable HEAD', entries: { [MARKETPLACE_PATH]: marketplace('.'), '.git': null }, title: 'Cockpit 1.0.9 · dev', footer: 'Cockpit 1.0.9 · dev' },
  { name: 'an unreadable branch ref', entries: { [MARKETPLACE_PATH]: marketplace('.'), '.git': null, '.git/HEAD': 'ref: refs/heads/topic' },
    title: 'Cockpit 1.0.9 · dev', footer: 'Cockpit 1.0.9 · dev · topic' },
]

for (const fixture of installationCases) test(`the pane identifies ${fixture.name}`, async ($, on) => {
  const { titles } = installationFiles(on, fixture.entries)
  await $.session.start(restartStart)
  await openCockpit($)
  expect(titles).toEqual([fixture.title])
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const footer = await pane.find({ type: 'Text', text: /^(?:Cockpit|dev)\b/ })
  expect(footer?.text).toBe(fixture.footer)
  if (fixture.footer) expect(footer?.props.dimColor).toBe(true)
  await pane.unmount()
})

test('opening the pane again picks up a changed branch and shortens the footer at narrow widths', async ($, on) => {
  const { files, titles } = installationFiles(on, { [MARKETPLACE_PATH]: marketplace('.'), '.git': null,
    '.git/HEAD': `ref: refs/heads/${DEV_BRANCH}`, [`.git/refs/heads/${DEV_BRANCH}`]: DEV_OID })
  await $.session.start(restartStart)
  await openCockpit($)
  const columns = 21
  const narrow = await $.ui.mount({ ...PANE, surface: 'terminal', props: { ...PANE.props, bodyColumns: columns } })
  const footer = await narrow.find({ type: 'Text', text: /^Cockpit / })
  expect(footer?.text).toBe(`Cockpit 1.0.9 · dev · ${DEV_BRANCH}`.slice(0, columns - 1) + '…')
  expect(footer?.props).toMatchObject({ dimColor: true, wrap: 'truncate-end' })
  await narrow.unmount()
  files.set('.git/HEAD', 'ref: refs/heads/next')
  files.set('.git/refs/heads/next', `9876543${'b'.repeat(33)}`)
  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await band.find({ type: 'Button', key: 'map' }))?.props.label).toBe('Cockpit')
  await band.press({ key: 'map' })
  expect(titles).toEqual(['Cockpit 1.0.9 · dev', 'Cockpit 1.0.9 · dev'])
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await pane.find({ type: 'Text', text: /^Cockpit / }))?.text).toBe('Cockpit 1.0.9 · dev · next @ 9876543')
  await band.unmount()
  await pane.unmount()
})

test('a stalled version read leaves session start free to finish', async ($, on) => {
  savingsSession(on)
  let markReading!: () => void
  let releaseRead!: () => void
  const reading = new Promise<void>(resolve => { markReading = resolve })
  const blocked = new Promise<void>(resolve => { releaseRead = resolve })
  on('fs.read', async (_, e) => {
    if (!outputKey(e.path).endsWith(`/${MANIFEST_PATH}`)) return { deny: 'File unavailable' }
    markReading()
    await blocked
    return fileRead(e, JSON.stringify({ version: '1.0.9' }))
  })
  const started = $.session.start(restartStart)
  const timers = globalThis as unknown as { setTimeout: (callback: () => void, ms: number) => number; clearTimeout: (id: number) => void }
  let timeout: number | undefined
  try {
    await reading
    const watchdog = new Promise<boolean>(resolve => { timeout = timers.setTimeout(() => resolve(false), 500) })
    expect(await Promise.race([started.then(() => true), watchdog])).toBe(true)
  } finally {
    if (timeout !== undefined) timers.clearTimeout(timeout)
    releaseRead()
    await started
  }
})

test('only the newer pane open uses its title when the older read finishes last', async ($, on) => {
  savingsSession(on)
  const titles: string[] = []
  let markStartupRead!: () => void
  let markOlderRead!: () => void
  let releaseOlderRead!: () => void
  const startupRead = new Promise<void>(resolve => { markStartupRead = resolve })
  const olderRead = new Promise<void>(resolve => { markOlderRead = resolve })
  const held = new Promise<void>(resolve => { releaseOlderRead = resolve })
  let reads = 0
  on('fs.read', async (_, e) => {
    if (!outputKey(e.path).endsWith(`/${MANIFEST_PATH}`)) return { deny: 'File unavailable' }
    const read = ++reads
    if (read === 1) markStartupRead()
    if (read === 2) {
      markOlderRead()
      await held
    }
    return fileRead(e, JSON.stringify({ version: read <= 2 ? '1.0.8' : '1.0.9' }))
  })
  on('ui.open', (_, e) => { if (e.title) titles.push(e.title); return { value: { isPlaced: true } } })
  await $.session.start(restartStart)
  await startupRead
  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  const older = openCockpit($)
  try {
    await olderRead
    await band.press({ key: 'map' })
    expect(titles).toEqual(['Cockpit 1.0.9'])
  } finally {
    releaseOlderRead()
    await older
    await band.unmount()
  }
  expect(titles).toEqual(['Cockpit 1.0.9'])
})

async function mountSessionGauges($: Engine, on: On, autoCompactThreshold?: number) {
  mock.clock(on, { now: NOW })
  on('command.register', () => ({ value: { command: 'cockpit' } }))
  on('session.model', () => ({ value: 'main' }))
  on('agent.list', () => ({ value: [] }))
  on('store.get', (_, e) => ({ value: e.key === 'keepWarm' ? true : undefined }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.usage', () => ({ value: {
    startedAt: NOW,
    context: { window: 400_000, tokens: 387_000, percent: 97, breakdown: {
      categories: [], totalTokens: 387_000, maxTokens: 400_000, rawMaxTokens: 400_000,
      autocompactSource: 'settings', percentage: 97, gridRows: [], model: 'main', memoryFiles: [], mcpTools: [], agents: [],
      isAutoCompactEnabled: true, apiUsage: null,
      ...(autoCompactThreshold === undefined ? {} : { autoCompactThreshold }),
    } },
    rateLimits: [],
    promptCache: { isWarm: true, expiresAt: NOW + 42 * MIN, ttl: '1h' },
  } }))
  await $.session.start(restartStart)
  return $.ui.mount({ ...PANE, surface: 'terminal' })
}

const gaugeBars = async (pane: Mounted<'terminal', 'Pane'>) =>
  (await pane.findAll({ type: 'Text', text: /^[▰┃]+$/ })).filter(part => part.props.maxLines === 1)

test('terminal bars mark cache renewal and context compaction at their cells', async ($, on) => {
  const pane = await mountSessionGauges($, on, 387_000)
  const bars = await gaugeBars(pane)
  // The pane is 69 cells across. Cache renewal is 3 minutes before its 1-hour expiry.
  expect(bars.map(bar => [bar.text?.length, bar.text?.indexOf('┃')])).toEqual([[69, 3], [69, 66]])
  expect(bars.map(bar => bar.text?.lastIndexOf('┃'))).toEqual([3, 66])
  const ticks = await pane.findAll({ type: 'Text', text: '┃' })
  expect(ticks.length > 0 && ticks.every(tick => tick.props.color === undefined && !tick.props.dimColor)).toBe(true)
  await pane.unmount()
})

test('a missing compaction threshold leaves the context bar and detail unmarked', async ($, on) => {
  const pane = await mountSessionGauges($, on)
  expect((await pane.find({ type: 'Text', text: /^387k \/ 400k/ }))?.text).toBe('387k / 400k')
  expect((await gaugeBars(pane))[1]?.text).toBe('▰'.repeat(69))
  await pane.unmount()
})

// Mimic the host discarding its state values while leaving the plugin module loaded.
function mockConversationState(on: On, beforeRead?: (key: string) => Promise<void> | undefined) {
  let replacement: Map<string, unknown> | undefined
  on('state.get', async (_, e, next) => {
    const wait = e.plugin === 'cockpit' ? beforeRead?.(e.key) : undefined
    if (wait) await wait
    const result = await next(e)
    if (e.plugin !== 'cockpit' || !replacement || result.value === undefined) return result
    return { value: { ...result.value, value: replacement.get(e.key) } }
  })
  on('state.set', async (_, e, next) => {
    const result = await next(e)
    if (e.plugin === 'cockpit' && result.value?.isSet) replacement?.set(e.key, e.value)
    return result
  })
  return (state: Map<string, unknown>) => { replacement = state }
}

test('a timed ping and kept return are logged, and savings is display-only in the narrow pane and command', async ($, on) => {
  const files = savingsFiles(on)
  const env = savingsSession(on, { isOn: true, cache: { ttl: '1h', expiresAt: USAGE_NOW + 3 * MIN + 5_000, isWarm: true, recacheTokens: 300_000 } })
  const replace = mockConversationState(on)
  const transcript = new Map<string, unknown>()
  replace(transcript)
  on('model.fork', () => ({ value: { isAnswered: true, text: 'ok', usage: CACHE_READ } }))
  await $.session.start(restartStart)
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal', props: { ...PANE.props, bodyColumns: 36 } })
  expect(await pane.find({ type: 'Text', text: /^(This week|Last break)/ })).toBeUndefined()
  env.at(USAGE_NOW + 5_000)
  await savingsMeasure($)
  await files.firstWrite
  expect(files.events()).toMatchObject([{ kind: 'ping', held: true, ttl: '1h', usage: { read: 300_000, write5m: 0, write1h: 0 } }])
  env.at(USAGE_NOW + 5 * MIN)
  const kept = transcript.get('keptCache')
  expect(kept).toMatchObject({ stretch: { pings: 1, plannedExpiry: USAGE_NOW + 60 * MIN + 5_000 } })
  replace(new Map([['keptCache', kept]]))
  env.clearCache()
  await $.session.start(restartStart)
  await savingsStart($, 'return')
  await savingsStep($, 'return')
  await savingsComplete($, 'return')
  expect(files.events()[1]).toMatchObject({ kind: 'return', result: 'kept', session: 'one', pings: 1, usd: 2.34 })
  expect(files.events()[1]?.pingUsd?.toFixed(5)).toBe('0.06012')
  expect((await pane.find({ type: 'Text', text: /^Last break: \d.* away · kept warm by 1 ping \(\$0\.06\) · saved about \$2\.28 after ping costs$/ }))?.props)
    .toMatchObject({ dimColor: true, wrap: 'wrap' })
  expect(await pane.find({ type: 'Text', text: 'This week: 1 of 1 long break kept warm · saved about $2.28 after ping costs' })).toBeDefined()
  expect(await pane.find({ type: 'Text', text: 'Renews an idle session\'s cache before it expires' })).toBeDefined()
  const report = await $.command.run({ command: 'cockpit', args: 'savings', origin: { kind: 'composer' }, presentation: { columns: 80, isFullscreen: false } })
  expect(env.hint()).toBe('[savings]')
  expect(report).toMatchObject({ isTextDisplayOnly: true })
  expect(report.text).toContain('Total  net saved 300,000 tok (list est. $2.28)')
  await pane.unmount()
})

test('a missed planned ping returns cold, in-turn gaps use request starts, and reopening or clearing does not duplicate returns', async ($, on) => {
  const files = savingsFiles(on)
  const expiry = USAGE_NOW + 20 * MIN
  const env = savingsSession(on, { isOn: true, cache: { ttl: '1h', expiresAt: expiry, isWarm: true, recacheTokens: 300_000 } })
  const replace = mockConversationState(on)
  const transcript = new Map<string, unknown>()
  replace(transcript)
  await $.session.start(restartStart)
  const oldCache = transcript.get('keptCache')
  expect(oldCache).toMatchObject({ stretch: { idleSince: expiry - 60 * MIN, plannedExpiry: expiry, pings: 0 } })
  env.at(expiry + MIN)
  env.latency(15 * MIN)
  env.usage(CACHE_WRITE)
  await savingsStart($, 'after-sleep')
  await savingsStep($, 'after-sleep')
  expect(files.events()).toMatchObject([{ kind: 'return', cause: 'asleep-or-closed', result: 'cold', idleMin: 61, usage: { write: 276_132, write1h: 276_132 } }])
  expect(files.events()[0]?.usd.toFixed(2)).toBe('2.15')
  await $.session.start(restartStart) // Reload with the same turn still held.
  await savingsStep($, 'after-sleep')
  expect(files.events()).toHaveLength(1)
  env.latency(0)
  env.at(expiry + 63 * MIN)
  await savingsStep($, 'after-sleep', 1)
  expect(files.events()[1]).toMatchObject({ kind: 'in-turn', gapMin: 62, result: 'cold', cause: 'prefix-changed' })
  await savingsComplete($, 'after-sleep')

  await $.session.end({ reason: 'resume', sessionId: 'other', resume: { id: 'one' } })
  replace(new Map([['keptCache', oldCache]]))
  env.clearCache()
  await savingsStart($, 'after-sleep')
  await savingsStep($, 'after-sleep')
  expect(files.events()).toHaveLength(2)

  replace(new Map([['keptCache', oldCache]])) // A process starts from the same transcript.
  env.clearCache()
  await $.session.start(restartStart)
  await $.classic.SessionStart({ source: 'resume', seconds_since_last_response: 120 * 60, context_tokens: 300_000, prompt_cache_likely_expired: true })
  await savingsStart($, 'after-sleep')
  await savingsStep($, 'after-sleep')
  expect(files.events()).toHaveLength(2)

  await $.session.end({ reason: 'clear', sessionId: 'one', resume: { id: 'one' } })
  replace(new Map())
  env.session('fresh')
  env.clearCache()
  await $.classic.SessionStart({ source: 'clear' })
  await savingsStart($, 'fresh')
  await savingsStep($, 'fresh')
  expect(files.events()).toHaveLength(2)
})

test('a fork with usage and no text renews the next ping and earns credit on return', async ($, on) => {
  const files = savingsFiles(on)
  const start = USAGE_NOW + 5_000
  const env = savingsSession(on, { isOn: true, cache: { ttl: '1h', expiresAt: start + 3 * MIN, isWarm: true, recacheTokens: 300_000 } })
  const transcript = new Map<string, unknown>()
  mockConversationState(on)(transcript)
  on('model.fork', () => ({ value: { isAnswered: false, reason: 'empty-reply', usage: CACHE_READ } }))
  await $.session.start(restartStart)
  env.at(start)
  await savingsMeasure($)
  await files.firstWrite
  const kept = transcript.get('keptCache')
  env.at(start + 5 * MIN)
  await savingsStart($, 'return-after-empty-reply')
  await savingsStep($, 'return-after-empty-reply')
  expect({ kept, events: files.events(), totals: env.days()[dayKey(USAGE_NOW)] }).toMatchObject({
    kept: { expiresAt: start + 60 * MIN, stretch: { pings: 1, renewals: 1, plannedExpiry: start + 60 * MIN } },
    events: [{ kind: 'ping', held: true, sent: true }, { kind: 'return', result: 'kept', pings: 1, usd: 2.34 }],
    totals: { pings: 1, saved: 300_000 },
  })
  expect((kept as KeptCache).stretch?.stopped).toBeUndefined()
})

test('a classic fork supplies the first cold return when the transcript has no kept cache', async ($, on) => {
  const files = savingsFiles(on)
  const env = savingsSession(on)
  await $.session.start(restartStart)
  await $.classic.SessionStart({ source: 'fork', seconds_since_last_response: 12 * 60, context_tokens: 55_000, prompt_cache_likely_expired: true })
  env.usage(CACHE_WRITE)
  await savingsStart($, 'fork-return')
  await savingsStep($, 'fork-return')
  expect(files.events()).toMatchObject([{ kind: 'return', result: 'cold', cause: 'off', idleMin: 12, ttl: '5m', pings: 0 }])
})

test('concurrent log writers preserve events across rotation and totals survive a missing data folder', async ($, on) => {
  const files = savingsFiles(on)
  const env = savingsSession(on, { agents: [SUBAGENT] })
  files.put(files.rotated, '{"id":"discarded"}\n')
  files.put(files.active, `${JSON.stringify({ id: 'archive', padding: 'x'.repeat(2 * 1024 * 1024 - 120) })}\nnot valid json\n`)
  files.conflicts.add(files.active)
  files.conflicts.add(files.rotated)
  await $.session.start(restartStart)
  await Promise.all(['one', 'two', 'three', 'one'].map(id => savingsStep($, id, 0, SUBAGENT.id)))
  expect(files.events(files.rotated).map(e => e.id)).toEqual(['archive'])
  expect(files.events().map(e => e.id).sort()).toEqual(['one', 'three', 'two'].map(id => `one/${id}/reuse/a1`))
  expect(files.writes.some(w => w.path === files.rotated && w.isSet && (w.ifVersion ?? 0) > 0)).toBe(true)
  expect(files.writes.every(w => w.ifVersion !== undefined)).toBe(true)
  expect(files.writes.filter(w => !w.isSet).map(w => w.path)).toEqual(expect.arrayContaining([files.active, files.rotated]))
  expect(env.storeMisses).toContain('savings')
  files.disableFolder()
  await savingsStep($, 'four', 0, SUBAGENT.id)
  expect(files.events()).toHaveLength(3)
  expect(env.days()[dayKey(USAGE_NOW)]).toMatchObject({ reused: 4 })
})

const SUBAGENT: AgentInfo = {
  id: 'a1', type: 'Explore', description: 'Read hooks', label: 'Read hooks', status: 'completed', taskStatus: 'completed',
  kind: 'local_agent', cwd: '/', model: USAGE_MODEL, effort: 'high', tokenCount: 300_003, tokenSamples: [300_003],
  startTime: USAGE_NOW - 10 * MIN, lastRequest: { at: USAGE_NOW - 2 * MIN, model: USAGE_MODEL, cacheTtl: '1h' },
  hasRow: true, usage: [CACHE_READ, { ...CACHE_WRITE, model: 'claude-sonnet-5-5' }], cost: { usd: 1.27 },
}
const WARM_RUN = { ...finishedRun, startedAt: USAGE_NOW - 10 * MIN, endedAt: USAGE_NOW - 2 * MIN, lastAt: USAGE_NOW - 3 * MIN,
  model: 'fixture-model', effort: 'high', contextTokens: 4_510, tokens: { input: 1_000, read: 3_500, write: 0, output: 10 },
} as const

test('opened token totals and warm candidates survive a transcript round trip and a subagent reuse logs once', async ($, on) => {
  const files = savingsFiles(on)
  const listed = [SUBAGENT]
  const env = savingsSession(on, { agents: listed })
  const replace = mockConversationState(on)
  const transcript = new Map<string, unknown>([['keptMap', { finishedShown: 20, entries: [
    { ...WARM_RUN, sandbox: 'workspace-write' },
    { ...WARM_RUN, id: 'ephemeral', label: 'Temporary', resumable: false },
    { ...WARM_RUN, id: 'no-id', label: 'Missing ID', session: undefined },
    { ...WARM_RUN, id: 'expired', label: 'Expired', lastAt: USAGE_NOW - 61 * MIN },
    { ...WARM_RUN, id: 'agy', type: 'Antigravity', family: 'antigravity', label: 'Other run' },
  ] }]])
  replace(transcript)
  let permissionChecks = 0
  on('tool.check', { tool: WARM_TOOL }, () => { permissionChecks++; return { decision: 'allow' } })
  await $.session.start(restartStart)
  expect(env.specs).toMatchObject([{ isDeferred: false, description: expect.stringContaining('tell it what changed') }])
  const result = await $.tool.call({ tool: WARM_TOOL })
  expect(typeof result.result).toBe('string')
  const warm = JSON.parse(result.result as string) as { kind: string; label: string; continueWith: string; warmUntil: string }[]
  expect(warm).toHaveLength(4)
  expect(warm.find(a => a.kind === 'Explore')).toMatchObject({ label: 'Read hooks', model: USAGE_MODEL, effort: 'high',
    finished: new Date(USAGE_NOW - 2 * MIN).toISOString(), warmUntil: new Date(USAGE_NOW + 58 * MIN).toISOString(),
    contextTokens: 300_003, continueWith: 'SendMessage to a1' })
  expect(warm.find(a => a.label === WARM_RUN.label)?.continueWith).toBe(`codex --sandbox workspace-write exec resume ${WARM_RUN.session} -m fixture-model -c model_reasoning_effort="high"`)
  expect(warm.filter(a => a.continueWith === 'not resumable')).toHaveLength(2)
  expect(permissionChecks).toBe(0)
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await pane.find({ type: 'Text', text: /cache read$/ })).toBeUndefined()
  for (const id of ['a1', WARM_RUN.id, 'agy']) await pane.press({ key: `open:${id}` })
  expect((await pane.findAll({ type: 'Text', text: /cache read$/ })).map(e => e.text?.trim()).sort()).toEqual([
    '1,000 input · 3,500 cache read', '30 input · 300,000 cache read',
  ])
  expect(await pane.find({ type: 'Text', text: /276,132 cache write · 6 output/ })).toBeDefined()
  expect(await pane.find({ type: 'Text', text: /Engine estimate \$1\.27/ })).toBeDefined()
  await pane.unmount()
  const saved = transcript.get('keptMap')
  expect(saved).toMatchObject({ entries: expect.arrayContaining([expect.objectContaining({ id: 'a1', open: true,
    tokens: { input: 30, read: 300_000, write: 276_132, output: 6 }, cost: { source: 'engine', usd: 1.27 } })]) })
  expect(JSON.stringify(saved)).not.toContain('samples')

  await savingsStep($, 'continue-a1', 0, 'a1')
  await savingsStep($, 'continue-a1', 1, 'a1')
  await savingsStep($, 'continue-a1', 0, 'a1')
  expect(files.events()).toMatchObject([{ kind: 'reuse', family: 'claude', agent: 'a1', cacheRead: 300_000, cacheWrite: 0, usd: 2.34 }])
  listed.length = 0
  replace(new Map([['keptMap', saved]]))
  await $.session.start(restartStart)
  expect(env.specs[1]?.description).toBe(env.specs[0]?.description)
  const desktop = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const sources = (await desktop.findAll({ type: 'Svg' })).map(e => String(e.props.source)).join('\n')
  expect(sources).toContain('30 input · 300,000 cache read')
  expect(sources).toContain('1,000 input · 3,500 cache read')
  expect(sources).toContain('Engine estimate $1.27')
  await desktop.unmount()
})

test('an explicit shell resume logs reuse from the first request and the card takes only that run’s cumulative delta', async ($, on) => {
  const files = savingsFiles(on)
  const env = savingsSession(on)
  const h = (USAGE_NOW - 10 * MIN).toString(16).padStart(12, '0')
  const session = `${h.slice(0, 8)}-${h.slice(8)}-7000-8000-000000000001`
  mockConversationState(on)(new Map([['keptMap', { entries: [{ ...WARM_RUN, session }], finishedShown: 0 }]]))
  mock.env(on, { CODEX_HOME: '/codex' })
  const day = new Date(USAGE_NOW - 10 * MIN)
  const dir = `/codex/sessions/${day.getFullYear()}/${String(day.getMonth() + 1).padStart(2, '0')}/${String(day.getDate()).padStart(2, '0')}`
  const name = `rollout-${session}.jsonl`
  on('fs.list', (_, e) => ({ value: fixturePath(e.path) === dir ? [{ name, kind: 'file', isLink: false, size: 0, mtimeMs: USAGE_NOW }] : [] }))
  const row = (at: number, input: number, read: number, output: number, firstRead: number) => JSON.stringify({ timestamp: new Date(at).toISOString(),
    type: 'event_msg', payload: { type: 'token_count', info: {
      total_token_usage: { input_tokens: input, cached_input_tokens: read, output_tokens: output },
      last_token_usage: { input_tokens: 500, cached_input_tokens: firstRead, output_tokens: 10 },
    } } })
  const before = row(USAGE_NOW - 2 * MIN, 1_000, 700, 100, 350)
  on('tool.run', { tool: 'Bash' }, () => {
    const first = row(USAGE_NOW + 1_000, 1_500, 1_100, 110, 400)
    const last = row(USAGE_NOW + 2_000, 2_000, 1_550, 120, 450)
    const later = row(USAGE_NOW + 10_000, 8_000, 7_000, 450, 490)
    files.put(`${dir}/${name}`, [before, first, last, later].join('\n'))
    env.at(USAGE_NOW + 3_000)
    return { result: { stdout: '', stderr: '', interrupted: false } }
  })
  await $.session.start(restartStart)
  await $.tool.call({ tool: 'Bash', tool_use_id: 'resume-call', command: `codex --sandbox=workspace-write exec resume ${session} -m fixture-model -c model_reasoning_effort=high follow-up`, description: 'Continue' })
  await savingsMeasure($)
  await savingsMeasure($)
  expect(files.events()).toMatchObject([{ kind: 'reuse', family: 'codex', agent: WARM_RUN.id, cacheRead: 400, cacheWrite: 0 }])
  expect(files.events()[0]?.usd).toBeUndefined()
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await pane.press({ key: 'open:resume-call' })
  expect(await pane.find({ type: 'Text', text: /150 input · 850 cache read/ })).toBeDefined()
  expect(await pane.find({ type: 'Text', text: /0 cache write · 20 output/ })).toBeDefined()
  expect(await pane.find({ type: 'Text', text: /codex --sandbox workspace-write exec resume/ })).toBeDefined()
  await pane.unmount()
})

test('a large new suffix neither turns a prefix hit cold nor counts toward a missed prefix', async ($, on) => {
  const files = savingsFiles(on)
  const env = savingsSession(on, { isOn: true, prefix: 30_000 })
  const replace = mockConversationState(on)
  const kept = { ttl: '1h', requestAt: USAGE_NOW - 40 * MIN, expiresAt: USAGE_NOW + 20 * MIN,
    tokens: 30_000, idleSince: USAGE_NOW - 70 * MIN, stretch: { idleSince: USAGE_NOW - 70 * MIN, pings: 1, renewals: 1 } }
  replace(new Map([['keptCache', kept]]))
  await $.session.start(restartStart)
  env.usage({ ...CACHE_READ, cache_read_input_tokens: 30_000, cache_creation_input_tokens: 40_000 })
  await savingsStart($, 'added-material')
  await savingsStep($, 'added-material')
  const saved = env.days()[dayKey(USAGE_NOW)]

  env.clearCache()
  replace(new Map([['keptCache', kept]]))
  await $.session.start(restartStart)
  env.usage({ ...CACHE_WRITE, cache_creation_input_tokens: 70_000, ephemeral_1h_input_tokens: 70_000 })
  await savingsStart($, 'cold-material')
  await savingsStep($, 'cold-material')

  env.clearCache()
  replace(new Map())
  await $.session.start(restartStart)
  env.usage({ ...CACHE_READ, cache_read_input_tokens: 30_000 })
  await savingsStart($, 'with-gap')
  await savingsStep($, 'with-gap')
  env.at(USAGE_NOW + 61 * MIN)
  env.usage({ ...CACHE_WRITE, cache_creation_input_tokens: 70_000, ephemeral_1h_input_tokens: 70_000 })
  await savingsStep($, 'with-gap', 1)
  const totals = env.days()[dayKey(USAGE_NOW)]
  expect({ saved: saved?.saved, misses: totals?.missed, prices: files.events().map(e => e.usd?.toFixed(3)),
    results: files.events().map(e => e.result) }).toEqual({ saved: 30_000, misses: 60_000,
    prices: ['0.234', '0.234', '0.234'], results: ['kept', 'cold', 'cold'] })
})

test('a ping that writes the cache again counts as its renewal, at the price of the write', async ($, on) => {
  const files = savingsFiles(on)
  const start = USAGE_NOW + 5_000
  const env = savingsSession(on, { isOn: true, cache: { ttl: '1h', expiresAt: start + 3 * MIN, isWarm: true, recacheTokens: 300_000 } })
  const transcript = new Map<string, unknown>()
  mockConversationState(on)(transcript)
  on('model.fork', () => ({ value: { isAnswered: true, text: 'ok', usage: CACHE_WRITE } }))
  await $.session.start(restartStart)
  env.at(start)
  await savingsMeasure($)
  await files.firstWrite
  const kept = transcript.get('keptCache')
  env.at(start + 5 * MIN)
  await savingsStart($, 'return-after-miss')
  await savingsStep($, 'return-after-miss')
  expect({ kept, events: files.events() }).toMatchObject({
    kept: { expiresAt: start + 60 * MIN, stretch: { pings: 1, renewals: 1, plannedExpiry: start + 60 * MIN } },
    events: [{ kind: 'ping', held: false, sent: true, usage: { write: 276_132 } }, { kind: 'return', result: 'kept', pings: 1, renewals: 1, saved: 300_000, usd: 2.34 }],
  })
  expect((kept as KeptCache).stretch?.stopped).toBeUndefined()
  expect(files.events()[1]?.pingUsd).toBeGreaterThan(2)
})

test('pings stay counted when the engine reports each renewal moments after the ping', async ($, on) => {
  const files = savingsFiles(on)
  const reported = (expiresAt: number): SessionPromptCache => ({ ttl: '1h', expiresAt, isWarm: true, recacheTokens: 300_000 })
  let now = USAGE_NOW + 5_000
  const env = savingsSession(on, { isOn: true, cache: reported(now + 3 * MIN) })
  const transcript = new Map<string, unknown>()
  mockConversationState(on)(transcript)
  const stretch = () => (transcript.get('keptCache') as KeptCache).stretch
  // The second renewal shows in the session's figures before the ping has its answer.
  let isEarly = false
  on('model.fork', async () => {
    env.at(now + 2_000)
    if (isEarly) {
      env.setCache(reported(now + 60 * MIN + 14))
      await savingsMeasure($)
    }
    return { value: { isAnswered: true, text: 'ok', usage: CACHE_READ } }
  })
  await $.session.start(restartStart)
  env.at(now)
  await savingsMeasure($)
  await files.firstWrite
  env.setCache(reported(now + 60 * MIN + 14))
  await savingsMeasure($)
  expect(stretch()).toMatchObject({ pings: 1, renewals: 1, plannedExpiry: now + 60 * MIN + 14 })
  isEarly = true
  now += 57 * MIN + 14
  env.at(now)
  await savingsMeasure($)
  for (let i = 0; i < 1_000 && files.events().length < 2; i++) await Promise.resolve()
  await savingsMeasure($)
  expect(stretch()).toMatchObject({ pings: 2, renewals: 2, plannedExpiry: now + 60 * MIN + 14 })
  env.at(now + 5 * MIN)
  await savingsStart($, 'return')
  await savingsStep($, 'return')
  await savingsComplete($, 'return')
  expect(files.events()[2]).toMatchObject({ kind: 'return', result: 'kept', pings: 2, renewals: 2, saved: 300_000, usd: 2.34 })
  expect(files.events()[2]?.pingUsd?.toFixed(5)).toBe('0.12024')
  expect(env.days()[dayKey(USAGE_NOW)]).toMatchObject({ pings: 2, savedCount: 1, saved: 300_000 })
  // The next idle stretch starts from nothing.
  expect(stretch()).toMatchObject({ idleSince: now + 5 * MIN, pings: 0, renewals: 0 })
})

for (const answered of ['before', 'during', 'after']) test(`the expiry a ping sets, answered ${answered} an interrupted turn, stands until a later request is answered`, async ($, on) => {
  const files = savingsFiles(on)
  const start = USAGE_NOW + 5_000
  const env = savingsSession(on, { isOn: true, cache: { ttl: '1h', expiresAt: start + 3 * MIN, isWarm: true, recacheTokens: 300_000 } })
  const transcript = new Map<string, unknown>()
  mockConversationState(on)(transcript)
  let answer = () => {}
  const reply = new Promise<void>(done => { answer = done })
  on('model.fork', async () => {
    await reply
    return { value: { isAnswered: true, text: 'ok', usage: CACHE_READ } }
  })
  const pingAnswers = async (when: string) => {
    if (when !== answered) return
    answer()
    await files.firstWrite
  }
  await $.session.start(restartStart)
  env.at(start)
  await savingsMeasure($)
  await pingAnswers('before')
  // The session still reports the expiry from before the ping, and this turn ends before its first request.
  env.at(start + MIN)
  await savingsStart($, 'interrupted')
  await pingAnswers('during')
  await savingsComplete($, 'interrupted')
  await pingAnswers('after')
  await savingsMeasure($)
  expect(transcript.get('keptCache')).toMatchObject({ ttl: '1h', stretch: { idleSince: start + MIN, plannedExpiry: start + 60 * MIN } })
  // The next turn's request moves the cache to a shorter lifetime.
  const turnAt = start + 2 * MIN
  env.at(turnAt)
  await savingsStart($, 'shorter')
  await savingsStep($, 'shorter')
  env.setCache({ ttl: '5m', expiresAt: turnAt + 5 * MIN, isWarm: true, recacheTokens: 300_000 })
  await savingsComplete($, 'shorter')
  expect(transcript.get('keptCache')).toMatchObject({ ttl: '5m', stretch: { plannedExpiry: turnAt + 5 * MIN } })
  env.at(turnAt + 4 * MIN)
  await savingsMeasure($)
  for (let i = 0; i < 1_000 && files.events().length < 2; i++) await Promise.resolve()
  expect(files.events().map(e => [e.kind, e.ttl, e.at])).toEqual([['ping', '1h', start], ['ping', '5m', turnAt + 4 * MIN]])
})

test('a cache hit after a restart and an unanswered fork earns no credit', async ($, on) => {
  const files = savingsFiles(on)
  const env = savingsSession(on, { isOn: true })
  mockConversationState(on)(new Map([['keptCache', { ttl: '1h', requestAt: USAGE_NOW - 57 * MIN + 5_000,
    expiresAt: USAGE_NOW + 3 * MIN + 5_000, tokens: 300_000 }]]))
  on('model.fork', () => ({ value: { isAnswered: false, reason: 'nothing-to-fork' } }))
  await $.session.start(restartStart)
  env.at(USAGE_NOW + 5_000)
  await savingsMeasure($)
  await files.firstWrite
  env.at(USAGE_NOW + 5 * MIN)
  await savingsStart($, 'hit-after-fork')
  await savingsStep($, 'hit-after-fork')
  expect({ events: files.events(), totals: env.days()[dayKey(USAGE_NOW)] }).toMatchObject({
    events: [{ kind: 'ping', held: false }, { kind: 'return', result: 'kept', pings: 0 }],
    totals: { kept: 1, saved: 0, savedCount: 0 },
  })
})

test('a resumed transcript can pass both cache lifetimes before its first request', async ($, on) => {
  const files = savingsFiles(on)
  const env = savingsSession(on)
  await $.session.start(restartStart)
  await $.classic.SessionStart({ source: 'resume', seconds_since_last_response: 120, context_tokens: 300_000, prompt_cache_likely_expired: false })
  env.at(USAGE_NOW + 70 * MIN)
  env.usage(CACHE_WRITE)
  await savingsStart($, 'later-request')
  await savingsStep($, 'later-request')
  expect(files.events()).toMatchObject([{ kind: 'return', result: 'cold', idleMin: 72, usage: { write: 276_132 } }])
})

test('a live resumed agent adds this process’s tokens to the restored card exactly once', async ($, on) => {
  const listed: AgentInfo[] = []
  savingsSession(on, { agents: listed })
  const transcript = new Map<string, unknown>([['keptMap', { finishedShown: 0, entries: [{
    id: SUBAGENT.id, family: 'claude', type: SUBAGENT.type, label: SUBAGENT.label, status: 'completed',
    startedAt: USAGE_NOW - 10 * MIN, endedAt: USAGE_NOW - 2 * MIN, open: true,
    tokens: { input: 50, read: 1_000, write: 2_000, output: 100 }, cost: { source: 'engine', usd: 1 },
  }] }]])
  mockConversationState(on)(transcript)
  await $.session.start(restartStart)
  listed.push({ ...SUBAGENT, status: 'running', taskStatus: 'running', usage: [{ ...CACHE_READ,
    input_tokens: 10, cache_read_input_tokens: 500, cache_creation_input_tokens: 100, output_tokens: 20 }], cost: { usd: 0.25 } })
  await savingsMeasure($)
  await savingsMeasure($)
  await $.session.start(restartStart)
  const map = transcript.get('keptMap') as { entries: Agent[] }
  expect(map.entries.find(a => a.id === SUBAGENT.id)).toMatchObject({ status: 'running',
    tokens: { input: 60, read: 1_500, write: 2_100, output: 120 }, cost: { source: 'engine', usd: 1.25 } })
})

test('two failed shell resumes with unchanged counters keep the old cold expiry', async ($, on) => {
  const files = savingsFiles(on)
  const env = savingsSession(on)
  const at = USAGE_NOW - 100 * MIN
  const stamp = at.toString(16).padStart(12, '0')
  const session = `${stamp.slice(0, 8)}-${stamp.slice(8)}-7000-8000-000000000001`
  const transcript = new Map<string, unknown>([['keptMap', { finishedShown: 0, entries: [{
    ...WARM_RUN, session, startedAt: at, lastAt: at + MIN, endedAt: at + 2 * MIN,
  }] }]])
  mockConversationState(on)(transcript)
  mock.env(on, { CODEX_HOME: '/codex' })
  const date = new Date(at)
  const dir = `/codex/sessions/${date.getFullYear()}/${String(date.getMonth() + 1).padStart(2, '0')}/${String(date.getDate()).padStart(2, '0')}`
  const name = `rollout-${session}.jsonl`
  on('fs.list', (_, e) => ({ value: fixturePath(e.path) === dir ? [{ name, kind: 'file', isLink: false, size: 0, mtimeMs: at }] : [] }))
  const previous = { input_tokens: 90, cached_input_tokens: 80, output_tokens: 10 }
  const row = (time: number) => JSON.stringify({ timestamp: new Date(time).toISOString(), type: 'event_msg',
    payload: { type: 'token_count', info: { last_token_usage: previous, total_token_usage: previous } } })
  const records = [row(at + MIN)]
  files.put(`${dir}/${name}`, records.join('\n'))
  on('tool.run', { tool: 'Bash' }, () => {
    const time = USAGE_NOW + (records.length - 1) * MIN
    records.push(row(time + 500))
    files.put(`${dir}/${name}`, records.join('\n'))
    env.at(time + 1_000)
    return { result: { stdout: '', stderr: 'Failed to start', interrupted: false }, isError: true }
  })
  await $.session.start(restartStart)
  const ids = ['failed-resume-1', 'failed-resume-2']
  for (const [i, id] of ids.entries()) {
    env.at(USAGE_NOW + i * MIN)
    await $.tool.call({ tool: 'Bash', tool_use_id: id, command: `codex exec resume ${session} follow-up`, description: id })
    await savingsMeasure($)
  }
  const map = transcript.get('keptMap') as { entries: Agent[] }
  const warm = JSON.parse((await $.tool.call({ tool: WARM_TOOL })).result as string) as { label: string }[]
  expect(ids.map(id => {
    const card = map.entries.find(a => a.id === id)
    return { status: card?.status, lastAt: card?.lastAt, listed: warm.some(a => a.label === id) }
  })).toEqual(ids.map(() => ({ status: 'failed', lastAt: at + MIN, listed: false })))
})

for (const reason of ['clear', 'resume'] as const) {
  test(`an in-process ${reason} starts with the destination conversation's state`, async ($, on) => {
    const clock = mock.clock(on, { now: NOW })
    const replace = mockConversationState(on)
    on('command.register', () => ({ value: { command: 'cockpit' } }))
    on('agent.list', () => ({ value: [] }))
    on('store.get', () => ({ value: false }))
    on('session.start', (_, e) => ({ cwd: e.cwd }))
    on('session.end', (_, e) => ({ sessionId: e.sessionId }))
    on('session.model', () => ({ value: 'main' }))
    const seen: (string | undefined)[] = []
    on('session.usage', (_, e) => {
      seen.push(e.breakdown)
      return { value: { startedAt: NOW, context: { window: 100_000, tokens: 25_000, percent: 25 }, rateLimits: [] } }
    })
    const old = {
      entries: [{ ...finishedRun, label: 'Previous conversation' }],
      finishedShown: 0,
    }
    replace(new Map<string, unknown>([
      ['keptMap', old], ['keptCache', { ttl: '1h', expiresAt: NOW + 20 * MIN, requestAt: NOW - 40 * MIN }],
    ]))
    await $.session.start(restartStart)
    const before = await $.ui.mount({ ...PANE, surface: 'terminal' })
    expect(await before.find({ type: 'Text', text: /Previous conversation/ })).toBeDefined()
    await before.unmount()

    await $.session.end({ reason, sessionId: 'previous', resume: { id: 'previous' } })
    const destination = new Map<string, unknown>()
    replace(destination)
    if (reason === 'resume') {
      const keptMap = { entries: [{ ...finishedRun, label: 'Resumed conversation' }], finishedShown: 0 }
      // The kit does not expose a state replay call. Invoke the registered replay hook as the host does.
      type Replay = ($: EngineInterface, e: StateSetEvent, next: Next<'state.set'>) => Promise<unknown>
      let replay: Replay | undefined
      const capture = (event: string, matcher: { key?: string }, hook: Replay) => {
        if (event === 'state.set' && matcher.key === 'keptMap') replay = hook
        return { catch: () => undefined }
      }
      register(capture as unknown as Parameters<typeof register>[0], {})
      const engine = { state: {
        get: async ({ key }: { key: string }) => ({ value: destination.get(key), version: 0 }),
        set: async ({ key }: { key: string }, value: unknown) => { destination.set(key, value); return { isSet: true, version: 1 } },
      } } as unknown as EngineInterface
      const next = Object.assign(async () => {
        destination.set('keptMap', keptMap)
        return { value: { isSet: true, version: 1 } }
      }, { origin: { plugin: 'engine', tier: 'core' } }) as unknown as Next<'state.set'>
      await replay?.(engine, { plugin: 'cockpit', key: 'keptMap', value: keptMap, previous: undefined, lasts: 'transcript' }, next)
      destination.set('keptCache', { ttl: '1h', expiresAt: NOW + 20 * MIN, requestAt: NOW - 40 * MIN })
    }

    await clock.advance(5_000)
    expect(seen).toEqual(['summary', 'summary'])
    const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
    expect(await pane.find({ type: 'Text', text: /Previous conversation/ })).toBe(undefined)
    const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
    if (reason === 'clear') {
      expect(await pane.find({ type: 'Text', text: 'No agents running yet.' })).toBeDefined()
      expect(await band.find({ type: 'Text', text: '20m' })).toBe(undefined)
      expect(destination.has('keptMap')).toBe(false)
    } else {
      expect(await pane.find({ type: 'Text', text: /Resumed conversation/ })).toBeDefined()
      expect(await band.find({ type: 'Text', text: '20m' })).toBeDefined()
    }
    await band.unmount()
    await pane.unmount()
  })
}

for (const [source, reason] of [['notification', 'clear'], ['foreground completion', 'clear'], ['notification', 'resume']] as const) {
  test(`a final script read from a ${source} cannot add cards after ${reason}`, async ($, on) => {
    const clock = mock.clock(on, { now: NOW })
    const replace = mockConversationState(on)
    on('command.register', () => ({ value: { command: 'cockpit' } }))
    on('session.start', (_, e) => ({ cwd: e.cwd }))
    on('session.end', (_, e) => ({ sessionId: e.sessionId }))
    on('session.cwd', () => ({ value: '/' }))
    on('agent.list', () => ({ value: [] }))
    on('store.get', () => ({ value: false }))
    on('prompt.submit', (_, e) => ({ text: e.text }))
    const background = source === 'notification'
    on('tool.run', () => ({ result: {
      stdout: '', stderr: '', interrupted: false, ...(background ? { backgroundTaskId: 'launcher' } : {}),
    } }))
    let started: () => void = () => {}
    let release: () => void = () => {}
    const finalRead = new Promise<void>(r => { started = r })
    const gate = new Promise<void>(r => { release = r })
    let reads = 0
    on('fs.read', async () => {
      if (++reads === 1) return { value: '# launcher is being prepared\n' }
      started()
      await gate
      return { value: 'codex exec "check the imports"\n' }
    })
    await $.session.start(restartStart)
    const call = $.tool.call({ tool: 'Bash', command: 'bash ./launch.sh', description: 'Previous launcher', run_in_background: background })
    const ending = background ? call.then(() => $.prompt.submit({
      text: '<task-notification><task-id>launcher</task-id><status>completed</status></task-notification>',
      wait: false, origin: { kind: 'task-notification' },
    })) : call
    const kept = reason === 'resume' ? { entries: [{ ...finishedRun, label: 'Destination card' }], finishedShown: 0 } : undefined
    const destination = new Map<string, unknown>(kept ? [['keptMap', kept], ['history', [{ ...kept.entries[0], samples: [] }]]] : [])
    try {
      await finalRead
      await $.session.end({ reason, sessionId: 'previous', resume: { id: 'previous' } })
      replace(destination)
    } finally {
      release()
    }
    await ending
    const cards = () => ({ runs: destination.get('runs') ?? [], keptMap: destination.get('keptMap') })
    expect(cards()).toEqual({ runs: [], keptMap: kept })
    await clock.advance(5_000)
    expect(cards()).toEqual({ runs: [], keptMap: kept })
  })
}

test('an atom update that began before clear leaves the destination run untouched', async ($, on) => {
  mock.clock(on, { now: NOW })
  on('command.register', () => ({ value: { command: 'cockpit' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
  on('agent.list', () => ({ value: [] }))
  on('store.get', () => ({ value: false }))
  on('classic.Stop', () => ({}))
  let started: () => void = () => {}
  let release: () => void = () => {}
  const reading = new Promise<void>(r => { started = r })
  const gate = new Promise<void>(r => { release = r })
  let hold = false
  const replace = mockConversationState(on, key => {
    if (hold && key === 'runs') {
      hold = false
      started()
      return gate
    }
  })
  await $.session.start(restartStart)
  hold = true
  const stop = $.classic.Stop({ stop_hook_active: false, background_tasks: [] })
  const run = { ...finishedRun, id: 'destination', status: 'running', endedAt: undefined, taskId: 'live', samples: [] }
  const destination = new Map<string, unknown>([['runs', [run]]])
  try {
    await reading
    await $.session.end({ reason: 'clear', sessionId: 'previous', resume: { id: 'previous' } })
    replace(destination)
  } finally {
    release()
  }
  await stop
  expect(destination.get('runs')).toEqual([run])
  expect(destination.has('keptMap')).toBe(false)
})

test('Keep warm waits for a main turn after nothing to fork and then rearms', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  const replace = mockConversationState(on)
  replace(new Map([['keptCache', { ttl: '1h', expiresAt: NOW + 3 * MIN + 5_000, requestAt: NOW - 57 * MIN + 5_000, tokens: 25_000 }]]))
  on('command.register', () => ({ value: { command: 'cockpit' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('store.get', () => ({ value: true }))
  on('agent.list', () => ({ value: [] }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))
  on('ui.toast', () => ({ value: undefined }))
  let expiresAt: number | undefined
  on('session.usage', () => ({ value: {
    startedAt: NOW, context: { window: 100_000, tokens: 25_000, percent: 25 }, rateLimits: [],
    ...(expiresAt ? { promptCache: { isWarm: true, expiresAt, ttl: '5m' as const } } : {}),
  } }))
  const forks: number[] = []
  on('model.fork', () => {
    forks.push(clock.now())
    return forks.length === 1 ? { value: { isAnswered: false, reason: 'nothing-to-fork' } }
      : { value: { isAnswered: true, text: 'ok', usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 25_000 } } }
  })
  await $.session.start(restartStart)
  await clock.advance(5_000)
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await pane.find({ type: 'Text', text: /starts after .* replies/ })).toBeDefined()
  expect((await pane.find({ key: 'keepWarm' }))?.props.label).toBe('Keep warm: on')
  expiresAt = clock.now() + 5 * MIN
  await clock.advance(4 * MIN)
  expect(forks).toEqual([NOW + 5_000])
  await $.turn.start({ text: 'go', turnId: 'first' })
  expiresAt = clock.now() + 5 * MIN
  await $.turn.complete({ answer: 'done', durationMs: 1_000, isAborted: false, turnId: 'first', reason: 'answer' })
  const nextPing = expiresAt - MIN
  await clock.advance(4 * MIN)
  expect(forks).toEqual([NOW + 5_000, nextPing])
  await pane.unmount()
})

test('a successful renewal survives restart with the original idle limit', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  const replace = mockConversationState(on)
  const idleSince = NOW - 920 * MIN
  const original: KeptCache = { ttl: '1h', expiresAt: NOW + 3 * MIN + 5_000, requestAt: NOW - 57 * MIN + 5_000, tokens: 25_000 }
  const saved = new Map<string, unknown>([['keptCache', original], ['warm', { busy: false, pings: 0, idleSince }]])
  replace(saved)
  let live = true
  let tokens = 25_000
  on('command.register', () => ({ value: { command: 'cockpit' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.usage', () => ({ value: {
    startedAt: NOW, context: { window: 100_000, tokens, percent: 25 }, rateLimits: [],
    ...(live ? { promptCache: { isWarm: true, expiresAt: original.expiresAt, ttl: '1h' as const } } : {}),
  } }))
  on('agent.list', () => ({ value: [] }))
  on('store.get', () => ({ value: true }))
  on('model.fork', () => ({ value: { isAnswered: true, text: 'ok', usage: {
    input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 25_000,
  } } }))
  await $.session.start(restartStart)
  await clock.advance(5_000)
  const renewed = saved.get('keptCache')
  expect(renewed).toMatchObject({ expiresAt: NOW + 5_000 + 60 * MIN, requestAt: NOW + 5_000, idleSince, tokens: 25_000 })
  tokens = 26_000
  await clock.advance(5_000)
  expect(saved.get('keptCache')).toMatchObject({ expiresAt: NOW + 5_000 + 60 * MIN, idleSince, tokens: 26_000 })
  // Only the transcript record is available on restart.
  live = false
  replace(new Map([['keptCache', saved.get('keptCache')]]))
  await $.session.start(restartStart)
  await clock.advance(4 * MIN)
  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await band.find({ type: 'Text', text: '56m' })).toBeDefined()
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await pane.find({ type: 'Text', text: /paused until your next message: 16 idle hours/ })).toBeDefined()
  await pane.unmount()
  await band.unmount()
})

test('an upgrade seeds unchanged live cache figures from the previous gauges', async ($, on) => {
  mock.clock(on, { now: NOW })
  const cache = { isWarm: true, expiresAt: NOW + 20 * MIN, ttl: '1h' as const }
  const saved = new Map<string, unknown>([['gauges', { model: 'main', cache, contextTokens: 25_000, contextWindow: 100_000, limits: [] }]])
  mockConversationState(on)(saved)
  on('command.register', () => ({ value: { command: 'cockpit' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('agent.list', () => ({ value: [] }))
  on('store.get', () => ({ value: false }))
  on('session.model', () => ({ value: 'main' }))
  on('session.usage', () => ({ value: {
    startedAt: NOW, context: { window: 100_000, tokens: 25_000, percent: 25 }, rateLimits: [], promptCache: cache,
  } }))
  await $.session.start(restartStart)
  expect(saved.get('keptCache')).toMatchObject({ expiresAt: cache.expiresAt, requestAt: NOW - 40 * MIN, tokens: 25_000 })
})

test('the map keeps recent cards and fold choices within the transcript cap', async ($, on) => {
  mock.clock(on, { now: NOW })
  on('command.register', () => ({ value: { command: 'cockpit' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('agent.list', () => ({ value: [] }))
  on('store.get', () => ({ value: false }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  const runs: Agent[] = Array.from({ length: 400 }, (_, i) => ({
    ...finishedRun, id: `run-${i}`, label: '\u2603'.repeat(800), endedAt: finishedRun.endedAt + i,
    outputPath: '/private/output', samples: [1, 2, 3], ...(i === 399 ? { label: 'Latest review' } : {}),
  }))
  let written: unknown
  let replay: { entries: { id: string; open?: boolean }[]; finishedShown: number } | undefined
  const reset = new Map<string, unknown>([['opened', {}], ['finishedShown', 0]])
  on('state.get', async (_, e, next) => {
    if (e.plugin === 'cockpit' && e.key === 'runs') return { value: { value: replay ? [] : runs, version: 1 } }
    if (e.plugin === 'cockpit' && e.key === 'keptMap' && replay) return { value: { version: (await next(e)).value?.version ?? 0, value: replay } }
    if (e.plugin === 'cockpit' && replay && reset.has(e.key)) return { value: { version: (await next(e)).value?.version ?? 0, value: reset.get(e.key) } }
    return next(e)
  })
  on('state.set', (_, e, next) => {
    if (e.plugin === 'cockpit' && e.key === 'keptMap' && e.lasts === 'transcript') written = e.value
    if (e.plugin === 'cockpit' && replay) reset.delete(e.key)
    return next(e)
  })
  await $.session.start(restartStart)
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await pane.press({ key: 'finished-more' })
  await pane.press({ key: String((await foundButton(pane, 'Open Codex Latest review'))?.key) })
  await pane.unmount()
  expect(written).toBeDefined()
  const held = written as { entries: { id: string; open?: boolean }[]; finishedShown: number }
  const json = JSON.stringify(held)
  expect(new TextEncoder().encode(json).length < 100_000).toBe(true)
  expect(json).not.toMatch(/samples|\/private\/output/)
  expect(held.entries.length < runs.length).toBe(true)
  expect(held.entries.map(r => r.id)).toEqual(runs.slice(-held.entries.length).reverse().map(r => r.id))
  expect(held.entries[0]?.open).toBe(true)
  expect(held.finishedShown).toBe(20)

  // Replay what the engine stored, with the previous process's live map gone.
  replay = held
  await $.session.start(restartStart)
  const resumed = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await foundButton(resumed, 'Close Codex Latest review')).toBeDefined()
  expect(await resumed.find({ key: 'finished-hide' })).toBeDefined()
  expect(await resumed.find({ type: 'Text', text: /codex exec resume/ })).toBeDefined()
  await resumed.unmount()
})

test('a restored map ends interrupted cards, drops malformed cards and stays unread', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  on('command.register', () => ({ value: { command: 'cockpit' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('agent.list', () => ({ value: [] }))
  const reads: string[] = []
  on('fs.read', (_, e, next) => { if (!installationProbe(e.path)) reads.push(e.path); return next(e) })
  on('fs.stat', (_, e, next) => { if (!installationProbe(e.path)) reads.push(e.path); return next(e) })
  on('fs.list', (_, e, next) => { reads.push(e.path); return next(e) })
  on('fs.exists', (_, e, next) => { reads.push(e.path); return next(e) })
  const interrupted = {
    ...finishedRun, id: 'toolu_interrupted', label: 'Interrupted review', status: 'running', endedAt: undefined, exitCode: undefined,
    startedAt: NOW - MIN, lastAt: NOW, open: true,
    outputPath: '/private/output', logPath: '/private/log', sessionPath: '/private/session', taskId: 'old-task',
  }
  let kept: unknown = {
    entries: [interrupted, { ...finishedRun, id: 'bad1', label: 'Bad family', family: 'other' },
      { ...finishedRun, id: 'bad2', label: 'Bad time', startedAt: 'yesterday' },
      { ...finishedRun, id: 'bad3', label: 'Bad model', model: {} }],
    finishedShown: 20,
  }
  on('state.get', async (_, e, next) => e.plugin === 'cockpit' && e.key === 'keptMap'
    ? { value: { version: (await next(e)).value?.version ?? 0, value: kept } } : next(e))
  on('state.set', (_, e, next) => {
    if (e.plugin === 'cockpit' && e.key === 'keptMap') kept = e.value
    return next(e)
  })
  await $.session.start(restartStart)
  await $.prompt.submit({ text: '<task-id>old-task</task-id><tool-use-id>toolu_interrupted</tool-use-id><status>completed</status>', origin: { kind: 'task-notification' }, wait: false })
  await clock.advance(5_000)
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await foundButton(pane, 'Close Codex Interrupted review')).toBeDefined()
  expect(await pane.find({ type: 'Text', text: /stopped ~<1m ago/ })).toBeDefined()
  expect(await pane.find({ type: 'Text', text: /Bad family|Bad time|Bad model|\/private/ })).toBe(undefined)
  expect(reads).toEqual([])
  await pane.unmount()
})

// The kit does not expose a state replay call. Raise the registered replay hooks as the host does, ahead of session.start,
// with the engine's own catch: a hook that throws is caught by its handler.
function replayer(state: Map<string, unknown>, pause?: { key: string; until: Promise<void>; reached: () => void }) {
  type Replay = ($: EngineInterface, e: StateSetEvent, next: Next<'state.set'>) => Promise<unknown>
  const hooks = new Map<string, Replay>()
  const catches = new Map<string, Replay>()
  const capture = (event: string, matcher: { key?: string }, hook: Replay) => {
    if (event === 'state.set' && matcher.key) hooks.set(matcher.key, hook)
    return { catch: (handler: Replay) => { if (event === 'state.set' && matcher.key) catches.set(matcher.key, handler) } }
  }
  register(capture as unknown as Parameters<typeof register>[0], {})
  const failing = new Set<string>()
  const engine = { clock: { now: async () => NOW }, state: {
    get: async ({ key }: { key: string }) => ({ value: state.get(key), version: 0 }),
    set: async ({ key }: { key: string }, value: unknown) => {
      if (pause?.key === key) { pause.reached(); await pause.until }
      if (failing.has(key)) throw new Error(`${key} write failed`)
      state.set(key, value)
      return { isSet: true, version: 1 }
    },
  } } as unknown as EngineInterface
  let writes = 0
  const raise = async (key: 'keptMap' | 'keptCache', value: unknown) => {
    const next = Object.assign(async () => {
      writes++
      state.set(key, value)
      return { value: { isSet: true, version: 1 } }
    }, { origin: { plugin: 'engine', tier: 'core' } }) as unknown as Next<'state.set'>
    const e = { plugin: 'cockpit', key, value, previous: undefined, lasts: 'transcript' } as unknown as StateSetEvent
    try { return await hooks.get(key)!(engine, e, next) } catch { return catches.get(key)!(engine, e, next) }
  }
  return { raise, failing, writes: () => writes }
}

const longBuild = {
  ...finishedRun, id: 'toolu_long', label: 'Long build', status: 'running', endedAt: undefined, exitCode: undefined,
  lastAt: undefined, startedAt: NOW - 30 * MIN,
}
const lastRequest = { ttl: '1h', expiresAt: NOW + 59 * MIN, requestAt: NOW - MIN }

for (const order of ['with the map', 'while the map loads', 'after the map'] as const) test(`a card running at the restart stops at the conversation's last request when the kept cache comes back ${order}`, async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  const replace = mockConversationState(on)
  on('command.register', () => ({ value: { command: 'cockpit' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('agent.list', () => ({ value: [] }))
  const state = new Map<string, unknown>(order === 'with the map' ? [['keptCache', lastRequest]] : [])
  replace(state)
  let release = () => {}
  let reached = () => {}
  const atOpened = new Promise<void>(resolve => { reached = resolve })
  const pause = order === 'while the map loads' ? { key: 'opened', until: new Promise<void>(resolve => { release = resolve }), reached } : undefined
  const { raise } = replayer(state, pause)
  const mapDone = raise('keptMap', { entries: [longBuild], finishedShown: 0 })
  if (order === 'while the map loads') {
    await atOpened
    await raise('keptCache', lastRequest)
    release()
  }
  await mapDone
  if (order === 'after the map') await raise('keptCache', lastRequest)
  await $.session.start(restartStart)
  await clock.advance(5_000)
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await pane.find({ type: 'Text', text: /Long build/ })).toBeDefined()
  expect(await pane.find({ type: 'Text', text: /stopped ~1m ago/ })).toBeDefined()
  await pane.unmount()
})

test('a restore that fails after the kept value landed never makes the write again', async ($, on) => {
  mock.clock(on, { now: NOW })
  const replace = mockConversationState(on)
  const state = new Map<string, unknown>()
  replace(state)
  const replay = replayer(state)
  replay.failing.add('opened')
  expect(await replay.raise('keptMap', { entries: [longBuild], finishedShown: 0 })).toEqual({ value: { isSet: true, version: 1 } })
  replay.failing.delete('opened')
  expect(await replay.raise('keptMap', { entries: [longBuild], finishedShown: 0 })).toEqual({ value: { isSet: true, version: 1 } })
  replay.failing.add('history')
  expect(await replay.raise('keptCache', lastRequest)).toEqual({ value: { isSet: true, version: 1 } })
  expect(replay.writes()).toBe(3)
})

test('a hot reload keeps the live map instead of replaying the kept cards', async ($, on) => {
  mock.clock(on, { now: NOW })
  on('command.register', () => ({ value: { command: 'cockpit' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('agent.list', () => ({ value: [] }))
  const live = { ...finishedRun, label: 'Live review', status: 'running', endedAt: undefined, samples: [10, 20] }
  let reload: unknown = { entries: [{ ...finishedRun, label: 'Saved review' }], finishedShown: 20 }
  on('state.get', async (_, e, next) => {
    if (e.plugin === 'cockpit' && e.key === 'runs') return { value: { value: [live], version: 1 } }
    if (e.plugin === 'cockpit' && e.key === 'keptMap') return { value: { version: (await next(e)).value?.version ?? 0, value: reload } }
    return next(e)
  })
  const writes: unknown[] = []
  on('state.set', (_, e, next) => {
    if (e.plugin === 'cockpit' && ['history', 'runs', 'opened', 'finishedShown'].includes(e.key)) writes.push(e.key)
    if (e.plugin === 'cockpit' && e.key === 'keptMap') reload = e.value
    return next(e)
  })
  await $.session.start(restartStart)
  expect(writes).toEqual([])
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await pane.find({ type: 'Text', text: /Live review/ })).toBeDefined()
  expect(await pane.find({ type: 'Text', text: /Saved review|stopped ~/ })).toBe(undefined)
  await pane.unmount()
})

for (const keepWarm of [false, true]) {
  test(keepWarm ? 'a kept expiry plans one ping and a failure stops it' : 'the row shows the kept expiry until the engine reports a cache', async ($, on) => {
    const clock = mock.clock(on, { now: NOW })
    on('command.register', () => ({ value: { command: 'cockpit' } }))
    on('session.start', (_, e) => ({ cwd: e.cwd }))
    on('session.model', () => ({ value: 'main' }))
    on('agent.list', () => ({ value: [] }))
    on('store.get', () => ({ value: keepWarm }))
    let live = false
    const expiresAt = NOW + 4 * MIN
    const liveExpiry = NOW + 6 * MIN + 5_000
    on('session.usage', () => ({ value: {
      startedAt: NOW, context: { window: 100_000, tokens: 0, percent: 0 }, rateLimits: [],
      ...(live ? { promptCache: { isWarm: true, expiresAt: liveExpiry, ttl: '5m' as const } } : {}),
    } }))
    const pings: number[] = []
    on('model.fork', () => {
      pings.push(clock.now())
      const usage = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }
      return { value: { isAnswered: false as const, reason: 'api-error' as const, status: 529, error: 'overloaded' as const, usage } }
    })
    let kept: unknown = { ttl: '1h', expiresAt, requestAt: expiresAt - 60 * MIN, tokens: 25_000 }
    on('state.get', async (_, e, next) => e.plugin === 'cockpit' && e.key === 'keptCache'
      ? { value: { version: (await next(e)).value?.version ?? 0, value: kept } } : next(e))
    on('state.set', (_, e, next) => {
      if (e.plugin === 'cockpit' && e.key === 'keptCache' && e.lasts === 'transcript') kept = e.value
      return next(e)
    })
    await $.session.start(restartStart)
    const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
    if (!keepWarm) expect(await band.find({ type: 'Text', text: '4m' })).toBeDefined()
    expect(pings).toEqual([])
    await clock.advance(MIN)
    expect(pings).toEqual(keepWarm ? [NOW + MIN] : [])
    for (let i = 0; i < 3; i++) await clock.advance(MIN)
    expect(await band.find({ type: 'Text', text: 'cold' })).toBeDefined()
    expect(pings).toEqual(keepWarm ? [NOW + MIN] : [])
    live = true
    await clock.advance(5_000)
    expect(await band.find({ type: 'Text', text: '2m' })).toBeDefined()
    expect(kept).toMatchObject({ ttl: '5m', expiresAt: liveExpiry, requestAt: liveExpiry - 5 * MIN })
    await band.unmount()
  })
}

test('the row and the map show a Claude agent and a Codex run, its live step and its end', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  const now = clock.now()
  const opened: string[] = []
  // Nothing sits beneath the plugin: each hook here stands for the engine.
  on('command.register', () => ({ value: { command: 'cockpit' } }))
  on('ui.open', (_, e) => {
    opened.push(e.id)
    return { value: { isPlaced: true } }
  })
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  // Asked for a breakdown, the engine names the window auto-compact empties: 600k here, of the model's million.
  const breakdowns: unknown[] = []
  on('session.usage', (_, e) => {
    breakdowns.push(e.breakdown)
    const breakdown = {
      categories: [],
      totalTokens: 480_000,
      maxTokens: 600_000,
      rawMaxTokens: 600_000,
      autocompactSource: 'settings' as const,
      percentage: 80,
      gridRows: [],
      model: 'claude-opus-5-5',
      memoryFiles: [],
      mcpTools: [],
      agents: [],
      autoCompactThreshold: 580_000,
      isAutoCompactEnabled: true,
      apiUsage: null,
    }
    return {
      value: {
        startedAt: now,
        context: { window: 1_000_000, tokens: 480_000, percent: 48, ...(e.breakdown ? { breakdown } : {}) },
        rateLimits: [{ kind: 'five_hour', percentUsed: 31, resetsAt: new Date(now + 120 * MIN).toISOString() }],
        promptCache: { isWarm: true, expiresAt: now + 42 * MIN, ttl: '1h' },
      },
    }
  })
  // The engine lists the subagent until the test lets it go.
  let isListed = true
  on('agent.list', () => ({
    value: !isListed ? [] : [
      {
        id: 'a1',
        description: 'Find hooks',
        type: 'Explore',
        status: 'running',
        kind: 'local_agent',
        taskStatus: 'running',
        label: 'searching hooks',
        startTime: now - 3 * MIN,
        cwd: '/',
        model: 'claude-sonnet-5-5',
        tokenCount: 40,
        tokenSamples: [0, 10, 40],
        hasRow: true,
      },
    ],
  }))
  on('fs.stat', () => ({ value: { kind: 'file', size: OUTPUT.length, mtimeMs: now, isLink: false, version: 1 } }))
  on('fs.read', () => ({ value: OUTPUT }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('classic.Stop', () => ({}))
  on('tool.run', () => ({ result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'b1', backgroundOutputPath: 'C:/t/b1.output' } }))

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  // The command names no model: the run's own header does.
  await $.tool.call({ tool: 'Bash', command: 'codex exec "fix the labels"', description: 'Fix map labels', run_in_background: true })
  await clock.advance(5_000)
  await $.classic.Stop({ stop_hook_active: false, effort: { level: 'xhigh' }, background_tasks: [{ id: 'b1', type: 'shell', status: 'running', description: 'Fix map labels' }], session_crons: [] })

  for (const surface of ['terminal', 'desktop'] as const) {
    const band = await $.ui.mount({ ...BAND, surface })
    expect((await band.find({ type: 'Text', text: /Opus/ }))?.text).toBe('◆ Opus 5.5 · xhigh')
    expect((await band.find({ type: 'Text', text: /Sonnet/ }))?.text).toBe('● Sonnet')
    expect((await band.find({ type: 'Text', text: /Sol/ }))?.text).toBe('■ Sol')
    expect((await band.find({ type: 'Text', text: /42m/ }))?.text).toBe('42m')
    // The cache bar draws both its parts with ▰, five in all (a fifth of its lifetime each), as a Mac font draws ▱ taller; the button opens the pane.
    expect((await band.find({ type: 'Text', text: /^▰{5}$/ }))?.text).toBe('▰'.repeat(5))
    expect((await band.find({ type: 'Button', key: 'map' }))?.props.label).toBe('Cockpit')
    await band.press({ key: 'map' })
    await band.unmount()
  }

  const text = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await text.find({ type: 'Text', text: /Explore/ }))?.text?.startsWith('Claude · Sonnet 5.5 · Explore · running · 3m · searching hooks')).toBe(true)
  expect((await text.find({ type: 'Text', text: /Codex/ }))?.text?.startsWith('Codex · gpt-6.2-sol · high · running · <1m · Fix map labels · running npm test')).toBe(true)
  // The Session section: the Keep warm setting with its switch, then each figure as a line (name and value, details)
  // over its bar.
  expect((await text.find({ type: 'Button', key: 'keepWarm' }))?.props.label).toBe('Keep warm: off')
  expect((await text.find({ type: 'Text', text: /idle session/ }))?.text).toBe("Off: an idle session's cache expires after 1 h")
  expect((await text.find({ type: 'Text', text: /until/ }))?.text).toMatch(/^until \d\d:\d\d · goes cold if idle$/)
  expect((await text.find({ type: 'Text', text: '42 min' }))?.props.weight).toBe('semibold')
  expect((await text.find({ type: 'Text', text: /\/ 600k/ }))?.text).toBe('480k / 600k · compacts at 580k')
  expect((await text.find({ type: 'Text', text: '80%' }))?.props.weight).toBe('semibold')
  expect(await text.find({ type: 'Text', text: 'Plan · 5 h' })).toBeDefined()
  expect((await text.find({ type: 'Text', text: '31%' }))?.props.weight).toBe('semibold')
  expect((await text.find({ type: 'Text', text: /^resets/ }))?.text).toMatch(/^resets \d\d:\d\d$/)
  await text.unmount()
  // The breakdown is a local estimate, asked for once a minute: within this first minute, by the first tick alone.
  expect(breakdowns.filter(b => b === 'summary').length).toBe(1)

  // The desktop draws the session and each agent as its own drawing, sized from the pane's 70 columns less the
  // buttons' gutter (without a size the desktop shrinks it), each agent with a button that opens or closes it.
  const drawn = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const svgs = async () => Object.fromEntries((await drawn.findAll({ type: 'Svg' })).map(s => [String(s.props.alt).split(' ')[0], s.props]))
  let svg = await svgs()
  expect(Object.keys(svg)).toEqual(['This', 'Claude', 'Codex'])
  expect([svg.Codex.width, svg.Codex.height, svg.Codex.isInteractive]).toEqual([520, 96, true])
  expect(String(svg.Codex.source)).toContain('running npm test')
  expect(String(svg.This.source)).not.toContain('Timeline')
  expect((await drawn.find({ type: 'Text', text: /running$/ }))?.text).toBe('2 running')
  // The desktop draws the switch and the figures live, in modules of their own.
  expect(await drawn.find({ type: 'Button', key: 'keepWarm' })).toBe(undefined)
  expect((await drawn.find({ type: 'Text', text: '42 min', in: 'gauges' }))?.props.weight).toBe('semibold')
  expect(await drawn.find({ type: 'Text', text: '80%', in: 'gauges' })).toBeDefined()
  expect(await drawn.find({ type: 'Button', key: 'finished-more' })).toBe(undefined)
  // The run's button is keyed by its tool call, whose id the engine gives; its label names the run.
  const runButton = String((await drawn.findAll({ type: 'Button' })).find(b => b.props.label === 'Close Codex Fix map labels')?.key)
  await drawn.press({ key: runButton })
  svg = await svgs()
  expect(svg.Codex.height).toBe(34)
  await drawn.press({ key: runButton })
  expect((await svgs()).Codex.height).toBe(96)
  await drawn.unmount()
  // A pane wide enough for it draws the timeline beside the tree.
  const wide = await $.ui.mount({ ...PANE, surface: 'desktop', props: { ...PANE.props, bodyColumns: 150 } })
  expect(String((await wide.find({ type: 'Svg' }))?.props.source)).toContain('>Timeline</text>')
  await wide.unmount()
  // VS Code draws a Button's label instead of its children, so there the button is the arrow alone, and it still
  // opens and closes the run.
  const code = await $.ui.mount({ ...PANE, surface: 'vscode' })
  const arrow = (await code.findAll({ type: 'Button' })).find(b => b.key === runButton)
  expect([arrow?.props.label, arrow?.text]).toEqual(['▾', '▾'])
  await code.press({ key: runButton })
  const codexHeight = async () => (await code.findAll({ type: 'Svg' })).find(s => String(s.props.alt).startsWith('Codex'))?.props.height
  expect(await codexHeight()).toBe(34)
  await code.press({ key: runButton })
  expect(await codexHeight()).toBe(96)
  await code.unmount()

  // The notice ends the run at once, before any turn ends.
  await clock.advance(2 * MIN)
  const ended = '<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n<summary>Background command "Fix map labels" completed (exit code 1)</summary>\n</task-notification>'
  await $.prompt.submit({ text: ended, wait: false, origin: { kind: 'task-notification' } })
  const after = await $.ui.mount({ ...PANE, surface: 'terminal' })
  // Finished, it says until when its cache stays warm: an hour from its end, as its header names no session to read.
  expect((await after.find({ type: 'Text', text: /Codex/ }))?.text).toMatch(/^Codex · gpt-6\.2-sol · high · failed <1m ago · took 2m · warm until ~\d\d:\d\d · Fix map labels · exit 1$/)
  await after.unmount()
  expect(opened).toEqual(['cockpit', 'cockpit'])

  // Finished agents stay for the session: hours later the map still holds the run and the subagent the engine no
  // longer lists.
  isListed = false
  for (let i = 0; i < 4; i++) await clock.advance(30 * MIN)
  const later = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await later.find({ type: 'Text', text: /finished/ }))?.text).toBe('All 2 finished · 1 failed')
  expect((await later.find({ type: 'Text', text: /Explore/ }))?.text).toMatch(/^Claude · Sonnet 5\.5 · Explore · done 1h 59m ago/)
  expect((await later.find({ type: 'Text', text: /Codex/ }))?.text).toMatch(/^Codex · gpt-6\.2-sol · high · failed 2h 00m ago/)
  await later.unmount()
})

test('the drawings stay the same through the redraws of one minute, so the desktop does not load them again', async ($, on) => {
  const clock = mock.clock(on, { now: NOW + 10_000 })
  // Each tick reads a new token count and context: both redraw the pane.
  let tokens = 0
  on('command.register', () => ({ value: { command: 'cockpit' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.usage', () => ({ value: { startedAt: NOW, context: { window: 1_000_000, tokens: (tokens += 1000), percent: 30 }, rateLimits: [] } }))
  on('agent.list', () => ({
    value: [
      {
        id: 'a1',
        description: 'Find hooks',
        type: 'Explore',
        status: 'running',
        kind: 'local_agent',
        taskStatus: 'running',
        label: 'searching hooks',
        startTime: NOW - 20 * MIN,
        cwd: '/',
        model: 'claude-sonnet-5-5',
        tokenCount: tokens,
        tokenSamples: [tokens],
        hasRow: true,
      },
    ],
  }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop', props: { ...PANE.props, bodyColumns: 150 } })
  const sources = async () => (await pane.findAll({ type: 'Svg' })).map(s => String(s.props.source))
  const first = await sources()
  expect(first[0]).toContain('>Timeline</text>')
  await clock.advance(20_000)
  expect(await sources()).toEqual(first)
  await clock.advance(40_000)
  expect(await sources()).not.toEqual(first)
  await pane.unmount()
})

// A simulated day and a half of 5-second ticks takes a few seconds.
test('keep warm: off by default, one switch for the computer, pings an idle session before expiry, pauses after 16 idle hours or two misses in a row until the next message', { timeoutMs: 60_000 }, async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  const store = new Map<string, unknown>()
  const forks: number[] = []
  let expiresAt = NOW + 60 * MIN
  let read = 300_000
  on('command.register', () => ({ value: { command: 'cockpit' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  const toasts: string[] = []
  let failing = false
  let aborting = false
  let answering: Promise<void> | undefined
  on('ui.toast', (_, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.usage', () => ({
    value: {
      startedAt: NOW,
      context: { window: 1_000_000, tokens: 300_000, percent: 30 },
      rateLimits: [],
      promptCache: { isWarm: true, expiresAt, ttl: '1h', recacheTokens: 300_000 },
    },
  }))
  on('agent.list', () => ({ value: [] }))
  on('store.get', (_, e) => ({ value: store.get(e.key) }))
  on('store.set', (_, e) => {
    store.set(e.key, e.value)
    return { value: undefined }
  })
  on('model.fork', async () => {
    forks.push(clock.now())
    await answering
    const usage = { input_tokens: 20, output_tokens: 2, cache_read_input_tokens: read, cache_creation_input_tokens: read > 0 ? 300 : 300_000 }
    // The next turn interrupts it after it wrote the conversation to the cache again.
    if (aborting) return { value: { isAnswered: false as const, reason: 'aborted' as const, usage: { ...usage, cache_read_input_tokens: 0, cache_creation_input_tokens: 300_000 } } }
    if (!failing) return { value: { isAnswered: true as const, text: 'ok', usage } }
    const none = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
    return { value: { isAnswered: false as const, reason: 'api-error' as const, status: 529, error: 'overloaded' as const, usage: none } }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))
  // A main turn ends now, and its request set the cache's expiry an hour ahead.
  const turn = async (id: string) => {
    expiresAt = clock.now() + 60 * MIN
    await $.turn.start({ text: 'go', turnId: id })
    await $.turn.complete({ answer: 'done', durationMs: 1_000, isAborted: false, turnId: id, reason: 'answer' })
  }
  // The switch's label, the cache's details and the line under the switch.
  const pane = async () => {
    const p = await $.ui.mount({ ...PANE, surface: 'terminal' })
    const state = {
      label: (await p.find({ type: 'Button', key: 'keepWarm' }))?.props.label,
      cache: (await p.find({ type: 'Text', text: /^(until|at) \d\d:\d\d/ }))?.text,
      note: (await p.find({ type: 'Text', text: /idle session/ }))?.text,
    }
    await p.unmount()
    return state
  }
  const hours = async (n: number) => {
    for (let i = 0; i < n * 12; i++) await clock.advance(5 * MIN)
  }

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await turn('t1')
  const off = await pane()
  expect([off.label, off.note]).toEqual(['Keep warm: off', "Off: an idle session's cache expires after 1 h"])
  expect(off.cache).toMatch(/^until \d\d:\d\d · goes cold if idle$/)
  await hours(1)
  expect(forks).toEqual([])

  // On: a ping 3 minutes before each expiry, each renewing the cache for an hour, until 16 idle hours have passed.
  await turn('t2')
  const idleFrom = clock.now()
  const p = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await p.press({ key: 'keepWarm' })
  await p.unmount()
  expect(store.get('keepWarm')).toBe(true)
  expect((await pane()).label).toBe('Keep warm: on')
  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await band.find({ type: 'Text', text: /warm/ }))?.text).toBe('↻ warm')
  await band.unmount()
  await hours(1)
  expect(forks).toEqual([idleFrom + 57 * MIN])
  const kept = await pane()
  expect(kept.cache).toMatch(/^until \d\d:\d\d · renews \d\d:\d\d$/)
  expect(kept.note).toBe("Renews an idle session's cache before it expires · renewed 1×")
  await hours(17)
  expect(forks.map(t => (t - idleFrom) / MIN)).toEqual(Array.from({ length: 16 }, (_, i) => 57 * (i + 1)))
  expect((await pane()).cache).toMatch(/^at \d\d:\d\d · next message re-caches 300k tokens$/)

  // A ping the next turn interrupts gives way to it, whatever it used first: the next idle stretch pings again.
  forks.length = 0
  aborting = true
  await turn('t2a')
  await hours(1)
  aborting = false
  expect(forks.length).toBe(1)
  expect((await pane()).cache).not.toMatch(/paused/)
  await turn('t2b')
  await hours(1)
  expect(forks.length).toBe(2)
  expect((await pane()).cache).toMatch(/^until \d\d:\d\d · renews \d\d:\d\d$/)

  // A ping that misses writes the cache again and keep warm carries on; one that holds clears the miss.
  forks.length = 0
  read = 0
  await turn('t3')
  const missedFrom = clock.now()
  await hours(1)
  const renewed = await pane()
  expect(renewed.cache).toMatch(/^until \d\d:\d\d · renews \d\d:\d\d$/)
  expect(renewed.note).toMatch(/ · renewed 1×$/)
  read = 300_000
  await hours(1)
  read = 0
  await hours(1)
  expect(forks.map(t => (t - missedFrom) / MIN)).toEqual([57, 114, 171])
  expect((await pane()).cache).toMatch(/^until \d\d:\d\d · renews \d\d:\d\d$/)

  // A second miss in a row pauses it. The next message starts it again, with two tries of its own.
  for (const id of ['t3a', 't3b']) {
    await hours(1)
    expect((await pane()).cache).toMatch(/^until \d\d:\d\d · .*keep warm: paused until your next message: two missed pings$/)
    await hours(2)
    expect(forks.length).toBe(id === 't3a' ? 4 : 2)
    expect((await pane()).cache).toMatch(/^at /)
    forks.length = 0
    await turn(id)
    expect((await pane()).cache).toMatch(/^until \d\d:\d\d · renews \d\d:\d\d$/)
    await hours(1)
    expect(forks.length).toBe(1)
  }

  // A miss whose answer comes after the next turn says nothing about the idle stretch that turn began.
  for (const slow of [1, 2]) {
    forks.length = 0
    await turn(`before-${slow}`)
    if (slow === 2) await hours(1)
    let answer = () => {}
    answering = new Promise(resolve => { answer = resolve })
    await hours(1)
    expect(forks.length).toBe(slow)
    await turn(`during-${slow}`)
    answer()
    answering = undefined
    await hours(1)
    expect(forks.length).toBe(slow + 1)
    expect((await pane()).cache).toMatch(/^until \d\d:\d\d · renews \d\d:\d\d$/)
    await hours(2)
    expect(forks.length).toBe(slow + 2)
  }

  // A ping that fails pauses keep warm with its reason, and the toast warns of the expiry; the switch gives it a fresh try.
  forks.length = 0
  toasts.length = 0
  read = 300_000
  failing = true
  await turn('t4')
  await hours(2)
  expect(forks.length).toBe(1)
  expect((await pane()).cache).toMatch(/ · keep warm: paused until your next message: a ping failed \(api-error\)$/)
  expect(toasts).toEqual([expect.stringMatching(/^The prompt cache expires at \d\d:\d\d, in 3 min$/)])
  failing = false
  await turn('t5')
  await hours(1)
  expect(forks.length).toBe(2)

  // Another session switches it off: this one follows within a tick.
  store.set('keepWarm', false)
  await clock.advance(5_000)
  expect((await pane()).label).toBe('Keep warm: off')
})

test('the desktop draws the switch and the figures live: a press flips the switch with its motion, a new reading springs its bar', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  const store = new Map<string, unknown>()
  let tokens = 100_000
  on('command.register', () => ({ value: { command: 'cockpit' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.usage', () => ({
    value: { startedAt: NOW, context: { window: 400_000, tokens, percent: 25 }, rateLimits: [], promptCache: { isWarm: true, expiresAt: NOW + 42 * MIN, ttl: '1h' } },
  }))
  on('agent.list', () => ({ value: [] }))
  on('store.get', (_, e) => ({ value: store.get(e.key) }))
  on('store.set', (_, e) => {
    store.set(e.key, e.value)
    return { value: undefined }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const near = (a: unknown, b: number) => typeof a === 'number' && Math.abs(a - b) < 1e-6
  // The knob's left edge and width in whole percents of the 36 px track: off at 2 px (6%), on at 18 px (50%), 16 px wide (44%).
  const percent = async (key: string) => Number(String((await pane.find({ key, in: 'keepWarm' }))?.props.width).replace('%', ''))
  const knob = async () => ({ left: await percent('knob-at'), width: await percent('knob') })
  const context = async () => Number((await pane.find({ type: 'Text', text: /^\d+%$/, in: 'gauges' }))?.text.replace('%', ''))
  expect(await knob()).toEqual({ left: 6, width: 44 })
  expect(await context()).toBe(25)
  // The desktop draws a border in a colour word it does not know, `transparent` included, in the text colour: a second
  // circle beside the knob. The switch uses its theme keys and hex only, off and on.
  const unknownColours = async () =>
    (await pane.findAll({ type: 'Box', in: 'keepWarm' }))
      .flatMap(b => [b.props.borderColor, b.props.backgroundColor])
      .filter(c => c !== undefined && !/^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(String(c)) && !['promptBorder', 'rate_limit_fill'].includes(String(c)))
  expect(await unknownColours()).toEqual([])

  // A click flips it on and posts the new value, which every session reads; the leading edge goes first, so the
  // knob stretches on its way and settles round.
  await pane.pointer({ type: 'down', x: 1, y: 0, button: 'left', in: 'keepWarm' })
  await pane.pointer({ type: 'up', x: 1, y: 0, button: 'left', in: 'keepWarm' })
  await pane.advance(64)
  expect(store.get('keepWarm')).toBe(true)
  const mid = await knob()
  expect([mid.left > 6 && mid.left < 50, mid.width > 44]).toEqual([true, true])
  await pane.advance(1500)
  expect(await knob()).toEqual({ left: 50, width: 44 })
  expect(await unknownColours()).toEqual([])
  expect((await pane.find({ type: 'Text', text: /idle session/ }))?.text).toBe("Renews an idle session's cache before it expires")

  // Return flips it back; under reduced motion it switches at once.
  await pane.key({ key: 'return', in: 'keepWarm' })
  await pane.advance(1500)
  expect([store.get('keepWarm'), (await knob()).left]).toEqual([false, 6])
  await pane.setMotionReduced(true)
  await pane.key({ key: 'return', in: 'keepWarm' })
  expect((await knob()).left).toBe(50)

  // A new reading springs the context bar there, its figure counting along.
  await pane.setMotionReduced(false)
  tokens = 300_000
  await clock.advance(5_000)
  await pane.advance(64)
  const between = await context()
  expect(between > 25 && between < 75).toBe(true)
  await pane.advance(2500)
  expect(await context()).toBe(75)
  // Laid out, a bar's fill is measured in cells, part cells too, so it moves by less than a cell.
  await pane.resize({ columns: 60, rows: 12, in: 'gauges' })
  expect(near((await pane.find({ key: 'fill:context', in: 'gauges' }))?.props.width, 45)).toBe(true)
  await pane.unmount()
})

test('a subagent the map let go keeps its time while the engine still lists it, so it never comes back as the newest', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  const now = clock.now()
  on('command.register', () => ({ value: { command: 'cockpit' } }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.usage', () => ({ value: { startedAt: now, context: { window: 1_000_000, tokens: 1000, percent: 0 }, rateLimits: [] } }))
  // The engine still lists 501 finished subagents; each last asked the model i + 1 minutes ago.
  on('agent.list', () => ({
    value: Array.from({ length: 501 }, (_, i): AgentInfo => ({
      id: `s${i}`,
      description: `Task ${i}`,
      type: 'Explore',
      status: 'completed',
      kind: 'local_agent',
      taskStatus: 'completed',
      label: `task ${i}`,
      startTime: now - (i + 30) * MIN,
      cwd: '/',
      model: 'claude-sonnet-5-5',
      tokenCount: 0,
      tokenSamples: [],
      hasRow: true,
      lastRequest: { at: now - (i + 1) * MIN, model: 'claude-sonnet-5-5' },
    })),
  }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  for (let i = 0; i < 3; i++) await clock.advance(5_000)
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await pane.find({ type: 'Text', text: /finished/ }))?.text).toBe('All 500 finished ✓')
  // The first twenty ended last remain warm; the remaining finished rows stay folded.
  // First seen already ended, their times are guesses and read ~.
  const ago = (await pane.findAll({ type: 'Text', text: /^Claude · .*Explore ·/ })).map(t => t.text.match(/done (\S+) ago · took (\S+)/)?.slice(1).join(' '))
  expect(ago.sort()).toEqual(Array.from({ length: 20 }, (_, i) => `~${i + 1}m ~29m`).sort())
  expect((await pane.find({ type: 'Button', key: 'finished-more' }))?.props.label).toBe('Show 20 more finished')
  await pane.unmount()
})

test('finished agent buttons reveal twenty more, then fold back to three', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  const now = clock.now()
  on('command.register', () => ({ value: { command: 'cockpit' } }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.usage', () => ({ value: { startedAt: now, context: { window: 1_000_000, tokens: 1000, percent: 0 }, rateLimits: [] } }))
  on('agent.list', () => ({
    value: Array.from({ length: 30 }, (_, i): AgentInfo => ({
      id: `page${i}`, description: `Task ${i}`, type: 'Explore', status: 'completed', kind: 'local_agent',
      taskStatus: 'completed', label: `task ${i}`, startTime: now - (120 + i) * MIN, cwd: '/', model: 'claude-sonnet-5-5',
      tokenCount: 0, tokenSamples: [], hasRow: true,
    })),
  }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  for (let i = 0; i < 3; i++) await clock.advance(5_000)
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const rows = async () => (await pane.findAll({ type: 'Text', text: /^Claude · Sonnet .*Explore ·/ })).length
  expect(await rows()).toBe(3)
  expect((await pane.find({ type: 'Button', key: 'finished-more' }))?.props.label).toBe('Show 20 more finished')
  expect(await pane.find({ type: 'Button', key: 'finished-hide' })).toBe(undefined)
  await pane.press({ key: 'finished-more' })
  expect(await rows()).toBe(23)
  expect((await pane.find({ type: 'Button', key: 'finished-more' }))?.props.label).toBe('Show 7 more finished')
  expect((await pane.find({ type: 'Button', key: 'finished-hide' }))?.props.label).toBe('Hide older finished')
  await pane.press({ key: 'finished-hide' })
  expect(await rows()).toBe(3)
  await pane.unmount()
})

test("after a reload a finished run's output file is not read again: a later run may have written it", async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  const now = clock.now()
  on('command.register', () => ({ value: { command: 'cockpit' } }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.usage', () => ({ value: { startedAt: now, context: { window: 1_000_000, tokens: 1000, percent: 0 }, rateLimits: [] } }))
  on('agent.list', () => ({ value: [] }))
  // The output path now holds a later run, whose header names its session.
  const reads: string[] = []
  on('fs.stat', (_, e) => installationProbe(e.path) ? { deny: 'No checkout in this fixture' }
    : { value: { kind: 'file', size: 200, mtimeMs: now - 30_000, isLink: false, version: 1 } })
  on('fs.read', (_, e) => {
    if (installationProbe(e.path)) return { deny: 'No manifest in this fixture' }
    reads.push(e.path)
    return { value: 'model: gpt-6.2-astra\nreasoning effort: high\nsession id: 01a24b4d-dd22-7000-8000-000000000002\n--------\n' }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  // What the map held before the reload, which the session's state keeps: run A, finished two hours ago, and run Z,
  // finished a minute ago, its file rewritten 30 seconds later; neither header named a session. The reload starts the
  // module over, as a newer version's first load does.
  const run = { family: 'codex' as const, type: 'Codex', model: 'gpt-6.2-astra', effort: 'high', status: 'completed', samples: [] }
  const held = [
    { ...run, id: 'a', label: 'Run A', outputPath: 'C:/t/run.log', startedAt: now - 3 * 60 * MIN, endedAt: now - 2 * 60 * MIN },
    { ...run, id: 'z', label: 'Run Z', outputPath: 'C:/t/old.log', startedAt: now - 10 * MIN, endedAt: now - MIN },
  ]
  on('state.get', (_, e, next) => (e.plugin === 'cockpit' && e.key === 'runs' ? { value: { value: held, version: 1 } } : next(e)))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  for (let i = 0; i < 4; i++) await clock.advance(5_000)
  expect(reads).toEqual([])
  // Run Z keeps what it had: no session, so no way to resume the later run in its name.
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await pane.press({ key: String((await pane.findAll({ type: 'Button' })).find(b => b.props.label === 'Open Codex Run Z')?.key) })
  expect([(await pane.find({ type: 'Text', text: /Run Z/ })) !== undefined, await pane.find({ type: 'Text', text: /exec resume/ })]).toEqual([true, undefined])
  await pane.unmount()
})

test('a Claude CLI run started from a shell is on the map until its background task ends', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  const now = clock.now()
  on('command.register', () => ({ value: { command: 'cockpit' } }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.usage', () => ({ value: { startedAt: now, context: { window: 1_000_000, tokens: 1000, percent: 0 }, rateLimits: [] } }))
  on('agent.list', () => ({ value: [] }))
  // Its output file reads like a Codex run's: a Claude CLI run's file is not read for a step.
  on('fs.stat', () => ({ value: { kind: 'file', size: OUTPUT.length, mtimeMs: now, isLink: false, version: 1 } }))
  on('fs.read', () => ({ value: OUTPUT }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('tool.run', () => ({ result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'b2', backgroundOutputPath: 'C:/t/b2.output' } }))

  await $.session.start({ cwd: 'D:/repo', surface: 'terminal', isInteractive: true })
  const command = 'claude -p --model claude-opus-5-5 --effort high --session-id 5b0c3f2e-1d2a-4c5b-9e8f-0a1b2c3d4e5f "Review the diff" > review.md'
  await $.tool.call({ tool: 'Bash', command, description: 'Opus review', run_in_background: true })
  await clock.advance(5_000)
  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await band.find({ type: 'Text', text: /● Opus/ }))?.text).toBe('● Opus')
  await band.unmount()
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  // No step from its file: the line ends with its label (the terminal pads it to the column).
  expect((await pane.find({ type: 'Text', text: /^Claude CLI/ }))?.text?.trimEnd()).toBe('Claude CLI · Opus 5.5 · high · running · <1m · Opus review')
  await pane.unmount()

  await clock.advance(MIN)
  const ended = '<task-notification>\n<task-id>b2</task-id>\n<status>completed</status>\n<summary>Background command "Opus review" completed (exit code 0)</summary>\n</task-notification>'
  await $.prompt.submit({ text: ended, wait: false, origin: { kind: 'task-notification' } })
  const after = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await after.find({ type: 'Text', text: /^Claude CLI/ }))?.text).toMatch(/^Claude CLI · Opus 5\.5 · high · done <1m ago · took 1m · warm until ~\d\d:\d\d · Opus review · exit 0$/)
  // Opened, it says how to resume it: its session, on its own model and effort.
  await after.press({ key: String((await after.findAll({ type: 'Button' })).find(b => b.props.label === 'Open Claude CLI Opus review')?.key) })
  expect((await after.find({ type: 'Text', text: /--resume/ }))?.text.trim()).toBe('claude -p --resume 5b0c3f2e-1d2a-4c5b-9e8f-0a1b2c3d4e5f --model claude-opus-5-5 --effort high')
  await after.unmount()
})

test("a Codex run warns when another model answers than its launch asked for; finished, its session file gives its last request's time and context", async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  const now = clock.now()
  on('command.register', () => ({ value: { command: 'cockpit' } }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.usage', () => ({ value: { startedAt: now, context: { window: 1_000_000, tokens: 1000, percent: 0 }, rateLimits: [] } }))
  on('agent.list', () => ({ value: [] }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('tool.run', () => ({ result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'c1', backgroundOutputPath: 'C:/t/c1.output' } }))
  const session = '01a24b4d-dd22-7000-8000-000000000001'
  const output = `model: gpt-6-astra\nreasoning effort: high\nsession id: ${session}\n--------\nuser\nfix\n`
  // Its session file sits in the folder of the local day its id (a UUIDv7) was made.
  const made = new Date(parseInt('01a24b4ddd22', 16))
  const dir = `C:/Users/me/.codex/sessions/${made.getFullYear()}/${String(made.getMonth() + 1).padStart(2, '0')}/${String(made.getDate()).padStart(2, '0')}`
  const usage = { input_tokens: 34_269, cached_input_tokens: 0, output_tokens: 109 }
  const tail = [
    '{"timestamp":"2026-12-05T13:00:20.000Z","type":"event_msg","payload":{"type":"agent_message"}}',
    JSON.stringify({ timestamp: new Date(now + 30_000).toISOString(), type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: usage, total_token_usage: usage } } }),
    '{"timestamp":"2026-12-05T13:00:40.000Z","type":"event_msg","payload":{"type":"task_complete"}}',
  ].join('\n')
  const lists: string[] = []
  on('env.get', (_, e) => ({ value: e.name === 'USERPROFILE' ? 'C:/Users/me' : undefined }))
  on('fs.list', (_, e) => {
    const path = e.path.replace(/\\/g, '/')
    lists.push(path)
    // The first listing comes before the session file is there.
    const file = { name: `rollout-2026-12-06T13-22-03-${session}.jsonl`, kind: 'file' as const, size: tail.length, mtimeMs: now, isLink: false }
    return { value: path === dir && lists.length > 1 ? [file] : [] }
  })
  let size = output.length
  on('fs.stat', () => ({ value: { kind: 'file', size, mtimeMs: now, isLink: false, version: 1 } }))
  // A tick's read of the run's files, held until the test lets it go; it says when it is held.
  let releaseRead = () => {}
  const readGate = new Promise<void>(r => (releaseRead = r))
  let reachGate = () => {}
  const atGate = new Promise<void>(r => (reachGate = r))
  let isHeld = false
  on('fs.read', async (_, e) => {
    if (isHeld) {
      reachGate()
      await readGate
    }
    return { value: e.path.endsWith('.jsonl') ? tail : output }
  })
  // The test runner has timers; the mod's types leave them out.
  const wait = () => new Promise(r => (globalThis as unknown as { setTimeout: (f: (v?: unknown) => void, ms: number) => void }).setTimeout(r, 50))
  await $.session.start({ cwd: 'D:/repo', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'codex exec -m gpt-6.2-sol -c model_reasoning_effort="high" "fix" > D:/s/fix.log 2>&1', description: 'Fix', run_in_background: true })
  await clock.advance(5_000)

  // Running: the model its header names, in the warning tone, with the one it was asked for.
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await pane.find({ type: 'Text', text: /^Codex/ }))?.text?.trimEnd()).toBe('Codex · gpt-6-astra · high · asked gpt-6.2-sol · running · <1m · Fix')
  expect((await pane.find({ type: 'Text', text: /^gpt-6-astra · high · asked gpt-6\.2-sol$/ }))?.props.color).toBe('warning')
  await pane.unmount()

  // Finished: warm until about an hour after its last request (~, as its time is logged after the response), with
  // that request's context, read once.
  // Once its header names its session, the run reads its session file, which is not listed at first; it is listed
  // again on the next tick, and then left alone. It finishes while a tick reads that grown file: that read is dropped,
  // and a later tick gives it its finished read.
  await clock.advance(MIN)
  isHeld = true
  size += 10
  const tick = clock.advance(5_000)
  await atGate
  await $.prompt.submit({ text: '<task-notification>\n<task-id>c1</task-id>\n<status>completed</status>\n<summary>(exit code 0)</summary>\n</task-notification>', wait: false, origin: { kind: 'task-notification' } })
  releaseRead()
  await tick
  await wait()
  isHeld = false
  for (let i = 0; i < 3; i++) await clock.advance(5_000)
  expect(lists).toEqual([dir, dir])
  const after = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await after.find({ type: 'Text', text: /^Codex/ }))?.text?.trimEnd()).toMatch(/^Codex · gpt-6-astra · high · asked gpt-6\.2-sol · done <1m ago · took 1m · warm until ~\d\d:\d\d · 34k ctx · Fix · exit 0$/)
  expect((await after.find({ type: 'Text', text: /^warm until/ }))?.props.color).toBe('success')
  await after.press({ key: String((await after.findAll({ type: 'Button' })).find(b => b.props.label === 'Open Codex Fix')?.key) })
  expect((await after.find({ type: 'Text', text: /exec resume/ }))?.text.trim()).toBe(`codex exec resume ${session} -m gpt-6-astra -c model_reasoning_effort="high"`)
  await after.unmount()

  // The desktop draws the same: the model in its warning colour, the warm time in its own, how to resume it when open.
  const drawn = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const source = String((await drawn.findAll({ type: 'Svg' })).find(s => String(s.props.alt).startsWith('Codex'))?.props.source)
  expect(source).toContain('<tspan class="warning">gpt-6-astra · high · asked')
  expect(source).toMatch(/<tspan class="success">warm until ~\d\d:\d\d · 34k ctx<\/tspan>/)
  expect(source).toContain(`codex exec resume ${session}`)
  await drawn.unmount()
})

test('the configured launcher gets a card when a background script is reread', { options: { launchers: 'index.py=codex' } }, async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  on('command.register', () => ({ value: { command: 'cockpit' } }))
  on('session.model', () => ({ value: 'main' }))
  on('agent.list', () => ({ value: [] }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  let script = 'echo starting'
  on('fs.read', (_, e, next) => fixturePath(e.path) === '/repo/wrap.sh' ? { value: script } : next(e))
  on('tool.run', () => ({ result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'launcher-task', backgroundOutputPath: 'C:/t/run.output' } }))
  let cards: Agent[] = []
  on('state.set', (_, e, next) => {
    if (e.plugin === 'cockpit' && e.key === 'runs') cards = e.value as Agent[]
    return next(e)
  })

  await $.session.start({ ...restartStart, cwd: 'D:/repo' })
  await $.tool.call({ tool: 'Bash', command: './wrap.sh', description: 'Build index', run_in_background: true })
  expect(cards).toEqual([])
  script = 'python tools/INDEX.py --model sample --effort high 2> index.log'
  await clock.advance(5_000)
  expect(cards).toMatchObject([{ family: 'codex', model: 'sample', effort: 'high', label: 'Build index', taskId: 'launcher-task', status: 'running' }])
  expect([cards[0]?.outputPath, cards[0]?.session]).toEqual([undefined, undefined])
  await $.prompt.submit({ text: '<task-notification>\n<task-id>launcher-task</task-id>\n<status>completed</status>\n<summary>Build index completed (exit code 0)</summary>\n</task-notification>', wait: false, origin: { kind: 'task-notification' } })
  expect(cards).toMatchObject([{ status: 'completed', exitCode: 0 }])
})

test('a run whose launcher the command writes itself is on the map once the command has written it', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  const now = clock.now()
  on('command.register', () => ({ value: { command: 'cockpit' } }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.usage', () => ({ value: { startedAt: now, context: { window: 1_000_000, tokens: 1000, percent: 0 }, rateLimits: [] } }))
  on('agent.list', () => ({ value: [] }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('fs.stat', () => ({ value: { kind: 'file', size: 0, mtimeMs: now, isLink: false, version: 1 } }))
  // A launcher is on disk only once the command has run the statement that writes it.
  const written = new Map<string, string>()
  const reads: string[] = []
  on('fs.read', (_, e) => {
    const path = e.path.replace(/\\/g, '/')
    reads.push(path)
    const text = written.get(path)
    return text === undefined ? { deny: `no such file: ${path}` } : { value: text }
  })
  const launcher = (model: string, effort: string, name: string) => `cd /d/s\ncodex exec -m ${model} -c model_reasoning_effort=${effort} - < brief.md > ${name}-run.log 2>&1\n`
  // The session's way: write the launcher and run it in one PowerShell call.
  const writeAndRun = (path: string) => `$t = "#!/bin/bash\`n..."; [IO.File]::WriteAllText('${path}', $t); & 'C:\\Program Files\\Git\\bin\\bash.exe' ${path}`
  let foreground: [string, string] | undefined
  on('tool.run', () => {
    if (foreground === undefined) return { result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'b3', backgroundOutputPath: 'C:/t/b3.output' } }
    written.set(...foreground)
    return { result: { stdout: '', stderr: '', interrupted: false } }
  })
  await $.session.start({ cwd: 'D:/repo', surface: 'terminal', isInteractive: true })
  const codexLine = async () => {
    const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
    const line = (await pane.find({ type: 'Text', text: /^Codex/ }))?.text?.trimEnd()
    await pane.unmount()
    return line
  }

  // In the background: not there when the call returns, its shell still starting; there on the tick after the launcher is written.
  await $.tool.call({ tool: 'PowerShell', command: writeAndRun('D:/s/c1.sh'), description: 'Launch Sol', run_in_background: true })
  expect(await codexLine()).toBe(undefined)
  written.set('D:/s/c1.sh', launcher('gpt-6.2-sol', 'high', 'fix'))
  await clock.advance(5_000)
  expect(await codexLine()).toBe('Codex · gpt-6.2-sol · high · running · <1m · Launch Sol')
  const ended = '<task-notification>\n<task-id>b3</task-id>\n<status>completed</status>\n<summary>Background command "Launch Sol" completed (exit code 0)</summary>\n</task-notification>'
  await $.prompt.submit({ text: ended, wait: false, origin: { kind: 'task-notification' } })
  expect(await codexLine()).toMatch(/^Codex · gpt-6\.2-sol · high · done <1m ago .*Launch Sol · exit 0$/)

  // In the foreground: the launcher is there when the call returns, and the run is over.
  foreground = ['D:/s/c2.sh', launcher('gpt-6-luna', 'low', 'probe')]
  await $.tool.call({ tool: 'PowerShell', command: writeAndRun('D:/s/c2.sh'), description: 'Probe with Luna' })
  foreground = undefined
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await pane.find({ type: 'Text', text: /Luna/ }))?.text).toMatch(/^Codex · gpt-6-luna · low · done <1m ago .*Probe with Luna/)
  await pane.unmount()

  // A launcher that never appears is read again for half a minute, then no more.
  await $.tool.call({ tool: 'PowerShell', command: writeAndRun('D:/s/never.sh'), description: 'Never written', run_in_background: true })
  for (let i = 0; i < 8; i++) await clock.advance(5_000)
  const tries = reads.filter(p => p === 'D:/s/never.sh').length
  expect(tries > 2).toBe(true)
  for (let i = 0; i < 6; i++) await clock.advance(5_000)
  expect(reads.filter(p => p === 'D:/s/never.sh').length).toBe(tries)
})

test("a rewritten launcher's card turns into its new run, a call shows each run it starts, and a task notice has the last word on its end", async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  const now = clock.now()
  on('command.register', () => ({ value: { command: 'cockpit' } }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.usage', () => ({ value: { startedAt: now, context: { window: 1_000_000, tokens: 1000, percent: 0 }, rateLimits: [] } }))
  on('agent.list', () => ({ value: [] }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('classic.Stop', () => ({}))
  on('fs.stat', () => ({ value: { kind: 'file', size: 0, mtimeMs: now, isLink: false, version: 1 } }))
  const files = new Map<string, string>()
  on('fs.read', (_, e) => {
    const path = e.path.replace(/\\/g, '/')
    const text = files.get(path)
    return text === undefined ? { deny: `no such file: ${path}` } : { value: text }
  })
  const codex = (model: string, effort: string, name: string) => `cd /d/s\ncodex exec -m ${model} -c model_reasoning_effort=${effort} - < brief.md > ${name}-run.log 2>&1\n`
  const writeAndRun = (path: string) => `$t = "..."; [IO.File]::WriteAllText('${path}', $t); & 'C:\\Program Files\\Git\\bin\\bash.exe' ${path}`
  // What the command does as it runs, and the task it answers with (none: it ran in the foreground).
  let runs: { task?: string; write?: [string, string] } = {}
  on('tool.run', () => {
    if (runs.write) files.set(...runs.write)
    const task = runs.task ? { backgroundTaskId: runs.task, backgroundOutputPath: `C:/t/${runs.task}.output` } : {}
    return { result: { stdout: '', stderr: '', interrupted: false, ...task } }
  })
  const notify = (task: string, status: string, exit: number) =>
    $.prompt.submit({ text: `<task-notification>\n<task-id>${task}</task-id>\n<status>${status}</status>\n<summary>Background command (exit code ${exit})</summary>\n</task-notification>`, wait: false, origin: { kind: 'task-notification' } })
  const line = async (text: RegExp) => {
    const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
    const found = (await pane.find({ type: 'Text', text }))?.text?.trimEnd()
    await pane.unmount()
    return found
  }
  await $.session.start({ cwd: 'D:/repo', surface: 'terminal', isInteractive: true })

  // A launcher already on disk that the command writes anew: the card shows the old file's run until the tick after the
  // write, then the new one.
  files.set('D:/s/re.sh', codex('gpt-6-luna', 'low', 'old'))
  runs = { task: 'b4' }
  await $.tool.call({ tool: 'PowerShell', command: writeAndRun('D:/s/re.sh'), description: 'Relaunch Sol', run_in_background: true })
  expect(await line(/Relaunch Sol/)).toBe('Codex · gpt-6-luna · low · running · <1m · Relaunch Sol')
  files.set('D:/s/re.sh', codex('gpt-6.2-sol', 'high', 'new'))
  await clock.advance(5_000)
  expect(await line(/Relaunch Sol/)).toBe('Codex · gpt-6.2-sol · high · running · <1m · Relaunch Sol')

  // One call that runs Codex itself and a launcher it writes: both runs, once the call is over.
  runs = { write: ['D:/s/sib.sh', 'cd /d/s\nclaude -p --model claude-opus-5-5 --effort high "review" > review.md\n'] }
  await $.tool.call({ tool: 'PowerShell', command: `codex exec -m gpt-6-luna "probe" > probe.log; ${writeAndRun('D:/s/sib.sh')}`, description: 'Probe and review' })
  expect(await line(/^Codex · gpt-6-luna/)).toMatch(/^Codex · gpt-6-luna · done <1m ago/)
  expect(await line(/^Claude CLI/)).toMatch(/^Claude CLI · Opus 5\.5 · high · done <1m ago/)

  // A task that ends before a tick read the launcher it wrote: its run shows with the end its notice gave.
  runs = { task: 'b6', write: ['D:/s/quick.sh', codex('gpt-6.2-sol', 'medium', 'quick')] }
  await $.tool.call({ tool: 'PowerShell', command: writeAndRun('D:/s/quick.sh'), description: 'Quick fail', run_in_background: true })
  expect(await line(/Quick fail/)).toBe(undefined)
  await notify('b6', 'failed', 1)
  expect(await line(/Quick fail/)).toMatch(/^Codex · gpt-6\.2-sol · medium · failed <1m ago .*Quick fail · exit 1$/)
  // Later ends, so the map keeps the next card among the three finished ones it shows unfolded.
  await clock.advance(5_000)

  // A turn's close guesses a run done when its task is no longer listed; the task's own notice then says it failed.
  runs = { task: 'b7' }
  await $.tool.call({ tool: 'Bash', command: 'codex exec -m gpt-6.2-astra "review" > guess.log', description: 'Guessed end', run_in_background: true })
  await $.classic.Stop({ stop_hook_active: false, background_tasks: [], session_crons: [] })
  expect(await line(/Guessed end/)).toMatch(/· done ~<1m ago · took ~<1m .*Guessed end$/)
  await notify('b7', 'failed', 2)
  expect(await line(/Guessed end/)).toMatch(/· failed <1m ago .*Guessed end · exit 2$/)
})

test('a watched call follows a launcher named by a variable or started by another, reads it once at a time, and keeps a notice that comes mid-read', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  const now = clock.now()
  on('command.register', () => ({ value: { command: 'cockpit' } }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.usage', () => ({ value: { startedAt: now, context: { window: 1_000_000, tokens: 1000, percent: 0 }, rateLimits: [] } }))
  on('agent.list', () => ({ value: [] }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('fs.stat', () => ({ value: { kind: 'file', size: 0, mtimeMs: now, isLink: false, version: 1 } }))
  const files = new Map<string, string>()
  // The reads of one path can be held until the test lets them go.
  let gate: { path: string; open: Promise<void> } | undefined
  const reads: string[] = []
  on('fs.read', async (_, e) => {
    const path = e.path.replace(/\\/g, '/')
    reads.push(path)
    if (gate?.path === path) await gate.open
    const text = files.get(path)
    return text === undefined ? { deny: `no such file: ${path}` } : { value: text }
  })
  let runs: { task?: string; write?: [string, string] } = {}
  on('tool.run', () => {
    if (runs.write) files.set(...runs.write)
    const task = runs.task ? { backgroundTaskId: runs.task, backgroundOutputPath: `C:/t/${runs.task}.output` } : {}
    return { result: { stdout: '', stderr: '', interrupted: false, ...task } }
  })
  const lines = async (text: RegExp) => {
    const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
    // An agent's line, not the runs inside it in their own tones.
    const found = (await pane.findAll({ type: 'Text', text })).filter(t => t.props.wrap === 'truncate-end').map(t => t.text?.trimEnd())
    await pane.unmount()
    return found
  }
  // The test runner has timers; the mod's types leave them out.
  const settle = () => new Promise(r => (globalThis as unknown as { setTimeout: (f: (v?: unknown) => void, ms: number) => void }).setTimeout(r, 50))
  await $.session.start({ cwd: 'D:/repo', surface: 'terminal', isInteractive: true })

  // A launcher a variable names, written anew by the call: the finished card is the new run.
  files.set('D:/s/v.sh', 'claude -p --model claude-haiku-5-5 "old" > v.md\n')
  runs = { write: ['D:/s/v.sh', 'claude -p --model claude-opus-5-5 --effort high "new" > v.md\n'] }
  await $.tool.call({ tool: 'Bash', command: 'f=/d/s/v.sh; cat next.sh > "$f"; bash "$f"', description: 'By variable' })
  const byVariable = await lines(/By variable/)
  expect(byVariable.length).toBe(1)
  expect(byVariable[0]).toMatch(/^Claude CLI · Opus 5\.5 · high · done <1m ago/)

  // A launcher that starts another, each written after the call returned: each run joins on the tick after its write.
  runs = { task: 'n1' }
  await $.tool.call({ tool: 'Bash', command: 'bash /d/s/outer.sh', description: 'Nested', run_in_background: true })
  files.set('D:/s/outer.sh', 'cd /d/s\ncodex exec -m gpt-6-luna "draft" > draft.log 2>&1\nbash inner.sh\n')
  await clock.advance(5_000)
  expect(await lines(/Nested|draft|check/)).toEqual(['Codex · gpt-6-luna · running · <1m · Nested'])
  files.set('D:/s/inner.sh', 'claude -p --model claude-opus-5-5 "check" > check.md\n')
  await clock.advance(5_000)
  expect(await lines(/Nested|draft|check/)).toEqual(['Codex · gpt-6-luna · running · <1m · draft', 'Claude CLI · Opus 5.5 · running · <1m · check'])

  // A slow read: the next tick waits for it instead of reading again, and a notice that comes during it keeps its end.
  runs = { task: 's1' }
  await $.tool.call({ tool: 'Bash', command: 'bash /d/s/slow.sh', description: 'Slow', run_in_background: true })
  files.set('D:/s/slow.sh', 'codex exec -m gpt-6.2-sol "go" > slow.log\n')
  let open = () => {}
  gate = { path: 'D:/s/slow.sh', open: new Promise<void>(r => (open = r)) }
  const before = reads.filter(p => p === 'D:/s/slow.sh').length
  await clock.advance(5_000)
  await settle()
  await clock.advance(5_000)
  await settle()
  expect(reads.filter(p => p === 'D:/s/slow.sh').length).toBe(before + 1)
  const notice = $.prompt.submit({ text: '<task-notification>\n<task-id>s1</task-id>\n<status>failed</status>\n<summary>(exit code 1)</summary>\n</task-notification>', wait: false, origin: { kind: 'task-notification' } })
  await settle()
  open()
  await notice
  await settle()
  const slow = await lines(/Slow/)
  expect(slow.length).toBe(1)
  expect(slow[0]).toMatch(/^Codex · gpt-6\.2-sol · failed <1m ago .*Slow · exit 1$/)
})

test('a task that ends before a tick or as the half minute runs out keeps its last read and its end; a later call does not rename an earlier one; an old output read leaves a replaced card alone', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  const now = clock.now()
  on('command.register', () => ({ value: { command: 'cockpit' } }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.usage', () => ({ value: { startedAt: now, context: { window: 1_000_000, tokens: 1000, percent: 0 }, rateLimits: [] } }))
  on('agent.list', () => ({ value: [] }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  const files = new Map<string, string>()
  // The next read or stat of a path can be held until the test lets it go.
  const gates = new Map<string, Promise<void>>()
  const pass = async (key: string) => {
    const gate = gates.get(key)
    gates.delete(key)
    await gate
  }
  const hold = (key: string) => {
    let open = () => {}
    gates.set(key, new Promise<void>(r => (open = r)))
    return () => {
      gates.delete(key)
      open()
    }
  }
  on('fs.read', async (_, e) => {
    const path = e.path.replace(/\\/g, '/')
    await pass(path)
    const text = files.get(path)
    return text === undefined ? { deny: `no such file: ${path}` } : { value: text }
  })
  on('fs.stat', async (_, e) => {
    const path = e.path.replace(/\\/g, '/')
    await pass(`stat:${path}`)
    return { value: { kind: 'file', size: (files.get(path) ?? '').length, mtimeMs: now, isLink: false, version: 1 } }
  })
  let runs: { task?: string; write?: [string, string] } = {}
  on('tool.run', () => {
    if (runs.write) files.set(...runs.write)
    const task = runs.task ? { backgroundTaskId: runs.task, backgroundOutputPath: `C:/t/${runs.task}.output` } : {}
    return { result: { stdout: '', stderr: '', interrupted: false, ...task } }
  })
  const notify = (task: string, status: string, exit: number) =>
    $.prompt.submit({ text: `<task-notification>\n<task-id>${task}</task-id>\n<status>${status}</status>\n<summary>(exit code ${exit})</summary>\n</task-notification>`, wait: false, origin: { kind: 'task-notification' } })
  const lines = async (text: RegExp) => {
    const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
    // An agent's line, not the runs inside it in their own tones.
    const found = (await pane.findAll({ type: 'Text', text })).filter(t => t.props.wrap === 'truncate-end').map(t => t.text?.trimEnd())
    await pane.unmount()
    return found
  }
  const settle = () => new Promise(r => (globalThis as unknown as { setTimeout: (f: (v?: unknown) => void, ms: number) => void }).setTimeout(r, 50))
  const claude = (model: string, name: string) => `claude -p --model ${model} "go" > /d/s/${name}.md\n`
  await $.session.start({ cwd: 'D:/repo', surface: 'terminal', isInteractive: true })

  // A launcher the command rewrites, beside a run of its own, in a task that ends before the first tick: its notice
  // reads them a last time.
  files.set('D:/s/re.sh', claude('claude-haiku-5-5', 're'))
  runs = { task: 'a1', write: ['D:/s/re.sh', claude('claude-opus-5-5', 're')] }
  await $.tool.call({ tool: 'Bash', command: 'codex exec -m gpt-6-luna "direct" > direct.log 2>&1; bash /d/s/re.sh', description: 'Both', run_in_background: true })
  await notify('a1', 'failed', 1)
  const both = await lines(/· direct|· re/)
  expect(both.length).toBe(2)
  expect(both[0]).toMatch(/^Codex · gpt-6-luna · failed .*· direct · exit 1$/)
  expect(both[1]).toMatch(/^Claude CLI · Opus 5\.5 · failed .*· re · exit 1$/)

  // A read still in flight as the half minute runs out: the notice that comes meanwhile keeps its end.
  runs = { task: 'a2' }
  await $.tool.call({ tool: 'Bash', command: 'bash /d/s/edge.sh', description: 'Edge', run_in_background: true })
  for (let i = 0; i < 4; i++) await clock.advance(5_000)
  files.set('D:/s/edge.sh', 'codex exec -m gpt-6.2-sol "go" > /d/s/edge.log\n')
  const openEdge = hold('D:/s/edge.sh')
  await clock.advance(5_000)
  await settle()
  await clock.advance(5_000)
  await settle()
  const edgeNotice = notify('a2', 'failed', 1)
  await settle()
  openEdge()
  await edgeNotice
  await settle()
  const edge = await lines(/Edge/)
  expect(edge.length).toBe(1)
  expect(edge[0]).toMatch(/^Codex · gpt-6\.2-sol · failed .*Edge · exit 1$/)

  // A launcher two calls run: what the later call writes there is its run, not the earlier call's.
  files.set('D:/s/same.sh', claude('claude-opus-5-5', 'first'))
  runs = { task: 'a3' }
  await $.tool.call({ tool: 'Bash', command: 'bash /d/s/same.sh', description: 'First', run_in_background: true })
  runs = { task: 'a4', write: ['D:/s/same.sh', claude('claude-haiku-5-5', 'second')] }
  await $.tool.call({ tool: 'Bash', command: 'cat next.sh > /d/s/same.sh; bash /d/s/same.sh', description: 'Second', run_in_background: true })
  await clock.advance(5_000)
  await settle()
  expect(await lines(/First|Second/)).toEqual(['Claude CLI · Opus 5.5 · running · <1m · First', 'Claude CLI · Haiku 5.5 · running · <1m · Second'])
  // A third call that runs it as it is now leaves the first call's run as it was.
  runs = { task: 'a6' }
  await $.tool.call({ tool: 'Bash', command: 'bash /d/s/same.sh', description: 'Third', run_in_background: true })
  await clock.advance(5_000)
  await settle()
  expect(await lines(/First|Second|Third/)).toEqual([
    'Claude CLI · Opus 5.5 · running · <1m · First',
    'Claude CLI · Haiku 5.5 · running · <1m · Second',
    'Claude CLI · Haiku 5.5 · running · <1m · Third',
  ])

  // A read in flight when a later call takes the launcher over: what it reads after that is the later call's.
  files.set('D:/s/held.sh', claude('claude-opus-5-5', 'held'))
  runs = { task: 'a7' }
  await $.tool.call({ tool: 'Bash', command: 'bash /d/s/held.sh', description: 'Held', run_in_background: true })
  const openHeld = hold('D:/s/held.sh')
  await clock.advance(5_000)
  await settle()
  runs = { task: 'a8', write: ['D:/s/held.sh', claude('claude-haiku-5-5', 'held')] }
  await $.tool.call({ tool: 'Bash', command: 'cat next.sh > /d/s/held.sh; bash /d/s/held.sh', description: 'Takeover', run_in_background: true })
  openHeld()
  await settle()
  await clock.advance(5_000)
  await settle()
  expect(await lines(/Held|Takeover/)).toEqual(['Claude CLI · Opus 5.5 · running · <1m · Held', 'Claude CLI · Haiku 5.5 · running · <1m · Takeover'])

  // An output read in flight while its card is replaced by another run leaves the new card alone.
  files.set('D:/s/swap.sh', 'codex exec -m gpt-6-luna "go" > /d/s/old.log 2>&1\n')
  files.set('D:/s/old.log', OUTPUT)
  runs = { task: 'a5' }
  await $.tool.call({ tool: 'Bash', command: 'bash /d/s/swap.sh', description: 'Swap', run_in_background: true })
  const openStat = hold('stat:D:/s/old.log')
  await clock.advance(5_000)
  await settle()
  files.set('D:/s/swap.sh', claude('claude-opus-5-5', 'new'))
  await clock.advance(5_000)
  await settle()
  openStat()
  await settle()
  expect(await lines(/Swap/)).toEqual(['Claude CLI · Opus 5.5 · running · <1m · Swap'])
})

test("a tick that reads a run's output while its call returns keeps the task the call gave it", async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  const now = clock.now()
  on('command.register', () => ({ value: { command: 'cockpit' } }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.usage', () => ({ value: { startedAt: now, context: { window: 1_000_000, tokens: 1000, percent: 0 }, rateLimits: [] } }))
  on('agent.list', () => ({ value: [] }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('fs.read', () => ({ value: OUTPUT }))
  // The tick's read of the output, and the call's return, each held until the test lets them go.
  let releaseStat = () => {}
  const statGate = new Promise<void>(r => (releaseStat = r))
  let isHeld = false
  on('fs.stat', async () => {
    if (isHeld) await statGate
    return { value: { kind: 'file', size: OUTPUT.length, mtimeMs: now, isLink: false, version: 1 } }
  })
  let releaseRun = () => {}
  const runGate = new Promise<void>(r => (releaseRun = r))
  on('tool.run', async () => {
    await runGate
    return { result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'b8', backgroundOutputPath: 'C:/t/b8.output' } }
  })
  // The test runner has timers; the mod's types leave them out.
  const settle = () => new Promise(r => (globalThis as unknown as { setTimeout: (f: (v?: unknown) => void, ms: number) => void }).setTimeout(r, 50))
  await $.session.start({ cwd: 'D:/repo', surface: 'terminal', isInteractive: true })

  const call = $.tool.call({ tool: 'Bash', command: 'codex exec "fix" > fix.log 2>&1', description: 'Race', run_in_background: true })
  await settle()
  isHeld = true
  const tick = clock.advance(5_000)
  await settle()
  releaseRun()
  await call
  releaseStat()
  await tick
  // The tick runs on after the clock moves: let it write what it read.
  await settle()
  // The notice names the task alone: the card must still hold it.
  await $.prompt.submit({ text: '<task-notification>\n<task-id>b8</task-id>\n<status>completed</status>\n<summary>(exit code 0)</summary>\n</task-notification>', wait: false, origin: { kind: 'task-notification' } })
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await pane.find({ type: 'Text', text: /Race/ }))?.text?.trimEnd()).toMatch(/^Codex · gpt-6\.2-sol · high · done <1m ago .*Race · exit 0$/)
  await pane.unmount()
})

test('each call keeps its shell folder when reading its log or rereading its launcher', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  on('command.register', () => ({ value: { command: 'cockpit' } }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.usage', () => ({ value: { startedAt: NOW, context: { window: 1_000_000, tokens: 1000, percent: 0 }, rateLimits: [] } }))
  on('agent.list', () => ({ value: [] }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  let folder: string | undefined = 'D:/repo/sub'
  let asked = 0
  on('session.cwd', () => {
    asked++
    return folder === undefined ? { deny: 'no folder' } : { value: folder }
  })
  let calls = 0
  on('tool.run', () => {
    expect(asked).toBe(++calls)
    return { result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'task-' + calls, backgroundOutputPath: 'D:/tasks/output-' + calls } }
  })
  const session = '01a24b4d-dd22-7000-8000-000000000001'
  const log = 'D:/repo/sub/header.log'
  const script = 'D:/repo/sub/launch.sh'
  const files = new Map([
    [log, 'model: test-model\nreasoning effort: high\nsession id: ' + session + '\n--------\n'],
    [script, 'codex exec -m first-model ok 2> first.log'],
    ['D:/repo/other/launch.sh', 'codex exec -m other-model ok 2> other.log'],
  ])
  const reads: string[] = []
  on('fs.read', (_, e) => {
    const path = e.path.replace(/\\/g, '/')
    reads.push(path)
    const value = files.get(path)
    return value === undefined ? { deny: 'no file' } : { value }
  })
  // The files the plugin looks for show which folder each call's paths were read in.
  const stats: string[] = []
  on('fs.stat', (_, e) => {
    const path = e.path.replace(/\\/g, '/')
    stats.push(path)
    return path === log ? { value: { kind: 'file', size: files.get(log)?.length ?? 0, mtimeMs: NOW, isLink: false, version: 1 } } : { deny: 'no file' }
  })
  const card = async (label: string) => {
    const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
    const found = (await pane.findAll({ type: 'Text', text: new RegExp(label) })).filter(t => t.props.wrap === 'truncate-end').map(t => t.text?.trimEnd())
    await pane.unmount()
    expect(found.length).toBe(1)
    return found[0] ?? ''
  }
  const settle = () => new Promise(r => (globalThis as unknown as { setTimeout: (f: (v?: unknown) => void, ms: number) => void }).setTimeout(r, 50))
  await $.session.start({ cwd: 'D:/repo', surface: 'terminal', isInteractive: true })

  // A relative log and a relative launcher are read in the shell's folder, not the one the session started in.
  await $.tool.call({ tool: 'PowerShell', command: '$d = "."; codex exec ok > "$D\\header.log" 2>&1', description: 'Relative log', run_in_background: true })
  await $.tool.call({ tool: 'PowerShell', command: "$f = 'launch.sh'; bash \"$F\"", description: 'Relative script', run_in_background: true })
  expect(await card('Relative script')).toMatch(/^Codex · first-model · running/)

  // The shell moves on; the earlier calls keep their folder when their launcher is read again.
  folder = 'D:/repo/other'
  await $.tool.call({ tool: 'Bash', command: 'codex exec ok 2> next.log', description: 'Next folder', run_in_background: true })
  files.set(script, 'codex exec -m second-model ok 2> second.log')
  await clock.advance(5_000)
  await settle()
  expect(await card('Relative log')).toMatch(/^Codex · test-model · high · running/)
  expect(await card('Relative script')).toMatch(/^Codex · second-model · running/)
  expect(reads.filter(path => path.endsWith('launch.sh'))).toEqual([script, script])
  expect(stats).toContain(log)
  expect(stats).toContain('D:/repo/other/next.log')
  expect(stats).toContain('D:/repo/sub/second.log')
  expect(stats.filter(path => /^D:\/repo\/(?:header|next|second)\.log$|^D:\/repo\/other\/second\.log$/.test(path))).toEqual([])
  expect(asked).toBe(3)

  // When the engine gives no folder, the session's own is the fallback.
  folder = undefined
  await $.tool.call({ tool: 'Bash', command: 'codex exec ok 2> fallback.log', description: 'Fallback', run_in_background: true })
  await clock.advance(5_000)
  await settle()
  expect(stats).toContain('D:/repo/fallback.log')
  expect(asked).toBe(4)
})


test("a run whose session is known takes its details from its own records in its own session file, found by that id alone; a run with none stays unknown", async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  on('command.register', () => ({ value: { command: 'cockpit' } }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.usage', () => ({ value: { startedAt: NOW, context: { window: 1_000_000, tokens: 1000, percent: 0 }, rateLimits: [] } }))
  on('agent.list', () => ({ value: [] }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('session.cwd', () => ({ value: 'D:/repo' }))
  on('env.get', (_, e) => ({ value: e.name === 'USERPROFILE' ? 'C:/Users/me' : undefined }))
  // Each call runs in the background unless the test gives the next call's foreground result.
  let task = 0
  let foreground: { stdout: string; stderr: string } | undefined
  on('tool.run', () => {
    const result = foreground ? { ...foreground, interrupted: false } : { stdout: '', stderr: '', interrupted: false, backgroundTaskId: `t${++task}`, backgroundOutputPath: `C:/t/t${task}.output` }
    foreground = undefined
    return { result }
  })
  const pad = (n: number) => String(n).padStart(2, '0')
  const dayOf = (id: string) => {
    const d = new Date(parseInt(id.replace(/-/g, '').slice(0, 12), 16))
    return `C:/Users/me/.codex/sessions/${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}`
  }
  const iso = (at: number) => new Date(at).toISOString()
  // A Codex session file's records of one run, written at `at`.
  const rollout = (id: string, model: string, step: string, at: number) =>
    [
      JSON.stringify({ timestamp: iso(at), type: 'session_meta', payload: { id, timestamp: iso(at), cwd: 'D:\\repo', originator: 'codex_exec' } }),
      JSON.stringify({ timestamp: iso(at), type: 'turn_context', payload: { cwd: 'D:\\repo', model, effort: 'low' } }),
      JSON.stringify({ timestamp: iso(at), type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', input: step } }),
    ].join('\n')
  const answer = (id: string, model: string, at: number) => JSON.stringify({ cwd: 'D:\\repo', sessionId: id, type: 'assistant', message: { role: 'assistant', model }, timestamp: iso(at) })
  const header = (id: string, model: string) => `model: ${model}\nreasoning effort: low\nsession id: ${id}\n--------\n`
  const files: Record<string, string> = {}
  on('fs.list', (_, e) => {
    const dir = e.path.replace(/\\/g, '/')
    const under = Object.keys(files).filter(f => f.startsWith(`${dir}/`)).map(f => f.slice(dir.length + 1))
    const names = [...new Set(under.map(f => f.split('/')[0] ?? ''))]
    return { value: names.map(name => ({ name, kind: under.includes(name) ? ('file' as const) : ('dir' as const), size: files[`${dir}/${name}`]?.length ?? 0, mtimeMs: NOW, isLink: false })) }
  })
  on('fs.exists', (_, e) => ({ value: files[e.path.replace(/\\/g, '/')] !== undefined }))
  on('fs.stat', (_, e) => ({ value: { kind: 'file', size: files[e.path.replace(/\\/g, '/')]?.length ?? 0, mtimeMs: clock.now(), isLink: false, version: 1 } }))
  // A read of the file `held` names waits until the test lets it go; it says when it waits.
  let held: string | undefined
  let release = () => {}
  let reached = () => {}
  on('fs.read', async (_, e) => {
    const path = e.path.replace(/\\/g, '/')
    if (path === held) {
      reached()
      await new Promise<void>(r => (release = r))
    }
    const text = files[path] ?? ''
    const from = e.offset ?? 0
    return fileRead(e, text.slice(from, from + (e.length ?? text.length)))
  })
  // The test runner has timers; the mod's types leave them out.
  const wait = () => new Promise(r => (globalThis as unknown as { setTimeout: (f: (v?: unknown) => void, ms: number) => void }).setTimeout(r, 50))
  const line = async (label: RegExp) => {
    const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
    const text = (await pane.findAll({ type: 'Text' })).map(t => t.text?.trimEnd() ?? '').find(t => label.test(t))
    await pane.unmount()
    return text
  }
  const ticks = async (n: number) => {
    for (let i = 0; i < n; i++) await clock.advance(5_000)
  }
  const notice = (id: string) =>
    $.prompt.submit({ text: `<task-notification>\n<task-id>${id}</task-id>\n<status>completed</status>\n<summary>(exit code 0)</summary>\n</task-notification>`, wait: false, origin: { kind: 'task-notification' } })
  const finish = async (id: string) => {
    await notice(id)
    await ticks(2)
  }
  const resume = async (label: string, id: string) => {
    const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
    await pane.press({ key: String((await pane.findAll({ type: 'Button' })).find(b => b.props.label === label)?.key) })
    const text = (await pane.find({ type: 'Text', text: new RegExp(`resume ${id}`) }))?.text.replace(/^[\s│]+/, '').trim()
    await pane.unmount()
    return text
  }
  await $.session.start({ cwd: 'D:/repo', surface: 'terminal', isInteractive: true })

  // Its header names its session; its own session file, beside another run's in the same folder, gives its step.
  const ours = '01a24b4d-dd22-7000-8000-0000000000a1'
  const other = '01a24b4d-dd22-7000-8000-0000000000b2'
  files[`${dayOf(other)}/rollout-b-${other}.jsonl`] = rollout(other, 'gpt-6-luna', 'npm run lint', clock.now())
  await $.tool.call({ tool: 'Bash', command: 'codex exec "fix the tests" > D:/repo/fix.log 2>&1', description: 'Fix', run_in_background: true })
  files['D:/repo/fix.log'] = header(ours, 'gpt-6.1-sol')
  files[`${dayOf(ours)}/rollout-a-${ours}.jsonl`] = rollout(ours, 'gpt-6.1-sol', 'npm test', clock.now() + 1_000)
  await ticks(2)
  expect(await line(/Fix/)).toMatch(/^Codex · gpt-6\.1-sol · low · running/)
  expect(await line(/running npm test/)).toBeDefined()
  expect(await line(/npm run lint/)).toBeUndefined()
  // A later turn on another model, then more output: the header of the session it has is not applied again over it.
  files[`${dayOf(ours)}/rollout-a-${ours}.jsonl`] += `\n${JSON.stringify({ timestamp: iso(clock.now()), type: 'turn_context', payload: { cwd: 'D:\\repo', model: 'gpt-6.2-sol', effort: 'low' } })}`
  await ticks(1)
  expect(await line(/Fix/)).toMatch(/^Codex · gpt-6\.2-sol/)
  files['D:/repo/fix.log'] += 'more output\n'
  await ticks(1)
  expect(await line(/Fix/)).toMatch(/^Codex · gpt-6\.2-sol/)

  // A retry that starts its log over names another session: the card leaves the first attempt's file for its own.
  const second = '01a24b4d-dd22-7000-8000-0000000000e5'
  await $.tool.call({ tool: 'Bash', command: 'codex exec "fix the build" > D:/repo/retry.log 2>&1', description: 'Retry', run_in_background: true })
  const first = '01a24b4d-dd22-7000-8000-0000000000e4'
  files['D:/repo/retry.log'] = `${header(first, 'gpt-6-luna')}user\nfix the build\n${"I can't do that. ".repeat(300)}\n`
  files[`${dayOf(first)}/rollout-e-${first}.jsonl`] = rollout(first, 'gpt-6-luna', 'attempt one', clock.now() + 1_000)
  await ticks(2)
  expect(await line(/running attempt one/)).toBeDefined()
  // Its next log is longer than the first, past the header's few kilobytes; its session's file may appear only after
  // the header names it.
  files['D:/repo/retry.log'] = `${header(second, 'gpt-6-luna')}${'working '.repeat(800)}\n`
  await ticks(2)
  files[`${dayOf(second)}/rollout-f-${second}.jsonl`] = rollout(second, 'gpt-6-luna', 'attempt two', clock.now())
  await ticks(2)
  expect(await line(/running attempt two/)).toBeDefined()
  // Once it ended, a later call may write the same file: the finished card keeps the session a tick read.
  await notice(`t${task}`)
  const later = '01a24b4d-dd22-7000-8000-0000000000e6'
  files['D:/repo/retry.log'] = header(later, 'gpt-6-luna')
  files[`${dayOf(later)}/rollout-g-${later}.jsonl`] = rollout(later, 'gpt-6.2-sol', 'another call', clock.now())
  await ticks(2)
  expect(await resume('Open Codex Retry', second)).toBe(`codex exec resume ${second} -m gpt-6-luna -c model_reasoning_effort="low"`)

  // A retry that resumes the same session on another model, with no session file the map can find: its new header's
  // model.
  const kept = '01a24b4d-dd22-7000-8000-0000000000f7'
  await $.tool.call({ tool: 'Bash', command: 'codex exec "check the build" > D:/repo/again.log 2>&1', description: 'Fallback', run_in_background: true })
  files['D:/repo/again.log'] = header(kept, 'gpt-6-luna')
  await ticks(1)
  expect(await line(/Fallback/)).toMatch(/^Codex · gpt-6-luna · low/)
  files['D:/repo/again.log'] = `${header(kept, 'gpt-6.1-sol')}working\n`
  await ticks(1)
  expect(await line(/Fallback/)).toMatch(/^Codex · gpt-6\.1-sol · low/)

  // A run whose log the map cannot follow names no session: a new file in its folder is not taken for its own.
  const unread = '01a24b4d-dd22-7000-8000-0000000000c3'
  await $.tool.call({ tool: 'Bash', command: 'codex exec "first" > "$(pwd)/first.log" 2>&1', description: 'First', run_in_background: true })
  files[`${dayOf(unread)}/rollout-c-${unread}.jsonl`] = rollout(unread, 'gpt-6.2-sol', 'npm run build', clock.now() + 1_000)
  await ticks(2)
  expect(await line(/First/)).toMatch(/^Codex · model unknown · running/)
  expect(await line(/npm run build/)).toBeUndefined()

  // A Claude CLI run started with its session id: its transcript, in whichever projects folder holds it, names its
  // model, and the finished card says how to resume it.
  const review = '5b0c3f2e-1d2a-4c5b-9e8f-0a1b2c3d4e5f'
  files['C:/Users/me/.claude/projects/D--other/notes.txt'] = 'not a transcript'
  await $.tool.call({ tool: 'Bash', command: `claude -p --session-id ${review} --model sonnet "Review the diff" > review.md`, description: 'Review', run_in_background: true })
  const transcript = `C:/Users/me/.claude/projects/D--repo/${review}.jsonl`
  files[transcript] = answer(review, 'claude-sonnet-5-5', clock.now() + 1_000)
  await ticks(2)
  expect(await line(/Review/)).toMatch(/^Claude CLI · Sonnet 5\.5 · running/)
  // An answer in the same transcript written after this run ended, and before the next run started, is neither's.
  files[transcript] += `\n${answer(review, 'claude-haiku-5-5', clock.now() + 1_000)}`
  await finish(`t${task}`)
  expect(await resume('Open Claude CLI Review', review)).toBe(`claude -p --resume ${review} --model claude-sonnet-5-5`)

  // Resumed on another model: the earlier run's answers in the same transcript are not this run's.
  await $.tool.call({ tool: 'Bash', command: `claude -p --resume ${review} --model claude-opus-5-5 "Again" > again.md`, description: 'Again', run_in_background: true })
  await ticks(2)
  expect(await line(/Again/)).toMatch(/^Claude CLI · Opus 5\.5 · running/)
  await finish(`t${task}`)

  // Two runs of one session that one call starts share its start and end: neither takes the other's answers from
  // their transcript, and each keeps the model its line names.
  const pair = '8b0c3f2e-1d2a-4c5b-9e8f-0a1b2c3d4e62'
  await $.tool.call({ tool: 'Bash', command: `claude -p --session-id ${pair} --model sonnet "Draft" > draft.md && claude -p --resume ${pair} --model opus "Revise" > final.md`, description: 'Pair', run_in_background: true })
  files[`C:/Users/me/.claude/projects/D--repo/${pair}.jsonl`] = [answer(pair, 'claude-sonnet-5-5', clock.now() + 1_000), answer(pair, 'claude-opus-5-5', clock.now() + 2_000)].join('\n')
  await ticks(2)
  expect(await line(/· draft$/)).toMatch(/^Claude CLI · sonnet · running/)
  expect(await line(/· final$/)).toMatch(/^Claude CLI · opus · running/)
  await finish(`t${task}`)
  expect(await line(/· draft(?: ·|$)/)).toMatch(/^Claude CLI · sonnet · done/)
  expect(await line(/· final(?: ·|$)/)).toMatch(/^Claude CLI · opus · done/)

  // A read that began while it ran and ended after a later resume answered: the finished card keeps its own model.
  const late = '9b0c3f2e-1d2a-4c5b-9e8f-0a1b2c3d4e63'
  const lateFile = `C:/Users/me/.claude/projects/D--repo/${late}.jsonl`
  files[lateFile] = answer(late, 'claude-sonnet-5-5', clock.now() - 60_000)
  await $.tool.call({ tool: 'Bash', command: `claude -p --resume ${late} --model claude-opus-5-5 "Check" > late.md`, description: 'Late', run_in_background: true })
  await ticks(1)
  const atGate = new Promise<void>(r => (reached = r))
  held = lateFile
  files[lateFile] += `\n${answer(late, 'claude-haiku-5-5', clock.now() + 60_000)}`
  const tick = clock.advance(5_000)
  await atGate
  held = undefined
  await notice(`t${task}`)
  release()
  await tick
  await wait()
  await ticks(2)
  expect(await resume('Open Claude CLI Late', late)).toBe(`claude -p --resume ${late} --model claude-opus-5-5`)

  // A context suffix the launch named stays on the model the transcript names, which leaves it out.
  const wide = '6b0c3f2e-1d2a-4c5b-9e8f-0a1b2c3d4e60'
  await $.tool.call({ tool: 'Bash', command: `claude -p --session-id ${wide} --model 'opus[1m]' "Read it all" > wide.md`, description: 'Wide', run_in_background: true })
  files[`C:/Users/me/.claude/projects/D--repo/${wide}.jsonl`] = answer(wide, 'claude-opus-5-5', clock.now() + 1_000)
  await ticks(2)
  await finish(`t${task}`)
  expect(await resume('Open Claude CLI Wide', wide)).toBe(`claude -p --resume ${wide} --model claude-opus-5-5[1m]`)

  // A run launched with no model whose CLI wrote a large record after its answer: its finished card reads back to the
  // answer for its model.
  const long = '7b0c3f2e-1d2a-4c5b-9e8f-0a1b2c3d4e61'
  await $.tool.call({ tool: 'Bash', command: `claude -p --session-id ${long} "Summarize the log" > long.md`, description: 'Long', run_in_background: true })
  const attachment = JSON.stringify({ type: 'attachment', timestamp: iso(clock.now() + 1_500), attachment: { content: 'x'.repeat(100_000) } })
  files[`C:/Users/me/.claude/projects/D--repo/${long}.jsonl`] = `${answer(long, 'claude-opus-5-5', clock.now() + 1_000)}\n${attachment}`
  await ticks(2)
  // While it runs, a read takes only the file's end, which holds no answer: no model yet.
  expect(await line(/Long/)).toMatch(/^Claude CLI · model unknown · running/)
  await finish(`t${task}`)
  expect(await resume('Open Claude CLI Long', long)).toBe(`claude -p --resume ${long} --model claude-opus-5-5`)

  // A foreground run that wrote its header to the call's own output: its session, then its file's last request.
  const quick = '01a24b4d-dd22-7000-8000-0000000000d4'
  const at = clock.now()
  const total = { input_tokens: 34_269, cached_input_tokens: 0, output_tokens: 109 }
  const usage = JSON.stringify({ timestamp: iso(at), type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: total, total_token_usage: total } } })
  files[`${dayOf(quick)}/rollout-d-${quick}.jsonl`] = `${rollout(quick, 'gpt-6-luna', 'git status', at)}\n${usage}`
  foreground = { stdout: 'ok\n', stderr: header(quick, 'gpt-6-luna') }
  await $.tool.call({ tool: 'Bash', command: 'codex exec "check"', description: 'Check' })
  await ticks(2)
  expect(await line(/Check/)).toMatch(/^Codex · gpt-6-luna · low · done .* 34k ctx/)
  expect(await resume('Open Codex Check', quick)).toBe(`codex exec resume ${quick} -m gpt-6-luna -c model_reasoning_effort="low"`)
})

test('a run in a branch that may not run shows once its log is written during the call, and goes if the call ends without that', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  on('command.register', () => ({ value: { command: 'cockpit' } }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.usage', () => ({ value: { startedAt: NOW, context: { window: 1_000_000, tokens: 1000, percent: 0 }, rateLimits: [] } }))
  on('agent.list', () => ({ value: [] }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('session.cwd', () => ({ value: 'D:/repo' }))
  on('env.get', () => ({ value: undefined }))
  let task = 0
  on('tool.run', () => ({ result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: `t${++task}`, backgroundOutputPath: `C:/t/t${task}.output` } }))
  // Each log's last write; a log never written is not there.
  const written: Record<string, number> = { 'D:/repo/old.log': NOW - 10 * MIN }
  on('fs.stat', (_, e) => {
    const at = written[e.path.replace(/\\/g, '/')]
    if (at === undefined) throw new Error('not found')
    return { value: { kind: 'file', size: (logs[e.path.replace(/\\/g, '/')] ?? '').length, mtimeMs: at, isLink: false, version: 1 } }
  })
  const logs: Record<string, string> = {}
  on('fs.read', (_, e) => {
    const text = logs[e.path.replace(/\\/g, '/')] ?? ''
    const from = e.offset ?? 0
    return fileRead(e, text.slice(from, from + (e.length ?? text.length)))
  })
  const lines = async () => {
    const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
    const all = (await pane.findAll({ type: 'Text' })).map(t => t.text?.trimEnd() ?? '').filter(t => /^(Codex|Claude CLI) ·/.test(t))
    await pane.unmount()
    return all
  }
  const ticks = async (n: number) => {
    for (let i = 0; i < n; i++) await clock.advance(5_000)
  }
  const ended = (id: string) =>
    $.prompt.submit({ text: `<task-notification>\n<task-id>${id}</task-id>\n<status>completed</status>\n<summary>(exit code 0)</summary>\n</task-notification>`, wait: false, origin: { kind: 'task-notification' } })
  await $.session.start({ cwd: 'D:/repo', surface: 'terminal', isInteractive: true })

  // Neither branch shows until one writes its log; then only that one does, and the other goes with the call's end.
  await $.tool.call({ tool: 'Bash', command: 'if [ -n "$FAST" ]; then codex exec -m gpt-6-luna "a" > D:/repo/a.log 2>&1; else claude -p --model opus "b" > D:/repo/b.log; fi', description: 'Pick', run_in_background: true })
  await ticks(1)
  expect(await lines()).toEqual([])
  written['D:/repo/b.log'] = clock.now()
  await ticks(1)
  expect(await lines()).toEqual([expect.stringMatching(/^Claude CLI · opus · running · <1m · b$/)])
  await ended('t1')
  await ticks(2)
  expect(await lines()).toEqual([expect.stringMatching(/^Claude CLI · opus · done <1m ago .*· b · exit 0$/)])

  // A log last written before the call began is not its run's: the card never shows.
  await $.tool.call({ tool: 'Bash', command: 'if [ -f go ]; then codex exec "c" > D:/repo/old.log 2>&1; fi', description: 'Maybe', run_in_background: true })
  await ticks(2)
  await ended('t2')
  await ticks(2)
  expect(await lines()).toEqual([expect.stringMatching(/· b · exit 0$/)])

  // Branches of both families writing one log: its start says which ran. An empty log, truncated as a branch began,
  // says nothing yet; Codex then opens it with its header.
  const pick = (log: string) => `if [ "$R" = codex ]; then codex exec -m gpt-6-luna "x" > D:/repo/${log} 2>&1; else claude -p --model opus "y" > D:/repo/${log} 2>&1; fi`
  const mine = async (label: string) => (await lines()).filter(l => l.endsWith(` · ${label}`) || l.includes(` · ${label} · `))
  await $.tool.call({ tool: 'Bash', command: pick('one.log'), description: 'One', run_in_background: true })
  written['D:/repo/one.log'] = clock.now()
  logs['D:/repo/one.log'] = ''
  await ticks(1)
  expect(await mine('one')).toEqual([])
  logs['D:/repo/one.log'] = 'OpenAI Codex v0.174.0\n--------\nmodel: gpt-6-luna\nreasoning effort: low\nsession id: 01a24b4d-dd22-7000-8000-0000000000e1\n--------\nuser\nx\n'
  await ticks(1)
  expect(await mine('one')).toEqual([expect.stringMatching(/^Codex · gpt-6-luna · low · running/)])
  await ended('t3')
  await ticks(2)
  expect(await mine('one')).toEqual([expect.stringMatching(/^Codex · gpt-6-luna · low · done/)])
  // The Claude CLI writes only its answer, which could be a Codex warning: it decides once the call is over.
  await $.tool.call({ tool: 'Bash', command: pick('two.log'), description: 'Two', run_in_background: true })
  written['D:/repo/two.log'] = clock.now()
  logs['D:/repo/two.log'] = 'ok\n'
  await ticks(1)
  expect(await mine('two')).toEqual([])
  await ended('t4')
  await ticks(2)
  expect(await mine('two')).toEqual([expect.stringMatching(/^Claude CLI · opus · done/)])

  // A call's end decides its branches at once: a later call writing the same log does not start the one that never ran.
  await $.tool.call({ tool: 'Bash', command: 'if [ -f go ]; then codex exec -m gpt-6-luna "c" > D:/repo/late.log 2>&1; fi', description: 'Late', run_in_background: true })
  await ticks(1)
  await ended('t5')
  written['D:/repo/late.log'] = clock.now()
  logs['D:/repo/late.log'] = logs['D:/repo/one.log'] ?? ''
  await ticks(2)
  expect(await mine('Late')).toEqual([])

  // A run outside the branch writing the same log counts as the other family's: here only the Claude CLI ran.
  await $.tool.call({ tool: 'Bash', command: 'claude -p --model opus "d" > D:/repo/four.log; if [ "$CHECK" = 1 ]; then codex exec -m gpt-6-luna "e" > D:/repo/four.log 2>&1; fi', description: 'Four', run_in_background: true })
  written['D:/repo/four.log'] = clock.now()
  logs['D:/repo/four.log'] = 'ok\n'
  await ticks(1)
  expect(await mine('four')).toEqual([expect.stringMatching(/^Claude CLI · opus · running/)])
  await ended('t6')
  await ticks(2)
  expect(await mine('four')).toEqual([expect.stringMatching(/^Claude CLI · opus · done/)])

  // A fallback writing the same log as the run before it: that run's header says nothing of the fallback, which waits
  // for the call's end; then the log holds the fallback's answer, so both ran.
  await $.tool.call({ tool: 'Bash', command: 'codex exec -m gpt-6-luna "r" > D:/repo/six.log 2>&1; if [ "$?" -ne 0 ]; then claude -p --model opus "r" > D:/repo/six.log 2>&1; fi', description: 'Six', run_in_background: true })
  written['D:/repo/six.log'] = clock.now()
  logs['D:/repo/six.log'] = logs['D:/repo/one.log'] ?? ''
  await ticks(1)
  expect(await mine('six')).toEqual([expect.stringMatching(/^Codex · gpt-6-luna · low · running/)])
  logs['D:/repo/six.log'] = 'ok\n'
  await ended('t7')
  await ticks(2)
  expect(await mine('six')).toEqual([expect.stringMatching(/^Codex · gpt-6-luna · low · done/), expect.stringMatching(/^Claude CLI · opus · done/)])

  // A warning before Codex's banner waits for its header, or for the call's end.
  await $.tool.call({ tool: 'Bash', command: pick('five.log'), description: 'Five', run_in_background: true })
  written['D:/repo/five.log'] = clock.now()
  logs['D:/repo/five.log'] = 'WARNING: proxy\nOpenAI Codex v0.174.0\n'
  await ticks(1)
  expect(await mine('five')).toEqual([])
  await ended('t8')
  await ticks(2)
  expect(await mine('five')).toEqual([expect.stringMatching(/^Codex · gpt-6-luna · .*done/)])

  // An appended shared log describes this call's branch only after its previous contents.
  const appended = 'D:/repo/append.log'
  written[appended] = clock.now() - MIN
  logs[appended] = logs['D:/repo/one.log'] ?? ''
  await $.tool.call({ tool: 'Bash', command: pick('append.log').replaceAll(' > ', ' >> '), description: 'Append', run_in_background: true })
  written[appended] = clock.now()
  logs[appended] += 'review complete\n'
  await ticks(1)
  expect(await mine('append')).toEqual([])
  await ended('t9')
  await ticks(2)
  expect(await mine('append')).toEqual([expect.stringMatching(/^Claude CLI \u00b7 opus \u00b7 done/)])
})

for (const scenario of ['append', 'append without header', 'append missing file', 'append settle', 'append recheck', 'late append', 'shared file', 'shared append', 'shared call output', 'single call output', 'tee call output', 'tee test output', 'tee previous header', 'tee append offset', 'failed mark', 'shared tee', 'shared alias', 'substitution foreground', 'shared substitution foreground', 'cat call output', 'truncated append', 'chain truncate', 'if chain truncate', 'if chain settle', 'retry identical tail', 'retry identical settle', 'retry true append', 'shrunken append', 'shrunken settle', 'overlap empty', 'overlap retained', 'discarded background', 'discarded foreground', 'unknown foreground'] as const) {
  test(`header belongs to its run: ${scenario}`, async ($, on) => {
    const clock = mock.clock(on, { now: NOW })
    on('command.register', () => ({ value: { command: 'cockpit' } }))
    on('session.model', () => ({ value: 'claude-opus-5-5' }))
    on('session.usage', () => ({ value: { startedAt: NOW, context: { window: 1_000_000, tokens: 1000, percent: 0 }, rateLimits: [] } }))
    on('agent.list', () => ({ value: [] }))
    on('session.start', (_, e) => ({ cwd: e.cwd }))
    on('session.cwd', () => ({ value: 'D:/repo' }))
    on('env.get', () => ({ value: undefined }))
    on('prompt.submit', (_, e) => ({ text: e.text }))
    const old = '01a24b4d-dd22-7000-8000-000000000001'
    const current = '01a24b4d-dd22-7000-8000-000000000002'
    const header = (id: string) => `model: ${id === old ? 'gpt-6-luna' : 'gpt-6-astra'}\nreasoning effort: high\nsession id: ${id}\n--------\n`
    // Same prompt and model, so only the UUID changes before the identical prompt tail.
    const retryLog = (id: string) => header(id).replace('gpt-6-luna', 'gpt-6-astra') + 'user\n' + 'Review the supplied work thoroughly. '.repeat(20) + '\n'
    const path = scenario === 'chain truncate' ? 'D:/repo/logs/run.log' : 'D:/repo/run.log'
    const background = 'D:/repo/task.output'
    const launcher = 'D:/repo/launch.sh'
    const logs: Record<string, string> = {}
    const foreground = scenario.endsWith('foreground')
    if ((scenario.startsWith('append') && scenario !== 'append missing file') || scenario === 'late append' || scenario === 'shared append') logs[path] = header(old) + 'exec\nprevious step\n'
    if (['shrunken append', 'shrunken settle'].includes(scenario)) logs[path] = header(old) + 'old output'.repeat(1000)
    if (['truncated append', 'chain truncate', 'if chain truncate', 'if chain settle'].includes(scenario)) logs[path] = 'x'.repeat(100)
    if (scenario === 'tee append offset') logs[path] = header(old)
    if (scenario.startsWith('retry')) logs[path] = retryLog(old)
    const priorSize = logs[path]?.length ?? 0
    const headerOffsets: number[] = []
    if (scenario === 'tee call output') logs['D:/repo/stale.log'] = header(old) + 'exec\nprevious step\n'
    if (scenario === 'append recheck') logs[launcher] = 'codex exec go 2>> run.log'
    on('fs.stat', (_, e) => {
      const text = logs[e.path.replace(/\\/g, '/')]
      if (text === undefined) throw new Error('not found')
      return { value: { kind: 'file', size: text.length, mtimeMs: clock.now(), isLink: false, version: 1 } }
    })
    on('fs.read', (_, e) => {
      const text = logs[e.path.replace(/\\/g, '/')] ?? ''
      const offset = e.offset ?? 0
      if (e.path.replace(/\\/g, '/') === path && e.length === 4096) headerOffsets.push(offset)
      return fileRead(e, text.slice(offset, offset + (e.length ?? text.length)))
    })
    let calls = 0
    on('tool.run', () => ({ result: foreground
      ? { stdout: scenario === 'substitution foreground' ? header(current) : header(old), stderr: '', interrupted: false }
      : { stdout: '', stderr: '', interrupted: false, backgroundTaskId: ++calls === 1 ? 'task' : 'task2', backgroundOutputPath: background } }))
    const commands = {
      append: 'codex exec go 2>> run.log',
      'append without header': 'codex exec go 2>> run.log',
      'append missing file': 'codex exec go 2>> run.log',
      'append settle': 'codex exec go 2>> run.log',
      'append recheck': 'bash launch.sh',
      'late append': 'bash launch.sh',
      'shared file': 'codex exec a 2> run.log; codex exec b 2> run.log',
      'shared append': 'codex exec a 2>> run.log; codex exec b 2>> run.log',
      'shared call output': 'codex exec a; codex exec b',
      'single call output': 'codex exec go',
      'tee call output': 'codex exec go 2>> stale.log |& tee current.log',
      'tee test output': 'npm test && codex exec "fix failures" 2>&1 | tee run.log',
      'tee previous header': 'cat prev-review.log; codex exec "review" 2>&1 | tee run.log',
      'tee append offset': 'codex exec review 2>&1 | tee -a run.log',
      'failed mark': 'codex exec go 2>/dev/null',
      'shared tee': 'codex exec first 2>&1 | tee -a run.log; codex exec second 2>> run.log',
      'shared alias': 'codex exec first 2> run.log; cd sub; codex exec second 2>> ../run.log',
      'substitution foreground': 'answer=$(codex exec first)',
      'shared substitution foreground': 'answer=$(codex exec first); codex exec second',
      'cat call output': 'codex exec first 2>&1 | cat',
      'truncated append': ': > run.log; codex exec review 2>> run.log',
      'chain truncate': 'mkdir -p logs && : >logs/run.log && codex exec review 2>>logs/run.log',
      'if chain truncate': 'if test -f READY; then : >run.log && codex exec review 2>>run.log; fi',
      'if chain settle': 'if test -f READY; then : >run.log && codex exec review 2>>run.log; fi',
      'retry identical tail': ': >run.log; codex exec - <brief.txt 2>>run.log',
      'retry identical settle': ': >run.log; codex exec - <brief.txt 2>>run.log',
      'retry true append': 'codex exec - <brief.txt 2>>run.log',
      'shrunken append': 'codex exec review 2>> run.log',
      'shrunken settle': 'codex exec review 2>> run.log',
      'overlap empty': 'codex exec first 2>> run.log',
      'overlap retained': 'codex exec first 2>> run.log',
      'discarded background': 'codex exec go 2>/dev/null; cat earlier.log',
      'discarded foreground': 'codex exec go 2>/dev/null; cat earlier.log',
      'unknown foreground': 'codex exec go 2> "$UNKNOWN/run.log"; cat earlier.log',
    }
    await $.session.start({ cwd: 'D:/repo', surface: 'terminal', isInteractive: true })
    await $.tool.call({ tool: 'Bash', command: commands[scenario], description: 'Run', run_in_background: !foreground })
    if (scenario.startsWith('overlap')) {
      const retained = scenario === 'overlap retained'
      if (retained) {
        logs[path] = header(old)
        await clock.advance(5_000)
      }
      await $.tool.call({ tool: 'Bash', command: 'cd sub; codex exec second 2>> ../run.log', description: 'Second', run_in_background: true })
      logs[path] = (logs[path] ?? '') + header(current) + 'exec\nsecond step\n'
      // Also expose the lexical alias to the mock filesystem, as a real filesystem would.
      logs['D:/repo/sub/../run.log'] = logs[path]
      await clock.advance(5_000)
      const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
      const lines = (await pane.findAll({ type: 'Text' })).map(t => t.text ?? '').filter(t => t.startsWith('Codex \u00b7 '))
      expect(lines.length).toBe(2)
      expect(lines.filter(t => t.includes('model unknown')).length).toBe(retained ? 1 : 2)
      expect(lines.some(t => t.includes('second step'))).toBe(false)
      if (retained) expect(lines.some(t => t.includes('gpt-6-luna'))).toBe(true)
      await pane.unmount()
      for (const id of ['task', 'task2'])
        await $.prompt.submit({ text: `<task-notification>\n<task-id>${id}</task-id>\n<status>completed</status>\n<summary>(exit code 0)</summary>\n</task-notification>`, wait: false, origin: { kind: 'task-notification' } })
      for (let i = 0; i < 3; i++) await clock.advance(5_000)
      const done = await $.ui.mount({ ...PANE, surface: 'terminal' })
      for (const b of (await done.findAll({ type: 'Button' })).filter(b => String(b.props.label).startsWith('Open Codex '))) await done.press({ key: String(b.key) })
      const resumes = (await done.findAll({ type: 'Text' })).map(t => t.text ?? '').filter(t => t.includes('codex exec resume'))
      expect(resumes.length).toBe(retained ? 1 : 0)
      if (retained) expect(resumes[0]).toContain(old)
      await done.unmount()
      return
    }
    if (scenario === 'append' || scenario === 'append settle' || scenario === 'append recheck' || scenario === 'late append' || scenario === 'shared append')
      logs[path] += header(current)
    if (scenario === 'append missing file') logs[path] = header(current)
    if (scenario === 'append without header') logs[path] += 'starting up\n'
    if (scenario === 'append recheck') logs[launcher] = 'codex exec -m gpt-6-luna go 2>> run.log'
    if (scenario === 'late append') logs[launcher] = 'codex exec go 2>> run.log'
    if (['shrunken append', 'shrunken settle'].includes(scenario)) logs[path] = header(current)
    if (['truncated append', 'chain truncate', 'if chain truncate', 'if chain settle'].includes(scenario)) logs[path] = header(current) + 'working '.repeat(30)
    if (scenario === 'retry identical tail' || scenario === 'retry identical settle' || scenario === 'retry true append') {
      const oldLog = logs[path] ?? ''
      const newLog = retryLog(current) + 'working '.repeat(30)
      expect(newLog.slice(priorSize - 64, priorSize)).toBe(oldLog.slice(-64))
      expect(newLog.slice(0, 512)).not.toBe(oldLog.slice(0, 512))
      logs[path] = scenario === 'retry true append' ? oldLog + newLog : newLog
    }
    if (['shared file', 'shared tee', 'shared alias'].includes(scenario)) logs[path] = header(current) + 'exec\nprevious step\n'
    logs[background] = header(current) + (['single call output', 'tee call output', 'cat call output'].includes(scenario) ? '' : 'exec\nprevious step\n')
    if (scenario === 'tee test output' || scenario === 'tee previous header' || scenario === 'tee append offset') {
      logs[path] = (logs[path] ?? '') + header(current)
      logs[background] = (scenario === 'tee test output' ? 'test output'.repeat(500) : header(old)) + header(current)
    }
    const expected = ['tee test output', 'tee previous header', 'tee append offset', 'append', 'append missing file', 'append settle', 'append recheck', 'single call output', 'tee call output', 'cat call output', 'substitution foreground', 'truncated append', 'chain truncate', 'if chain truncate', 'if chain settle', 'retry identical tail', 'retry identical settle', 'retry true append', 'shrunken append', 'shrunken settle'].includes(scenario) ? current : undefined
    const check = async (finished: boolean) => {
      const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
      const buttons = (await pane.findAll({ type: 'Button' })).filter(b => /^(Open|Close) Codex /.test(String(b.props.label)))
      expect(buttons.length).toBe(scenario.startsWith('shared') ? 2 : 1)
      for (const b of buttons) if (String(b.props.label).startsWith('Open')) await pane.press({ key: String(b.key) })
      const lines = (await pane.findAll({ type: 'Text' })).map(t => t.text ?? '')
      const cards = lines.filter(t => t.startsWith('Codex \u00b7 '))
      expect(cards.length).toBe(buttons.length)
      expect(cards.every(t => t.includes(expected ? 'gpt-6-astra' : 'model unknown'))).toBe(true)
      expect(lines.some(t => t.includes('previous step'))).toBe(false)
      if (finished) {
        if (scenario === 'failed mark') expect((await pane.find({ type: 'Text', text: /✕/ }))?.props.color).toBe('error')
        const resumes = lines.filter(t => t.includes('codex exec resume'))
        expect(resumes.length).toBe(expected ? 1 : 0)
        if (expected) expect(resumes[0]).toContain(expected)
      }
      await pane.unmount()
    }
    if (!scenario.endsWith('settle')) {
      await clock.advance(5_000)
      await check(foreground)
    }
    if (!foreground) {
      await $.prompt.submit({ text: `<task-notification>\n<task-id>task</task-id>\n<status>${scenario === 'failed mark' ? 'failed' : 'completed'}</status>\n<summary>(exit code ${scenario === 'failed mark' ? 1 : 0})</summary>\n</task-notification>`, wait: false, origin: { kind: 'task-notification' } })
      for (let i = 0; i < 3; i++) await clock.advance(5_000)
      await check(true)
    }
    // A real append must keep the pre-call offset; all the clear-then-append forms read from zero.
    if (scenario === 'append' || scenario === 'retry true append') expect(headerOffsets).toEqual([priorSize])
    if (['truncated append', 'chain truncate', 'if chain truncate', 'if chain settle', 'retry identical tail', 'retry identical settle'].includes(scenario)) {
      expect(headerOffsets.length).toBeGreaterThan(0)
      expect(headerOffsets.every(offset => offset === 0)).toBe(true)
    }
  })
}

for (const scenario of ['ambiguous foreground', 'ambiguous background', 'named background pair', 'authoritative foreground', 'previous header foreground', 'previous header quick foreground', 'trimmed foreground', 'overlapping truncate background', 'distinct task outputs', 'mixed append branch', 'mixed rewrite branch', 'mixed identical tail', 'fallback claude background', 'fallback codex background', 'stale live file', 'stale settled file'] as const) {
  test(`output attribution: ${scenario}`, async ($, on) => {
    const clock = mock.clock(on, { now: NOW })
    on('command.register', () => ({ value: { command: 'cockpit' } }))
    on('session.model', () => ({ value: 'claude-opus-5-5' }))
    on('session.usage', () => ({ value: { startedAt: NOW, context: { window: 1_000_000, tokens: 1000, percent: 0 }, rateLimits: [] } }))
    on('agent.list', () => ({ value: [] }))
    on('session.start', (_, e) => ({ cwd: e.cwd }))
    on('session.cwd', () => ({ value: 'D:/repo' }))
    on('env.get', () => ({ value: undefined }))
    on('prompt.submit', (_, e) => ({ text: e.text }))
    const old = '01a24b4d-dd22-7000-8000-000000000001'
    const current = '01a24b4d-dd22-7000-8000-000000000002'
    const header = (id: string) => `model: ${id === old ? 'gpt-6-luna' : 'gpt-6-astra'}
reasoning effort: high
session id: ${id}
--------
`
    const retryLog = (id: string) => header(id).replace('gpt-6-luna', 'gpt-6-astra') + 'user\n' + 'Review the supplied work thoroughly. '.repeat(20) + '\n'
    const path = 'D:/repo/run.log'
    const logs: Record<string, string> = {}
    let written = NOW
    if (scenario === 'authoritative foreground') {
      logs[path] = header(old)
      // Within clock skew for the live read, but the file predates the call.
      written = NOW - 500
    }
    if (scenario.startsWith('mixed')) {
      logs[path] = scenario === 'mixed identical tail' ? retryLog(old) : header(old) + 'old contents'.repeat(10)
      written = NOW - MIN
    }
    if (scenario.startsWith('stale')) {
      logs[path] = header(old)
      written = NOW - MIN
    }
    on('fs.stat', (_, e) => {
      const file = e.path.replace(/\\/g, '/')
      const text = logs[file]
      if (text === undefined) throw new Error('not found')
      return { value: { kind: 'file', size: text.length, mtimeMs: file === path ? written : clock.now(), isLink: false, version: 1 } }
    })
    on('fs.read', (_, e) => {
      const text = logs[e.path.replace(/\\/g, '/')] ?? ''
      return fileRead(e, text.slice(e.offset ?? 0, (e.offset ?? 0) + (e.length ?? text.length)))
    })
    let calls = 0
    let release = () => {}
    const gate = new Promise<void>(r => { release = r })
    let entered = () => {}
    const started = new Promise<void>(r => { entered = r })
    on('tool.run', async () => {
      if (scenario === 'trimmed foreground') {
        // The last command rewrites the log without its header, before a live tick can read it.
        logs[path] = 'review complete\n'
        written = clock.now()
        return { result: { stdout: header(current) + logs[path], stderr: '', interrupted: false } }
      }
      if (scenario === 'distinct task outputs' || scenario.endsWith('background') || scenario === 'named background pair' || scenario.startsWith('mixed')) {
        const id = `task${++calls}`
        return { result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: id, backgroundOutputPath: `D:/repo/${id}.output` } }
      }
      if (scenario === 'authoritative foreground' || scenario === 'stale live file' || scenario.startsWith('previous header')) {
        entered()
        await gate
      }
      return { result: { stdout: scenario.startsWith('previous header') ? header(old) + header(current) : scenario === 'ambiguous foreground' ? header(old) : scenario === 'authoritative foreground' ? header(current) : '', stderr: '', interrupted: false } }
    })
    const tick = async (n = 1) => { for (let i = 0; i < n; i++) await clock.advance(5_000) }
    const cards = async (finished = false) => {
      const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
      if (finished) for (const b of (await pane.findAll({ type: 'Button' })).filter(b => String(b.props.label).startsWith('Open Codex '))) await pane.press({ key: String(b.key) })
      const text = (await pane.findAll({ type: 'Text' })).map(t => t.text ?? '')
      await pane.unmount()
      return { lines: text.filter(t => /^(Codex|Claude CLI) \u00b7 /.test(t)), resumes: text.filter(t => t.includes('codex exec resume')) }
    }
    await $.session.start({ cwd: 'D:/repo', surface: 'terminal', isInteractive: true })
    if (scenario === 'ambiguous foreground') {
      logs['D:/repo/a.log'] = header(current)
      await $.tool.call({ tool: 'Bash', command: 'codex exec A |& tee a.log | cat; codex exec B 2>&1', description: 'Pair' })
      await tick(3)
      const done = await cards(true)
      expect(done.lines.length).toBe(2)
      expect(done.resumes.length).toBe(1)
      expect(done.resumes[0]).toContain(current)
    } else if (scenario === 'ambiguous background' || scenario === 'named background pair') {
      const bothNamed = scenario === 'named background pair'
      const command = bothNamed ? 'codex exec A |& tee a.log; codex exec B |& tee b.log' : 'codex exec A |& tee a.log | cat; codex exec B 2>&1'
      await $.tool.call({ tool: 'Bash', command, description: 'Pair', run_in_background: true })
      logs['D:/repo/a.log'] = header(old)
      if (bothNamed) logs['D:/repo/b.log'] = header(current)
      logs['D:/repo/task1.output'] = header(old) + header(current)
      await tick()
      const live = await cards()
      expect(live.lines.length).toBe(2)
      expect(live.lines.filter(t => t.includes('gpt-6-luna')).length).toBe(1)
      expect(live.lines.filter(t => t.includes(bothNamed ? 'gpt-6-astra' : 'model unknown')).length).toBe(1)
      await $.prompt.submit({ text: '<task-notification>\n<task-id>task1</task-id>\n<status>completed</status>\n<summary>(exit code 0)</summary>\n</task-notification>', wait: false, origin: { kind: 'task-notification' } })
      await tick(3)
      const done = await cards(true)
      expect(done.resumes.length).toBe(bothNamed ? 2 : 1)
      expect(done.resumes.some(t => t.includes(old))).toBe(true)
      expect(done.resumes.some(t => t.includes(current))).toBe(bothNamed)
    } else if (scenario.startsWith('previous header')) {
      const call = $.tool.call({ tool: 'Bash', command: 'cat prev-review.log; codex exec review 2>&1 | tee run.log', description: 'Review' })
      await started
      try {
        logs[path] = header(current)
        written = clock.now()
        if (scenario === 'previous header foreground') {
          await tick()
          expect((await cards()).lines[0]).toContain('gpt-6-astra')
        }
      } finally {
        release()
        await call
      }
      await tick(3)
      const done = await cards(true)
      expect(done.lines[0]).toContain('gpt-6-astra')
      expect(done.resumes.length).toBe(1)
      expect(done.resumes[0]).toContain(current)
    } else if (scenario === 'trimmed foreground') {
      await $.tool.call({ tool: 'Bash', command: 'codex exec review |& tee run.log; tail -n 50 run.log > run.tmp && mv run.tmp run.log', description: 'Review' })
      await tick(3)
      const done = await cards(true)
      expect(done.lines.length).toBe(1)
      expect(done.lines[0]).toContain('gpt-6-astra \u00b7 high')
      expect(done.resumes.length).toBe(1)
      expect(done.resumes[0]).toContain(current)
    } else if (scenario === 'overlapping truncate background') {
      await $.tool.call({ tool: 'Bash', command: 'codex exec A |& tee run.log', description: 'First', run_in_background: true })
      logs['D:/repo/task1.output'] = logs[path] = header(old)
      await $.tool.call({ tool: 'Bash', command: 'codex exec B |& tee run.log', description: 'Second', run_in_background: true })
      logs['D:/repo/task2.output'] = logs[path] = header(current)
      await tick()
      const live = await cards()
      expect(live.lines.length).toBe(2)
      expect(live.lines.some(t => t.includes('gpt-6-luna') && t.includes('First'))).toBe(true)
      expect(live.lines.some(t => t.includes('gpt-6-astra') && t.includes('Second'))).toBe(true)
      for (const id of ['task1', 'task2']) await $.prompt.submit({ text: `<task-notification>\n<task-id>${id}</task-id>\n<status>completed</status>\n<summary>(exit code 0)</summary>\n</task-notification>`, wait: false, origin: { kind: 'task-notification' } })
      await tick(3)
      const done = await cards(true)
      expect(done.resumes.length).toBe(2)
      expect(done.resumes.some(t => t.includes(old))).toBe(true)
      expect(done.resumes.some(t => t.includes(current))).toBe(true)
    } else if (scenario === 'distinct task outputs') {
      await $.tool.call({ tool: 'Bash', command: 'codex exec A |& tee -a run.log', description: 'First', run_in_background: true })
      await $.tool.call({ tool: 'Bash', command: 'codex exec B |& tee -a run.log', description: 'Second', run_in_background: true })
      await $.tool.call({ tool: 'Bash', command: 'codex exec C 2>>run.log', description: 'Third', run_in_background: true })
      logs['D:/repo/task1.output'] = header(old)
      logs['D:/repo/task2.output'] = header(current)
      logs[path] = header(old) + header(current)
      await tick()
      const live = await cards()
      expect(live.lines.length).toBe(3)
      expect(live.lines.some(t => t.includes('gpt-6-luna') && t.includes('First'))).toBe(true)
      expect(live.lines.some(t => t.includes('gpt-6-astra') && t.includes('Second'))).toBe(true)
      expect(live.lines.some(t => t.includes('model unknown') && t.includes('Third'))).toBe(true)
      for (const id of ['task1', 'task2', 'task3']) await $.prompt.submit({ text: `<task-notification>
<task-id>${id}</task-id>
<status>completed</status>
<summary>(exit code 0)</summary>
</task-notification>`, wait: false, origin: { kind: 'task-notification' } })
      await tick(3)
      const done = await cards(true)
      expect(done.resumes.length).toBe(2)
      expect(done.resumes.some(t => t.includes(old))).toBe(true)
      expect(done.resumes.some(t => t.includes(current))).toBe(true)
    } else if (scenario.startsWith('fallback')) {
      const codex = 'codex exec -m gpt-6-luna "review" >>run.log 2>&1'
      const claude = 'claude -p --model opus "review" >>run.log 2>&1'
      const claudeFallback = scenario === 'fallback claude background'
      const command = claudeFallback ? `${codex}; if [ $? -ne 0 ]; then ${claude}; fi` : `${claude}; if [ $? -ne 0 ]; then ${codex}; fi`
      logs[path] = 'previous output\n'
      await $.tool.call({ tool: 'Bash', command, description: 'Fallback', run_in_background: true })
      logs[path] += claudeFallback ? 'OpenAI Codex v0.174.0\n' + header(old) + 'failed\nreview complete\n' : 'Claude failed\n'.repeat(400) + 'OpenAI Codex v0.174.0\n' + header(old)
      written = clock.now()
      await $.prompt.submit({ text: '<task-notification>\n<task-id>task1</task-id>\n<status>completed</status>\n<summary>(exit code 0)</summary>\n</task-notification>', wait: false, origin: { kind: 'task-notification' } })
      await tick(3)
      const done = await cards()
      expect(done.lines.length).toBe(2)
      expect(done.lines.some(t => t.startsWith('Codex'))).toBe(true)
      expect(done.lines.some(t => t.startsWith('Claude CLI'))).toBe(true)
    } else if (scenario.startsWith('mixed')) {
      const samePrompt = scenario === 'mixed identical tail'
      const command = samePrompt ? 'if test -f READY; then codex exec - <brief.txt &>run.log; else claude -p review >>run.log; fi' : 'if test -f READY; then codex exec a &>run.log; else claude -p b >>run.log; fi'
      await $.tool.call({ tool: 'Bash', command, description: 'Pick', run_in_background: true })
      const rewritten = scenario !== 'mixed append branch'
      const oldLog = logs[path] ?? ''
      logs[path] = rewritten ? (samePrompt ? retryLog(current) : header(current)) + 'working '.repeat(100) : logs[path] + 'review complete\n'
      if (samePrompt) {
        expect(logs[path].slice(oldLog.length - 64, oldLog.length)).toBe(oldLog.slice(-64))
        expect(logs[path].slice(0, 512)).not.toBe(oldLog.slice(0, 512))
      }
      written = clock.now()
      await tick()
      const live = await cards()
      expect(live.lines.length).toBe(rewritten ? 1 : 0)
      if (rewritten) expect(live.lines[0]).toContain('gpt-6-astra')
      await $.prompt.submit({ text: '<task-notification>\n<task-id>task1</task-id>\n<status>completed</status>\n<summary>(exit code 0)</summary>\n</task-notification>', wait: false, origin: { kind: 'task-notification' } })
      await tick(3)
      const done = await cards(true)
      expect(done.lines.length).toBe(1)
      expect(done.lines[0]).toContain(rewritten ? 'gpt-6-astra' : 'Claude CLI')
      expect(done.resumes.length).toBe(rewritten ? 1 : 0)
      if (rewritten) expect(done.resumes[0]).toContain(current)
    } else if (scenario === 'stale settled file') {
      await $.tool.call({ tool: 'Bash', command: 'codex exec review 2>run.log', description: 'Run' })
      await tick(3)
      const done = await cards(true)
      expect(done.lines.length).toBe(1)
      expect(done.lines[0]).toContain('model unknown')
      expect(done.resumes.length).toBe(0)
    } else {
      const call = $.tool.call({ tool: 'Bash', command: 'sleep 10; codex exec review |& tee run.log', description: 'Run' })
      await started
      try {
        await tick()
        const live = await cards()
        expect(live.lines.length).toBe(1)
        expect(live.lines[0]).toContain(scenario === 'stale live file' ? 'model unknown' : 'gpt-6-luna')
        if (scenario === 'stale live file') {
          logs[path] = header(current)
          written = clock.now()
          await tick()
          expect((await cards()).lines[0]).toContain('gpt-6-astra')
        }
      } finally {
        release()
        await call
      }
      await tick(3)
      const done = await cards(true)
      expect(done.resumes.length).toBe(1)
      expect(done.resumes[0]).toContain(current)
      expect(done.lines[0]).toContain('gpt-6-astra')
    }
  })
}

test('a desktop gauge without Client uses strong red while the terminal uses its error tone', async ($, on) => {
  mock.clock(on, { now: NOW })
  on('command.register', () => ({ value: { command: 'cockpit' } }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.usage', () => ({ value: { startedAt: NOW, context: { window: 100_000, tokens: 92_000, percent: 92 }, rateLimits: [] } }))
  on('agent.list', () => ({ value: [] }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  // The kit cannot raise ui.fault directly. Exercise the actual pane renderer with a surface that lacks Client.
  const capture = (event: string, matcher: { component?: string }, hook: ($: EngineInterface, e: RenderInput<'Pane'>) => Promise<RenderElement>) => {
    if (event === 'ui.render' && matcher.component === 'Pane') {
      on('ui.render', { component: 'Pane', requestId: 'cockpit-text' }, ($, e) => {
        const { Box, Button, Text } = $.ui.resolve(e)
        const engine = {
          ui: { resolve: () => ({ Box, Button, Text }) },
          clock: { now: async () => NOW },
          store: { get: async () => undefined },
          session: { id: async () => 'one' },
          state: { get: async ({ key }: { key: string }) => ({ value: key === 'gauges' ? { model: 'claude-opus-5-5', cache: null, contextTokens: 92_000, contextWindow: 100_000, limits: [] } : undefined }) },
        } as unknown as EngineInterface
        return hook(engine, e)
      })
    }
    return { catch: () => undefined }
  }
  register(capture as unknown as Parameters<typeof register>[0], {})
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  for (const surface of ['desktop', 'terminal'] as const) {
    const pane = await $.ui.mount({ ...PANE, requestId: 'cockpit-text', surface })
    expect((await pane.find({ type: 'Text', text: '92%' }))?.text).toBe('92%')
    // The filled part in the strong red, the rest of the bar the same glyph dim, so the bar shows how far it is.
    const parts = (await pane.findAll({ type: 'Text', text: /^\u25b0+$/ })).filter(p => p.props.color !== undefined || p.props.dimColor)
    expect(parts.map(p => p.props.color ?? 'dim')).toEqual([surface === 'desktop' ? '#DC3C3D' : 'error', 'dim'])
    const [full = 0, rest = 0] = parts.map(p => p.text?.length ?? 0)
    expect(full).toBe(Math.round(0.92 * (full + rest)))
    await pane.unmount()
  }
})


test('Antigravity uses its own log for model, conversation and progress without displaying private lines', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  const session = '5b0c3f2e-1d2a-4c5b-9e8f-0a1b2c3d4e5f'
  const prefix = 'I1208 19:11:43.686350       1 '
  let log = prefix + 'printmode.go:209] Print mode: starting (promptLength=1, model="gemini-4-neon-xhigh", conversationID="")\n' + prefix + 'server_oauth.go:221] applyAuthResult: email=person@example.com\n' + prefix + 'model_config_manager.go:379] Propagating selected model override to backend: label="Gemini 4 Neon (XHigh)"\n'
  let mtime = NOW
  const reads: { path: string; offset: number; length: number }[] = []
  on('command.register', () => ({ value: { command: 'cockpit' } }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.usage', () => ({ value: { startedAt: NOW, context: { window: 1_000_000, tokens: 1000, percent: 0 }, rateLimits: [] } }))
  on('agent.list', () => ({ value: [] }))
  on('session.cwd', () => ({ value: 'D:/repo' }))
  on('state.set', (_, e, next) => {
    if (e.plugin === 'cockpit' && e.key === 'runs') {
      expect(JSON.stringify(e.value)).not.toContain('person@example.com')
      expect(JSON.stringify(e.value)).not.toContain('https://example.com')
    }
    return next(e)
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('tool.run', () => ({ result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'agy1', backgroundOutputPath: 'C:/t/agy.output' } }))
  on('fs.stat', (_, e) => installationProbe(e.path) ? { deny: 'No checkout in this fixture' }
    : { value: { kind: 'file', size: log.length, mtimeMs: mtime, isLink: false, version: 1 } })
  on('fs.read', (_, e) => {
    if (installationProbe(e.path)) return { deny: 'No manifest in this fixture' }
    const path = e.path.replace(/\\/g, '/')
    const offset = e.offset ?? 0, length = e.length ?? log.length
    reads.push({ path, offset, length })
    const text = path === 'D:/repo/agy.log' ? log : prefix + 'printmode.go:20] Print mode: conversation=00000000-0000-0000-0000-000000000000, sending message'
    return fileRead(e, text.slice(offset, offset + length))
  })
  await $.session.start({ cwd: 'D:/repo', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'agy -p "Review" --log-file agy.log > answer.json', description: 'Review', run_in_background: true })
  await clock.advance(5_000)
  expect(reads.map(r => r.path)).toEqual(['D:/repo/agy.log', 'D:/repo/agy.log'])
  const initialSize = log.length
  const first = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await first.find({ type: 'Text', text: /^Antigravity/ }))?.text).toMatch(/gemini-4-neon.*xhigh.*starting/)
  await first.unmount()
  mtime = clock.now()
  log += prefix + 'printmode.go:20] Print mode: conversation=' + session + ', sending message\n' + (prefix + 'http_helpers.go:817] POST https://example.com/streamGenerateContent ResponseID: 123\n').repeat(2)
  await clock.advance(5_000)
  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  // The row names an Antigravity group by its short model name, as it does Sol and Astra.
  expect((await band.find({ type: 'Text', text: /\u25c6 Neon$/ }))?.props.color).toBe('merged')
  await band.unmount()
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await pane.find({ type: 'Text', text: /^Antigravity$/ }))?.props.color).toBe('merged')
  expect((await pane.find({ type: 'Text', text: /^Antigravity.*running/ }))?.text).toMatch(/Review.*2 model requests/)
  expect(await pane.find({ type: 'Text', text: /person@example.com|https:\/\/example.com/ })).toBe(undefined)
  await pane.unmount()
  const desktop = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const svg = String((await desktop.findAll({ type: 'Svg' })).find(s => String(s.props.alt).startsWith('Antigravity'))?.props.source)
  expect(svg).toContain('2 model requests')
  expect(svg).not.toContain('person@example.com')
  expect(svg).not.toContain('https://example.com')
  await desktop.unmount()
  await $.prompt.submit({ text: '<task-notification>\n<task-id>agy1</task-id>\n<status>completed</status>\n<summary>(exit code 0)</summary>\n</task-notification>', wait: false, origin: { kind: 'task-notification' } })
  await clock.advance(5_000)
  const done = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await done.find({ type: 'Text', text: /^Antigravity.*done/ }))?.text).toMatch(/Review.*exit 0/)
  expect(await done.find({ type: 'Text', text: /warm until/ })).toBe(undefined)
  await done.press({ key: String((await done.findAll({ type: 'Button' })).find(b => b.props.label === 'Open Antigravity Review')?.key) })
  expect((await done.find({ type: 'Text', text: /agy --conversation/ }))?.text.trim()).toBe('agy --conversation ' + session + ' --model gemini-4-neon-xhigh')
  await done.unmount()
  expect(reads.map(r => r.path)).toEqual(['D:/repo/agy.log', 'D:/repo/agy.log', 'D:/repo/agy.log', 'D:/repo/agy.log'])
  expect(reads.at(-1)?.offset).toBe(initialSize)
})


test('Antigravity branch evidence comes from its own log even when another CLI writes the same file', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  const session = '5b0c3f2e-1d2a-4c5b-9e8f-0a1b2c3d4e5f'
  const prefix = 'I1208 19:11:43.686350       1 '
  const log = prefix + 'printmode.go:209] Print mode: starting (promptLength=1, model="different-low", conversationID="")\n' + prefix + 'resolver.go:85] email=person@example.com\n' + prefix + 'printmode.go:20] Print mode: conversation=' + session + ', sending message\n'
  let written = false
  on('command.register', () => ({ value: { command: 'cockpit' } }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.usage', () => ({ value: { startedAt: NOW, context: { window: 1_000_000, tokens: 1000, percent: 0 }, rateLimits: [] } }))
  on('agent.list', () => ({ value: [] }))
  on('session.cwd', () => ({ value: 'D:/repo' }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('tool.run', () => ({ result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'agy2', backgroundOutputPath: 'C:/t/agy.output' } }))
  on('fs.stat', (_, e) => {
    if (!written || !e.path.endsWith('shared.log')) throw new Error('not found')
    return { value: { kind: 'file', size: log.length, mtimeMs: NOW + 5_000, isLink: false, version: 1 } }
  })
  on('fs.read', (_, e) => fileRead(e, e.path.endsWith('shared.log') ? log.slice(e.offset ?? 0, (e.offset ?? 0) + (e.length ?? log.length)) : ''))
  await $.session.start({ cwd: 'D:/repo', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'if true; then agy -p Review --model gemini-4-neon-low --effort high --log-file shared.log > answer.md; else codex exec Review 2> shared.log; fi', description: 'Review', run_in_background: true })
  await clock.advance(5_000)
  const before = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await before.find({ type: 'Text', text: /^Antigravity/ })).toBe(undefined)
  await before.unmount()
  written = true
  await clock.advance(5_000)
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await pane.find({ type: 'Text', text: /^Antigravity.*running/ }))?.text).toMatch(/gemini-4-neon.*high.*0 model requests/)
  expect(await pane.find({ type: 'Text', text: /^Codex/ })).toBe(undefined)
  await pane.unmount()
  await $.prompt.submit({ text: '<task-notification>\n<task-id>agy2</task-id>\n<status>failed</status>\n<summary>(exit code 1)</summary>\n</task-notification>', wait: false, origin: { kind: 'task-notification' } })
  await clock.advance(5_000)
  const done = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await done.find({ type: 'Text', text: /\u2715/ }))?.props.color).toBe('error')
  expect((await done.find({ type: 'Text', text: /^Antigravity.*failed/ }))?.text).toMatch(/exit 1/)
  await done.unmount()
})


for (const order of ['same call', 'Antigravity first', 'Codex first'] as const) {
  test(`Antigravity log collisions suppress other output reads and persist only fingerprints: ${order}`, async ($, on) => {
    const clock = mock.clock(on, { now: NOW })
    const path = 'D:/repo/private.log'
    const log = 'I1208 19:11:43.686350       1 server_oauth.go:221] email=person@example.com\nexec\nperson@example.com\n'
    let held: Agent[] = []
    const textReads: string[] = []
    let calls = 0
    on('command.register', () => ({ value: { command: 'cockpit' } }))
    on('session.model', () => ({ value: 'claude-opus-5-5' }))
    on('session.usage', () => ({ value: { startedAt: NOW, context: { window: 1_000_000, tokens: 1000, percent: 0 }, rateLimits: [] } }))
    on('agent.list', () => ({ value: [] }))
    on('session.cwd', () => ({ value: 'D:/repo' }))
    on('session.start', (_, e) => ({ cwd: e.cwd }))
    on('state.set', (_, e, next) => {
      if (e.plugin === 'cockpit' && e.key === 'runs') held = e.value as Agent[]
      return next(e)
    })
    on('tool.run', () => ({ result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'collision' + ++calls, backgroundOutputPath: 'D:/repo/captured' } }))
    on('fs.stat', (_, e) => {
      if (e.path.replace(/\\/g, '/') !== path) throw new Error('not found')
      return { value: { kind: 'file', size: log.length, mtimeMs: NOW, isLink: false, version: 1 } }
    })
    on('fs.read', (_, e) => {
      if (e.path.replace(/\\/g, '/') !== path) return fileRead(e, '')
      if (e.as !== 'bytes') textReads.push(path)
      return fileRead(e, log.slice(e.offset ?? 0, (e.offset ?? 0) + (e.length ?? log.length)))
    })
    await $.session.start({ cwd: 'D:/repo', surface: 'terminal', isInteractive: true })
    const agy = 'agy -p review --log-file private.log > answer.md'
    const codex = 'codex exec review 2>> private.log'
    const call = (command: string) => $.tool.call({ tool: 'Bash', command, description: 'Review', run_in_background: true })
    if (order === 'same call') await call(agy + '; ' + codex)
    else for (const command of order === 'Antigravity first' ? [agy, codex] : [codex, agy]) await call(command)
    await clock.advance(5_000)
    const c = held.find(r => r.family === 'codex')
    expect(c?.outputShared).toBe(true)
    expect(held.find(r => r.family === 'antigravity')?.logShared).toBe(true)
    if (order !== 'same call') {
      expect(c?.outputMark).toMatch(/^sha256:[0-9a-f]{64}$/)
      expect(c?.outputHeadMark).toMatch(/^sha256:[0-9a-f]{64}$/)
    }
    expect(JSON.stringify(held)).not.toContain('person@example.com')
    expect(textReads).toEqual([])
    const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
    expect(await pane.find({ type: 'Text', text: /person@example.com/ })).toBe(undefined)
    await pane.unmount()
  })
}

for (const kept of ['with the Antigravity cards', 'alone'] as const) test(`cards restored at start keep only fingerprints and never read an Antigravity log as their output: ${kept}`, async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  const now = clock.now()
  const textReads: string[] = []
  on('command.register', () => ({ value: { command: 'cockpit' } }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.usage', () => ({ value: { startedAt: now, context: { window: 1_000_000, tokens: 1000, percent: 0 }, rateLimits: [] } }))
  on('agent.list', () => ({ value: [] }))
  on('session.cwd', () => ({ value: 'D:/repo' }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('fs.stat', () => ({ value: { kind: 'file', size: 100, mtimeMs: now, isLink: false, version: 1 } }))
  on('fs.read', (_, e) => {
    if (e.as !== 'bytes' && /(?:private|done)\.log$/.test(e.path)) textReads.push(e.path)
    return fileRead(e, '')
  })
  // What an earlier version kept: decoded text marks, and a running Codex run appending to a running Antigravity log.
  const running = { type: 'Codex', status: 'running', samples: [], startedAt: now - MIN }
  // Collisions recorded while both ran, whose Antigravity run has ended since (its card kept or not); one reader was off.
  const shared = [
    { ...running, family: 'codex', id: 'e', label: 'Later', outputPath: 'D:/repo/done.log', logShared: true, activity: 'person@example.com' },
    { ...running, family: 'codex', id: 'f', label: 'Off', outputPath: 'D:/repo/done.log', logShared: true, outputShared: true, activity: 'person@example.com' },
  ]
  let held = (kept === 'alone' ? shared : [
    { ...running, family: 'codex', id: 'c', label: 'Codex', outputPath: 'D:/repo/private.log', outputFrom: 10, outputMark: 'email=person@example.com', outputHeadMark: '', activity: 'email=person@example.com' },
    { ...running, family: 'codex', id: 'd', label: 'Other', outputPath: 'D:/repo/other.log', outputFrom: 0 },
    { ...running, family: 'antigravity', type: 'Antigravity', id: 'g', label: 'Review', logPath: 'D:/repo/private.log' },
    // Its reader already off, with no record of which run it shared the file with.
    { ...running, family: 'codex', id: 'k', label: 'Kept', outputPath: 'D:/repo/private.log', outputShared: true, activity: 'person@example.com' },
    ...shared,
    { ...running, family: 'antigravity', type: 'Antigravity', id: 'h', label: 'Done', logPath: 'D:/repo/done.log', logShared: true, status: 'completed', endedAt: now - MIN / 2 },
  ]) as unknown as Agent[]
  on('state.get', (_, e, next) => (e.plugin === 'cockpit' && e.key === 'runs' ? { value: { value: held, version: 1 } } : next(e)))
  on('state.set', (_, e, next) => {
    if (e.plugin === 'cockpit' && e.key === 'runs') held = e.value as Agent[]
    return next(e)
  })
  await $.session.start({ cwd: 'D:/repo', surface: 'terminal', isInteractive: true })
  await clock.advance(5_000)
  const card = (id: string) => held.find(r => r.id === id)
  expect(['e', 'f'].map(id => [card(id)?.outputShared, card(id)?.activity])).toEqual([[true, undefined], [true, undefined]])
  if (kept !== 'alone') {
    expect([card('c')?.outputShared, card('c')?.activity]).toEqual([true, undefined])
    expect([card('c')?.outputMark, card('c')?.outputHeadMark].every(m => /^sha256:[0-9a-f]{64}$/.test(m ?? ''))).toBe(true)
    // A card that had no mark gets none.
    expect([card('d')?.outputMark, card('d')?.outputHeadMark]).toEqual([undefined, undefined])
  }
  expect(JSON.stringify(held)).not.toContain('person@example.com')
  expect(textReads).toEqual([])
})

test('Antigravity log cursors read increments, skip irrelevant writes and clear persisted derived fields on reset and rewrite', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  // The fingerprints are hashed off the clock; let each tick's reads finish.
  const step = async () => { await clock.advance(5_000); await new Promise(r => (globalThis as unknown as { setTimeout: (f: (v?: unknown) => void, ms: number) => void }).setTimeout(r, 50)) }
  const session = '5b0c3f2e-1d2a-4c5b-9e8f-0a1b2c3d4e5f'
  const other = '5b0c3f2e-1d2a-4c5b-9e8f-0a1b2c3d4e60'
  const prefix = 'I1208 19:11:43.686350       1 '
  const start = (model: string, id = '') => prefix + 'printmode.go:209] Print mode: starting (promptLength=1, model="' + model + '", conversationID="' + id + '")\r\n'
  const send = (id: string) => prefix + 'printmode.go:20] Print mode: conversation=' + id + ', sending message\r\n'
  const req = prefix + 'http_helpers.go:817] streamGenerateContent ResponseID: answer\r\n'
  const noise = prefix + 'server_oauth.go:221] email=person@example.com\r\n'
  let log = start('demo-high', session) + send(session) + req
  let mtime = NOW
  let held: Agent[] = []
  let writes = 0, stats = 0
  const reads: { offset: number; length: number }[] = []
  on('command.register', () => ({ value: { command: 'cockpit' } }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.usage', () => ({ value: { startedAt: NOW, context: { window: 1_000_000, tokens: 1000, percent: 0 }, rateLimits: [] } }))
  on('agent.list', () => ({ value: [] }))
  on('session.cwd', () => ({ value: 'D:/repo' }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('tool.run', () => ({ result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'cursor', backgroundOutputPath: 'D:/repo/cursor.output' } }))
  on('state.set', (_, e, next) => {
    if (e.plugin === 'cockpit' && e.key === 'runs') { held = e.value as Agent[]; writes++ }
    return next(e)
  })
  on('fs.stat', () => {
    stats++
    return { value: { kind: 'file', size: log.length, mtimeMs: mtime, isLink: false, version: 1 } }
  })
  on('fs.read', (_, e) => {
    const offset = e.offset ?? 0, length = e.length ?? log.length
    reads.push({ offset, length })
    return fileRead(e, log.slice(offset, offset + length))
  })
  await $.session.start({ cwd: 'D:/repo', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'agy -p review --log-file cursor.log > answer.md', description: 'Review', run_in_background: true })
  await step()
  const card = () => held.find(r => r.family === 'antigravity')!
  expect([card().model, card().effort, card().session, card().activity, card().resolvedModel]).toEqual(['demo', 'high', session, '1 model request', 'demo-high'])
  const append = async (text: string) => { log += text; mtime = clock.now(); await step() }
  const initialSize = log.length, initialWrites = writes
  await append(noise)
  expect(writes).toBe(initialWrites)
  expect(reads.at(-1)).toEqual({ offset: initialSize, length: noise.length })
  await append(start('').slice(0, -2))
  expect(card().session).toBe(session)
  await append('\r\n')
  expect([card().model, card().effort, card().session, card().resolvedModel, card().activity]).toEqual([undefined, undefined, undefined, undefined, 'starting'])
  await append(prefix + 'model_config_manager.go:379] Propagating selected model override to backend: label="Gemini 4 Carbon (Low)"\r\n')
  expect([card().model, card().effort, card().session]).toEqual(['gemini-4-carbon', 'low', undefined])
  // A larger replacement changes the first bytes; a smaller replacement also starts over.
  log = start('different-max', other) + noise.repeat(20)
  mtime = clock.now()
  await step()
  expect(reads.at(-1)?.offset).toBe(0)
  expect([card().model, card().effort, card().session]).toEqual(['different', 'max', other])
  const larger = log
  await append(start('short-low'))
  expect([card().model, card().effort, card().session]).toEqual(['short', 'low', undefined])
  log = larger // Same first 512 bytes, but the file shrank.
  mtime = clock.now()
  await step()
  expect(reads.at(-1)?.offset).toBe(0)
  expect([card().model, card().effort, card().session]).toEqual(['different', 'max', other])
  // A rewrite at the same size that keeps the first bytes is read again too.
  const third = '5b0c3f2e-1d2a-4c5b-9e8f-0a1b2c3d4e61'
  const kept = larger.slice(0, larger.length - noise.length * 3)
  log = kept + send(third) + 'x'.repeat(larger.length - kept.length - send(third).length - 2) + '\r\n'
  expect(log.length).toBe(larger.length)
  mtime = clock.now()
  await step()
  expect(card().session).toBe(third)
  expect(JSON.stringify(held)).not.toContain('person@example.com')
  await $.prompt.submit({ text: '<task-notification>\n<task-id>cursor</task-id>\n<status>completed</status>\n<summary>(exit code 0)</summary>\n</task-notification>', wait: false, origin: { kind: 'task-notification' } })
  const before = stats
  for (let i = 0; i < 4; i++) await step()
  expect(stats - before).toBe(1)
})

for (const mode of ['missing', 'outside window'] as const) {
  test(`Antigravity finishes with bounded log polling: ${mode}`, async ($, on) => {
    const clock = mock.clock(on, { now: NOW })
    let stats = 0
    let reads = 0
    on('command.register', () => ({ value: { command: 'cockpit' } }))
    on('session.model', () => ({ value: 'claude-opus-5-5' }))
    on('session.usage', () => ({ value: { startedAt: NOW, context: { window: 1_000_000, tokens: 1000, percent: 0 }, rateLimits: [] } }))
    on('agent.list', () => ({ value: [] }))
    on('session.cwd', () => ({ value: 'D:/repo' }))
    on('session.start', (_, e) => ({ cwd: e.cwd }))
    on('prompt.submit', (_, e) => ({ text: e.text }))
    on('tool.run', () => ({ result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'done', backgroundOutputPath: 'D:/repo/task.output' } }))
    on('fs.stat', (_, e) => {
      if (installationProbe(e.path)) return { deny: 'No checkout in this fixture' }
      stats++
      if (mode === 'missing') throw new Error('not found')
      return { value: { kind: 'file', size: 100, mtimeMs: NOW + 60_000, isLink: false, version: 1 } }
    })
    on('fs.read', (_, e) => {
      if (installationProbe(e.path)) return { deny: 'No manifest in this fixture' }
      reads++
      return fileRead(e, '')
    })
    await $.session.start({ cwd: 'D:/repo', surface: 'terminal', isInteractive: true })
    await $.tool.call({ tool: 'Bash', command: 'agy -p review --log-file absent.log', description: 'Review', run_in_background: true })
    await $.prompt.submit({ text: '<task-notification>\n<task-id>done</task-id>\n<status>completed</status>\n<summary>(exit code 0)</summary>\n</task-notification>', wait: false, origin: { kind: 'task-notification' } })
    const before = stats
    for (let i = 0; i < 7; i++) await clock.advance(5_000)
    expect(stats - before).toBe(mode === 'missing' ? 3 : 1)
    expect(reads).toBe(0)
  })
}
