// A Codex or Claude CLI run found in a command: what its line says, and the file its output goes to.
export type Found = { family: 'codex' | 'claude'; model?: string; effort?: string; name?: string; output?: string; cwd?: string; session?: string; resumable?: false }
// A session id as the CLIs write one.
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
type Read = (path: string) => Promise<string | undefined>
export type Shell = 'Bash' | 'PowerShell'
type Dialect = Shell | 'Batch'
// unsure: text whose words the reader cannot split as its shell does (a batch file, or one with a CR, which bash keeps
// in a word), so it finds no call for help in it.
type Ctx = { cwd: string | undefined; bindings: Map<string, string>; args?: (string | undefined)[]; depth: number; reads: { left: number }; unsure: boolean; shell: Dialect }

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
    if (shell === 'PowerShell') line = line.replace(/\r$/, '')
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
      if ((shell === 'Bash' && c === '\\' || shell === 'PowerShell' && c === '\x60') && k === line.length - 1 && q !== "'" && (shell === 'PowerShell' || !isEscaped(line, k)) && i + 1 < lines.length) {
        line = line.slice(0, k) + (lines[++i] ?? '')
        if (shell === 'PowerShell') line = line.replace(/\r$/, '')
        end = line.length
        k--
        continue
      }
      // A # that starts a word: after an unescaped space or operator, or a group's ), as in `true;# note` or
      // `(true)# note`. Not after the ) of a substitution inside a word, as in $(pwd)#x, nor an escaped one, as in x\)#y.
      const prev = (shell === 'PowerShell' ? mask[k - 1] : line[k - 1]) ?? ''
      if (q === null && c === '#' && (k === 0 || (/[\s;&|(<>]/.test(prev) && (shell === 'PowerShell' || !isEscaped(line, k - 1))) || groupEnd === k - 1)) {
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
    const isGroup = m[i] === '(' && (shell === 'PowerShell' && /=\s*$/.test(m.slice(0, i)) || /(?:^|[;&|\n(]|(?:^|\s)[{!]|\b(?:if|elif|then|else|do|while|until|time))\s*$/.test(m.slice(Math.max(0, i - 80), i)))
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
export function words(s: string, shell: Dialect = 'Bash'): string[] {
  const out: string[] = []
  let cur = ''
  let q: string | null = null
  let isWord = false
  for (let i = 0; i < s.length; i++) {
    const c = s[i] ?? ''
    if (psEscape(s, i, q, shell)) {
      const escaped = s[++i] ?? ''
      cur += /[0abefnrtuv]/.test(escaped) ? c + escaped : escaped
      isWord = true
      continue
    }
    if (q !== null) {
      if (shell === 'PowerShell' && c === q && s[i + 1] === q) {
        cur += q
        i++
        continue
      }
      if (shell !== 'PowerShell' && q === '"' && c === '\\' && s[i + 1] === '"' && !isEscaped(s, i)) continue
      if (c === q && !(shell !== 'PowerShell' && q === '"' && isEscaped(s, i))) {
        q = null
      } else cur += c
      continue
    }
    if (c === '"' || c === "'") {
      q = c
      isWord = true
    } else if (/\s/.test(c)) {
      if (isWord) out.push(cur)
      cur = ''
      isWord = false
    } else {
      cur += c
      isWord = true
    }
  }
  if (isWord) out.push(cur)
  return out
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

type Argument = { raw: string; value: string }
const single = (raw: string) => /^'[^']*'$/.test(raw)
const rawWords = (s: string, shell: Dialect) => Array.from(bare(s, shell).matchAll(/\S+/g), m => s.slice(m.index, m.index + m[0].length))
const argumentsOf = (raw: string[], shell: Dialect): Argument[] =>
  raw.flatMap(s => words(s, shell).map(value => ({ raw: s, value })))

// A binding is a single, earlier, plain assignment, never a shell expansion or a second write.
const keyOf = (name: string, shell: Dialect) => shell === 'PowerShell' ? name.split(':').pop()!.toLowerCase() : name
function filled(arg: Argument | undefined, ctx: Ctx, scalar = false): string | undefined {
  if (!arg) return undefined
  const { raw, value } = arg
  if (single(raw) || !value.includes('$')) return value
  if (raw.includes("'") || /\\\$|\x60/.test(raw)) return undefined
  let unknown = false
  const refs = ctx.shell === 'Bash' ? /\$\{(\w+)\}|\$([1-9]|[A-Za-z_]\w*(?![\w:]))/g : /\$\{(\w+)\}|\$(\w+)(?![\w:])/g
  const result = value.replace(refs, (_, braced, name) => {
    const key = braced ?? name
    const known = ctx.shell === 'Bash' && /^[1-9]$/.test(key) ? ctx.args?.[Number(key) - 1] : ctx.bindings.get(keyOf(key, ctx.shell))
    if (known === undefined || ctx.shell === 'Bash' && !scalar && /\s/.test(known) && !raw.includes('"')) unknown = true
    return known ?? '$'
  })
  return unknown || result.includes('$') ? undefined : result
}

// Only a literal operand can name a file or folder.
function knownPath(arg: Argument | undefined, ctx: Ctx, redirect = false): string | undefined {
  if (!arg) return undefined
  const { raw } = arg
  const path = filled(arg, ctx)
  const literal = single(raw)
  const quoted = literal || /^"[^"]*"$/.test(raw)
  if (!path || /[\u0001\r\n]/.test(path) || /^[-~(]|^[a-zA-Z]:(?![\\/])/.test(path)) return undefined
  if (!literal && ctx.shell === 'PowerShell' && /\x60/.test(raw)) return undefined
  if ((!literal && /[$\x60]/.test(path)) || (ctx.shell === 'Batch' && /%/.test(path))) return undefined
  if (!quoted && /[*?[\]{}]/.test(path)) return undefined
  if (ctx.shell === 'Bash' && !literal && ((!quoted && /\\/.test(raw)) || /\\[$"\x60\\]/.test(raw))) return undefined
  if (redirect && (!quoted && /['"]/.test(raw) || path === '/dev/null' || /^\$null$/i.test(path))) return undefined
  return resolve(path, ctx.cwd)
}
const folder = (arg: Argument | undefined, ctx: Ctx) => knownPath(arg, ctx)?.replace(/(?<!:)(?<=.)\/$/, '')

type Redirect = { fd: string; raw: string; merge?: string; input?: boolean }
type Lexed = { args: string[]; redirects: Redirect[] }

function lexStage(s: string, shell: Dialect): Lexed {
  const mask = bare(s, shell).replace(/\$\{[^}]*\}/g, m => '_'.repeat(m.length))
  const result: Lexed = { args: [], redirects: [] }
  const pattern = shell === 'PowerShell'
    ? /(?<![^\s'"])([0123456*]?)(>>?|<)(?:&[^\s;|<>]*|\s*[^\s;&|<>]*)/g
    : /((?<![^\s;|&()])[0-9]+|&)?(?:>>?|<<<?|<)(?:&[^\s;|<>]*|\s*[^\s;&|<>]*)/g
  let text = s
  for (const m of mask.matchAll(pattern)) {
    const op = /^(.*?)(>>?|<<<?|<)/.exec(m[0])
    if (!op || (shell === 'Bash' && isEscaped(s, m.index))) continue
    if (shell === 'PowerShell' && /['"]/.test(mask[m.index - 1] ?? '') &&
        !/(?:^|\s)(?:'[^']*'|"[^"]*")$/.test(mask.slice(0, m.index))) continue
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
  if (items.some(r => r.input && !/^(?:0)?$/.test(r.fd))) return [undefined, undefined]
  const out = items.filter(item => !item.input)
  const files = out.filter(item => item.merge === undefined)
  const merges = out.filter(item => item.merge !== undefined)
  // Only one destination per stream and a simple stderr-to-stdout merge are understood.
  if (out.some(r => !/^(?:1|2|&|\*)?$/.test(r.fd)) || merges.some(r => r.fd !== '2' || r.merge !== '1') ||
      merges.length > 1 || files.length > 2) return [undefined, undefined]
  const both = files.filter(r => r.fd === '&' || r.fd === '*')
  const stdout = files.filter(r => r.fd === '' || r.fd === '1')
  const stderr = files.filter(r => r.fd === '2')
  if (both.length && out.length !== 1 || stdout.length > 1 || stderr.length > 1 || stderr.length && merges.length) return [undefined, undefined]
  const path = (r: Redirect) => knownPath(argumentsOf([r.raw], ctx.shell)[0], ctx, true)
  const first = both[0] ?? stdout[0]
  const second = both[0] ?? stderr[0]
  const success = first ? path(first) : pipe ? undefined : 1
  const error = second ? path(second) : merges.length
    ? ctx.shell === 'PowerShell' || !first || out.indexOf(first) < out.indexOf(merges[0]!) ? success : pipe ? undefined : 1
    : 2
  return [success, pipe === '|&' ? success : error]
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
const optionValue = (args: string[], details: string[], ...names: string[]) => {
  for (let k = 0; k < args.length; k++) {
    const a = args[k] ?? ''
    for (const n of names) {
      if (a === n) return plain(details[k + 1])
      if (a.startsWith(`${n}=`)) return plain(details[k]?.slice(n.length + 1))
    }
  }
}
// A Codex setting given as `-c key=value`, its value perhaps in TOML quotes: model_reasoning_effort="high".
const setting = (args: string[], details: string[], key: string) => {
  for (let k = 0; k < args.length; k++) {
    const v = args[k + 1]
    if ((args[k] === '-c' || args[k] === '--config') && v?.startsWith(`${key}=`)) return plain(details[k + 1]?.slice(key.length + 1))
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
export function runOf(w: string[], plain = w.length, values = w): Omit<Found, 'name' | 'output'> | null {
  let i = 0
  while (w[i] !== undefined && (isPrefix(w[i] ?? '') || /^(?:npx|bunx)$/.test(program(w[i])))) i++
  const name = program(w[i])
  const end = w.indexOf('--', i)
  const args = w.slice(i + 1, end === -1 ? undefined : end)
  const details = values.slice(i + 1, end === -1 ? undefined : end)
  const asked = args.slice(0, Math.max(0, plain - i - 1))
  const kept = (flag: string) => (args.includes(flag) ? { resumable: false as const } : {})
  if (name === 'codex' && args.includes('exec')) {
    const { help, others } = parse(asked, VALUED_BY.codex, /^(?:-h|--help|-V|--version)$/)
    if (help || others[0] === 'help' || (others[0] === 'exec' && others[1] === 'help')) return null
    const resume = args.indexOf('exec') + 1
    const id = optionValue(args, details, '--session-id') ?? (args[resume] === 'resume' ? details[resume + 1] : undefined)
    const model = args.some(a => /^(?:-m|--model)(?:=|$)/.test(a)) ? optionValue(args, details, '-m', '--model') : setting(args, details, 'model')
    return { family: 'codex', model, effort: setting(args, details, 'model_reasoning_effort'), ...(id && UUID.test(id) ? { session: id } : {}), ...kept('--ephemeral') }
  }
  if ((name === 'node' || name === 'bun') && /^codex-companion\.m?js$/.test(program(args[0]))) {
    if (/^(?:-h|--help|help)$/.test(asked[1] ?? '')) return null
    return { family: 'codex', model: optionValue(args, details, '-m', '--model'), effort: optionValue(args, details, '--effort') }
  }
  if (name === 'claude' && (args.includes('-p') || args.includes('--print'))) {
    if (parse(asked, VALUED_BY.claude, /^(?:-h|--help|-v|--version)$/, /^(?:-p|--print)$/).help) return null
    // The id it is given, else the one it resumes; a forked resume runs under an id of its own. Only a session id
    // (a UUID) counts: --resume also takes a search term.
    const id = optionValue(args, details, '--session-id') ?? (args.includes('--fork-session') ? undefined : optionValue(args, details, '--resume', '-r'))
    const session = id !== undefined && UUID.test(id) ? id : undefined
    return { family: 'claude', model: optionValue(args, details, '--model'), effort: optionValue(args, details, '--effort'), ...(session ? { session } : {}), ...kept('--no-session-persistence') }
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

// Recognise assignment syntax without running the right-hand side or re-tokenising its result.
const PS_LHS = /^(?:\[[^\]]+\]\s*)?(\$(?:\{[\w:]+\}|[\w:]+)(?:\s*,\s*\$(?:\{[\w:]+\}|[\w:]+))*)\s*(=|\+=|-=|\*=|\/=|%=|\+\+(?!\S)|--(?!\S))(?![-=])\s*/
function assignments(part: string, shell: Dialect) {
  if (shell === 'PowerShell') {
    const m = PS_LHS.exec(part)
    if (!m) return []
    const names = Array.from(m[1]!.matchAll(/\$\{?([\w:]+)/g), v => v[1]!)
    return [{ names, op: m[2], rhs: part.slice(m[0].length), plain: /^\$(?:\{\w+\}|\w+)$/.test(m[1]!) && !part.startsWith('[') }]
  }
  const words = rawWords(part, shell)
  if (words[0] === 'export') words.shift()
  const prefix = []
  for (const raw of words) {
    const m = /^([A-Za-z_]\w*)(=|\+=)(.*)$/.exec(raw)
    if (!m) break
    prefix.push({ names: [m[1]!], op: m[2], rhs: m[3]!, plain: false })
  }
  if (prefix.length === words.length) for (const a of prefix) a.plain = true
  return prefix
}

const parameter = /^\$(?:([1-9])|\{([1-9])\})$/
const expansion = /^\$(?:\w+|\{\w+\}|[@*])$/
function literalValue(arg: Argument | undefined, ctx: Ctx, assignment = false): string | undefined {
  if (!arg) return undefined
  const { raw, value } = arg
  const quoted = single(raw) || /^"[^"]*"$/.test(raw)
  const operand = raw.replace(/^"([^"]*)"$/, '$1')
  if (assignment && ctx.shell === 'PowerShell' && !quoted && !expansion.test(operand)) return undefined
  if (assignment && !single(raw) && value.includes('$') && !expansion.test(operand)) return undefined
  if (ctx.shell === 'Bash' && assignment && /^\$[@*]$/.test(operand))
    return ctx.args?.every(a => a !== undefined) ? ctx.args.join(' ') : undefined
  const known = filled(arg, ctx, assignment)
  if (known === undefined || /[$\x60\u0001\r\n]/.test(known) || !quoted && /[\s'"\[\]{}*?()<>|&;]/.test(operand.replace(/\$\{\w+\}/g, 'x'))) return undefined
  if (ctx.shell === 'Bash' && !single(raw) && (/\\/.test(raw) || raw.startsWith('~'))) return undefined
  return known
}

// Forward whole words, never re-tokenise a caller's substituted argument as shell syntax.
function passedArgs(argv: Argument[], ctx: Ctx): (string | undefined)[] | undefined {
  const args: (string | undefined)[] = []
  for (const arg of argv) {
    const raw = arg.raw
    if (ctx.shell === 'Bash' && /^(?:"\$[@*]"|\$[@*])$/.test(raw)) {
      if (raw === '"$*"') args.push(ctx.args?.every(a => a !== undefined) ? ctx.args.join(' ') : undefined)
      else {
        if (!ctx.args) return args.length ? [...args, undefined] : undefined
        if (!raw.startsWith('"') && ctx.args.some(a => a === undefined || !a || /[\s*?[\]]/.test(a))) return args.length ? [...args, undefined] : undefined
        args.push(...ctx.args)
      }
    } else {
      const pos = ctx.shell === 'Bash' && parameter.exec(raw)
      if (pos && ctx.args && Number(pos[1] ?? pos[2]) > ctx.args.length) continue
      // One unknown argument is still one slot; it does not hide later known arguments.
      args.push(literalValue(arg, ctx))
    }
  }
  return args
}

// Count writes throughout the code, including nested blocks; only an unconditional standalone assignment can bind.
// The walker makes the eligible value available at its statement, not before it.
function eligibleBindings(text: string, shell: Dialect) {
  const values = new Map<string, string>()
  const seen = new Set<string>()
  let unknownWrite = false
  let parametersKnown = true
  const write = (name: string, rhs?: string) => {
    const key = keyOf(name, shell)
    if (seen.has(key) || rhs === undefined || name.includes(':')) values.delete(key)
    else values.set(key, rhs)
    seen.add(key)
  }
  const scan = (src: string, dialect: Dialect, nested: boolean) => {
    const { text: outer, bodies } = lift(src, dialect)
    let depth = 0
    let end = 0
    for (const raw of split(outer, dialect)) {
      const at = outer.indexOf(raw, end)
      const background = dialect === 'Bash' && /^\s*&(?!&)/.test(outer.slice(at + raw.length))
      end = at + raw.length
      const pipe = stages(raw, dialect)
      for (const { part } of pipe) {
        const mask = bare(part, dialect).replace(/\$\{[^}]*\}/g, '')
        if (dialect === 'Bash' && /^(?:if|for|while|until|case|select)\b/.test(mask)) depth++
        const opens = (mask.match(dialect === 'PowerShell' ? /\{/g : /(?:^|[\s)])\{(?=\s|$)/g) ?? []).length
        depth += opens
        const body = part.replace(/^(?:(?:if|then|else|do|elif|while|until|[{}])\s+)+/, '').replace(/^(?:function\s+)?\w+\s*(?:\(\s*\))?\s*\{\s*/, '')
        const assigned = assignments(body, dialect)
        const a = assigned[0]
        for (const item of assigned) {
          const rhs = !nested && depth === 0 && !background && pipe.length === 1 && item.op === '=' && item.plain && item.names.length === 1 && body === part
            ? item.rhs : undefined
          for (const name of item.names) write(name, rhs)
        }
        const argv = argumentsOf(lexStage(body, dialect).args, dialect).map(a => a.value)
        const cmd = argv[0] ?? ''
        // Unmodelled writes invalidate named bindings; they never assign a new inferred value.
        if (dialect === 'Bash') {
          const builtin = argv[0] === 'builtin' || argv[0] === 'command' ? argv.slice(1) : argv
          if (builtin[0] === 'shift') parametersKnown = false
          if (builtin[0] === 'set') for (let i = 1; i < builtin.length; i++) {
            const flag = builtin[i]!
            if (!/^[-+][a-zA-Z]+$/.test(flag)) { parametersKnown = false; break }
            if (flag.endsWith('o') && builtin[i + 1] && !/^[-+]/.test(builtin[i + 1]!)) i++
          }
          if (/^(?:unset|export|read|local|declare|readonly|typeset|let)$/.test(cmd)) {
            for (const word of argv.slice(1)) {
              const name = /^(\w+)(?:[=+\[]|$)/.exec(word)?.[1]
              if (name && (cmd !== 'export' || word.includes('=')) && !assigned.some(a => a.names.includes(name))) write(name)
            }
            if (cmd === 'read' && !argv.slice(1).some(word => /^\w+$/.test(word))) write('REPLY')
          }
          const loop = /^(?:for|select)\s+(\w+)/.exec(body)?.[1]
          if (loop) write(loop)
          for (const raw of rawWords(body, dialect)) if (!single(raw)) for (const m of raw.matchAll(/\$\{(\w+):?=/g)) write(m[1]!)
          for (const m of mask.matchAll(/(?:^|[ (])(\w+)(?:\[[^\]]*\])?(?:\+\+|--|[+*/%-]=|\[[^\]]*\]=)/g)) if (!assigned.some(a => a.names.includes(m[1]!))) write(m[1]!)
          for (const m of mask.matchAll(/(?:\+\+|--)(\w+)\b/g)) if (mask.startsWith('((') || cmd === 'let') write(m[1]!)
        } else {
          if (/^(?:Set|New|Clear|Remove)-Variable$|^(?:sv|nv|clv|rv)$/i.test(cmd)) {
            const nameAt = argv.findIndex(v => /^-name$/i.test(v))
            const target = argv[nameAt < 0 ? 1 : nameAt + 1]
            if (target && /^[\w:]+$/.test(target)) write(target)
            else unknownWrite = true
          }
          if (/^(?:Set|New|Clear|Remove)-Item$/i.test(cmd)) {
            for (const arg of argv.slice(1)) if (/^(?:env|variable):\w+$/i.test(arg)) write(arg)
          }
          for (const m of mask.matchAll(/\$(?:\{([\w:]+)\}|([\w:]+))(?:\.\w+|\[[^\]]*\])*\s*(?:[+*/%-]?=|\+\+(?!\S)|--(?!\S))/g)) {
            const name = m[1] ?? m[2]!
            if (!assigned.some(a => a.names.includes(name))) write(name)
          }
          for (const m of mask.matchAll(/(?:\+\+|--)\$(?:\{([\w:]+)\}|([\w:]+))/g)) write(m[1] ?? m[2]!)
        }
        // A substitution inside double quotes is also a child write, not a binding.
        for (const raw of rawWords(part, dialect)) {
          if (single(raw) || !raw.includes('$(') || /[\\\x60]\$\(/.test(raw)) continue
          for (const v of words(raw, dialect)) for (const entry of lift(v, dialect).bodies) scan(entry.text, dialect, true)
        }
        // A child's writes cannot make a parent variable known.
        const child = shellOf(a && dialect === 'PowerShell' ? argumentsOf(lexStage(a.rhs, dialect).args, dialect).map(a => a.value) : argv)
        if (child && 'text' in child && !child.checks) scan(code(child.text, child.shell), child.shell, true)
        for (const [, n] of part.matchAll(MARKED)) {
          const entry = bodies[Number(n)]
          if (entry) scan(entry.text, dialect, true)
        }
        depth = Math.max(0, depth - (mask.match(dialect === 'PowerShell' ? /\}/g : /(?:^|\s)\}(?=\s|$)/g) ?? []).length)
        if (dialect === 'Bash' && /^(?:fi|done|esac)\b/.test(mask)) depth = Math.max(0, depth - 1)
      }
    }
  }
  scan(text, shell, false)
  return { eligible: unknownWrite ? new Map<string, string>() : values, parametersKnown }
}

// The runs a command starts, `codex … exec` and `claude -p`, itself or inside the scripts it runs, followed a few levels down.
export async function findRuns(command: string, cwd: string, read: Read, shell: Shell = 'Bash'): Promise<Found[]> {
  const found = await walk(command, { cwd: (resolve(cwd, undefined) ?? cwd).replace(/(?<!:)(?<=.)\/$/, ''), bindings: new Map(), depth: 0, reads: { left: READS }, unsure: command.includes('\r'), shell }, read)
  return found.map(f => ({ ...f, output: typeof f.output === 'string' ? f.output : undefined }))
}

// Reads shell text level by level; a lifted body comes already freed of its comments and heredocs (isCode).
async function walk(text: string, ctx: Ctx, read: Read, isCode = false, nested = false): Promise<Located[]> {
  const found: Located[] = []
  const source = isCode ? text : code(text, ctx.shell)
  const incoming = ctx.args
  const { eligible, parametersKnown } = nested ? { eligible: new Map<string, string>(), parametersKnown: true } : eligibleBindings(source, ctx.shell)
  if (!parametersKnown) ctx.args = undefined
  const { text: outer, bodies } = lift(source, ctx.shell)
  for (const raw of split(outer, ctx.shell)) {
    for (const stage of stages(raw, ctx.shell)) {
      const { pipe } = stage
      let part = stage.part
      const assigned = assignments(part, ctx.shell)
      for (const a of assigned) {
        for (const name of a.names) {
          const key = keyOf(name, ctx.shell)
          if (eligible.get(key) !== a.rhs || !a.plain || a.op !== '=') continue
          const value = literalValue(argumentsOf([a.rhs], ctx.shell)[0], ctx, true)
          if (value !== undefined) ctx.bindings.set(key, value)
        }
      }
      if (ctx.shell === 'PowerShell' && assigned[0]) {
        // Strings and variable/method expressions are data; only a command or a lifted expression can run.
        part = assigned[0].rhs
        if (!part || /^['"$\[]/.test(part)) continue
      }
      const lexed = lexStage(part, ctx.shell)
      const argv = argumentsOf(lexed.args, ctx.shell)
      const w = argv.map(a => a.value)
      const inner = shellOf(w)
      const streams = redirects(lexed.redirects, ctx, pipe)
      // A child has its own working folder.
      for (const [, n] of part.matchAll(MARKED)) {
        const body = bodies[Number(n)]
        if (!body) continue
        const got = await walk(body.text, { ...ctx, bindings: new Map(ctx.bindings) }, read, true, true)
        found.push(...got.map(f => ({ ...f, output: inherited(f.output, body.group && got.length === 1 ? streams : undefined) })))
      }
      if (inner?.checks && !ctx.unsure && !/[^\S \t\n]/.test(part)) continue
      if (inner !== undefined && 'text' in inner) {
        const operand = argv.find(a => a.value === inner.text)
        // Interpolated command text cannot establish any detail or literal script path.
        const dynamic = operand && !single(operand.raw) && /[$\x60]/.test(operand.raw)
        const command = filled(operand, ctx) ?? inner.text
        const got = await walk(command, { ...ctx, cwd: dynamic ? undefined : ctx.cwd, bindings: new Map(), args: undefined, unsure: true, shell: inner.shell }, dynamic ? async () => undefined : read, false, true)
        found.push(...got.map(f => dynamic
          ? { family: f.family, model: undefined, effort: undefined, cwd: undefined, output: undefined }
          : { ...f, output: inherited(f.output, got.length === 1 ? streams : undefined) }))
        continue
      }
      // Resolve only a launcher word or forwarded arguments for recognising a launch.
      let start = 0
      while (w[start] !== undefined && isPrefix(w[start]!)) start++
      const boundLauncher = filled(argv[start], ctx)
      if (boundLauncher && /^(?:codex|claude)$/.test(boundLauncher)) w[start] = boundLauncher
      const run = runOf(w, ctx.unsure ? 0 : sure(part, ctx.shell), argv.map(a => filled(a, ctx) ?? a.value))
      const forwarded = ctx.shell === 'Bash' && incoming && w.flatMap((v, i) => {
        const raw = argv[i]?.raw ?? ''
        if (/^(?:"\$@"|\$@|\$\*)$/.test(raw)) return incoming.map(a => a ?? MARK)
        if (raw === '"$*"') return [incoming.every(a => a !== undefined) ? incoming.join(' ') : MARK]
        const pos = parameter.exec(raw)
        return pos ? incoming.slice(Number(pos[1] ?? pos[2]) - 1, Number(pos[1] ?? pos[2])).map(a => a ?? MARK) : [v]
      })
      const detected = run ?? (forwarded ? runOf(forwarded, 0) : null)
      if (detected) {
        let cwd = run ? ctx.cwd : undefined
        if (detected.family === 'codex') {
          if (forwarded && forwarded.some(a => /^(?:-C|--cd)(?:=|$)/.test(a)) && !w.some(a => /^(?:-C|--cd)(?:=|$)/.test(a))) cwd = undefined
          for (let i = start + 1; i < w.length && w[i] !== '--'; i++) {
            if (w[i] === '-C' || w[i] === '--cd') cwd = folder(argv[++i], ctx)
            else if (w[i]?.startsWith('--cd=') || /^-C.+/.test(w[i] ?? '')) {
              const raw = argv[i]!.raw.replace(/^(['"]?)(?:--cd=|-C=?)/, '$1')
              cwd = folder(argumentsOf([raw], ctx.shell)[0], ctx)
            }
          }
        }
        found.push({ ...(run ?? { family: detected.family, model: undefined, effort: undefined }), cwd, output: streams[detected.family === 'codex' ? 1 : 0] })
        continue
      }
      const cmd = w[start] ?? ''
      if (/^(?:popd|Pop-Location)$/i.test(cmd)) {
        if (stages(raw, ctx.shell).length === 1) ctx.cwd = undefined
        continue
      }
      if (/^(?:cd|pushd|Set-Location|Push-Location|sl|chdir)$/i.test(cmd)) {
        const at = start + (ctx.shell === 'PowerShell' && /^-(?:LiteralPath|Path)$/i.test(w[start + 1] ?? '') ? 2 : 1)
        if (stages(raw, ctx.shell).length === 1) ctx.cwd = w.length === at + 1 ? folder(argv[at], ctx) : undefined
        continue
      }
      // The script: the first word after the runners, or a shell's script operand.
      let at = start
      const sh = shellOf(w.map((v, i) => {
        const bound = filled(argv[i], ctx)
        return bound && /^--?[\w-]+$/.test(bound) ? bound : v
      }))
      if (sh !== undefined) at = 'at' in sh ? sh.at : w.length
      const script = filled(argv[at], ctx)
      if (!isScript(script) || ctx.depth >= DEPTH || ctx.reads.left <= 0) continue
      const path = knownPath(argv[at], ctx)
      if (path === undefined) continue
      ctx.reads.left -= 1
      const body = await read(path)
      // A program started as ./x is no shell text.
      if (body === undefined || body.includes('\0')) continue
      const args = passedArgs(argv.slice(at + 1), ctx)
      const shell = sh?.shell ?? (/\.(?:cmd|bat)$/i.test(script ?? '') ? 'Batch' : /\.ps1$/i.test(script ?? '') ? 'PowerShell' : 'Bash')
      const unsure = body.includes('\r') || shell === 'Batch'
      const got = await walk(body, { cwd: ctx.cwd, bindings: new Map(), args, depth: ctx.depth + 1, reads: ctx.reads, unsure, shell }, read)
      if (got.length !== 1) {
        found.push(...got.map(f => ({ ...f, output: inherited(f.output) })))
        continue
      }
      // One run behind this line: its name and output, where the inner level did not say.
      const [one] = got as [Located]
      const output = streams[one.family === 'codex' ? 1 : 0]
      const first = args?.[0]
      const named = first !== undefined && !/[\\/$\x60\u0001]|^-/.test(first) ? first : undefined
      found.push({ ...one, name: one.name ?? stem(typeof output === 'string' ? output : undefined) ?? named, output: inherited(one.output, streams) })
    }
  }
  return found
}
