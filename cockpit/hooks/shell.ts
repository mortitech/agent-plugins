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

// Shell text without its comment lines and heredoc bodies: a heredoc is data fed to a program, not commands.
function code(text: string): string {
  const lines = text.split(/\r?\n/)
  const kept: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    if (/^\s*#/.test(line)) continue
    kept.push(line)
    const at = bare(line).search(/(?<!<)<<(?!<)/)
    const tag = at === -1 ? undefined : /^<<-?\s*(['"]?)(\w+)\1/.exec(line.slice(at))?.[2]
    if (tag === undefined) continue
    while (i + 1 < lines.length && (lines[i + 1] ?? '').trim() !== tag) i++
    i++
  }
  return kept.join('\n')
}

// Shell text split into statements at newlines, `;`, `&&`, `||` and a lone `&`, outside quotes.
export function statements(text: string): string[] {
  const src = code(text)
  const m = bare(src)
  const out: string[] = []
  let from = 0
  for (let i = 0; i < m.length; i++) {
    const c = m[i]
    const isAmp = c === '&' && m[i - 1] !== '>' && m[i + 1] !== '>'
    if (c === '\n' || c === ';' || isAmp || (c === '|' && m[i + 1] === '|')) {
      out.push(src.slice(from, i))
      if (m[i + 1] === c && c !== '\n') i++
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
const stem = (path?: string) => path?.split('/').pop()?.replace(/\.[^.]+$/, '')
// A script by its extension, or a ./name with none (a shebang launcher; a binary one is skipped once read).
const isScript = (w?: string) => w !== undefined && (/\.(?:sh|bash|ps1|cmd|bat)$/i.test(w) || /^\.\/(?:[^/]+\/)*[^./]+$/.test(w))
const LEAD = new Set(['&', 'exec', 'source', '.', 'call', 'nohup', 'time', 'command'])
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

// The shell text a shell runs with -c (PowerShell's -Command), to be read as shell text of its own.
const shellText = (w: string[]) => {
  let i = 0
  while (w[i] !== undefined && isPrefix(w[i] ?? '')) i++
  if (!SHELL.test(w[i] ?? '')) return undefined
  const k = w.findIndex((x, j) => j > i && /^-(?:l?c|command)$/i.test(x))
  return k === -1 ? undefined : w[k + 1]
}

// The runs a command starts, `codex … exec` and `claude -p`, itself or inside the scripts it runs, followed a few levels down.
export async function findRuns(command: string, cwd: string, read: Read): Promise<Found[]> {
  return walk(command, { cwd, vars: {}, args: [], depth: 0, reads: { left: READS } }, read)
}

async function walk(text: string, ctx: Ctx, read: Read): Promise<Found[]> {
  const found: Found[] = []
  for (const raw of statements(text)) {
    // A shell's -c text is read before this level's variables touch it.
    const inner = shellText(words(raw))
    if (inner !== undefined) {
      found.push(...(await walk(inner, ctx, read)))
      continue
    }
    for (const stage of stages(expand(raw, ctx.vars, ctx.args))) {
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
      while (w[0] !== undefined && (LEAD.has(w[0]) || SHELL.test(w[0]) || (w[0].startsWith('-') && !isScript(w[0])))) w.shift()
      const script = w[0]
      if (!isScript(script) || ctx.depth >= DEPTH || ctx.reads.left <= 0) continue
      ctx.reads.left -= 1
      const body = await read(resolve(script ?? '', ctx.cwd))
      // A program started as ./x is no shell text.
      if (body === undefined || body.includes('\0')) continue
      const end = w.findIndex((x, i) => i > 0 && /^(?:\d?>|&>|<)/.test(x))
      const args = w.slice(1, end === -1 ? undefined : end)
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
