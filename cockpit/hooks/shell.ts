import type { SandboxMode } from '../types'

// A Codex or Claude CLI run found in a command: what its line says, and the file its output goes to.
export type Found = { family: 'codex' | 'claude' | 'antigravity'; log?: string; launchModel?: string; launchEffort?: string; model?: string; effort?: string; name?: string; output?: string; append?: true; toCall?: true; session?: string; resumable?: false; conditional?: true; resumeSession?: string; sandbox?: SandboxMode; bypassSandbox?: true; approveForMe?: true }
export type Launchers = ReadonlyMap<string, Found['family']>

export function parseLaunchers(value: unknown): Launchers {
  const launchers = new Map<string, Found['family']>()
  if (typeof value !== 'string') return launchers
  for (const entry of value.split(',')) {
    const [name, family, extra] = entry.split('=').map(part => part.trim())
    if (!name || extra !== undefined || name === '.' || name === '..' || /[\\/\u0000-\u001f]/.test(name)) continue
    if (family === 'codex' || family === 'claude' || family === 'antigravity') launchers.set(name.toLowerCase(), family)
  }
  return launchers
}
// A session id as the CLIs write one.
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
type Read = (path: string) => Promise<string | undefined>
export type Shell = 'Bash' | 'PowerShell'
type Dialect = Shell | 'Batch'
// Null is known unset; a missing entry may come from the environment.
type Vars = Record<string, string | null>
// True is exported, false is known absent from the environment (even after a local assignment).
type Exports = Record<string, boolean>
// unsure: text whose words the reader cannot split as its shell does (a batch file, or one with a CR, which bash keeps
// in a word), so it finds no call for help in it.
// allexport: Bash's set -a, which exports every later assignment; null is unknown, after a branch that may have set it.
type Ctx = { cwd: string | undefined; vars: Vars; exported: Exports; allexport?: boolean | null; args?: string[]; depth: number; reads: { left: number }; unsure: boolean; shell: Dialect; launchers?: Launchers }

// shortcut: a small reader of shell text, enough for scripts that call scripts that run codex or claude; eval,
// functions and loops over files are not followed. Upgrade only if a real launcher goes unseen.
const DEPTH = 4
const READS = 12

// Whether the character at j is escaped: an odd run of backslashes before it (\\ is one literal backslash).
const isEscaped = (s: string, j: number) => {
  let n = 0
  while (s[j - 1 - n] === '\\') n++
  return n % 2 === 1
}
const psEscape = (s: string, i: number, q: string | null, shell: Dialect) =>
  shell === 'PowerShell' && q !== "'" && s[i] === '\x60' && s[i + 1] !== undefined && s[i + 1] !== '\n'

// The text with what is inside quotes blanked out, so separators, pipes and redirects are found only outside quotes.
export function bare(s: string, shell: Dialect = 'Bash'): string {
  let out = ''
  let q: string | null = null
  for (let i = 0; i < s.length; i++) {
    const c = s[i] ?? ''
    if (psEscape(s, i, q, shell)) {
      out += '__'
      i++
      continue
    }
    if (q === null) {
      if ((c === '"' || c === "'") && (shell === 'PowerShell' || !isEscaped(s, i))) q = c
      out += c
    } else if (c === q && !(shell !== 'PowerShell' && q === '"' && isEscaped(s, i))) {
      q = null
      out += c
    } else out += '_'
  }
  return out
}

// Shell text without its comments and heredoc bodies: a heredoc is data fed to a program, not commands. Quotes are
// followed across lines, so a quoted # or << is text; a heredoc ends at a line that is exactly its word (tabs before
// it allowed for <<-).
function code(text: string, shell: Dialect = 'Bash'): string {
  const lines = text.split('\n')
  const kept: string[] = []
  let q: string | null = null
  const opened: boolean[] = [] // per open paren: does it open a substitution ($( <( >( ) rather than a group?
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i] ?? ''
    let end = line.length
    let mask = ''
    // Where this line's last ) closing a group stands.
    let groupEnd = -1
    for (let k = 0; k < line.length; k++) {
      const c = line[k] ?? ''
      if (psEscape(line, k, q, shell)) {
        mask += '__'
        k++
        continue
      }
      if (shell === 'Bash' && c === '\\' && k === line.length - 1 && q !== "'" && !isEscaped(line, k) && i + 1 < lines.length) {
        line = line.slice(0, k) + (lines[++i] ?? '')
        end = line.length
        k--
        continue
      }
      // A # that starts a word: after an unescaped space or operator, or a group's ), as in `true;# note` or
      // `(true)# note`. Not after the ) of a substitution inside a word, as in $(pwd)#x, nor an escaped one, as in x\)#y.
      const prev = (shell === 'PowerShell' ? mask[k - 1] : line[k - 1]) ?? ''
      if (q === null && c === '#' && (k === 0 || (/[\s;&|(<>]/.test(prev) && !isEscaped(line, k - 1)) || groupEnd === k - 1)) {
        end = k
        break
      }
      if (q === null) {
        if ((c === '"' || c === "'") && (shell === 'PowerShell' || !isEscaped(line, k))) q = c
        else if (c === '(' && !isEscaped(line, k)) opened.push(/[$<>]/.test(prev))
        else if (c === ')' && !isEscaped(line, k) && !(opened.pop() ?? false)) groupEnd = k
        mask += c
      } else if (c === q && !(shell !== 'PowerShell' && q === '"' && isEscaped(line, k))) {
        q = null
        mask += c
      } else mask += '_'
    }
    kept.push(line.slice(0, end).replace(/\r$/, ''))
    if (q !== null) continue
    const at = mask.search(/(?<!<)<<(?!<)/)
    const m = at === -1 ? null : /^<<(-?)\s*(?:'([^']*)'|"([^"]*)"|\\?([^\s'"<>|&;()]+))/.exec(line.slice(at))
    const tag = m?.[2] ?? m?.[3] ?? m?.[4]
    if (!m || !tag) continue
    const isEnd = (l: string) => (m[1] === '-' ? l.replace(/^\t+/, '') : l).replace(/\r$/, '') === tag
    while (i + 1 < lines.length && !isEnd(lines[i + 1] ?? '')) i++
    i++
  }
  return kept.join('\n')
}

// A statement or stage without the spaces, tabs and newlines around it; other whitespace is part of a word.
const strip = (s: string) => s.replace(/^[ \t\n]+|[ \t\n]+$/g, '')

// Shell text split into statements at newlines, `;`, `&&`, `||` and a lone `&`, outside quotes.
export const statements = (text: string) => split(code(text)).map(s => s.raw)
const PS_BRANCH = /^(?:if|elseif|else|switch)(?=\s|[({]|$)/i
type Statement = { raw: string; background: boolean; list: number }
function split(src: string, shell: Dialect = 'Bash', branches = false): Statement[] {
  const m = bare(src, shell)
  const out: Statement[] = []
  let listStart = 0
  let afterAndOr = false
  const push = (raw: string) => { if (strip(raw)) out.push({ raw: strip(raw), background: false, list: listStart }) }
  const finishList = (background = false) => {
    if (background) for (const statement of out.slice(listStart)) statement.background = true
    listStart = out.length
    afterAndOr = false
  }
  let from = 0
  let variableBrace = false
  let psBlocks = 0
  let psBranch = false
  for (let i = 0; i < m.length; i++) {
    const c = m[i]
    const isAmp = c === '&' && m[i - 1] !== '>' && m[i + 1] !== '>' && !(shell === 'Bash' && m[i - 1] === '|')
    if (branches && shell === 'PowerShell') {
      if (c === '{' && m[i - 1] === '$') variableBrace = true
      else if (c === '}' && variableBrace) variableBrace = false
      else if ((c === '{' && (psBranch || psBlocks > 0 || PS_BRANCH.test(strip(m.slice(from, i))))) || (c === '}' && psBlocks > 0)) {
        psBlocks += c === '{' ? 1 : -1
        psBranch = false
        push(src.slice(from, i)); finishList(); push(c); finishList()
        from = i + 1
        continue
      }
    }
    if (branches && shell === 'Bash' && c === ';' && /[;&]/.test(m[i + 1] ?? '')) {
      const end = i + (m.slice(i, i + 3) === ';;&' ? 3 : 2)
      push(src.slice(from, i)); finishList(); push(src.slice(i, end)); finishList()
      i = end - 1
      from = end
      continue
    }
    if (c === '\n' || c === ';' || isAmp || (c === '|' && m[i + 1] === '|')) {
      if (branches && shell === 'PowerShell' && PS_BRANCH.test(strip(m.slice(from, i)))) psBranch = true
      const raw = src.slice(from, i)
      push(raw)
      const andOr = (c === '&' || c === '|') && m[i + 1] === c
      if (andOr) afterAndOr = true
      else if (!(c === '\n' && afterAndOr && !strip(raw))) finishList(shell === 'Bash' && isAmp)
      if (m[i + 1] === c && c !== '\n') i++
      from = i + 1
    }
  }
  push(src.slice(from))
  return out
}

// Keep branch boundaries before splitting pipelines (a case pattern can itself contain |).
function* branchStatements(src: string, ctx: Ctx, bodies: { group: boolean }[]): Generator<Statement & { conditional: boolean }> {
  const shell = ctx.shell
  type State = { before?: Pick<Ctx, 'cwd' | 'vars' | 'exported' | 'allexport'>; cwdChanged: boolean; allexportChanged: boolean; changed: Set<string>; exportsChanged: Set<string> }
  const state = (): State => ({ cwdChanged: false, allexportChanged: false, changed: new Set(), exportsChanged: new Set() })
  const start = (s: State) => { s.before = { cwd: ctx.cwd, vars: { ...ctx.vars }, exported: { ...ctx.exported }, allexport: ctx.allexport } }
  const endArm = (s: State) => {
    if (!s.before) return
    s.cwdChanged ||= ctx.cwd !== s.before.cwd
    s.allexportChanged ||= ctx.allexport !== s.before.allexport
    ctx.allexport = s.before.allexport
    for (const key of new Set([...Object.keys(ctx.vars), ...Object.keys(s.before.vars)]))
      if (variable(ctx.vars, key) !== variable(s.before.vars, key)) s.changed.add(key)
    for (const key of new Set([...Object.keys(ctx.exported), ...Object.keys(s.before.exported)]))
      if (variable(ctx.exported, key) !== variable(s.before.exported, key)) s.exportsChanged.add(key)
    ctx.cwd = s.before.cwd
    ctx.vars = s.before.vars
    ctx.exported = s.before.exported
    s.before = undefined
  }
  const finish = (s: State) => {
    endArm(s)
    if (s.cwdChanged) ctx.cwd = undefined
    if (s.allexportChanged) ctx.allexport = null
    for (const key of s.changed) delete ctx.vars[key]
    for (const key of s.exportsChanged) delete ctx.exported[key]
  }
  const blocks: { kind: 'if' | 'case' | 'switch' | 'brace'; branch: boolean; state?: State; pattern?: boolean; header?: boolean }[] = []
  let nextBrace = ''
  let pending: State | undefined
  let nextState: State | undefined
  for (let { raw, background, list } of split(src, shell, true)) {
    if (shell === 'PowerShell') {
      if (pending) {
        if (/^(?:elseif|else)\b/i.test(raw)) nextState = pending
        else finish(pending)
        pending = undefined
      }
      if (raw === '{') {
        const kind = nextBrace === 'switch' ? 'switch' : nextBrace ? 'if' : 'brace'
        const top = blocks.at(-1)
        const s = kind !== 'brace' ? nextState ?? state() : top?.kind === 'switch' ? top.state : undefined
        if (s && kind !== 'switch') start(s)
        blocks.push({ kind, branch: Boolean(nextBrace), state: s })
        nextBrace = ''
        nextState = undefined
        continue
      }
      if (raw === '}') {
        const top = blocks.pop()
        if (top?.state) {
          if (top.kind === 'switch') finish(top.state)
          else {
            endArm(top.state)
            if (top.kind === 'if') pending = top.state
          }
        }
        continue
      }
      nextBrace = PS_BRANCH.exec(raw)?.[0].toLowerCase() ?? nextBrace
    } else if (shell === 'Bash') {
      while (raw) {
        const top = blocks.at(-1)
        const keyword = /^(if|elif|then|else|fi|case|esac)(?=\s|$)/.exec(raw)?.[0]
        if ((keyword === 'fi' && top?.kind === 'if') || (keyword === 'esac' && top?.kind === 'case')) {
          if (top.state) finish(top.state)
          blocks.pop()
          raw = strip(raw.slice(keyword.length))
        } else if (top?.kind === 'case' && top.header) {
          const end = /(?:^|\s)in(?=\s|$)/.exec(bare(raw, shell))
          // A substitution in the selector runs before any arm is chosen.
          const selector = strip(raw.slice(0, end?.index ?? raw.length))
          if (selector) yield { raw: `case ${selector}`, background: false, list, conditional: blocks.some(b => b.branch) }
          if (!end) { raw = ''; break }
          top.header = false
          raw = strip(raw.slice(end.index + end[0].length))
        } else if (top?.kind === 'case' && /^(?:;;|;&|;;&)$/.test(raw)) {
          if (top.state) endArm(top.state)
          top.branch = false
          top.pattern = true
          raw = ''
        } else if (top?.kind === 'case' && top.pattern) {
          // An optional leading (pattern) may already have been lifted as a group. It is a label, not a command.
          const label = /^\u0001(\d+)\u0001/.exec(raw)
          const end = label && bodies[Number(label[1])]?.group ? label[0].length - 1 : (Array.from(bare(raw, shell).matchAll(/\)/g)).find(m => !isEscaped(raw, m.index))?.index ?? -1)
          if (end === -1) { raw = ''; break }
          if (top.state) start(top.state)
          top.branch = true
          top.pattern = false
          raw = strip(raw.slice(end + 1))
        } else if (keyword === 'if') {
          blocks.push({ kind: 'if', branch: false, state: state() })
          raw = strip(raw.slice(keyword.length))
        } else if (top?.kind === 'if' && (keyword === 'then' || keyword === 'else' || keyword === 'elif')) {
          if (top.state) {
            endArm(top.state)
            if (keyword !== 'elif') start(top.state)
          }
          top.branch = true
          raw = strip(raw.slice(keyword.length))
        } else if (keyword === 'case') {
          blocks.push({ kind: 'case', branch: false, pattern: true, header: true, state: state() })
          raw = strip(raw.slice(keyword.length))
        } else break
      }
    }
    if (raw) yield { raw, background, list, conditional: blocks.some(b => b.branch) || (shell === 'PowerShell' && /^elseif\b/i.test(raw)) }
  }
  if (pending) finish(pending)
}

// Shell groups and substitutions outside quotes: a ( … ) group where a command starts, and the substitutions $( … ), <( … )
// and >( … ). Each is lifted out and leaves a placeholder word where it stood, so `claude $(cat p) -p` keeps its -p;
// its body is read on its own. A ( after a word, as in Foo('x') or arr=(a b), stays.
const MARK = '\u0001'
const MARKED = /\u0001(\d+)\u0001/g
function lift(src: string, shell: Dialect): { text: string; bodies: { text: string; group: boolean; brace?: true }[] } {
  const m = bare(src, shell)
  const bodies: { text: string; group: boolean; brace?: true }[] = []
  let text = ''
  for (let i = 0; i < src.length; i++) {
    const isSub = m[i] === '(' && /[$<>]/.test(m[i - 1] ?? '')
    // Where a command starts: after an operator, a reserved word that takes one, { or !.
    const before = m.slice(Math.max(0, i - 80), i)
    const brace = shell === 'Bash' && m[i] === '{' && !isEscaped(src, i) && /[ \t\n]/.test(m[i + 1] ?? '') && (/(?:^|[;&|\n(]|\b(?:if|elif|then|else|do|while|until|time))\s*$/.test(before))
    const isGroup = m[i] === '(' && (/(?:^|[;&|\n(]|(?:^|\s)[{!]|\b(?:if|elif|then|else|do|while|until|time))\s*$/.test(before) || (shell === 'PowerShell' && /\b(?:if|elseif|switch)\s*$/i.test(before)))
    let k = i
    if (isSub || isGroup || brace)
      for (let depth = 0; k < src.length; k++) {
        if (brace) {
          if (m[k] === '{' && (k === i || /[\s;&|()]/.test(m[k - 1] ?? '')) && /\s/.test(m[k + 1] ?? '')) depth++
          else if (m[k] === '}' && /[;\n&]\s*$/.test(m.slice(i + 1, k)) && /[\s;&|<>)]|^$/.test(m[k + 1] ?? '') && --depth === 0) break
        } else if (m[k] === '(') depth++
        else if (m[k] === ')' && --depth === 0) break
      }
    if (k === i || k >= src.length) {
      text += src[i]
      continue
    }
    bodies.push({ text: src.slice(i + 1, k), group: !isSub, ...(brace ? { brace: true as const } : {}) })
    const mark = `${MARK}${bodies.length - 1}${MARK}`
    text = isSub ? text.slice(0, -1) + mark : `${text} ${mark} `
    i = k
  }
  return { text, bodies }
}

// A statement's pipeline stages: each runs a program of its own.
type Pipe = '|' | '|&' | undefined
const stages = (s: string, shell: Dialect) => {
  const m = bare(s, shell)
  const out: { part: string; pipe: Pipe }[] = []
  let from = 0
  for (let i = 0; i < m.length; i++) {
    if (m[i] !== '|') continue
    const pipe = shell === 'Bash' && m[i + 1] === '&' ? '|&' : '|'
    out.push({ part: strip(s.slice(from, i)), pipe })
    if (pipe === '|&') i++
    from = i + 1
  }
  out.push({ part: strip(s.slice(from)), pipe: undefined })
  return out.filter(s => s.part)
}

// A statement's words with quotes taken off (an escaped quote inside double quotes kept).
export function words(s: string, shell: Dialect = 'Bash', vars?: Vars, bash?: Pick<Ctx, 'vars' | 'args'>): string[] {
  const out: string[] = []
  let cur = ''
  let segment = ''
  let q: string | null = null
  let isWord = false
  // Expand a quoted or unquoted segment without splitting its substituted value.
  const flush = () => {
    cur += q === "'" ? segment : bash ? expand(segment, bash.vars, bash.args) : shell === 'PowerShell' && vars ? psFill(segment, vars) : segment
    segment = ''
  }
  for (let i = 0; i < s.length; i++) {
    const c = s[i] ?? ''
    if (bash && c === '\\' && q !== "'" && s[i + 1] !== undefined && (q === null || /[$"\\\x60]/.test(s[i + 1] ?? ''))) {
      flush()
      cur += s[++i]
      isWord = true
      continue
    }
    if (psEscape(s, i, q, shell)) {
      flush()
      const escaped = s[++i] ?? ''
      cur += /[0abefnrtuv]/.test(escaped) ? c + escaped : escaped
      isWord = true
      continue
    }
    if (q !== null) {
      if (shell === 'PowerShell' && c === q && s[i + 1] === q) {
        segment += q
        i++
        continue
      }
      if (shell !== 'PowerShell' && q === '"' && c === '\\' && s[i + 1] === '"') continue
      if (c === q && !(shell !== 'PowerShell' && q === '"' && s[i - 1] === '\\')) {
        flush()
        q = null
      } else segment += c
      continue
    }
    if (c === '"' || c === "'") {
      flush()
      q = c
      isWord = true
    } else if (/\s/.test(c)) {
      flush()
      if (isWord) out.push(cur)
      cur = ''
      isWord = false
    } else {
      segment += c
      isWord = true
    }
  }
  flush()
  if (isWord) out.push(cur)
  return out
}

// $name, ${name}, ${name:-default}, $1…$9 and "$@" from the script's own variables and arguments.
export function expand(s: string, vars: Vars, args?: string[]): string {
  return s
    .replace(/"\$[@*]"|\$[@*]/g, raw => args === undefined ? raw : args.map(a => (/\s/.test(a) ? `"${a}"` : a)).join(' '))
    .replace(/\$\{(\w+)(?:(:?[-?=+])([^}]*))?\}|\$(\w+)/g, (raw, braced?: string, op?: string, fallback?: string, plainName?: string) => {
      const k = braced ?? plainName ?? ''
      const positional = /^\d+$/.test(k)
      const v = positional ? args === undefined || k === '0' ? undefined : args[Number(k) - 1] ?? null : variable(vars, k)
      if (v === undefined || (v !== null && /[$\x60\u0001]/.test(v))) return raw
      const missing = v === null || (op?.startsWith(':') && v === '')
      if (!op) return v ?? ''
      if (op?.endsWith('-')) return missing ? fallback ?? raw : v ?? raw
      if (op?.endsWith('+')) return missing ? '' : fallback ?? raw
      if (op?.endsWith('=') && missing && !positional && fallback !== undefined) {
        vars[k] = fallback
        return fallback
      }
      return missing ? raw : v ?? raw
    })
}

// A path as this computer reads it: Git Bash's /d/x is D:/x; a relative one is taken from the working folder.
export function resolve(path: string, cwd: string): string
export function resolve(path: string, cwd: string | undefined): string | undefined
export function resolve(path: string, cwd: string | undefined): string | undefined {
  const p = path.replace(/\\/g, '/')
  const drive = /^\/([a-zA-Z])(\/.*)?$/.exec(p)
  if (drive) return `${(drive[1] ?? '').toUpperCase()}:${drive[2] ?? '/'}`
  if (/^[a-zA-Z]:\//.test(p) || p.startsWith('/')) return p
  if (cwd === undefined) return undefined
  const parts = `${cwd.replace(/\\/g, '/').replace(/\/$/, '')}/${p}`.split('/')
  return parts.filter((x, i) => x !== '.' && !(x === '' && i > 0)).join('/')
}

// File identity for comparisons: keep the spelling used for reads, but collapse lexical aliases.
export function outputKey(path: string): string {
  const p = path.replace(/\\/g, '/').replace(/^[a-z]:/, d => d.toUpperCase())
  const root = /^(?:[A-Z]:\/|\/\/[^/]+\/[^/]+\/?|\/)/.exec(p)?.[0] ?? ''
  const parts: string[] = []
  for (const part of p.slice(root.length).split('/')) {
    if (!part || part === '.') continue
    if (part === '..' && parts.length && parts.at(-1) !== '..') parts.pop()
    else if (part !== '..' || !root) parts.push(part)
  }
  return root + parts.join('/')
}

const psVariable = /\$\{(\w+)\}|\$(\w+)(?![\w:])/g
const variable = <T>(vars: Record<string, T>, key: string) => Object.prototype.hasOwnProperty.call(vars, key) ? vars[key] : undefined
const exportMarks = (vars: Vars): Exports => Object.fromEntries(Object.entries(vars).map(([key, value]) => [key, value !== null]))
function childVars(ctx: Ctx): Vars {
  if (ctx.shell !== 'Bash') return { ...ctx.vars }
  const vars: Vars = {}
  for (const [key, exported] of Object.entries(ctx.exported)) {
    const value = exported ? variable(ctx.vars, key) : null
    if (value !== undefined) vars[key] = value
  }
  return vars
}
const psFill = (s: string, vars: Vars) =>
  s.replace(psVariable, (v, braced, name) => variable(vars, (braced ?? name).toLowerCase()) ?? v)

type Argument = { raw: string; value: string }
const single = (raw: string) => /^'[^']*'$/.test(raw)
const rawWords = (s: string, shell: Dialect) => Array.from(bare(s, shell).matchAll(/\S+/g), m => s.slice(m.index, m.index + m[0].length))
function argumentsOf(raw: string[], ctx: Ctx, fill = true): Argument[] {
  return raw.flatMap(s => words(fill && ctx.shell !== 'PowerShell' && !single(s) ? expand(s, ctx.vars, ctx.args) : s, ctx.shell, fill ? ctx.vars : undefined).map(value => ({ raw: s, value })))
}

// Only a known literal or resolved operand can name a file or folder.
function knownPath(arg: Argument | undefined, ctx: Ctx, redirect = false): string | undefined {
  if (!arg) return undefined
  const { raw, value: path } = arg
  const literal = single(raw)
  const quoted = literal || /^"[^"]*"$/.test(raw)
  if (!path || /[\u0001\r\n]/.test(path) || /^[-~(]|^[a-zA-Z]:(?![\\/])/.test(path)) return undefined
  if (!literal && ctx.shell === 'PowerShell' && /\x60/.test(raw)) return undefined
  if ((!literal && /[$\x60]/.test(path)) || (ctx.shell === 'Batch' && /%/.test(path))) return undefined
  if (!quoted && /[*?[\]]/.test(path)) return undefined
  if (redirect && (!quoted && /['"]/.test(raw) || (!literal && ctx.shell !== 'PowerShell' && ((!quoted && /\\/.test(raw)) || /\\[$"\x60\\]/.test(raw) || /\$[@*]/.test(raw))) || path === '/dev/null' || /^\$null$/i.test(path))) return undefined
  return resolve(path, ctx.cwd)
}

type Redirect = { fd: string; raw: string; merge?: string; input?: boolean; append?: boolean }
type Lexed = { args: string[]; redirects: Redirect[] }

// PowerShell ends a leading quoted argument before a redirect, but not an unquoted word containing >.
function psStage(s: string): Lexed {
  const mask = bare(s, 'PowerShell')
  const result: Lexed = { args: [], redirects: [] }
  const op = /^([0123456*]?)(>>?)(?:&([^\s;|<>]*))?/
  let i = 0
  const space = () => { while (i < s.length && /\s/.test(mask[i] ?? '')) i++ }
  const word = () => {
    const start = i
    const q = mask[i]
    if (q === "'" || q === '"') {
      let end = mask.indexOf(q, i + 1)
      while (end !== -1 && mask[end + 1] === q) end = mask.indexOf(q, end + 2)
      if (end !== -1 && op.test(mask.slice(end + 1))) {
        i = end + 1
        return s.slice(start, i)
      }
    }
    while (i < s.length && !/\s/.test(mask[i] ?? '')) i++
    return s.slice(start, i)
  }
  while (i < s.length) {
    space()
    if (i >= s.length) break
    const m = op.exec(mask.slice(i))
    if (!m) {
      result.args.push(word())
      continue
    }
    i += m[0].length
    space()
    const raw = m[3] !== undefined || op.test(mask.slice(i)) ? '' : word()
    result.redirects.push({ fd: m[1] ?? '', raw, merge: m[3], append: m[2] === '>>' })
  }
  return result
}

function lexStage(s: string, shell: Dialect): Lexed {
  if (shell === 'PowerShell') return psStage(s)
  const mask = bare(s, shell).replace(/\$\{[^}]*\}/g, m => '_'.repeat(m.length))
  const result: Lexed = { args: [], redirects: [] }
  let text = s
  for (const m of mask.matchAll(/(?:(?<![^\s;|&()])[0123456]|&)?(?:>>?|<<<?|<)(?:&[^\s;|<>]*|\s*[^\s;&|<>]*)/g)) {
    const op = /^(.*?)(>>?|<<<?|<)/.exec(m[0])
    if (!op || isEscaped(s, m.index)) continue
    const rest = m[0].slice(op[0].length)
    const raw = s.slice(m.index + op[0].length, m.index + m[0].length).trim()
    result.redirects.push({ fd: op[1] ?? '', raw, merge: rest.startsWith('&') ? rest.slice(1) : undefined, input: op[2]?.startsWith('<'), append: op[2] === '>>' })
    text = text.slice(0, m.index) + ' '.repeat(m[0].length) + text.slice(m.index + m[0].length)
  }
  result.args = rawWords(text, shell)
  return result
}

// Until a caller supplies a file, 1 and 2 stand for its inherited stdout and stderr.
type FileDestination = { path: string; append?: true; forward?: Destination }
type Destination = FileDestination | 1 | 2 | undefined
type Located = Omit<Found, 'output' | 'append' | 'toCall'> & { output?: Destination }
type Streams = [Destination, Destination]
function redirects(items: Redirect[], ctx: Ctx, pipe: Pipe, piped?: Destination): Streams {
  const streams: Streams = [pipe ? piped : 1, 2]
  let merge = false
  for (const item of items) {
    if (item.input) continue
    const { fd, raw, merge: to } = item
    const args = to === undefined ? argumentsOf([raw], ctx) : []
    const path = args.length === 1 ? knownPath(args[0], ctx, true) : undefined
    const dest: Destination = to !== undefined ? to === '1' ? streams[0] : to === '2' ? streams[1] : undefined : path === undefined ? undefined : fileDestination(path, item.append === true)
    if (fd === '&' || (ctx.shell === 'PowerShell' && fd === '*')) {
      streams[0] = streams[1] = dest
      merge = false
    } else if (fd === '2') {
      streams[1] = dest
      merge = ctx.shell === 'PowerShell' && to === '1'
    } else if (fd === '' || fd === '1') streams[0] = dest
  }
  // PowerShell merges into the final success stream; Bash's pipe-and merges after explicit redirects.
  if (merge || pipe === '|&') streams[1] = streams[0]
  return streams
}
function fileDestination(path: string, append: boolean): FileDestination {
  return { path, ...(append ? { append: true as const } : {}) }
}
const inherited = (output: Destination, streams?: Streams): Destination =>
  typeof output === 'number' ? streams?.[output - 1] : output?.forward !== undefined ? { ...output, forward: inherited(output.forward, streams) } : output
const toCall = (output: Destination): boolean => typeof output === 'number' || (typeof output === 'object' && toCall(output.forward))

// A copying stage's stdout and, for tee, its first file operand.
function forwardedOutput(next: { part: string; pipe: Pipe } | undefined, ctx: Ctx): Destination {
  if (!next) return undefined
  const lexed = lexStage(next.part, ctx.shell)
  if (lexed.redirects.some(r => r.input)) return undefined
  const name = argumentsOf(lexed.args.slice(0, 1), ctx, false)[0]?.value
  const tee = ctx.shell === 'PowerShell' ? /^(?:tee|Tee-Object)$/i.test(name ?? '') : ctx.shell === 'Bash' && name === 'tee'
  const cat = ctx.shell === 'Bash' && name === 'cat'
  if (!tee && !cat) return undefined
  const copy = { ...ctx, vars: { ...ctx.vars } }
  const args = argumentsOf(lexed.args.slice(1), copy)
  if (cat) {
    const at = args.findIndex(a => a.value === '--')
    if (args.some((a, i) => a.value !== '-' && !(i === at || (a.value === '-u' && (at === -1 || i < at))))) return undefined
  }
  const stdout = redirects(lexed.redirects, copy, next.pipe)[0]
  if (cat) return stdout
  let file: Argument | undefined
  let append = false
  if (ctx.shell === 'PowerShell') {
    if (args.some(a => /^-Variable$/i.test(a.value))) return stdout
    const at = args.findIndex(a => /^-(?:FilePath|LiteralPath)$/i.test(a.value))
    if (at !== -1) file = args[at + 1]
    else for (let i = 0; i < args.length; i++) {
      const arg = args[i]
      if (!arg) continue
      // Only separate-valued parameters consume the next word; -Name:value already carries its value.
      if (/^-(?:Encoding|ErrorAction|WarningAction|InformationAction|ErrorVariable|WarningVariable|InformationVariable|OutVariable|OutBuffer|PipelineVariable|InputObject|ea|wa|infa|ev|wv|iv|ov|ob|pv)$/i.test(arg.value)) i++
      else if (!arg.value.startsWith('-')) { file = arg; break }
    }
    append = args.some(a => /^-Append$/i.test(a.value))
  } else {
    const at = args.findIndex(a => a.value === '--')
    const options = at < 0 ? args : args.slice(0, at)
    file = options.find(a => !a.value.startsWith('-') || a.value === '-') ?? (at < 0 ? undefined : args[at + 1])
    append = options.some(a => a.value === '--append' || /^-[aip]*a[aip]*$/.test(a.value))
  }
  const path = knownPath(file, copy, true)
  if (path === undefined) return stdout
  return { ...fileDestination(path, append), forward: stdout }
}
// A file's name without its folder and extension: a run's name from the file it writes.
export const stem = (path?: string) => path?.split('/').pop()?.replace(/\.[^.]+$/, '')
// A script by its extension, or a ./name with none (a shebang launcher; a binary one is skipped once read).
const isScript = (w?: string) => w !== undefined && (/\.(?:sh|bash|ps1|cmd|bat)$/i.test(w) || /^\.\/(?:[^/]+\/)*[^./]+$/.test(w))
// Words before the program a statement starts: runners and their `--`, and the shell's keywords that open a block or
// a branch.
const LEAD = new Set(['&', 'exec', 'source', '.', 'call', 'nohup', 'time', 'command', '--', '{', '!', 'if', 'elif', 'then', 'else', 'do', 'while', 'until'])
const SHELL = /^(?:.*[\\/])?(?:ba|z)?sh(?:\.exe)?$|^(?:.*[\\/])?(?:pwsh|powershell)(?:\.exe)?$/i
const isPrefix = (w: string) => /^\w+=/.test(w) || LEAD.has(w)

// A program's name from the word that starts it: C:\Program Files\x\claude.exe and @openai/codex alike.
const fileName = (w = '') => (w.split(/[\\/]/).pop() ?? '').toLowerCase()
const program = (w?: string) => fileName(w).replace(/\.(?:exe|cmd)$/, '')
// An option's value, `--model x` or `--model=x`, when it is a plain name.
const option = (args: string[], ...names: string[]) => {
  for (let k = 0; k < args.length; k++) {
    const a = args[k] ?? ''
    for (const n of names) {
      if (a === n) return plain(args[k + 1])
      if (a.startsWith(`${n}=`)) return plain(a.slice(n.length + 1))
    }
  }
}
// A Codex setting given as `-c key=value`, its value perhaps in TOML quotes: model_reasoning_effort="high".
const setting = (args: string[], key: string) => {
  for (let k = 0; k < args.length; k++) {
    const word = args[k]
    const v = word === '-c' || word === '--config' ? args[k + 1] : word?.match(/^(?:-c|--config)=(.+)$/)?.[1]
    if (v?.startsWith(`${key}=`)) return plain(v.slice(key.length + 1))
  }
}
const plain = (v?: string) => {
  const s = v?.replace(/^["'\\]+|["'\\]+$/g, '')
  return s !== undefined && /^[\w.:[\]-]+$/.test(s) ? s : undefined
}

// Antigravity model IDs may carry their effort; keep the ID separately for resuming.
export function antigravityModel(id?: string, effort?: string) {
  const suffix = /-(low|medium|high|xhigh|max)$/.exec(id ?? '')
  return { model: suffix ? id?.slice(0, -suffix[0].length) : id, effort: effort ?? suffix?.[1] }
}

// The options of `codex` (its own and `exec`'s) and `claude` that take a value, from their --help. One missing here
// ends the help check where it stands (`parse`): Codex's -i is left out, as its values may swallow a `help` word.
const VALUED_BY = {
  codex: /^(?:-c|--config|--enable|--disable|--remote|--remote-auth-token-env|-m|--model|--local-provider|-p|--profile|-s|--sandbox|-C|--cd|--add-dir|-a|--ask-for-approval|--thread-source|--cyber-access-program|--output-schema|--color|-o|--output-last-message)$/,
  antigravity: /^(?:--add-dir|--agent|--conversation|--resume|-r|--effort|--input-format|--json-schema|--log-file|--mode|--model|--output-format|--print-timeout|--project|--settings|-p|--print|--prompt|-i|--prompt-interactive)$/,
  claude: /^(?:--add-dir|--agents?|--allowedTools|--allowed-tools|--append-system-prompt|--autocompact|--betas|--debug-file|--disallowedTools|--disallowed-tools|--effort|--environment|--fallback-model|--file|--input-format|--json-schema|--max-budget-usd|--max-turns|--mcp-config|--model|-n|--name|--output-format|--permission-mode|--permission-prompts|--plugin-dir|--plugin-url|--remote-control-session-name-prefix|-r|--resume|--session-id|--setting-sources|--settings|--system-prompt|--system-prompt-snapshot|--tools)$/,
}
// A program's words as it parses them, options anywhere among the others: each valued option skips its value, and
// `flags` names the options it knows take none. Whether a help or version flag is among its options, and its other
// words (subcommands, prompts) in order. Any other option ends the reading: whether it takes the next word is unknown.
function parse(args: string[], valued: RegExp, help: RegExp, flags = /^$/): { help: boolean; others: string[] } {
  const others: string[] = []
  for (let k = 0; k < args.length; k++) {
    const a = args[k] ?? ''
    if (help.test(a)) return { help: true, others }
    if (!a.startsWith('-') || a === '-') others.push(a)
    else if (valued.test(a.split('=', 1)[0] ?? '')) { if (!a.includes('=')) k++ }
    else if (!flags.test(a)) break
  }
  return { help: false, others }
}

// A word the reader is sure the program gets as written: plain (ASCII letters, digits and _ . / : = + -), or one
// quoted string, not empty, with no quote, $, %, backtick or backslash in it. (A comma may make a PowerShell array.)
// A leading ~ may become a home folder, but the word stays one word and no flag, so the words after it stay sure.
const SURE = /^(?:~?[\w./:=+-]+|'[^'"$%`\\]+'|"[^'"$%`\\]+")$/
// How many of a stage's words, as written and split at spaces, tabs and newlines, come before its first word that is
// not sure. That word and the rest may reach the program otherwise than the reader reads them: a redirect, an escape,
// an expansion or substitution (a shell's or a batch file's %), a glob, a splat, other whitespace, an empty argument
// that Windows PowerShell drops, or quotes the shells join differently.
const sure = (s: string, shell: Dialect, wrapper?: { skipped: number; packageWord?: string } | null) => {
  let n = 0
  for (const m of bare(s, shell).matchAll(/[^ \t\n]+/g)) {
    const raw = s.slice(m.index, m.index + m[0].length)
    if (!SURE.test(raw) && !(n === wrapper?.skipped && raw === wrapper?.packageWord)) break
    n++
  }
  return n
}

function setAssignment(a: string, vars: Vars): boolean {
  const m = /^(\w+)=(.*)$/s.exec(a)
  if (!m) return false
  vars[m[1] ?? ''] = m[2] ?? ''
  return true
}

// Peel known launch wrappers, keeping the shell's own expansion and redirects in its original folder. Only the
// program's environment and working folder change. An unknown option ends the reading, not just that option.
function unwrap(raw: string[], ctx: Ctx): { raw: string[]; cwd: Ctx['cwd']; env: Vars; vars: Vars; skipped: number; packageWord?: string } | null | undefined {
  let at = 0
  const env: Vars = {}
  const inherited = childVars(ctx)
  let cwd = ctx.cwd
  let wrapped = false
  const outer = { ...ctx, vars: { ...ctx.vars } }
  const arg = (i: number) => argumentsOf(raw.slice(i, i + 1), outer)
  while (at < raw.length) {
    const word = arg(at)
    if (word.length !== 1) return wrapped ? null : undefined
    const value = word[0]?.value ?? ''
    if (setAssignment(value, env) || isPrefix(value)) { at++; continue }
    const name = program(value)
    if (!/^(?:timeout|env|npx)$/.test(name)) break
    wrapped = true
    at++
    while (at < raw.length) {
      const options = arg(at)
      if (options.length !== 1) return null
      const opt = options[0]?.value ?? ''
      if (opt === '--') { at++; break }
      if (!opt.startsWith('-')) break
      at++
      if (name === 'timeout') {
        if (/^(?:--preserve-status|--foreground|-v|--verbose)$/.test(opt)) continue
        if (/^(?:-s|-k|--signal|--kill-after)$/.test(opt)) {
          if (arg(at++).length !== 1) return null
        } else if (!/^(?:--signal=|--kill-after=|-s.+|-k.+)/.test(opt)) return null
      } else if (name === 'env') {
        if (opt === '-i' || opt === '--ignore-environment') {
          for (const key of Object.keys(env)) env[key] = null
          for (const key of new Set([...Object.keys(ctx.vars), ...Object.keys(ctx.exported)])) inherited[key] = null
          continue
        }
        const m = /^(?:--(unset|chdir)=)(.*)$/.exec(opt)
        const unset = opt === '-u' || opt === '--unset' || m?.[1] === 'unset'
        const chdir = opt === '-C' || opt === '--chdir' || m?.[1] === 'chdir'
        if (!unset && !chdir) return null
        const written = raw[at - 1] ?? ''
        const operands = m ? [{ raw: written.slice(written.indexOf('=') + 1), value: m[2] ?? '' }] : arg(at++)
        const operand = operands[0]
        if (operands.length !== 1 || !operand) return null
        if (unset) {
          if (!/^\w+$/.test(operand.value)) return null
          env[operand.value] = null
        } else cwd = knownPath(operand, { ...ctx, cwd })
      } else if (opt !== '-y' && opt !== '--yes') return null
    }
    if (name === 'timeout') {
      // The duration occupies one word; it is never a program name.
      const duration = arg(at++)
      if (duration.length !== 1 || !/^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?[smhd]?$/.test(duration[0]?.value ?? '')) return null
    } else if (name === 'npx') {
      const packageArgs = arg(at)
      if (packageArgs.length !== 1) return null
      const pkg = packageArgs[0]?.value ?? ''
      const m = /^(@openai\/codex|@anthropic-ai\/claude-code)(?:@[\w.+-]+)?$/.exec(pkg)
      if (!m) {
        if (pkg.startsWith('@')) return null
        break
      }
      return { raw: [m[1] === '@openai/codex' ? 'codex' : 'claude', ...raw.slice(at + 1)], cwd, env, vars: { ...inherited, ...env }, skipped: at, packageWord: raw[at] === pkg ? pkg : undefined }
    }
  }
  return wrapped ? { raw: raw.slice(at), cwd, env, vars: { ...inherited, ...env }, skipped: at } : undefined
}

// The run a stage's words start: `codex … exec`, the Codex companion script, or `claude` with -p or --print. Only the
// program in the first place counts, and only its own options, before a `--`; quoted text is a word like any other. A
// Claude CLI run's session id is the one it is given; a launch that keeps no session (`--ephemeral`,
// `--no-session-persistence`) cannot be resumed. A call for help or the version only prints, so it starts no run: a
// help or version flag among the program's options (`codex … exec`'s, `claude`'s), the `help` subcommand around
// `exec`, or a help word as the companion's subcommand. Only the first `plain` words are read for it (`walk` passes
// the count it is sure of): a run is never hidden by a word that may not reach the program as a flag, and a flag that
// is another option's value asks for nothing.
export function runOf(w: string[], certain = w.length, launchers?: Launchers): (Omit<Found, 'name' | 'output'> & { launcher?: true }) | null {
  let i = 0
  while (w[i] !== undefined && (isPrefix(w[i] ?? '') || program(w[i]) === 'bunx')) i++
  const name = program(w[i])
  const end = w.indexOf('--', i)
  const args = w.slice(i + 1, end === -1 ? undefined : end)
  const asked = args.slice(0, Math.max(0, certain - i - 1))
  const kept = (flag: string) => (args.includes(flag) ? { resumable: false as const } : {})
  if (launchers?.size && /^(?:node|bun|deno|python|python3|py)$/.test(name) && args[0] && !args[0].startsWith('-')) {
    const family = launchers.get(fileName(args[0]))
    if (family) {
      const launcherArgs = args.slice(1)
      if (/^(?:-h|--help)$/.test(launcherArgs[0] ?? '')) return null
      const model = option(launcherArgs, '--model')
      const effort = option(launcherArgs, '--effort')
      return { family, launcher: true, ...(family === 'antigravity' ? antigravityModel(model, effort) : { model, effort }) }
    }
  }
  if (name === 'codex' && args.includes('exec')) {
    const { help, others } = parse(asked, VALUED_BY.codex, /^(?:-h|--help|-V|--version)$/)
    if (help || others[0] === 'help' || (others[0] === 'exec' && others[1] === 'help')) return null
    const { others: words } = parse(args, VALUED_BY.codex, /^$/, /^(?:--json|--ephemeral|--skip-git-repo-check|--last|--all|--ignore-user-config|--strict-config|--approve-for-me|--dangerously-bypass-approvals-and-sandbox)$/)
    const resume = words[0] === 'exec' && words[1] === 'resume' ? words[2] : undefined
    const selected = option(args, '-s', '--sandbox') ?? setting(args, 'sandbox_mode')
    const sandbox = selected === 'read-only' || selected === 'workspace-write' || selected === 'danger-full-access' ? selected : undefined
    return { family: 'codex', model: option(args, '-m', '--model') ?? setting(args, 'model'), effort: setting(args, 'model_reasoning_effort'),
      ...(resume && UUID.test(resume) && !args.includes('--last') ? { session: resume.toLowerCase(), resumeSession: resume.toLowerCase() } : {}),
      ...(sandbox ? { sandbox } : {}),
      ...(args.includes('--dangerously-bypass-approvals-and-sandbox') ? { bypassSandbox: true as const } : {}),
      ...(args.includes('--approve-for-me') ? { approveForMe: true as const } : {}), ...kept('--ephemeral') }
  }
  if ((name === 'node' || name === 'bun') && /^codex-companion\.m?js$/.test(program(args[0]))) {
    if (/^(?:-h|--help|help)$/.test(asked[1] ?? '')) return null
    return { family: 'codex', model: option(args, '-m', '--model'), effort: option(args, '--effort') }
  }
  // A shell call has no terminal, so `agy` without a subcommand runs one prompt, from -p or from standard input.
  if (name === 'agy') {
    let launchModel: string | undefined, launchEffort: string | undefined, session: string | undefined, log: string | undefined
    let firstOperand = true
    const agyArgs = w.slice(i + 1)
    const askedCount = Math.max(0, certain - i - 1)
    for (let k = 0; k < agyArgs.length; k++) {
      const arg = agyArgs[k] ?? ''
      if (arg === '--') break
      const [flag = '', ...inline] = arg.split('=')
      if (k < askedCount && /^(?:-h|--help|-v|-V|--version)$/.test(flag)) return null
      if (!flag.startsWith('-') || flag === '-') {
        if (firstOperand && /^(?:acp|agent|agents|changelog|conversations|help|install|mcp|mic-serve|models|plugin|plugins|remote-control|update|usage)$/.test(arg)) return null
        firstOperand = false
        continue
      }
      if (!VALUED_BY.antigravity.test(flag)) continue
      // The prompt flags take no option as their prompt: `agy --print --model m < brief.md` reads it from standard input.
      const prompt = /^(?:-p|--print|--prompt)$/.test(flag) && agyArgs[k + 1]?.startsWith('-')
      const value = inline.length ? inline.join('=') : prompt ? undefined : agyArgs[++k]
      if (/^(?:-i|--prompt-interactive)$/.test(flag)) return null
      else if (flag === '--model') launchModel = plain(value)
      else if (flag === '--effort') launchEffort = plain(value)
      else if (/^(?:--conversation|--resume|-r)$/.test(flag)) session = value && UUID.test(value) ? value : undefined
      else if (flag === '--log-file') log = value
    }
    return { family: 'antigravity', ...antigravityModel(launchModel, launchEffort), ...(launchModel !== undefined ? { launchModel } : {}), ...(launchEffort !== undefined ? { launchEffort } : {}), ...(session ? { session } : {}), ...(log ? { log } : {}) }
  }
  if (name === 'claude' && (args.includes('-p') || args.includes('--print'))) {
    if (parse(asked, VALUED_BY.claude, /^(?:-h|--help|-v|--version)$/, /^(?:-p|--print)$/).help) return null
    // The id it is given, else the one it resumes; a forked resume runs under an id of its own. Only a session id
    // (a UUID) counts: --resume also takes a search term.
    const id = option(args, '--session-id') ?? (args.includes('--fork-session') ? undefined : option(args, '--resume', '-r'))
    const session = id !== undefined && UUID.test(id) ? id : undefined
    return { family: 'claude', model: option(args, '--model'), effort: option(args, '--effort'), ...(session ? { session } : {}), ...kept('--no-session-persistence') }
  }
  return null
}

// Bash's whole option names, which it also takes after one dash.
const SH_LONG = /^--?(?:debug|debugger|dump-po-strings|dump-strings|help|init-file|login|noediting|noprofile|norc|posix|pretty-print|protected|rcfile|restricted|verbose|version|wordexp)$/
// A shell's options that take a value, which is no script.
const VALUED = {
  pwsh: /^-(?:executionpolicy|ep|ex|windowstyle|w|workingdirectory|wd|version|configurationname|settingsfile|outputformat|of|o|inputformat)$/i,
  // -o and -O take a value, also at the end of a group such as -eo.
  sh: /^(?:-[a-zA-Z]*[oO]|--rcfile|--init-file)$/,
}
// A shell's own options, read up to its first operand: the shell text it runs (bash's -c, which may share a group
// such as -lc, takes that operand; PowerShell's -Command the next word), or where its script operand is. Words after
// the script are the script's arguments, not the shell's options. A shell with -n or -o noexec in force after its
// options only checks the syntax (checks): it runs nothing. That is read from words as written, and only when each of
// the shell's options and their values, and the operand that ends them, is plain text, so no expansion, glob, escape
// or +word (an option too) can change them.
function shellOf(w: string[]): ({ text: string; textAt: number; checks: boolean } | { at: number; checks: boolean }) & { shell: Shell } | undefined {
  let i = 0
  while (w[i] !== undefined && isPrefix(w[i] ?? '')) i++
  if (!SHELL.test(w[i] ?? '')) return undefined
  const isPwsh = /^(?:pwsh|powershell)$/.test(program(w[i]))
  const shell = isPwsh ? 'PowerShell' : 'Bash'
  let hasC = false
  let noExec = false
  let isPlain = true
  let k = i + 1
  for (; k < w.length; k++) {
    const a = w[k] ?? ''
    if (a === '--') {
      k++
      break
    }
    if (!a.startsWith('-') || a === '-') {
      if (!OPERAND.test(a)) isPlain = false
      break
    }
    // A group of short options: its letters before any o, whose option name may be attached (zsh -onounset); bash's
    // whole option names (-noprofile, -norc) are no group.
    const group = !isPwsh && !SH_LONG.test(a) && /^-[a-zA-Z]+$/.test(a) ? (a.slice(1).split(/[oO]/)[0] ?? '') : ''
    if (group.includes('n')) noExec = true
    if (group.includes('c')) hasC = true
    if (isPwsh && /^-(?:c|command)$/i.test(a)) return { text: w[k + 1] ?? '', textAt: k + 1, checks: false, shell }
    // A group's option value, as -cO's: -c's text comes after it.
    const valued = (isPwsh ? VALUED.pwsh : VALUED.sh).test(a)
    const value = valued ? (w[++k] ?? '') : ''
    if (!PLAIN.test(a) || (valued && !PLAIN.test(value))) isPlain = false
    // An option set by name (-o name, zsh's attached -oname or --name), in order: noexec only checks the syntax, as -n
    // does, and zsh's exec turns execution back on. zsh ignores case and underscores in the name, and hyphens in a
    // --name; a name the shell does not know stops it before it runs anything.
    const named = /^-[a-zA-Z]*o$/.test(a) ? value : ((/^--(.+)$/.exec(a) ?? /^-[a-zA-Z]*?o(.+)$/.exec(a))?.[1] ?? '')
    const name = isPwsh ? '' : named.toLowerCase().replace(/[-_]/g, '')
    if (name === 'noexec') noExec = true
    else if (name === 'exec') noExec = false
  }
  return { ...(hasC ? { text: w[k] ?? '', textAt: k } : { at: k }), checks: noExec && isPlain, shell }
}
const PLAIN = /^[\w./:=+-]+$/
const OPERAND = /^[\w./:=-][\w./:=+ -]*$/

// Keep only literal assignments; an unrecognised write must not leave the old value in use.
function psAssignment(part: string, vars: Vars): boolean {
  const lhs = /^((?:\[[^\]]+\]\s*)*)(\+\+|--)?\$(?:\{([\w:]+)\}|([\w:]+))((?:\.\w+|\[[^\]]*\])*)\s*/
  const left: RegExpExecArray[] = []
  let rest = part
  do {
    const m = lhs.exec(rest)
    if (!m) return false
    left.push(m)
    rest = rest.slice(m[0].length)
    if (!rest.startsWith(',')) break
    rest = rest.slice(1).trimStart()
  } while (rest)
  if (!left[0]?.[2] && !/^(?:[+\-*/%]?=|(?:\+\+|--)(?!\S))/.test(rest)) return false
  for (const m of left) {
    const key = (m[3] ?? m[4] ?? '').toLowerCase()
    const literal = left.length === 1 && !m[1] && !m[2] && !m[5] && /^=\s*(?:'([^']*)'|"([^"$\x60]*)")$/s.exec(rest)
    if (key.includes(':')) {
    // A scope names the same variable ($script:d is $d); a drive such as env: holds none the reader keeps.
      const [scope = '', name = ''] = key.split(':', 2)
      if (/^(?:global|local|script|private|using|variable)$/.test(scope)) delete vars[name]
    } else if (literal) vars[key] = literal[1] ?? literal[2] ?? ''
    else delete vars[key]
  }
  return true
}

function forgetVariable(w: string[], vars: Vars) {
  const at = w.findIndex(v => v.toLowerCase() === '-name')
  const name = at === -1 ? w[1] : w[at + 1]
  if (name && /^\w+$/.test(name)) delete vars[name.toLowerCase()]
  else for (const k of Object.keys(vars)) delete vars[k]
}

// The runs a command starts, `codex … exec` and `claude -p`, itself or inside the scripts it runs, followed a few levels down.
export async function findRuns(command: string, cwd: string, read: Read, shell: Shell = 'Bash', launchers?: Launchers): Promise<Found[]> {
  const found = await walk(command, { cwd, vars: {}, exported: {}, depth: 0, reads: { left: READS }, unsure: command.includes('\r'), shell, launchers }, read)
  return found.map(({ output, ...f }) => ({ ...f, output: typeof output === 'object' ? output.path : undefined, ...(typeof output === 'object' && output.append ? { append: true as const } : {}), ...(toCall(output) ? { toCall: true as const } : {}) }))
}

// Reads shell text level by level; a lifted body comes already freed of its comments and heredocs (isCode).
async function walk(text: string, parent: Ctx, read: Read, isCode = false): Promise<Located[]> {
  const found: Located[] = []
  const { text: outer, bodies } = lift(isCode ? text : code(text, parent.shell), parent.shell)
  let activeList = -1
  let listContext = parent
  for (const { raw, conditional, background, list } of branchStatements(outer, parent, bodies)) {
    if (list !== activeList) {
      activeList = list
      // An asynchronous and-or list is one subshell, shared by its members but not the parent.
      listContext = background ? { ...parent, vars: { ...parent.vars }, exported: { ...parent.exported } } : parent
    }
    // shortcut: follow fallbacks as written; a skipped fallback cd may leave the real shell elsewhere.
    const ctx = listContext
    const branchStart = found.length
    const pipeline = stages(raw, ctx.shell)
    for (const [i, { part, pipe }] of pipeline.entries()) {
      const lexed = lexStage(part, ctx.shell)
      const wrapper = unwrap(lexed.args, ctx)
      const argsRaw = wrapper?.raw ?? lexed.args
      const stageCtx = wrapper ? { ...ctx, cwd: wrapper.cwd, vars: wrapper.vars, exported: exportMarks(wrapper.vars) } : ctx
      const literalArgs = argumentsOf(argsRaw, ctx, false)
      const inner = shellOf(literalArgs.map(a => a.value))
      const argv = inner && 'text' in inner ? [] : argumentsOf(argsRaw, ctx)
      const piped = forwardedOutput(pipeline[i + 1], ctx)
      const streams = redirects(lexed.redirects, ctx, pipe, piped)
      // The groups and substitutions run first; a non-piped brace group changes this list's shell.
      for (const [, n] of part.matchAll(MARKED)) {
        const body = bodies[Number(n)]
        if (!body) continue
        // Bash expands substitutions before a simple command opens its redirects, including |&'s implicit merge.
        const expandsFirst = !body.group && ctx.shell === 'Bash'
        const got = await walk(body.text, body.brace && pipeline.length === 1 ? ctx : { ...ctx, vars: { ...ctx.vars }, exported: { ...ctx.exported } }, read, true)
        found.push(...got.map(f => ({ ...f, output: inherited(f.output, body.group ? streams : [undefined, expandsFirst ? 2 : streams[1]]) })))
      }
      if (wrapper === null) continue
      // A shell's -c text comes out of this level's quoting, which the reader does not decode as every shell does
      // (PowerShell's ''), so no call for help is found in it.
      // A shell that only checks the syntax runs nothing, unless the reader is unsure of this text or of where its words
      // end (other whitespace than space, tab and newline, which bash keeps in a word).
      if (inner?.checks && !ctx.unsure && !/[^\S \t\n]/.test(part)) continue
      if (inner !== undefined && 'text' in inner) {
        let child = stageCtx
        let command = inner.text
        if (ctx.shell === 'Bash' && inner.shell === 'Bash') {
          const vars = wrapper ? wrapper.vars : childVars(ctx)
          if (!wrapper) for (const arg of literalArgs) {
            if (!isPrefix(arg.value)) break
            for (const a of argumentsOf([arg.raw], ctx)) setAssignment(a.value, vars)
          }
          command = words(literalArgs[inner.textAt]?.raw ?? '', 'Bash', undefined, ctx)[0] ?? ''
          child = { ...stageCtx, vars, exported: exportMarks(vars), allexport: false }
        }
        const was = child.unsure
        const shell = child.shell
        child.unsure = true
        child.shell = inner.shell
        try {
          const got = await walk(command, child, read)
          found.push(...got.map(f => ({ ...f, output: inherited(f.output, streams) })))
        } finally {
          child.unsure = was
          child.shell = shell
        }
        continue
      }
      if (ctx.shell === 'PowerShell' && psAssignment(part, ctx.vars)) continue
      const w = argv.map(a => a.value)
      // A program kept in a variable set from an unknown one (`AGY="$HOME/bin/agy"`, then `"$AGY" -p …`) stays
      // unexpanded above. Only to name the run, a quoted program word takes its value when that is a plain path; an
      // assignment before it is one as written, unquoted.
      const programAt = argv.findIndex(a => !(/^\w+=/.test(a.raw) || LEAD.has(a.value)) && program(a.value) !== 'bunx')
      const held = ctx.shell === 'Bash' ? /^"\$(?:(\w+)|\{(\w+)\})"$/.exec(argv[programAt]?.raw ?? '') : null
      // Only while the word itself stayed unexpanded: a later ${P:=…} in the same command may have set P since.
      const kept = held && argv[programAt]?.value === held[0].slice(1, -1) ? variable(ctx.vars, held[1] ?? held[2] ?? '') : undefined
      const runWords = [...w]
      if (kept?.includes('$') && /^[\w./~:+-]*$/.test(kept.replace(/\$(?:\w+|\{\w+\})/g, ''))) runWords[programAt] = kept
      if (ctx.shell === 'PowerShell' && /^(?:Set-Variable|New-Variable|Clear-Variable|Remove-Variable|sv|nv|clv|rv)$/i.test(w[0] ?? '')) {
        forgetVariable(w, ctx.vars)
        continue
      }
      // The words before the first unsure one are the same as written and expanded.
      const run = runOf(runWords, ctx.unsure ? 0 : Math.max(0, sure(part, ctx.shell, wrapper) - (wrapper?.skipped ?? 0)), ctx.launchers)
      if (run) {
        // Codex writes its header to stderr; Claude writes its answer to stdout.
        const { log, launcher, ...details } = run
        const logArg = log === undefined ? undefined : argv.find((a, k) => (a.value === log && argv[k - 1]?.value === '--log-file') || a.value === `--log-file=${log}`)
        const logPath = logArg && log !== undefined ? knownPath({ raw: logArg.raw.replace(/^--log-file=/, ''), value: log }, stageCtx, true) : undefined
        found.push({ ...details, ...(logPath ? { log: logPath } : {}), output: launcher ? undefined : streams[run.family === 'codex' ? 1 : 0] })
        continue
      }
      if (ctx.shell === 'Bash' && w[0] === 'unset') {
        const names = w.slice(1)
        while (names[0] === '-v' || names[0] === '--') names.shift()
        if (names[0]?.startsWith('-')) continue
        if (names.some(name => !/^\w+$/.test(name))) {
          for (const key of Object.keys(ctx.vars)) delete ctx.vars[key]
          ctx.exported = {}
        } else for (const name of names) {
          ctx.vars[name] = null
          ctx.exported[name] = false
        }
        continue
      }
      if (ctx.shell === 'Bash' && w[0] === 'set') {
        for (let i = 1; i < w.length; i++) {
          const flag = w[i] ?? ''
          if (!/^[-+][a-zA-Z]+$/.test(flag)) break
          if (flag.includes('a')) ctx.allexport = flag[0] === '-'
          // An o at the end of a cluster takes the next word as an option's name.
          if (flag.endsWith('o') && w[++i] === 'allexport') ctx.allexport = flag[0] === '-'
        }
        continue
      }
      if (ctx.shell === 'Bash' && w[0] === 'export') {
        for (const arg of w.slice(1)) {
          const name = arg.split('=', 1)[0] ?? ''
          if (!/^\w+$/.test(name)) continue
          setAssignment(arg, ctx.vars)
          ctx.exported[name] = true
        }
        continue
      }
      const env: Vars = { ...wrapper?.env }
      while (w[0] !== undefined && setAssignment(w[0], env)) {
        w.shift()
        argv.shift()
      }
      if (w.length === 0) {
        if (!wrapper) Object.assign(ctx.vars, env)
        if (!wrapper && ctx.allexport) for (const key of Object.keys(env)) ctx.exported[key] = true
        // Unknown set -a: a name not already exported may or may not be now.
        if (!wrapper && ctx.allexport === null) for (const key of Object.keys(env)) if (variable(ctx.exported, key) !== true) delete ctx.exported[key]
        continue
      }
      if (w[0] === 'cd' || w[0] === 'pushd' || w[0] === 'Set-Location' || (ctx.shell === 'PowerShell' && /^(?:cd|pushd|Set-Location|sl|chdir)$/i.test(w[0] ?? ''))) {
        const at = ctx.shell === 'PowerShell' && /^-(?:LiteralPath|Path)$/i.test(w[1] ?? '') ? 2 : 1
        stageCtx.cwd = w.length === at + 1 ? knownPath(argv[at], stageCtx) : undefined
        continue
      }
      // The script: the first word after the runners, or a shell's script operand.
      let at = 0
      while (w[at] !== undefined && LEAD.has(w[at] ?? '')) at++
      const sh = shellOf(w)
      if (sh !== undefined) at = 'at' in sh ? sh.at : w.length
      const script = w[at]
      if (!isScript(script) || ctx.depth >= DEPTH || ctx.reads.left <= 0) continue
      const path = knownPath(argv[at], stageCtx)
      if (path === undefined) continue
      ctx.reads.left -= 1
      const body = await read(path)
      // A program started as ./x is no shell text.
      if (body === undefined || body.includes('\0')) continue
      const args = w.slice(at + 1)
      const shell = sh?.shell ?? (/\.(?:cmd|bat)$/i.test(script ?? '') ? 'Batch' : /\.ps1$/i.test(script ?? '') ? 'PowerShell' : 'Bash')
      const unsure = body.includes('\r') || shell === 'Batch'
      const got = await walk(body, { cwd: stageCtx.cwd, vars: env, exported: exportMarks(env), args,
        depth: ctx.depth + 1, reads: ctx.reads, unsure, shell, launchers: ctx.launchers }, read)
      if (got.length !== 1) {
        found.push(...got.map(f => ({ ...f, output: inherited(f.output, streams) })))
        continue
      }
      // One run behind this line: its name and output, where the inner level did not say.
      const [one] = got as [Located]
      const output = streams[one.family === 'codex' ? 1 : 0]
      // A path, an option or a substitution's placeholder is no name.
      const named = args[0] !== undefined && !/[\\/\u0001]|^-/.test(args[0]) ? args[0] : undefined
      found.push({ ...one, name: one.name ?? stem(typeof output === 'object' ? output.path : undefined) ?? named, output: inherited(one.output, streams) })
    }
    if (conditional) for (const run of found.slice(branchStart)) run.conditional = true
  }
  return found
}
