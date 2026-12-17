// The engine's prompt cache figures (its SessionPromptCache), as the cockpit keeps them.
export type CacheFigures = {
  isWarm: boolean
  expiresAt?: number
  ttl: '5m' | '1h'
  lastMissCauses?: string[]
  recacheTokens?: number
}

export type Stretch = {
  idleSince: number
  pings: number
  renewals?: number
  pingUsd?: number
  plannedExpiry?: number
  stopped?: string
  why?: string
}
export type KeptCache = { ttl: CacheFigures['ttl']; expiresAt?: number; requestAt: number; tokens?: number; idleSince?: number; stretch?: Stretch }

export type ReturnStretch = Stretch & { isOn: boolean; tokens?: number; ttl?: CacheFigures['ttl']; expired?: boolean }
export type MainTurn = { turnId: string; stretch?: ReturnStretch; previous?: { index: number; at: number; ttl?: CacheFigures['ttl']; tokens: number } }
export type ResumeCache = { idleSince: number; tokens?: number; expired?: boolean }
export type TokenTotals = { input: number; read: number; write: number; output: number }
export type AgentCost = { usd: number; source: 'engine' | 'list' }
export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'

// One plan usage window (the engine's SessionRateLimit).
export type Limit = { kind: string; percentUsed: number; resetsAt?: string }

// The session's gauges as last read; readPct is the last main turn's share of its prompt read from the cache.
// The context fills contextWindow: the window auto-compact empties, or the model's while it is off; compactAt is
// where auto-compact runs, null when it is off.
export type Gauges = {
  model: string
  cache: CacheFigures | null
  keptCache?: KeptCache
  readPct?: number
  contextTokens?: number
  contextWindow?: number
  compactAt?: number | null
  limits: Limit[]
}

// Keep warm in this session: whether Claude is working, since when it sits idle, the pings of this idle stretch,
// the last ping that renewed the cache (its start and the expiry it set), the expiry already pinged for, whether the last ping missed, and why it stopped.
export type Warm = { busy: boolean; idleSince?: number; pings: number; renewed?: { at: number; until: number }; pingedFor?: number; waitingForTurn?: true; missed?: boolean; stopped?: string; why?: string; compactedAt?: number }

// One agent on the map: a Claude subagent from the engine's list, or a Codex run Claude started in a shell.
export type Agent = {
  id: string
  parentId?: string
  family: 'claude' | 'codex' | 'antigravity'
  type: string
  model?: string
  effort?: string
  label: string
  status: string
  startedAt: number
  endedAt?: number
  samples: number[]
  // A background Codex run: its task, its output file, what it is doing now, how it ended.
  taskId?: string
  // An Antigravity run reads only its named log and keeps no raw log text.
  logPath?: string
  launchModel?: string
  launchEffort?: string
  launchSession?: string
  sandbox?: SandboxMode
  bypassSandbox?: true
  approveForMe?: true
  resumeSession?: string
  resolvedModel?: string
  logShared?: true
  outputPath?: string
  // A tee also writes to the task's own output; keep its named file for writer comparisons.
  callOutputPath?: string
  // A tee's named file has another writer; its separate call output can still be read.
  outputFileShared?: true
  outputSize?: number
  // An appended file's size before the call (or when a new launcher is first read).
  outputFrom?: number
  // The fingerprint of the last (up to 64) bytes preceding that offset, to detect a rewritten log.
  outputMark?: string
  // The fingerprint of the first (up to 512) bytes, bounded by that offset, including the previous header.
  outputHeadMark?: string
  // The run's stream reaches the call's own output.
  toCall?: true
  // More than one run writes this stream: do not read its header or activity.
  outputShared?: true
  // A run in a branch of the command that may not run (an if/else, a case arm): hidden until its output file is
  // written during the call, and dropped if the call ends without that.
  conditional?: true
  activity?: string
  exitCode?: number
  // Its end is a guess, shown with ~: a run's from a turn's close, which no longer listed its task (the task's own
  // notice replaces it); a subagent's from its last request, when the map first saw it already ended.
  guessed?: true
  // What resumes a run (its session id) and whether its launch kept none; when its last model request began, the
  // cache tier that request wrote and its context; the model a Codex launch asked for where its header names another.
  session?: string
  // The session file its CLI writes, found by its session id, with that file's size when last read.
  sessionPath?: string
  sessionSize?: number
  // One of several runs of its family that one call starts: they share the call's start and end, so no record in a
  // session file can be tied to one of them, and none is read.
  shared?: true
  resumable?: false
  lastAt?: number
  ttl?: '5m' | '1h'
  contextTokens?: number
  tokens?: TokenTotals
  cost?: AgentCost
  asked?: string
}

export type KeptCard = Pick<Agent, 'id' | 'parentId' | 'family' | 'type' | 'model' | 'effort' | 'label' | 'status'
  | 'startedAt' | 'endedAt' | 'guessed' | 'lastAt' | 'ttl' | 'contextTokens' | 'session' | 'resumable'
  | 'exitCode' | 'asked' | 'launchModel' | 'launchEffort' | 'resolvedModel' | 'tokens' | 'cost'
  | 'sandbox' | 'bypassSandbox' | 'approveForMe' | 'resumeSession'> & { open?: boolean }
export type KeptMap = { entries: KeptCard[]; finishedShown: number }

// A scheduled wake of this session: a cron task or a one-shot wakeup.
export type Wake = { id: string; schedule: string; recurring: boolean; prompt: string }

declare module 'claude-code' {
  interface PluginState {
    cockpit: {
      gauges: Gauges | null
      // The main session's effort for its current turn, as the engine's hooks report it.
      effort: string | null
      agents: Agent[]
      runs: Agent[]
      wakes: Wake[]
      minute: number
      warnedFor: number | null
      warm: Warm
      // The computer's keep-warm switch (kept in $.store), mirrored here so the row and the pane redraw.
      keepWarm: boolean
      // The map's agents the person opened (true) or closed (false); one not here is open while it or one below it runs.
      opened: Record<string, boolean>
      // How many finished agents beyond the three newest the map shows.
      finishedShown: number
      keptMap: KeptMap
      keptCache: KeptCache
      resumeCache: ResumeCache | null
      mainTurn: MainTurn | null
      history: Agent[]
    }
  }
}
