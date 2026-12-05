// A Codex or Claude CLI run found in a command: what its line says, and the file its output goes to.
export type Found = { family: 'codex' | 'claude'; model?: string; effort?: string; name?: string; output?: string }
type Read = (path: string) => Promise<string | undefined>
type Ctx = { cwd: string; vars: Record<string, string>; args: string[]; depth: number; reads: { left: number } }

// shortcut: a small reader of shell text, enough for scripts that call scripts that run codex or claude; eval,
// functions and loops over files are not followed. Upgrade only if a real launcher goes unseen.
const DEPTH = 4
const READS = 12

// The text with what is inside quotes blanked out, so separators, pipes and redirects are found only outside quotes.
export function bare(s: string): string {
  let out = ''
  let q: string | null = null
  for (let i = 0; i < s.length; i++) {
    const c = s[i] ?? ''
    if (q === null) {
      if (c === '"' || c === "'") q = c
      out += c
    } else if (c === q && !(q === '"' && s[i - 1] === '\\')) {
      q = null
      out += c
    } else out += '_'
  }
  return out
}

// Shell text without its comments and heredoc bodies: a heredoc is data fed to a program, not commands. Quotes are
// followed across lines, so a quoted # or << is text; a heredoc ends at a line that is exactly its word (tabs before
// it allowed for <<-).
function code(text: string): string {
  const lines = text.split(/\r?\n/)
  const kept: string[] = []
  let q: string | null = null
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    let end = line.length
    let mask = ''
    for (let k = 0; k < line.length; k++) {
      const c = line[k] ?? ''
      if (q === null && c === '#' && (k === 0 || /\s/.test(line[k - 1] ?? ''))) {
        end = k
        break
      }
      if (q === null) {
        if (c === '"' || c === "'") q = c
        mask += c
      } else if (c === q && !(q === '"' && line[k - 1] === '\\')) {
        q = null
        mask += c
      } else mask += '_'
    }
    kept.push(line.slice(0, end))
    if (q !== null) continue
    const at = mask.search(/(?<!<)<<(?!<)/)
    const m = at === -1 ? null : /^<<(-?)\s*(?:'([^']*)'|"([^"]*)"|\\?([^\s'"<>|&;()]+))/.exec(line.slice(at))
    const tag = m?.[2] ?? m?.[3] ?? m?.[4]
    if (!m || !tag) continue
    const isEnd = (l: string) => (m[1] === '-' ? l.replace(/^\t+/, '') : l) === tag
    while (i + 1 < lines.length && !isEnd(lines[i + 1] ?? '')) i++
    i++
  }
  return kept.join('\n')
}

// Shell text split into statements at newlines, `;`, `&&`, `||`, a lone `&` and a group's brackets, outside quotes.
// A ( opens a group after a separator, a space, $ or <, as in (cmd), $(cmd) and <(cmd); in Foo('x') it is a call.
export function statements(text: string): string[] {
  const src = code(text)
  const m = bare(src)
  const out: string[] = []
  let from = 0
  for (let i = 0; i < m.length; i++) {
    const c = m[i]
    const isAmp = c === '&' && m[i - 1] !== '>' && m[i + 1] !== '>'
    const isGroup = c === ')' || (c === '(' && (i === 0 || /[\s$;&|(<>]/.test(m[i - 1] ?? '')))
    if (c === '\n' || c === ';' || isAmp || isGroup || (c === '|' && m[i + 1] === '|')) {
      out.push(src.slice(from, i))
      if (m[i + 1] === c && c !== '\n' && !isGroup) i++
      from = i + 1
    }
  }
  out.push(src.slice(from))
  return out.map(s => s.trim()).filter(Boolean)
}

// A statement's pipeline stages: each runs a program of its own.
const stages = (s: string) => {
  const m = bare(s)
  const out: string[] = []
  let from = 0
  for (let i = 0; i < m.length; i++) {
    if (m[i] !== '|') continue
    out.push(s.slice(from, i))
    from = i + 1
  }
  out.push(s.slice(from))
  return out.map(x => x.trim()).filter(Boolean)
}

// A statement's words with quotes taken off (an escaped quote inside double quotes kept).
export function words(s: string): string[] {
  const out: string[] = []
  let cur = ''
  let q: string | null = null
  let isWord = false
  for (let i = 0; i < s.length; i++) {
    const c = s[i] ?? ''
    if (q !== null) {
      if (q === '"' && c === '\\' && s[i + 1] === '"') continue
      if (c === q && !(q === '"' && s[i - 1] === '\\')) q = null
      else cur += c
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

// $name, ${name}, ${name:-default}, $1…$9 and "$@" from the script's own variables and arguments.
export function expand(s: string, vars: Record<string, string>, args: string[]): string {
  return s
    .replace(/"\$[@*]"|\$[@*]/g, () => args.map(a => (/\s/.test(a) ? `"${a}"` : a)).join(' '))
    .replace(/\$\{(\w+)(?::?[-?=+]([^}]*))?\}|\$(\w+)/g, (_, braced?: string, fallback?: string, plainName?: string) => {
      const k = braced ?? plainName ?? ''
      const v = /^\d+$/.test(k) ? args[Number(k) - 1] : vars[k]
      return v ?? fallback ?? ''
    })
}

// A path as this computer reads it: Git Bash's /d/x is D:/x; a relative one is taken from the working folder.
export function resolve(path: string, cwd: string): string {
  const p = path.replace(/\\/g, '/')
  const drive = /^\/([a-zA-Z])(\/.*)?$/.exec(p)
  if (drive) return `${(drive[1] ?? '').toUpperCase()}:${drive[2] ?? '/'}`
  if (/^[a-zA-Z]:\//.test(p) || p.startsWith('/')) return p
  const parts = `${cwd.replace(/\\/g, '/').replace(/\/$/, '')}/${p}`.split('/')
  return parts.filter((x, i) => x !== '.' && !(x === '' && i > 0)).join('/')
}

// Where a stage sends its standard output: `> file`, `1> file` or PowerShell's `*> file`, outside quotes; not `2>` or `>&`.
const redirect = (s: string) => {
  const m = /(?:^|\s)[1*]?>>?\s*("[^"]*"|'[^']*'|[^\s&|;<>]+)/.exec(bare(s))
  if (m?.[1] === undefined) return undefined
  const at = m.index + m[0].length - m[1].length
  return s.slice(at, at + m[1].length).replace(/^["']|["']$/g, '')
}
// A file's name without its folder and extension: a run's name from the file it writes.
export const stem = (path?: string) => path?.split('/').pop()?.replace(/\.[^.]+$/, '')
// A script by its extension, or a ./name with none (a shebang launcher; a binary one is skipped once read). A word
// with a bracket is a call's text, as in [IO.File]::ReadAllText('x.sh').
const isScript = (w?: string) => w !== undefined && !w.includes('(') && (/\.(?:sh|bash|ps1|cmd|bat)$/i.test(w) || /^\.\/(?:[^/]+\/)*[^./]+$/.test(w))
// Words before the program a statement starts: runners, and the shell's keywords that open a block or a branch.
const LEAD = new Set(['&', 'exec', 'source', '.', 'call', 'nohup', 'time', 'command', 'env', '{', '!', 'if', 'elif', 'then', 'else', 'do', 'while', 'until'])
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

// The run a stage's words start: `codex … exec`, the Codex companion script, or `claude` with -p or --print. Only the
// program in the first place counts, and only its own options, before a `--`; quoted text is a word like any other.
export function runOf(w: string[]): Omit<Found, 'name' | 'output'> | null {
  let i = 0
  while (w[i] !== undefined && (isPrefix(w[i] ?? '') || /^(?:npx|bunx)$/.test(program(w[i])))) i++
  const name = program(w[i])
  const end = w.indexOf('--', i)
  const args = w.slice(i + 1, end === -1 ? undefined : end)
  if (name === 'codex' && args.includes('exec')) return { family: 'codex', model: option(args, '-m', '--model') ?? setting(args, 'model'), effort: setting(args, 'model_reasoning_effort') }
  if ((name === 'node' || name === 'bun') && /^codex-companion\.m?js$/.test(program(args[0]))) return { family: 'codex', model: option(args, '-m', '--model'), effort: option(args, '--effort') }
  if (name === 'claude' && (args.includes('-p') || args.includes('--print'))) return { family: 'claude', model: option(args, '--model'), effort: option(args, '--effort') }
  return null
}

// A shell's options that take a value, which is no script.
const VALUED = { pwsh: /^-(?:executionpolicy|ep|ex|windowstyle|w|workingdirectory|wd|version|configurationname|settingsfile|outputformat|of|o|inputformat)$/i, sh: /^(?:-o|-O|--rcfile|--init-file)$/ }
// A shell's own options, read up to its first operand: the shell text it runs (bash's -c, which may share a group
// such as -lc, takes that operand; PowerShell's -Command the next word), or where its script operand is. Words after
// the script are the script's arguments, not the shell's options.
function shellOf(w: string[]): { text: string } | { at: number } | undefined {
  let i = 0
  while (w[i] !== undefined && isPrefix(w[i] ?? '')) i++
  if (!SHELL.test(w[i] ?? '')) return undefined
  const isPwsh = /^(?:pwsh|powershell)$/.test(program(w[i]))
  let hasC = false
  let k = i + 1
  for (; k < w.length; k++) {
    const a = w[k] ?? ''
    if (a === '--') {
      k++
      break
    }
    if (!a.startsWith('-') || a === '-') break
    if (isPwsh ? /^-(?:c|command)$/i.test(a) : /^-[a-z]*c[a-z]*$/.test(a)) {
      if (isPwsh) return { text: w[k + 1] ?? '' }
      hasC = true
    } else if ((isPwsh ? VALUED.pwsh : VALUED.sh).test(a)) k++
  }
  return hasC ? { text: w[k] ?? '' } : { at: k }
}

// The runs a command starts, `codex … exec` and `claude -p`, itself or inside the scripts it runs, followed a few levels down.
export async function findRuns(command: string, cwd: string, read: Read): Promise<Found[]> {
  return walk(command, { cwd, vars: {}, args: [], depth: 0, reads: { left: READS } }, read)
}

async function walk(text: string, ctx: Ctx, read: Read): Promise<Found[]> {
  const found: Found[] = []
  for (const raw of statements(text)) {
    for (const part of stages(raw)) {
      // A shell's -c text is read before this level's variables touch it.
      const inner = shellOf(words(part))
      if (inner !== undefined && 'text' in inner) {
        found.push(...(await walk(inner.text, ctx, read)))
        continue
      }
      const stage = expand(part, ctx.vars, ctx.args)
      const w = words(stage)
      const run = runOf(w)
      if (run) {
        found.push({ ...run, output: out(stage, ctx.cwd) })
        continue
      }
      const env: Record<string, string> = {}
      while (w[0] !== undefined && /^\w+=/.test(w[0])) {
        const [k = '', ...v] = (w.shift() ?? '').split('=')
        env[k] = v.join('=')
      }
      if (w.length === 0) {
        Object.assign(ctx.vars, env)
        continue
      }
      if (w[0] === 'cd' || w[0] === 'pushd' || w[0] === 'Set-Location') {
        if (w[1] !== undefined) ctx.cwd = resolve(w[1], ctx.cwd)
        continue
      }
      // The script: the first word after the runners, or a shell's script operand.
      let at = 0
      while (w[at] !== undefined && LEAD.has(w[at] ?? '')) at++
      const sh = shellOf(w)
      if (sh !== undefined) at = 'at' in sh ? sh.at : w.length
      const script = w[at]
      if (!isScript(script) || ctx.depth >= DEPTH || ctx.reads.left <= 0) continue
      ctx.reads.left -= 1
      const body = await read(resolve(script ?? '', ctx.cwd))
      // A program started as ./x is no shell text.
      if (body === undefined || body.includes('\0')) continue
      const end = w.findIndex((x, i) => i > at && /^(?:\d?>|&>|<)/.test(x))
      const args = w.slice(at + 1, end === -1 ? undefined : end)
      const got = await walk(body, { cwd: ctx.cwd, vars: env, args, depth: ctx.depth + 1, reads: ctx.reads }, read)
      if (got.length !== 1) {
        found.push(...got)
        continue
      }
      // One run behind this line: its name and output, where the inner level did not say.
      const [one] = got as [Found]
      const output = out(stage, ctx.cwd)
      const named = args[0] !== undefined && !/[\\/]|^-/.test(args[0]) ? args[0] : undefined
      found.push({ ...one, name: one.name ?? stem(output) ?? named, output: one.output ?? output })
    }
  }
  return found
}

const out = (stage: string, cwd: string) => {
  const r = redirect(stage)
  return r === undefined || r === '/dev/null' || /^\$null$/i.test(r) ? undefined : resolve(r, cwd)
}
