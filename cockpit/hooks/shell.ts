// A Codex or Claude CLI run found in a command: what its line says, and the file its output goes to.
export type Found = { family: 'codex' | 'claude'; model?: string; effort?: string; name?: string; output?: string; session?: string; resumable?: false }
// A session id as the CLIs write one.
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
type Read = (path: string) => Promise<string | undefined>
export type Shell = 'Bash' | 'PowerShell'
type Dialect = Shell | 'Batch'
// Null is known unset; a missing entry may come from the environment.
type Vars = Record<string, string | null>
// unsure: text whose words the reader cannot split as its shell does (a batch file, or one with a CR, which bash keeps
// in a word), so it finds no call for help in it.
type Ctx = { cwd: string | undefined; vars: Vars; args?: string[]; depth: number; reads: { left: number }; unsure: boolean; shell: Dialect }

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
export const statements = (text: string) => split(code(text))
function split(src: string, shell: Dialect = 'Bash'): string[] {
  const m = bare(src, shell)
  const out: string[] = []
  let from = 0
  for (let i = 0; i < m.length; i++) {
    const c = m[i]
    const isAmp = c === '&' && m[i - 1] !== '>' && m[i + 1] !== '>' && !(shell === 'Bash' && m[i - 1] === '|')
    if (c === '\n' || c === ';' || isAmp || (c === '|' && m[i + 1] === '|')) {
      out.push(src.slice(from, i))
      if (m[i + 1] === c && c !== '\n') i++
      from = i + 1
    }
  }
  out.push(src.slice(from))
  return out.map(strip).filter(Boolean)
}

// What runs in a subshell, outside quotes: a ( … ) group where a command starts, and the substitutions $( … ), <( … )
// and >( … ). Each is lifted out and leaves a placeholder word where it stood, so `claude $(cat p) -p` keeps its -p;
// its body is read on its own. A ( after a word, as in Foo('x') or arr=(a b), stays.
const MARK = '\u0001'
const MARKED = /\u0001(\d+)\u0001/g
function lift(src: string, shell: Dialect): { text: string; bodies: { text: string; group: boolean }[] } {
  const m = bare(src, shell)
  const bodies: { text: string; group: boolean }[] = []
  let text = ''
  for (let i = 0; i < src.length; i++) {
    const isSub = m[i] === '(' && /[$<>]/.test(m[i - 1] ?? '')
    // Where a command starts: after an operator, a reserved word that takes one, { or !.
    const isGroup = m[i] === '(' && /(?:^|[;&|\n(]|(?:^|\s)[{!]|\b(?:if|elif|then|else|do|while|until|time))\s*$/.test(m.slice(Math.max(0, i - 80), i))
    let k = i
    if (isSub || isGroup)
      for (let depth = 0; k < src.length; k++) {
        if (m[k] === '(') depth++
        else if (m[k] === ')' && --depth === 0) break
      }
    if (k === i || k >= src.length) {
      text += src[i]
      continue
    }
    bodies.push({ text: src.slice(i + 1, k), group: !isSub })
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
export function words(s: string, shell: Dialect = 'Bash', vars?: Vars): string[] {
  const out: string[] = []
  let cur = ''
  let segment = ''
  let q: string | null = null
  let isWord = false
  // Expand a quoted or unquoted segment without splitting its substituted value.
  const flush = () => {
    cur += shell === 'PowerShell' && vars && q !== "'" ? psFill(segment, vars) : segment
    segment = ''
  }
  for (let i = 0; i < s.length; i++) {
    const c = s[i] ?? ''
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

const psVariable = /\$\{(\w+)\}|\$(\w+)(?![\w:])/g
const variable = (vars: Vars, key: string) => Object.prototype.hasOwnProperty.call(vars, key) ? vars[key] : undefined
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

type Redirect = { fd: string; raw: string; merge?: string; input?: boolean }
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
    result.redirects.push({ fd: m[1] ?? '', raw, merge: m[3] })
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
    result.redirects.push({ fd: op[1] ?? '', raw, merge: rest.startsWith('&') ? rest.slice(1) : undefined, input: op[2]?.startsWith('<') })
    text = text.slice(0, m.index) + ' '.repeat(m[0].length) + text.slice(m.index + m[0].length)
  }
  result.args = rawWords(text, shell)
  return result
}

// Until a caller supplies a file, 1 and 2 stand for its inherited stdout and stderr.
type Destination = string | 1 | 2 | undefined
type Located = Omit<Found, 'output'> & { output?: Destination }
type Streams = [Destination, Destination]
function redirects(items: Redirect[], ctx: Ctx, pipe: Pipe): Streams {
  const streams: Streams = [pipe ? undefined : 1, 2]
  let merge = false
  for (const item of items) {
    if (item.input) continue
    const { fd, raw, merge: to } = item
    const args = to === undefined ? argumentsOf([raw], ctx) : []
    const dest = to !== undefined ? to === '1' ? streams[0] : to === '2' ? streams[1] : undefined : args.length === 1 ? knownPath(args[0], ctx, true) : undefined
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
const inherited = (output: Destination, streams?: Streams): Destination =>
  typeof output === 'number' ? streams?.[output - 1] : output
// A file's name without its folder and extension: a run's name from the file it writes.
export const stem = (path?: string) => path?.split('/').pop()?.replace(/\.[^.]+$/, '')
// A script by its extension, or a ./name with none (a shebang launcher; a binary one is skipped once read).
const isScript = (w?: string) => w !== undefined && (/\.(?:sh|bash|ps1|cmd|bat)$/i.test(w) || /^\.\/(?:[^/]+\/)*[^./]+$/.test(w))
// Words before the program a statement starts: runners and their `--`, and the shell's keywords that open a block or
// a branch.
const LEAD = new Set(['&', 'exec', 'source', '.', 'call', 'nohup', 'time', 'command', 'env', '--', '{', '!', 'if', 'elif', 'then', 'else', 'do', 'while', 'until'])
const SHELL = /^(?:.*[\\/])?(?:ba|z)?sh(?:\.exe)?$|^(?:.*[\\/])?(?:pwsh|powershell)(?:\.exe)?$/i
const isPrefix = (w: string) => /^\w+=/.test(w) || LEAD.has(w)

// A program's name from the word that starts it: C:\Program Files\x\claude.exe and @openai/codex alike.
const program = (w = '') => (w.split(/[\\/]/).pop() ?? '').toLowerCase().replace(/\.(?:exe|cmd)$/, '')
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
    const v = args[k + 1]
    if ((args[k] === '-c' || args[k] === '--config') && v?.startsWith(`${key}=`)) return plain(v.slice(key.length + 1))
  }
}
const plain = (v?: string) => {
  const s = v?.replace(/^["'\\]+|["'\\]+$/g, '')
  return s !== undefined && /^[\w.:[\]-]+$/.test(s) ? s : undefined
}

// The options of `codex` (its own and `exec`'s) and `claude` that take a value, from their --help. One missing here
// ends the help check where it stands (`parse`): Codex's -i is left out, as its values may swallow a `help` word.
const VALUED_BY = {
  codex: /^(?:-c|--config|--enable|--disable|--remote|--remote-auth-token-env|-m|--model|--local-provider|-p|--profile|-s|--sandbox|-C|--cd|--add-dir|-a|--ask-for-approval|--thread-source|--cyber-access-program|--output-schema|--color|-o|--output-last-message)$/,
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
    else if (valued.test(a)) k++
    else if (!flags.test(a)) break
  }
  return { help: false, others }
}

// A word the reader is sure the program gets as written: plain (ASCII letters, digits and _ . / : = + -), or one
// quoted string, not empty, with no quote, $, %, backtick or backslash in it. (A comma may make a PowerShell array.)
const SURE = /^(?:[\w./:=+-]+|'[^'"$%`\\]+'|"[^'"$%`\\]+")$/
// How many of a stage's words, as written and split at spaces, tabs and newlines, come before its first word that is
// not sure. That word and the rest may reach the program otherwise than the reader reads them: a redirect, an escape,
// an expansion or substitution (a shell's or a batch file's %), a glob, a splat, other whitespace, an empty argument
// that Windows PowerShell drops, or quotes the shells join differently.
const sure = (s: string, shell: Dialect) => {
  let n = 0
  for (const m of bare(s, shell).matchAll(/[^ \t\n]+/g)) {
    if (!SURE.test(s.slice(m.index, m.index + m[0].length))) break
    n++
  }
  return n
}

// The run a stage's words start: `codex … exec`, the Codex companion script, or `claude` with -p or --print. Only the
// program in the first place counts, and only its own options, before a `--`; quoted text is a word like any other. A
// Claude CLI run's session id is the one it is given; a launch that keeps no session (`--ephemeral`,
// `--no-session-persistence`) cannot be resumed. A call for help or the version only prints, so it starts no run: a
// help or version flag among the program's options (`codex … exec`'s, `claude`'s), the `help` subcommand around
// `exec`, or a help word as the companion's subcommand. Only the first `plain` words are read for it (`walk` passes
// the count it is sure of): a run is never hidden by a word that may not reach the program as a flag, and a flag that
// is another option's value asks for nothing.
export function runOf(w: string[], plain = w.length): Omit<Found, 'name' | 'output'> | null {
  let i = 0
  while (w[i] !== undefined && (isPrefix(w[i] ?? '') || /^(?:npx|bunx)$/.test(program(w[i])))) i++
  const name = program(w[i])
  const end = w.indexOf('--', i)
  const args = w.slice(i + 1, end === -1 ? undefined : end)
  const asked = args.slice(0, Math.max(0, plain - i - 1))
  const kept = (flag: string) => (args.includes(flag) ? { resumable: false as const } : {})
  if (name === 'codex' && args.includes('exec')) {
    const { help, others } = parse(asked, VALUED_BY.codex, /^(?:-h|--help|-V|--version)$/)
    if (help || others[0] === 'help' || (others[0] === 'exec' && others[1] === 'help')) return null
    return { family: 'codex', model: option(args, '-m', '--model') ?? setting(args, 'model'), effort: setting(args, 'model_reasoning_effort'), ...kept('--ephemeral') }
  }
  if ((name === 'node' || name === 'bun') && /^codex-companion\.m?js$/.test(program(args[0]))) {
    if (/^(?:-h|--help|help)$/.test(asked[1] ?? '')) return null
    return { family: 'codex', model: option(args, '-m', '--model'), effort: option(args, '--effort') }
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
function shellOf(w: string[]): ({ text: string; checks: boolean } | { at: number; checks: boolean }) & { shell: Shell } | undefined {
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
    if (isPwsh && /^-(?:c|command)$/i.test(a)) return { text: w[k + 1] ?? '', checks: false, shell }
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
  return { ...(hasC ? { text: w[k] ?? '' } : { at: k }), checks: noExec && isPlain, shell }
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
export async function findRuns(command: string, cwd: string, read: Read, shell: Shell = 'Bash'): Promise<Found[]> {
  const found = await walk(command, { cwd, vars: {}, depth: 0, reads: { left: READS }, unsure: command.includes('\r'), shell }, read)
  return found.map(f => ({ ...f, output: typeof f.output === 'string' ? f.output : undefined }))
}

// Reads shell text level by level; a lifted body comes already freed of its comments and heredocs (isCode).
async function walk(text: string, ctx: Ctx, read: Read, isCode = false): Promise<Located[]> {
  const found: Located[] = []
  const { text: outer, bodies } = lift(isCode ? text : code(text, ctx.shell), ctx.shell)
  for (const raw of split(outer, ctx.shell)) {
    for (const { part, pipe } of stages(raw, ctx.shell)) {
      const lexed = lexStage(part, ctx.shell)
      const inner = shellOf(argumentsOf(lexed.args, ctx, false).map(a => a.value))
      const argv = inner && 'text' in inner ? [] : argumentsOf(lexed.args, ctx)
      const streams = redirects(lexed.redirects, ctx, pipe)
      // The groups and substitutions in this stage run first, each in a subshell: a cd or variable in it stays there.
      for (const [, n] of part.matchAll(MARKED)) {
        const body = bodies[Number(n)]
        if (!body) continue
        const got = await walk(body.text, { ...ctx, vars: { ...ctx.vars } }, read, true)
        found.push(...got.map(f => ({ ...f, output: inherited(f.output, body.group && got.length === 1 ? streams : undefined) })))
      }
      // A shell's -c text is read before this level's variables touch it. Its words come out of this level's quoting,
      // which the reader does not decode as every shell does (PowerShell's ''), so no call for help is found in it.
      // A shell that only checks the syntax runs nothing, unless the reader is unsure of this text or of where its words
      // end (other whitespace than space, tab and newline, which bash keeps in a word).
      if (inner?.checks && !ctx.unsure && !/[^\S \t\n]/.test(part)) continue
      if (inner !== undefined && 'text' in inner) {
        const was = ctx.unsure
        const shell = ctx.shell
        ctx.unsure = true
        ctx.shell = inner.shell
        try {
          const got = await walk(inner.text, ctx, read)
          found.push(...got.map(f => ({ ...f, output: inherited(f.output, got.length === 1 ? streams : undefined) })))
        } finally {
          ctx.unsure = was
          ctx.shell = shell
        }
        continue
      }
      if (ctx.shell === 'PowerShell' && psAssignment(part, ctx.vars)) continue
      const w = argv.map(a => a.value)
      if (ctx.shell === 'PowerShell' && /^(?:Set-Variable|New-Variable|Clear-Variable|Remove-Variable|sv|nv|clv|rv)$/i.test(w[0] ?? '')) {
        forgetVariable(w, ctx.vars)
        continue
      }
      // The words before the first unsure one are the same as written and expanded.
      const run = runOf(w, ctx.unsure ? 0 : sure(part, ctx.shell))
      if (run) {
        // Codex writes its header to stderr; Claude writes its answer to stdout.
        found.push({ ...run, output: streams[run.family === 'codex' ? 1 : 0] })
        continue
      }
      if (ctx.shell === 'Bash' && w[0] === 'unset') {
        const names = w.slice(1)
        while (names[0] === '-v' || names[0] === '--') names.shift()
        if (names[0]?.startsWith('-')) continue
        if (names.some(name => !/^\w+$/.test(name))) {
          for (const key of Object.keys(ctx.vars)) delete ctx.vars[key]
        } else for (const name of names) ctx.vars[name] = null
        continue
      }
      if (ctx.shell === 'Bash' && w[0] === 'export') {
        for (const arg of w.slice(1)) {
          const m = /^(\w+)=(.*)$/s.exec(arg)
          if (m) ctx.vars[m[1] ?? ''] = m[2] ?? ''
        }
        continue
      }
      const env: Record<string, string> = {}
      while (w[0] !== undefined && /^\w+=/.test(w[0])) {
        const [k = '', ...v] = (w.shift() ?? '').split('=')
        argv.shift()
        env[k] = v.join('=')
      }
      if (w.length === 0) {
        Object.assign(ctx.vars, env)
        continue
      }
      if (w[0] === 'cd' || w[0] === 'pushd' || w[0] === 'Set-Location' || (ctx.shell === 'PowerShell' && /^(?:cd|pushd|Set-Location|sl|chdir)$/i.test(w[0] ?? ''))) {
        const at = ctx.shell === 'PowerShell' && /^-(?:LiteralPath|Path)$/i.test(w[1] ?? '') ? 2 : 1
        ctx.cwd = w.length === at + 1 ? knownPath(argv[at], ctx) : undefined
        continue
      }
      // The script: the first word after the runners, or a shell's script operand.
      let at = 0
      while (w[at] !== undefined && LEAD.has(w[at] ?? '')) at++
      const sh = shellOf(w)
      if (sh !== undefined) at = 'at' in sh ? sh.at : w.length
      const script = w[at]
      if (!isScript(script) || ctx.depth >= DEPTH || ctx.reads.left <= 0) continue
      const path = knownPath(argv[at], ctx)
      if (path === undefined) continue
      ctx.reads.left -= 1
      const body = await read(path)
      // A program started as ./x is no shell text.
      if (body === undefined || body.includes('\0')) continue
      const args = w.slice(at + 1)
      const shell = sh?.shell ?? (/\.(?:cmd|bat)$/i.test(script ?? '') ? 'Batch' : /\.ps1$/i.test(script ?? '') ? 'PowerShell' : 'Bash')
      const unsure = body.includes('\r') || shell === 'Batch'
      const got = await walk(body, { cwd: ctx.cwd, vars: env, args, depth: ctx.depth + 1, reads: ctx.reads, unsure, shell }, read)
      if (got.length !== 1) {
        found.push(...got.map(f => ({ ...f, output: inherited(f.output) })))
        continue
      }
      // One run behind this line: its name and output, where the inner level did not say.
      const [one] = got as [Located]
      const output = streams[one.family === 'codex' ? 1 : 0]
      // A path, an option or a substitution's placeholder is no name.
      const named = args[0] !== undefined && !/[\\/\u0001]|^-/.test(args[0]) ? args[0] : undefined
      found.push({ ...one, name: one.name ?? stem(typeof output === 'string' ? output : undefined) ?? named, output: inherited(one.output, streams) })
    }
  }
  return found
}
