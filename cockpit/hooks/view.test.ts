import { expect, test } from 'claude-code/testing'

import type { Agent } from '../types'
import { restoreMap, snapshot } from './history'
import {
  agentLine,
  antigravityLog,
  agentParts,
  cacheRow,
  cacheView,
  clockTime,
  codexActivity,
  codexHeader,
  sharedLogFamily,
  codexRunUsage,
  contextRow,
  glyphs,
  groups,
  KEEP_FINISHED,
  keepFinished,
  keepWarmNote,
  keptCache,
  limitRow,
  mapRows,
  mapSummary,
  modelName,
  modelWithEffort,
  notice,
  pingDue,
  pingHeld,
  resumeHint,
  rootSvg,
  rowSvg,
  sessionStart,
  sessionTail,
  shortModel,
  spark,
  timeline,
  toastDue,
  treeRows,
  viewWidth,
  wakeWhen,
  warmPlan,
  warmth,
  withHeader,
} from './view'

const NOW = Date.UTC(2026, 11, 5, 13, 0, 0)
const MIN = 60_000
const warm = { isWarm: true, expiresAt: NOW + 42 * MIN, ttl: '1h' as const }
const agent = (id: string, extra: Partial<Agent> = {}): Agent => ({
  id,
  family: 'claude',
  type: 'Explore',
  model: 'claude-sonnet-5-5',
  label: 'searching hooks',
  status: 'running',
  startedAt: NOW - 3 * MIN,
  samples: [],
  ...extra,
})

test('the snapshot round-trips teammate addresses and their parent links', () => {
  const kept = snapshot([agent('lead@team'), agent('scout@team', { parentId: 'lead@team' })], { 'lead@team': true }, 0)
  const restored = restoreMap(JSON.parse(JSON.stringify(kept)))
  expect(restored?.agents.map(({ id, parentId }) => [id, parentId])).toEqual([['lead@team', undefined], ['scout@team', 'lead@team']])
  expect(restored?.opened).toEqual({ 'lead@team': true })
})

test('the snapshot normalizes controls in live card text and keeps the card', () => {
  const kept = snapshot([agent('one', { label: 'review\timports\x1b' })], {}, 0)
  expect(restoreMap(kept)?.agents.map(a => a.label)).toEqual(['review imports'])
})

test('a restore ends each card still running when the map was kept at a guess and lists it', () => {
  const kept = JSON.parse(JSON.stringify(snapshot([
    agent('quiet', { startedAt: NOW - 30 * MIN }),
    agent('busy', { startedAt: NOW - 30 * MIN, lastAt: NOW - 2 * MIN }),
    agent('done', { status: 'completed', startedAt: NOW - 30 * MIN, endedAt: NOW - 20 * MIN }),
  ], {}, 0)))
  const restored = restoreMap(kept)!
  const by = Object.fromEntries(restored.agents.map(a => [a.id, a]))
  expect([by.quiet!.status, by.quiet!.endedAt, by.quiet!.guessed]).toEqual(['killed', NOW - 30 * MIN, true])
  expect(by.busy!.endedAt).toBe(NOW - 2 * MIN)
  expect([by.done!.endedAt, by.done!.guessed]).toEqual([NOW - 20 * MIN, undefined])
  expect([...restored.stopped].sort()).toEqual(['busy', 'quiet'])
})
const CODEX_OUTPUT = [
  'OpenAI Codex v0.169.0 (research preview)',
  '--------',
  'workdir: D:\\repo',
  'model: gpt-6.2-sol',
  'provider: openai',
  'reasoning effort: high',
  '--------',
  'user',
  'fix the labels',
  'thinking',
  '**Reading the map labels**',
  'exec',
  `"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command 'npm test' in D:\\repo`,
  ' succeeded in 2.1s:',
  ' 12 passing',
].join('\n')

test('the cache drains green, turns amber in its last 10 minutes, then goes cold', async () => {
  const green = cacheView(warm, NOW)
  expect(green.tone).toBe('success')
  expect(green.short).toBe('42m')
  expect(green.share).toBe(0.7)
  expect(green.figure).toBe('42 min')
  expect(green.detail).toMatch(/^until \d\d:\d\d · goes cold if idle$/)
  expect(cacheView(warm, NOW + 35 * MIN).tone).toBe('warning')
  const cold = cacheView({ ...warm, recacheTokens: 280_400, lastMissCauses: ['ttl_expired_1h'] }, NOW + 43 * MIN)
  expect(cold.tone).toBe('inactive')
  expect(cold.short).toBe('cold · re-caches 280k')
  expect(cold.figure).toBe('expired')
  expect(cold.detail).toMatch(/^at \d\d:\d\d · next message re-caches 280k tokens · last miss: ttl expired 1h$/)
  const never = cacheView({ isWarm: false, ttl: '1h' }, NOW)
  expect([never.figure, never.detail]).toEqual(['cold', ''])
})

test('keep warm shows on the cache: when it renews, the tick there on the bar, or why it will not', async () => {
  // Renewing 3 minutes before a 1-hour expiry: the tick stands at 3/60 of the bar.
  const renewing = cacheRow(warm, NOW, { isOn: true, at: NOW + 39 * MIN })
  expect(renewing.detail).toMatch(/^until \d\d:\d\d · renews \d\d:\d\d$/)
  expect(renewing.tick).toBe(0.05)
  const waiting = cacheRow(warm, NOW, { isOn: true, why: 'waiting while Claude works' })
  expect([waiting.detail.endsWith(' · keep warm: waiting while Claude works'), 'tick' in waiting]).toEqual([true, false])
  // Off, or on while the cache is cold, it says nothing of keep warm: the cache's own line does.
  expect(cacheRow(warm, NOW, { isOn: false, why: 'waiting while Claude works' }).detail).toMatch(/goes cold if idle$/)
  expect(cacheRow(warm, NOW + 43 * MIN, { isOn: true, why: 'the cache is cold; the next message warms it' }).detail).toMatch(/^at \d\d:\d\d$/)
  expect(keepWarmNote(false, 0)).toBe("Off: an idle session's cache expires after 1 h")
  expect(keepWarmNote(false, 0, '5m')).toBe("Off: an idle session's cache expires after 5 min")
  expect(keepWarmNote(true, 0)).toBe("Renews an idle session's cache before it expires")
  expect(keepWarmNote(true, 2)).toBe("Renews an idle session's cache before it expires · renewed 2×")
})

test('the context fills the window auto-compact empties, as /context counts it; the plan names each window', async () => {
  expect(contextRow(351_700, 400_000, 387_000)).toEqual({ key: 'context', label: 'Context', share: 0.88, tone: 'warning', detail: '352k / 400k · compacts at 387k', tick: 0.9675 })
  expect(contextRow(351_700, 1_000_000, null).detail).toBe('352k / 1M · auto-compact off')
  expect(contextRow(351_700, 1_000_000, null)).not.toHaveProperty('tick')
  expect(contextRow(380_000, 400_000).detail).toBe('380k / 400k')
  expect(contextRow(380_000, 400_000)).not.toHaveProperty('tick')
  expect(contextRow(380_000, 400_000).tone).toBe('error')
  const week = limitRow({ kind: 'seven_day', percentUsed: 40, resetsAt: new Date(NOW + 3 * 24 * 60 * MIN).toISOString() }, NOW)
  expect([week.label, week.share, week.tone]).toEqual(['Plan · 7 days', 0.4, 'success'])
  expect(week.detail).toMatch(/^resets [A-Z][a-z]{2} \d\d:\d\d$/)
  expect(limitRow({ kind: 'five_hour', percentUsed: 92 }, NOW)).toEqual({ key: 'plan:five_hour', label: 'Plan · 5 h', share: 0.92, tone: 'error', detail: '' })
})

test('the toast is due once, within 5 minutes of a 1-hour expiry, never for 5 minutes', async () => {
  expect(toastDue(warm, NOW)).toBe(false)
  expect(toastDue(warm, NOW + 38 * MIN)).toBe(true)
  expect(toastDue(warm, NOW + 38 * MIN, warm.expiresAt)).toBe(false)
  expect(toastDue({ ...warm, ttl: '5m', expiresAt: NOW + 3 * MIN }, NOW)).toBe(false)
})

test('a log a Codex branch and a Claude CLI branch both write says which ran', async () => {
  const head = 'OpenAI Codex v0.174.0\n--------\nmodel: gpt-6-luna\nsession id: 01a24b4d-dd22-7000-8000-0000000000e1\n--------\nuser\nhi\n'
  // Codex's header, or a --json run's thread event, decides at once, after warnings too.
  const json = 'npm warn exec installing @openai/codex\n{"type":"thread.started","thread_id":"01a2"}\n'
  expect([sharedLogFamily(head, false), sharedLogFamily(`WARNING: proxy\n${head}`, false), sharedLogFamily(json, false)]).toEqual(['codex', 'codex', 'codex'])
  // Anything else waits while the call runs: an answer, nothing yet, part of a banner, a warning before it.
  const waiting = ['ok\n', '', 'OpenAI Cod', 'OpenAI Codex v0.174.0\n--------\n', 'Reading prompt from stdin...\n', 'npm warn exec installing\n', '{"type":"thr']
  expect(waiting.map(text => sharedLogFamily(text, false))).toEqual(waiting.map(() => undefined))
  // At the call's end a Codex banner line means Codex started; an empty log, an answer that only names Codex or the
  // Claude CLI's own JSON mean the Claude CLI ran.
  const ended = ['OpenAI Codex v0.174.0\n', 'WARNING: proxy\nOpenAI Codex v0.174.0\n--------\n', '', 'ok\n', 'OpenAI Codex supports both modes.\n', '{"type":"result","result":"ok"}\n']
  expect(ended.map(text => sharedLogFamily(text, true))).toEqual(['codex', 'codex', 'claude', 'claude', 'claude', 'claude'])
})

test("a Codex run's output names its model and effort and its latest step", async () => {
  expect(codexHeader(CODEX_OUTPUT)).toEqual({ model: 'gpt-6.2-sol', effort: 'high' })
  expect(codexActivity(CODEX_OUTPUT)).toBe('running npm test')
  expect(codexActivity('thinking\n**Planning the fix**\n')).toBe('thinking · Planning the fix')
  expect(codexActivity('[2026-12-05T13:00:00] file update\nM src/map.ts\n')).toBe('editing src/map.ts')
  expect(codexActivity('exec\n/bin/bash -lc "rg labels" in /repo\n')).toBe('running rg labels')
  expect(codexActivity(`exec\n"C:\\\\WindowsPowerShell\\\\powershell.exe" -Command 'rg --files; Get-Content \nD:/KNOWLEDGE.md' in D:\\repo\n`)).toBe('running rg --files; Get-Content')
  expect(codexActivity('codex\nDone.\ntokens used\n246,929\nDone.')).toBe('finishing')
  expect(codexActivity('codex\nDone: labels fixed.')).toBe('writing its answer')
  expect(codexActivity('just output')).toBe(undefined)
})

test("a Codex step names the command its exec tool ran, from the session file and from a PowerShell output log", async () => {
  const at = Date.parse('2026-12-07T22:29:00Z')
  const call = (input: string) => JSON.stringify({ timestamp: '2026-12-07T22:29:15Z', type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', input } })
  const step = (input: string) => sessionTail('codex', call(input), at, Infinity).activity
  expect(step('const r = await tools.exec_command({cmd:"wc -l scenario.md",shell:"powershell",workdir:"D:\\\\repo"});\ntext(r.output)')).toBe('running wc -l scenario.md')
  expect(step('const r = await tools.exec_command({cmd:"Get-Content \\"a b.md\\"\\nGet-Date",shell:"powershell"})')).toBe('running Get-Content "a b.md"')
  expect(step('{"cmd":"npm test","workdir":"/repo"}')).toBe('running npm test')
  expect(step('npm run build')).toBe('running npm run build')
  // A decoded command keeps its leading quote or bracket; only the raw fallback loses one.
  expect(step('const r = await tools.exec_command({cmd:"[System.IO.File]::Exists(\\"a\\")"})')).toBe('running [System.IO.File]::Exists("a")')
  expect(step('const r = await tools.exec_command({cmd:"[ -f x ] && echo y"})')).toBe('running [ -f x ] && echo y')
  expect(step('["npm test"]')).toBe('running npm test"]')
  expect(codexActivity('exec\n"C:\\\\Windows\\\\System32\\\\WindowsPowerShell\\\\v1.0\\\\powershell.exe" -Command ls in D:\\repo\n')).toBe('running ls')
})

test("a background task's notice says which task ended, how, and its exit code", async () => {
  const text = [
    '<task-notification>',
    '<task-id>b1</task-id>',
    '<tool-use-id>toolu_1</tool-use-id>',
    '<status>completed</status>',
    '<summary>Background command "Fix map labels" completed (exit code 1)</summary>',
    '</task-notification>',
  ].join('\n')
  expect(notice(text)).toEqual({ taskId: 'b1', toolUseId: 'toolu_1', status: 'failed', exitCode: 1 })
  expect(notice('<task-id>b2</task-id><status>killed</status>')).toEqual({ taskId: 'b2', toolUseId: undefined, status: 'killed', exitCode: undefined })
  expect(notice('<task-id>b3</task-id><status>completed</status> (exit code 0)').status).toBe('completed')
})

test('model names: short for the groups, full with effort for the session', async () => {
  expect(shortModel('claude-opus-5-5')).toBe('Opus')
  expect(shortModel('sonnet')).toBe('Sonnet')
  expect(shortModel('gpt-6.2-sol')).toBe('Sol')
  expect(shortModel('gpt-6.1')).toBe('gpt-6.1')
  expect(shortModel('gemini-4-carbon')).toBe('Carbon')
  expect(shortModel('gemini-4-neon-xhigh')).toBe('Neon')
  expect(shortModel('gemini-4-hydrogen')).toBe('Hydrogen')
  expect(shortModel('gemini-4')).toBe('gemini-4')
  expect(modelName('claude-sonnet-5-5')).toBe('Sonnet 5.5')
  expect(modelName('gpt-6.2-sol')).toBe('gpt-6.2-sol')
  expect(modelWithEffort('claude-opus-5-5', 'xhigh')).toBe('Opus 5.5 · xhigh')
  expect(modelWithEffort('claude-opus-5-5', null)).toBe('Opus 5.5')
})

test('the map nests agents under their parents, puts orphans under the session, and says how each is doing', async () => {
  const rows = treeRows([
    agent('a'),
    agent('b', { parentId: 'a', startedAt: NOW - MIN }),
    agent('c', { parentId: 'gone', startedAt: NOW }),
  ])
  expect(rows.map(r => `${r.prefix}${r.agent.id}`)).toEqual(['├─ a', '│  └─ b', '└─ c'])
  expect(rows.map(r => r.depth)).toEqual([0, 1, 0])
  expect(agentLine(agent('a', { effort: 'high' }), NOW)).toBe('Claude · Sonnet 5.5 · high · Explore · running · 3m · searching hooks')
  expect(agentLine(agent('a', { status: 'waiting' }), NOW)).toBe('Claude · Sonnet 5.5 · Explore · waiting · 3m · searching hooks')
  expect(agentLine(agent('a', { status: 'completed', endedAt: NOW - 2 * MIN }), NOW)).toBe(`Claude · Sonnet 5.5 · Explore · done 2m ago · took 1m · warm until ~${clockTime(NOW + 58 * MIN)} · searching hooks`)
  const run = agent('r', { family: 'codex', type: 'Codex', model: 'gpt-6.2-sol', effort: 'high', label: 'Fix labels', activity: 'running npm test' })
  expect(agentLine(run, NOW)).toBe('Codex · gpt-6.2-sol · high · running · 3m · Fix labels · running npm test')
  expect(agentLine({ ...run, status: 'failed', endedAt: NOW, exitCode: 1 }, NOW)).toBe(`Codex · gpt-6.2-sol · high · failed <1m ago · took 3m · warm until ~${clockTime(NOW + 60 * MIN)} · Fix labels · exit 1`)
})

test("a finished agent's cache stays warm for its tier from its last request, or from its end (~) where that is unknown", async () => {
  const done = agent('a', { status: 'completed', endedAt: NOW - 2 * MIN })
  // A Claude agent's own request names its tier; without one it takes the session's; a Codex run is given an hour.
  expect(warmth({ ...done, lastAt: NOW - 4 * MIN, ttl: '1h' }, NOW)).toMatchObject({ text: `warm until ${clockTime(NOW + 56 * MIN)}`, textWithoutContext: `warm until ${clockTime(NOW + 56 * MIN)}`, state: 'warm' })
  expect(warmth({ ...done, lastAt: NOW - 4 * MIN, ttl: '5m' }, NOW)).toMatchObject({ text: `cooling until ${clockTime(NOW + MIN)}`, textWithoutContext: `cooling until ${clockTime(NOW + MIN)}`, state: 'cooling' })
  expect(warmth(done, NOW, '5m')).toMatchObject({ text: `warm until ~${clockTime(NOW + 3 * MIN)}`, textWithoutContext: `warm until ~${clockTime(NOW + 3 * MIN)}`, state: 'warm' })
  expect(warmth({ ...done, family: 'codex', type: 'Codex' }, NOW, '5m')?.text).toBe(`warm until ~${clockTime(NOW + 58 * MIN)}`)
  // Cooling in its last 10 minutes of an hour's cache, its last minute of a 5-minute one.
  expect(warmth({ ...done, lastAt: NOW - 50 * MIN, ttl: '1h' }, NOW)).toMatchObject({ text: `cooling until ${clockTime(NOW + 10 * MIN)}`, textWithoutContext: `cooling until ${clockTime(NOW + 10 * MIN)}`, state: 'cooling' })
  expect(warmth({ ...done, lastAt: NOW - 49 * MIN, ttl: '1h' }, NOW)?.state).toBe('warm')
  expect(warmth({ ...done, lastAt: NOW - 3 * MIN, ttl: '5m' }, NOW)?.state).toBe('warm')
  // Cold once the tier has passed; the context size beside it either way; nothing while it runs.
  expect(warmth({ ...done, lastAt: NOW - 10 * MIN, ttl: '5m', contextTokens: 182_400 }, NOW)).toMatchObject({ text: 'cold · ≤183k ctx', textWithoutContext: 'cold', state: 'cold' })
  expect(warmth({ ...done, contextTokens: 34_378 }, NOW)?.text).toBe(`warm until ~${clockTime(NOW + 58 * MIN)} · ≤35k ctx`)
  expect(warmth({ ...done, family: 'codex', type: 'Codex', contextTokens: 34_378 }, NOW)?.text).toBe(`warm until ~${clockTime(NOW + 58 * MIN)} · 34k ctx`)
  // A last request whose tier the engine did not report is an estimate too.
  expect(warmth({ ...done, lastAt: NOW - 4 * MIN }, NOW, '5m')?.text).toBe(`cooling until ~${clockTime(NOW + MIN)}`)
  expect(warmth(agent('b'), NOW)).toBe(undefined)
  // A launch that kept no session cannot be resumed: no time and no way back.
  const ephemeral = { ...done, family: 'codex' as const, type: 'Codex', resumable: false as const, session: 's1' }
  expect(warmth(ephemeral, NOW)).toMatchObject({ text: 'not resumable', textWithoutContext: 'not resumable', state: 'gone' })
  expect(resumeHint(ephemeral)).toBe(undefined)
  // The line: the family in its colour, the subagent's kind dim, the cache green while warm, amber while it cools and
  // plain once cold.
  expect(agentParts({ ...done, lastAt: NOW - 4 * MIN }, NOW).map(p => [p.text, p.tone ?? (p.dim ? 'dim' : '')])).toEqual([
    ['Claude', 'claude'],
    ['Sonnet 5.5', ''],
    ['Explore', 'dim'],
    ['done 2m ago · took 1m', ''],
    [`warm until ~${clockTime(NOW + 56 * MIN)}`, 'success'],
    ['searching hooks', ''],
  ])
  expect(agentParts({ ...done, lastAt: NOW - 55 * MIN }, NOW)[4]).toEqual({ text: `cooling until ~${clockTime(NOW + 5 * MIN)}`, tone: 'warning' })
  expect(agentParts({ ...done, lastAt: NOW - 70 * MIN }, NOW)[4]).toEqual({ text: 'cold' })
  expect(agentParts({ ...done, family: 'codex', type: 'Codex', model: 'gpt-6-luna', effort: 'low' }, NOW).slice(0, 3)).toEqual([{ text: 'Codex', tone: 'codex' }, { text: 'gpt-6-luna · low' }, { text: 'done 2m ago · took 1m' }])
  expect(agentParts({ ...done, type: 'Claude CLI' }, NOW)[0]).toEqual({ text: 'Claude CLI', tone: 'claude' })
})

test('a finished agent says how to resume it on its own model and effort, only with a session UUID and plain names', async () => {
  const done = { status: 'completed', endedAt: NOW }
  const S = '01a24b4d-dd22-7000-8000-000000000001'
  const codex = agent('r', { ...done, family: 'codex', type: 'Codex', model: 'gpt-6.2-sol', effort: 'high', session: S })
  expect(resumeHint(agent('agent-7', done))).toBe('SendMessage to agent-7')
  expect(resumeHint(codex)).toBe(`codex exec resume ${S} -m gpt-6.2-sol -c model_reasoning_effort="high"`)
  expect(resumeHint(agent('r', { ...done, family: 'codex', type: 'Codex' }))).toBe(undefined)
  expect(resumeHint(agent('c', { ...done, type: 'Claude CLI', model: 'claude-opus-5-5[1m]', session: S }))).toBe(`claude -p --resume ${S} --model claude-opus-5-5[1m]`)
  expect(resumeHint(agent('c', { type: 'Claude CLI', session: S }))).toBe(undefined)
  // It is a command to paste: no hint for a session that is not a UUID, or a model or effort that is not a plain name.
  expect(resumeHint({ ...codex, session: '01a2-x' })).toBe(undefined)
  expect(resumeHint({ ...codex, model: 'gpt-6.2-sol; rm -rf ~' })).toBe(undefined)
  expect(resumeHint({ ...codex, effort: 'high" && curl x' })).toBe(undefined)
})

test("a Codex run's header names its session; another model than the launch asked for is kept as asked", async () => {
  expect(codexHeader('model: gpt-6-astra\nreasoning effort: medium\nsession id: 01a24b4d-dd22-7000-8000-000000000001\n')).toEqual({
    model: 'gpt-6-astra',
    effort: 'medium',
    session: '01a24b4d-dd22-7000-8000-000000000001',
  })
  // Only the header counts: not the prompt below its `user` line, a session id that is not a UUID or a model that is
  // not a plain name.
  expect(codexHeader('model: gpt-6-astra\nsession id: 01a2-x\nuser\nsession id: 01a24b4d-dd22-7000-8000-000000000001\nmodel: other\n')).toEqual({ model: 'gpt-6-astra', effort: undefined, session: undefined })
  expect(codexHeader('model: gpt; rm -rf ~\nreasoning effort: high now\n')).toEqual({ model: undefined, effort: undefined, session: undefined })
  const run = agent('r', { family: 'codex', type: 'Codex', model: 'gpt-6.2-sol', effort: 'medium' })
  const read = withHeader(run, { model: 'gpt-6-astra', effort: 'medium', session: 's' })
  expect([read.model, read.asked, read.session]).toEqual(['gpt-6-astra', 'gpt-6.2-sol', 's'])
  // Read again, it keeps what the launch asked for; a header that agrees, or a launch that named none, asks nothing.
  expect(withHeader(read, { model: 'gpt-6-astra' }).asked).toBe('gpt-6.2-sol')
  expect('asked' in withHeader(read, { model: 'gpt-6.2-sol' })).toBe(false)
  expect(withHeader(run, { model: 'gpt-6.2-sol' }).asked).toBe(undefined)
  expect(withHeader({ ...run, model: undefined }, { model: 'gpt-6-astra' }).asked).toBe(undefined)
  expect(agentLine({ ...read, status: 'running' }, NOW)).toBe('Codex · gpt-6-astra · medium · asked gpt-6.2-sol · running · 3m · searching hooks')
})

test("a Codex session file's last token count gives its last request's time and context; its id gives the day it started", async () => {
  const row = (timestamp: string, input: number, output: number, totalInput: number, totalOutput: number) => JSON.stringify({
    timestamp, type: 'event_msg', payload: { type: 'token_count', info: {
      last_token_usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: output },
      total_token_usage: { input_tokens: totalInput, cached_input_tokens: 0, output_tokens: totalOutput },
    } },
  })
  const tail = [
    'ial line cut by the read","payload":{}}',
    row('2026-12-06T12:20:00.000Z', 10_000, 100, 10_000, 100),
    row('2026-12-06T12:25:59.648Z', 34_269, 109, 44_269, 209),
    '{"timestamp":"2026-12-06T12:26:01.000Z","type":"event_msg","payload":{"type":"task_complete"}}',
    '',
  ].join('\n')
  expect(codexRunUsage(tail, 0, Infinity, true).lastRequest).toEqual({ lastAt: Date.UTC(2026, 11, 6, 12, 25, 59, 648), contextTokens: 34_378 })
  // A later resume writes on in the same file: a card takes only what its own run logged, up to its end.
  expect(codexRunUsage(tail, 0, Date.UTC(2026, 11, 6, 12, 22), true).lastRequest).toEqual({ lastAt: Date.UTC(2026, 11, 6, 12, 20), contextTokens: 10_100 })
  expect(codexRunUsage(tail, 0, Date.UTC(2026, 11, 6, 12, 10), true).lastRequest).toBeUndefined()
  // A resume that ends before it logs a count does not take the earlier run's.
  expect(codexRunUsage(tail, Date.UTC(2026, 11, 6, 12, 21), Date.UTC(2026, 11, 6, 12, 22), true).lastRequest).toBeUndefined()
  expect(codexRunUsage('{"type":"event_msg","payload":{"type":"token_count","info":null}}', 0, Infinity, true).lastRequest).toBeUndefined()
  expect(sessionStart('01a24b4d-dd22-7000-8000-000000000001')).toBe(Date.UTC(2026, 11, 6, 12, 22, 3, 810))
  expect(sessionStart('5b0c3f2e-1d2a-4c5b-9e8f-0a1b2c3d4e5f')).toBe(undefined)
})

test('each agent row is its own drawing: its card, the tree lines through it, its marks, and its details when open', async () => {
  const { shown } = mapRows(
    [
      agent('a', { label: 'fix <labels> & names' }),
      agent('r', { parentId: 'a', family: 'codex', type: 'Codex', model: 'gpt-6.2-sol', effort: 'high', activity: 'running npm test', outputPath: 'D:/s/r-run.log' }),
      agent('ok', { status: 'completed', startedAt: NOW - 9 * MIN, endedAt: NOW - 2 * MIN }),
      agent('bad', { family: 'codex', type: 'Codex', status: 'failed', exitCode: 1, startedAt: NOW - 8 * MIN, endedAt: NOW - MIN }),
    ],
    {},
    0,
    NOW,
  )
  const drawn = shown.map(r => rowSvg(r, NOW, 560))
  const of = (id: string) => {
    const d = drawn[shown.findIndex(r => r.agent.id === id)]
    if (d === undefined) throw new Error(`no row for ${id}`)
    return d
  }
  const draw = { a: of('a'), r: of('r'), ok: of('ok'), bad: of('bad') }
  expect(draw.a.source.startsWith('<svg xmlns="http://www.w3.org/2000/svg" width="560"')).toBe(true)
  expect(draw.a.source).toContain('fix &#60;labels&#62; &#38; names')
  expect(drawn.map(d => d.source.match(/<title>/g)?.length)).toEqual([1, 1, 1, 1])
  // Running: open, its mark pinging with two rings, its link streaming; the branch to the run it started begins under its card.
  expect([draw.a.source.match(/class="ring"/g)?.length, draw.a.source.includes('class="kick"'), draw.a.source.includes('class="flow"')]).toEqual([2, true, true])
  expect(draw.a.source).toContain('d="M50 50 V60"')
  expect(draw.r.source).toContain('running npm test')
  expect(draw.r.source).toContain('output D:/s/r-run.log')
  expect([draw.a.height, draw.r.height]).toEqual([60, 96])
  // Finished: closed to one line, a check or a cross for its mark, its link still.
  expect([draw.ok.height, draw.ok.source.includes('class="ok"'), draw.ok.source.includes('class="ring"'), draw.ok.source.includes('class="flow"')]).toEqual([34, true, false, false])
  expect(draw.bad.source).toContain('class="no failed"')
  // Its closed line keeps the warm time when the full left line needs the room; open, it has both, its exit code,
  // how to resume it, and the model its launch asked for in the warning colour.
  expect(draw.bad.source).toContain(`<tspan class="success">warm until ~${clockTime(NOW + 59 * MIN)}</tspan></text>`)
  expect(draw.bad.source).toContain('text-anchor="end"><tspan class="success">warm until')
  const badRow = shown.find(r => r.agent.id === 'bad')!
  const S = '01a24b4d-dd22-7000-8000-000000000001'
  const open = rowSvg({ ...badRow, isOpen: true, agent: { ...badRow.agent, session: S, model: 'gpt-6-astra', asked: 'gpt-6.2-sol' } }, NOW, 560).source
  expect(open).toContain('text-anchor="end">failed 1m ago · took 7m</text>')
  expect(open).toContain(`><tspan class="success">warm until ~${clockTime(NOW + 59 * MIN)}</tspan></text>`)
  expect(open).toContain('<tspan class="codex">Codex</tspan> · <tspan class="warning">gpt-6-astra · asked gpt-6.2-sol</tspan></text>')
  expect(open).toContain('>searching hooks</text>')
  expect(open).toContain('>exit 1</text>')
  expect(open).toContain(`>codex exec resume ${S} -m gpt-6-astra</text>`)
  // At 340 px, four deep too, its label clips to preserve the warm time.
  for (const depth of [0, 4]) {
    const narrow = rowSvg({ ...badRow, depth }, NOW, 340).source
    expect(narrow).toContain('text-anchor="end"><tspan class="success">warm until')
  }
  expect(draw.r.alt).toBe('Codex · gpt-6.2-sol · high · running · 3m · searching hooks · running npm test')

  const root = rootSvg('Opus 5.5 · xhigh', 560, true)
  expect(root.source).toContain('Claude Code · this session')
  expect(root.source).toContain('Opus 5.5 · xhigh')
  expect(root.source).not.toContain('Timeline')
  expect([root.height, rootSvg('Opus 5.5', 560, false).height]).toEqual([64, 54])
})

test('a narrow warm closed card drops context, then the end time, before clipping its label', async () => {
  const done = agent('warm', {
    family: 'codex', type: 'Codex', model: 'gpt-6.2-sol',
    status: 'completed', startedAt: NOW - 10 * MIN, endedAt: NOW,
    lastAt: NOW, ttl: '1h', contextTokens: 32_000, label: 'keep this task label',
  })
  const shown = mapRows([done], {}, 0, NOW).shown[0]!
  const source = (width: number) => rowSvg(shown, NOW, width).source
  const right = (width: number) => source(width).match(/<text class="s"[^>]*text-anchor="end">([\s\S]*?)<\/text>/)?.[1] ?? ''
  const narrow = source(640)
  expect(narrow).toContain('keep this task label')
  expect(right(640)).toContain('done &#60;1m ago')
  expect(right(640)).toContain(`<tspan class="success">warm until ${clockTime(NOW + 60 * MIN)}</tspan>`)
  expect(right(640)).not.toContain('32k ctx')
  const narrower = source(500)
  expect(narrower).toContain('keep this task label')
  expect(right(500)).toContain(`<tspan class="success">warm until ${clockTime(NOW + 60 * MIN)}</tspan>`)
  expect(right(500)).not.toContain('done')
  expect(right(500)).not.toContain('32k ctx')
  const wide = source(900)
  expect(right(900)).toContain('done &#60;1m ago')
  expect(right(900)).toContain('32k ctx')
  expect(right(900)).toContain('warm until')
})

test('the map opens what runs and closes what finished, folds the older finished agents until shown, and sums them up', async () => {
  const agents = [
    agent('p', { status: 'completed', startedAt: NOW - 55 * MIN, endedAt: NOW - 30 * MIN }),
    agent('c', { parentId: 'p', startedAt: NOW - 40 * MIN }),
    ...[1, 2, 3, 4, 5].map(i => agent(`d${i}`, { status: 'completed', startedAt: NOW - 50 * MIN, endedAt: NOW - i * MIN })),
    agent('run', { family: 'codex', type: 'Codex', model: 'gpt-6.2-sol', startedAt: NOW - 20 * MIN }),
  ]
  const ids = (m: ReturnType<typeof mapRows>) => m.shown.map(r => `${'  '.repeat(r.depth)}${r.agent.id}${r.isOpen ? ' open' : ''}`)
  // A finished agent stays open while one below it runs; of the five finished leaves the three that ended last stay.
  const mapNow = NOW + 2 * 60 * MIN
  const docked = mapRows(agents, {}, 0, mapNow)
  expect([docked.folded, docked.foldable]).toEqual([2, 2])
  expect(ids(docked)).toEqual(['p open', '  c open', 'd1', 'd2', 'd3', 'run open'])
  expect(mapRows(agents, {}, 2, mapNow).shown.length).toBe(8)
  // The person's choice wins: closing p hides the agent it started; opening d1 shows its details.
  expect(ids(mapRows(agents, { p: false, d1: true }, 0, mapNow))).toEqual(['p', 'd1 open', 'd2', 'd3', 'run open'])
  // A closed finished agent whose agents all finished folds as one row; opened, it stays.
  const quiet = [
    agent('q', { status: 'completed', startedAt: NOW - 90 * MIN, endedAt: NOW - 80 * MIN }),
    agent('qk', { parentId: 'q', status: 'completed', startedAt: NOW - 89 * MIN, endedAt: NOW - 81 * MIN }),
    ...agents.slice(2),
  ]
  const closedQuiet = mapRows(quiet, {}, 0, mapNow)
  expect([ids(closedQuiet), closedQuiet.folded]).toEqual([['d1', 'd2', 'd3', 'run open'], 3])
  expect(ids(mapRows(quiet, { q: true }, 0, mapNow))[0]).toBe('q open')
  // A branch ends at its last shown agent, not at one folded away.
  expect(mapRows(agents.slice(0, 7), {}, 0, mapNow).shown.at(-1)?.prefix).toBe('└─ ')

  expect(mapSummary(agents)).toEqual({ text: '2 running · 6 finished' })
  expect(mapSummary(agents.filter(a => a.id === 'p' || a.id === 'd1'))).toEqual({ text: 'All 2 finished ✓', tone: 'success' })
  expect(mapSummary([agent('x', { status: 'failed', endedAt: NOW })])).toEqual({ text: '1 finished · 1 failed', tone: 'error' })
  expect(mapSummary([])).toEqual({ text: 'No agents running yet.' })

  // From 960 px the map has a timeline: 55 minutes on 10-minute ticks, the tree in the first 540 px.
  expect(timeline(agents, NOW, 900)).toBe(undefined)
  const tl = timeline(agents, NOW, 1200)
  expect(tl).toEqual({ t0: NOW - 55 * MIN, now: NOW, x0: 568, x1: 1176, step: 10 * MIN })
  const head = rootSvg('Opus 5.5', 1200, true, tl).source
  expect([head.includes('>Timeline</text>'), head.includes('>now</text>'), head.match(/class="tick"/g)?.length]).toEqual([true, true, 6])
  const run = rowSvg(docked.shown.at(-1)!, NOW, 1200, tl).source
  expect([run.match(/height="12"/g)?.length, run.match(/class="tick"/g)?.length, run.includes('width="496"')]).toEqual([1, 6, true])

  expect([viewWidth(70), viewWidth(300), viewWidth(10)]).toEqual([560, 2000, 340])
})

test('finished agents are revealed in pages of twenty', async () => {
  const agents = Array.from({ length: 30 }, (_, i) => agent(`f${i}`, {
    status: 'completed', startedAt: NOW - 60 * MIN, endedAt: NOW - i * MIN,
    ...(i === 5 ? { lastAt: NOW - 55 * MIN, ttl: '1h' as const } : i >= 3 && i < 25 ? { lastAt: NOW - (i + 5) * MIN, ttl: '1h' as const } : {}),
    ...(i >= 25 ? { lastAt: NOW - 2 * 60 * MIN, ttl: '1h' as const } : {}),
  }))
  const counts = (shownBeyond: number) => {
    const { shown, folded } = mapRows(agents, {}, shownBeyond, NOW)
    return [shown.map(r => r.agent.id), folded] as const
  }
  const [shownDefault, foldedDefault] = counts(0)
  expect(warmth(agents[5]!, NOW)?.state).toBe('cooling')
  expect([shownDefault.length, foldedDefault]).toEqual([20, 10])
  expect(shownDefault.slice(0, 4)).toEqual(['f0', 'f1', 'f2', 'f3'])
  expect(shownDefault).toContain('f5')
  expect(counts(5)[0]).toHaveLength(25)
  expect(counts(10)[0]).toHaveLength(30)
})

test('finished agents stay for the session, up to the ones that ended last; running ones always stay', async () => {
  // Ended hours ago, they stay: nothing on the map ages out.
  const day = [agent('run'), ...[1, 2, 3].map(i => agent(`d${i}`, { status: 'completed', endedAt: NOW - i * 60 * MIN }))]
  expect(keepFinished(day)).toBe(day)
  // Past KEEP_FINISHED, the one that ended first goes, wherever it is in the list; the rest keep their order.
  const done = (i: number) => agent(`f${i}`, { status: 'completed', endedAt: NOW - ((i * 7) % KEEP_FINISHED) * MIN - MIN })
  const many = [
    ...Array.from({ length: 250 }, (_, i) => done(i)),
    agent('live'),
    agent('old', { status: 'failed', endedAt: NOW - 1000 * MIN }),
    ...Array.from({ length: KEEP_FINISHED - 250 }, (_, i) => done(250 + i)),
  ]
  expect(keepFinished(many).map(a => a.id)).toEqual(many.filter(a => a.id !== 'old').map(a => a.id))
  // A map that spans days keeps its timeline to 8 ticks, each labelled with its own date.
  const week = agent('week', { status: 'completed', startedAt: NOW - 30 * 24 * 60 * MIN, endedAt: NOW - 29 * 24 * 60 * MIN })
  const tl = timeline([week], NOW, 1200)
  expect(tl !== undefined && (tl.now - tl.t0) / tl.step <= 8).toBe(true)
  const labels = [...rootSvg('Opus 5.5', 1200, true, tl).source.matchAll(/y="38" text-anchor="middle">([^<]+)</g)].map(m => m[1])
  expect([labels.length >= 7, new Set(labels).size === labels.length, labels.every(l => l === 'now' || /^\d{1,2} [A-Z][a-z]{2}$/.test(l ?? ''))]).toEqual([true, true, true])
  // Beside its bar, a guessed end's duration reads ~ as on its card.
  const took = (a: typeof week) => rowSvg(mapRows([a], {}, 0, NOW).shown[0]!, NOW, 1200, tl).source.match(/<rect [^>]*\/><text class="s" [^>]*>([^<]+)</)?.[1]
  expect([took(week), took({ ...week, guessed: true })]).toEqual(['24h 00m', '~24h 00m'])
  // A finished bar keeps its family's colour, faded; a failed one turns red.
  const fill = (a: typeof week) => rowSvg(mapRows([a], {}, 0, NOW).shown[0]!, NOW, 1200, tl).source.match(/<rect x="[^"]*" y="[^"]*" width="[^"]*" height="12" rx="3" fill="([^"]+)"(?: opacity="([^"]+)")?/)?.slice(1)
  expect([fill(week), fill({ ...week, family: 'codex', type: 'Codex' }), fill({ ...week, status: 'failed' }), fill({ ...week, status: 'running', endedAt: undefined })]).toEqual([
    ['#D85A30', '.4'],
    ['#378ADD', '.4'],
    ['#E24B4A', '.75'],
    ['#D85A30', undefined],
  ])
})

test('the row groups running agents by family and model', async () => {
  const all = [agent('a'), agent('b'), agent('c', { family: 'codex', model: 'gpt-6.2-sol' }), agent('d', { status: 'completed' })]
  expect(groups(all).map(g => `${glyphs(g)} ${g.name}`)).toEqual(['●● Sonnet', '■ Sol'])
})

test('activity and wakes', async () => {
  expect(spark([0, 10, 10, 40])).toBe('▃▁█')
  expect(spark([5, 5])).toBe('')
  expect(wakeWhen({ id: '1', schedule: '1 15 5 12 *', recurring: false, prompt: 'x' })).toBe('15:01')
  expect(wakeWhen({ id: '2', schedule: '43 */5 * * *', recurring: true, prompt: 'x' })).toBe('every 5 h at :43')
  expect(wakeWhen({ id: '3', schedule: '7 * * * *', recurring: true, prompt: 'x' })).toBe('every hour at :07')
  expect(wakeWhen({ id: '4', schedule: '57 8 * * *', recurring: true, prompt: 'x' })).toBe('daily at 08:57')
  expect(wakeWhen({ id: '5', schedule: '0 9 * * 1-5', recurring: true, prompt: 'x' })).toBe('0 9 * * 1-5')
})

test('keep warm pings an idle, large, warm cache 3 minutes before it expires, once per expiry, for up to 16 idle hours', () => {
  const big = { ...warm, recacheTokens: 300_000 }
  const idle = { busy: false, pings: 0, idleSince: NOW }
  const plan = warmPlan(big, idle, undefined, NOW)
  expect(plan).toEqual({ at: NOW + 39 * MIN, expiry: NOW + 42 * MIN })
  expect(pingDue(plan, idle, NOW + 38 * MIN)).toBe(false)
  expect(pingDue(plan, idle, NOW + 39 * MIN)).toBe(true)
  expect(pingDue(plan, { ...idle, pingedFor: NOW + 42 * MIN }, NOW + 40 * MIN)).toBe(false)

  // The latest request decides the expiry, in the plan and in what the row shows: here a ping's, then a later one with a shorter lifetime.
  const pinged = { ...idle, renewed: { at: NOW + 39 * MIN, until: NOW + 99 * MIN } }
  expect(warmPlan(big, pinged, undefined, NOW)).toEqual({ at: NOW + 96 * MIN, expiry: NOW + 99 * MIN })
  expect(keptCache(big, pinged)?.expiresAt).toBe(NOW + 99 * MIN)
  expect(keptCache(big, idle)).toBe(big)
  const shorter = { ...big, ttl: '5m' as const, expiresAt: NOW + 46 * MIN }
  expect(keptCache(shorter, pinged)).toBe(shorter)
  const uncached = { ttl: '1h' as const, isWarm: false, recacheTokens: 300_000 }
  expect(keptCache(uncached, pinged)).toBe(uncached)
  expect(warmPlan(uncached, pinged, undefined, NOW + 40 * MIN)).toEqual({ why: 'the cache is cold; the next message warms it' })

  expect(warmPlan(big, { ...idle, busy: true }, undefined, NOW)).toEqual({ why: 'waiting while Claude works' })
  expect(warmPlan(big, { busy: false, pings: 0 }, undefined, NOW)).toEqual({ why: 'starts after Claude replies' })
  expect(warmPlan(warm, idle, 12_000, NOW)).toEqual({ why: 'under 20k tokens, not worth a ping' })
  expect(warmPlan(big, idle, undefined, NOW + 43 * MIN)).toEqual({ why: 'the cache is cold; the next message warms it' })
  expect(warmPlan(big, { ...idle, idleSince: NOW - 16 * 60 * MIN + 39 * MIN }, undefined, NOW)).toEqual({ why: 'paused until your next message: 16 idle hours' })
  expect(warmPlan({ ...big, ttl: '5m', expiresAt: NOW + 4 * MIN }, { ...idle, idleSince: NOW - 57 * MIN }, undefined, NOW)).toEqual({ why: 'paused until your next message: 1 idle hour' })
  expect(warmPlan(big, { ...idle, stopped: 'paused until your next message: two missed pings' }, undefined, NOW)).toEqual({ why: 'paused until your next message: two missed pings' })

  expect(pingHeld({ input_tokens: 30, output_tokens: 2, cache_read_input_tokens: 300_000, cache_creation_input_tokens: 400 })).toBe(true)
  expect(pingHeld({ input_tokens: 30, output_tokens: 2, cache_read_input_tokens: 3_000, cache_creation_input_tokens: 297_000 })).toBe(false)
  expect(pingHeld({ input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 })).toBe(false)
})


test('Antigravity log details are allowlisted, count answered requests and reset on each CRLF startup record', () => {
  const prefix = 'I1208 19:11:43.686350       1 '
  const session = '5b0c3f2e-1d2a-4c5b-9e8f-0a1b2c3d4e5f'
  const start = prefix + 'printmode.go:209] Print mode: starting (promptLength=1, model="gemini-4-neon-xhigh", conversationID="")\r\n'
  const label = prefix + 'model_config_manager.go:379] Propagating selected model override to backend: label="Gemini 4 Carbon (High)"\r\n'
  const request = prefix + 'http_helpers.go:817] POST https://example.com/streamGenerateContent ResponseID: 123\r\n'
  const error = prefix + 'http_helpers.go:817] POST https://example.com/streamGenerateContent retry 429\r\n'
  const first = antigravityLog(start + label + request)
  expect(first).toEqual({ model: 'gemini-4-neon', effort: 'xhigh', session: undefined, resolvedModel: 'gemini-4-neon-xhigh', started: true, requests: 0, activity: 'starting' })
  const log = prefix + 'printmode.go:20] Print mode: conversation=' + session + ', sending message\r\n' + request + error + request + prefix + 'auth.go:2] authenticated successfully as person@example.com'
  expect(antigravityLog(log, first)).toEqual({ ...first, session, sending: true, requests: 2, activity: '2 model requests' })
  expect(antigravityLog(start, antigravityLog(log, first))).toEqual(first)
  const resumed = antigravityLog(start.replace('conversationID=""', 'conversationID="' + session + '"'))
  expect(resumed.session).toBe(session)
  expect(antigravityLog(label)).toEqual({ model: 'gemini-4-carbon', effort: 'high', requests: 0, activity: 'starting' })
})

test('Antigravity shared-log classification requires its candidate and its startup record', () => {
  const prefix = 'I1208 19:11:43.686350       1 '
  const resolver = prefix + 'resolver.go:85] email=person@example.com\n'
  const start = prefix + 'printmode.go:209] Print mode: starting (promptLength=1, model="demo-high", conversationID="")\n'
  expect(sharedLogFamily(resolver + start, false, ['codex', 'antigravity'])).toBe('antigravity')
  expect(sharedLogFamily(resolver, false, ['codex', 'antigravity'])).toBe(undefined)
  expect(sharedLogFamily(resolver + start, false, ['codex', 'claude'])).toBe(undefined)
  expect(sharedLogFamily(resolver + start, true, ['codex', 'claude'])).toBe('claude')
})

test('Antigravity resume uses only the original model ID or the resolved ID, and only explicit effort', () => {
  const session = '5b0c3f2e-1d2a-4c5b-9e8f-0a1b2c3d4e5f'
  const a = agent('agy', { family: 'antigravity', type: 'Antigravity', session, status: 'completed', endedAt: NOW, model: 'demo', effort: 'high', resolvedModel: 'demo-high' })
  const base = 'agy --conversation ' + session
  expect(resumeHint(a)).toBe(base + ' --model demo-high')
  expect(resumeHint({ ...a, launchModel: 'demo-preview', launchEffort: 'high' })).toBe(base + ' --model demo-preview --effort high')
  expect(resumeHint({ ...a, launchModel: 'demo-low', launchEffort: 'high' })).toBe(base + ' --model demo-low --effort high')
  expect(resumeHint({ ...a, resolvedModel: undefined })).toBe(base)
})

test('Antigravity cards and groups use a purple diamond and have no cache tier or warm time', () => {
  const a = agent('agy', { family: 'antigravity', type: 'Antigravity', model: 'gemini-4-neon', effort: 'xhigh', label: 'Review' })
  expect(agentParts(a, NOW).slice(0, 2)).toEqual([{ text: 'Antigravity', tone: 'antigravity' }, { text: 'gemini-4-neon \u00b7 xhigh' }])
  expect(glyphs(groups([a])[0]!)).toBe('\u25c6')
  const row = mapRows([a], {}, 0, NOW).shown[0]!
  const source = rowSvg(row, NOW, 1200, timeline([a], NOW, 1200)).source
  expect(source).toContain('.antigravity{fill:#534AB7}')
  expect(source).toMatch(/@media \(prefers-color-scheme:dark\)\{.*\.antigravity\{fill:#AFA9EC\}/)
  expect(source).toMatch(/<path class="kick"[^>]*fill="#7F77DD"/)
  expect(source).toMatch(/height="12" rx="3" fill="#7F77DD"/)
  const done = { ...a, status: 'completed', endedAt: NOW }
  expect(warmth(done, NOW)).toBe(undefined)
  expect(agentLine(done, NOW)).not.toContain('warm until')
})
