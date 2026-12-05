import { claudeRun, codexRun } from './view'

// A Codex or Claude CLI run found in a command: what its line says, and the file its output goes to.
export type Found = { family: 'codex' | 'claude'; model?: string; effort?: string; name?: string; output?: string }
type Read = (path: string) => Promise<string | undefined>
type Ctx = { cwd: string; vars: Record<string, string>; args: string[]; depth: number; reads: { left: number } }

// shortcut: a small reader of shell text, enough for scripts that call scripts that run codex or claude; eval,
// functions and loops over files are not followed. Upgrade only if a real launcher goes unseen.
const DEPTH = 4
const READS = 12

// Shell text split into statements at newlines, `;`, `&&`, `||` and a lone `&`, outside quotes; comment lines dropped.
export function statements(text: string): string[] {
  const out: string[] = []
  let cur = ''
  let q: string | null = null
  const src = text.replace(/^\s*#.*$/gm, '')
  for (let i = 0; i < src.length; i++) {
    const c = src[i] ?? ''
    if (q !== null) {
      cur += c
      if (c === q && !(q === '"' && src[i - 1] === '\\')) q = null
      continue
    }
    if (c === '"' || c === "'") q = c
    const isAmp = c === '&' && src[i - 1] !== '>' && src[i + 1] !== '>'
    if (c === '\n' || c === ';' || isAmp || (c === '|' && src[i + 1] === '|')) {
      if (src[i + 1] === c && c !== '\n') i++
      out.push(cur)
      cur = ''
      continue
    }
    cur += c
  }
  out.push(cur)
  return out.map(s => s.trim()).filter(Boolean)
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
    .replace(/\$\{(\w+)(?::?[-?=+]([^}]*))?\}|\$(\w+)/g, (_, braced?: string, fallback?: string, bare?: string) => {
      const k = braced ?? bare ?? ''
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

// Where a statement sends its standard output: `> file` or `1> file`, not `2>` or `>&`.
const redirect = (s: string) => {
  const m = /(?:^|\s)1?>>?\s*("[^"]+"|'[^']+'|[^\s&|;<>]+)/.exec(s)
  return m?.[1]?.replace(/^["']|["']$/g, '')
}
const stem = (path?: string) => path?.split('/').pop()?.replace(/\.[^.]+$/, '')
const isScript = (w?: string) => w !== undefined && (/\.(?:sh|bash|ps1|cmd|bat)$/i.test(w) || w.startsWith('./'))
const LEAD = new Set(['&', 'exec', 'source', '.', 'call', 'nohup', 'time', 'command'])
const SHELL = /^(?:.*[\\/])?(?:ba|z)?sh(?:\.exe)?$|^(?:.*[\\/])?(?:pwsh|powershell)(?:\.exe)?$/i

// The runs a command starts, `codex … exec` and `claude -p`, itself or inside the scripts it runs, followed a few levels down.
export async function findRuns(command: string, cwd: string, read: Read): Promise<Found[]> {
  return walk(command, { cwd, vars: {}, args: [], depth: 0, reads: { left: READS } }, read)
}

async function walk(text: string, ctx: Ctx, read: Read): Promise<Found[]> {
  const found: Found[] = []
  for (const raw of statements(text)) {
    // A shell's -c or -Command text is shell text of its own, read before this level's variables touch it.
    const inner = /(?:^|\s)-(?:c|lc|Command)\s+(['"])([\s\S]*)\1/.exec(raw)?.[2]
    if (inner !== undefined) {
      const got = await walk(inner, ctx, read)
      if (got.length > 0) {
        found.push(...got)
        continue
      }
    }
    const line = expand(raw, ctx.vars, ctx.args)
    const codex = codexRun(line)
    const claude = codex ? null : claudeRun(line)
    if (codex || claude) {
      found.push({ family: codex ? 'codex' : 'claude', ...(codex ?? claude), output: out(line, ctx.cwd) })
      continue
    }
    const w = words(line)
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
    if (body === undefined) continue
    const end = w.findIndex((x, i) => i > 0 && /^(?:\d?>|&>|<)/.test(x))
    const args = w.slice(1, end === -1 ? undefined : end)
    const got = await walk(body, { cwd: ctx.cwd, vars: env, args, depth: ctx.depth + 1, reads: ctx.reads }, read)
    if (got.length !== 1) {
      found.push(...got)
      continue
    }
    // One run behind this line: its name and output, where the inner level did not say.
    const [one] = got as [Found]
    const output = out(line, ctx.cwd)
    const named = args[0] !== undefined && !/[\\/]|^-/.test(args[0]) ? args[0] : undefined
    found.push({ ...one, name: one.name ?? stem(output) ?? named, output: one.output ?? output })
  }
  return found
}

const out = (line: string, cwd: string) => {
  const r = redirect(line)
  return r === undefined || r === '/dev/null' || /^\$null$/i.test(r) ? undefined : resolve(r, cwd)
}
