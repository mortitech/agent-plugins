import { expect, test } from 'claude-code/testing'

import { expand, findRuns as readRuns, parseLaunchers, resolve, statements, words } from './shell'

// Earlier reader tests compare the original fields exactly; the destination metadata is tested separately below.
const findRuns = async (...args: Parameters<typeof readRuns>) =>
  (await readRuns(...args)).map(({ append: _append, toCall: _toCall, ...run }) => run)

// The launcher chain one project uses: a batch script, two wrappers, and the one runner that calls codex.
const S = '/d/code/shop/.runs'
const FILES: Record<string, string> = {
  'D:/code/shop/.runs/batch-fixes.sh': [
    '#!/bin/bash',
    `cd ${S}`,
    `s=${S}`,
    './run-codex-full.sh coupon-fix-sol gpt-6.2-sol high /d/code/shop/web $s/brief-coupon.md > coupon-fix-sol.out 2>&1 &',
    './run-codex.sh cart-tests-luna gpt-6-luna medium /d/code/shop/api $s/brief-cart.md > cart-tests-luna.out 2>&1 &',
    'wait',
    'for n in coupon-fix-sol cart-tests-luna; do echo == $n; grep -E "attempt|^model:" $n.out; done',
  ].join('\n'),
  'D:/code/shop/.runs/run-codex-full.sh': `#!/usr/bin/env bash\n# no sandbox\nCODEX_SANDBOX_ARGS="-s danger-full-access" exec bash ${S}/codex-run.sh "$@"\n`,
  'D:/code/shop/.runs/run-codex.sh': `#!/usr/bin/env bash\nexec bash ${S}/codex-run.sh "$@"\n`,
  'D:/code/shop/.runs/codex-run.sh': [
    '#!/usr/bin/env bash',
    `SP="${S}"`,
    'name=$1; model=$2; effort=$3; dir=$4; brief=$5',
    'read -r -a sandbox <<< "${CODEX_SANDBOX_ARGS:--s workspace-write}"',
    'case "$model" in gpt-6.2-sol) tier=ultrafast;; *) tier=priority;; esac',
    'for i in 1 2 3 4; do',
    '  rm -f "${SP:?}/${name:?}-result.md"',
    '  cat "$SP/codex-preamble.md" "$brief" | codex exec --ephemeral "${sandbox[@]}" -m "$model" -c model_reasoning_effort="\\"$effort\\"" -c service_tier="\\"$tier\\"" -C "$dir" -o "$SP/$name-result.md" - > "$SP/$name-run.log" 2>&1',
    '  if [ -s "$SP/$name-result.md" ]; then echo "$name attempt $i: done"; break; fi',
    'done',
    'grep -E -m2 "^model:|^reasoning effort:" "$SP/$name-run.log"',
  ].join('\n'),
  'D:/repo/gradlew': '#!/bin/sh\nexec java -jar gradle.jar "$@"\n',
  // A review launcher: the PR name and the model as arguments, the answer written to a file named after the PR.
  'D:/code/shop/.runs/review.sh': `#!/usr/bin/env bash\ncd ${S}\ncat brief-$1.md | claude -p --model "$2" --effort=xhigh --allowedTools Read > "$1-review.md" 2>&1\n`,
}
const read = async (path: string) => FILES[path]
const LOG = 'D:/code/shop/.runs'

test('configured launcher names match across interpreters and through a shell script', async () => {
  const launchers = parseLaunchers('notes.mjs=antigravity, index.py=codex, summary.ts=claude')
  const script = async (path: string) => path === 'D:/repo/wrap.sh' ? 'nohup node ./scripts/NOTES.MJS --model sample-high\n' : undefined
  expect(await readRuns('./wrap.sh', 'D:/repo', script, 'Bash', launchers)).toMatchObject([
    { family: 'antigravity', model: 'sample', effort: 'high' },
  ])
  for (const program of ['python', 'python3', 'py']) {
    expect(await readRuns(`${program} ./index.py --model sample --effort=low 2> index.log`, 'D:/repo', read, 'Bash', launchers))
      .toEqual([{ family: 'codex', model: 'sample', effort: 'low', output: undefined }])
  }
  for (const program of ['bun', 'deno']) {
    expect(await readRuns(`${program} summary.ts --model sample --effort medium`, 'D:/repo', read, 'Bash', launchers))
      .toMatchObject([{ family: 'claude', model: 'sample', effort: 'medium' }])
  }
})

test('empty settings, unconfigured names and launcher help start no run', async () => {
  const launchers = parseLaunchers('notes.mjs=antigravity')
  for (const command of ['node other.mjs', 'node notes.mjs --help', 'node notes.mjs -h', 'node --help notes.mjs'])
    expect(await readRuns(command, 'D:/repo', read, 'Bash', launchers)).toEqual([])
  expect(await readRuns('node notes.mjs', 'D:/repo', read, 'Bash', parseLaunchers(''))).toEqual([])
})

test('a malformed launcher entry leaves its valid neighbours available', () => {
  expect([...parseLaunchers(' notes.mjs = antigravity , missing, =claude, wrong.py=other, folder/index.py=codex, extra.py=codex=claude, INDEX.py=codex, empty= ')])
    .toEqual([['notes.mjs', 'antigravity'], ['index.py', 'codex']])
})

test('Codex runs are found inside the scripts a command runs, whatever the scripts are called', async () => {
  // A batch started from PowerShell through Git Bash: two runs, each named, with the model, effort and log its runner
  // uses; its runner's --ephemeral keeps no session to resume.
  const batch = `& 'C:\\Program Files\\Git\\bin\\bash.exe' -c 'cd ${S} && ./batch-fixes.sh'`
  expect(await findRuns(batch, 'D:/elsewhere', read)).toEqual([
    { family: 'codex', model: 'gpt-6.2-sol', effort: 'high', resumable: false, name: 'coupon-fix-sol', output: `${LOG}/coupon-fix-sol-run.log` },
    { family: 'codex', model: 'gpt-6-luna', effort: 'medium', resumable: false, name: 'cart-tests-luna', output: `${LOG}/cart-tests-luna-run.log` },
  ])
  // One wrapper call from the session's folder, its own output redirected and grepped after.
  const one = `cd ${S} && ./run-codex.sh gift-card-sol gpt-6.2-sol high /d/code/shop/api ${S}/brief.md > gift-card-sol.out 2>&1; grep -E "attempt|^model:" gift-card-sol.out`
  expect(await findRuns(one, 'D:/elsewhere', read)).toEqual([{ family: 'codex', model: 'gpt-6.2-sol', effort: 'high', resumable: false, name: 'gift-card-sol', output: `${LOG}/gift-card-sol-run.log` }])
  // codex itself, as before; it keeps its session unless told not to.
  expect(await findRuns('codex exec -m gpt-6.2-sol "fix it" > run.out', 'D:/repo', read)).toEqual([{ family: 'codex', model: 'gpt-6.2-sol', effort: undefined, output: undefined }])
  expect((await findRuns('codex exec --ephemeral -m gpt-6.2-sol "fix it" > run.out', 'D:/repo', read))[0]?.resumable).toBe(false)
  // Reading or naming a script runs nothing, and a script that never reaches codex is no run.
  for (const command of [`Get-Content ${S}/run-codex.sh`, `cat ${S}/codex-run.sh | head`, 'grep -n codex notes.md', './gradlew test'])
    expect(await findRuns(command, 'D:/repo', read)).toEqual([])
})

test('Claude CLI runs (claude -p or --print) are found as Codex runs are, with the model and effort their flags name', async () => {
  expect(await findRuns('claude -p --model claude-opus-5-5 --effort high "Review the diff" > review.md', 'D:/repo', read)).toEqual([
    { family: 'claude', model: 'claude-opus-5-5', effort: 'high', output: 'D:/repo/review.md' },
  ])
  // Through a script, reading its prompt from a pipe: named after its first argument, its answer in the file it names.
  expect(await findRuns(`${S}/review.sh pr-42 claude-opus-5-5`, 'D:/elsewhere', read)).toEqual([
    { family: 'claude', model: 'claude-opus-5-5', effort: 'xhigh', name: 'pr-42', output: `${LOG}/pr-42-review.md` },
  ])
  // The engine's own file from PowerShell, and --print with a model alias and no effort.
  const exe = '& "C:\\Users\\me\\AppData\\Roaming\\Claude\\claude-code\\2.1.335\\claude.exe" -p "Reply ok." --model claude-haiku-5-5 --max-turns 1'
  expect(await findRuns(exe, 'D:/repo', read)).toEqual([{ family: 'claude', model: 'claude-haiku-5-5', effort: undefined, output: undefined }])
  expect(await findRuns('claude --print --model sonnet < brief.md', 'D:/repo', read)).toEqual([{ family: 'claude', model: 'sonnet', effort: undefined, output: undefined }])
  // Its session: the id it is given or resumes; a forked resume gets one of its own; one kept on no disk is not resumable.
  const id = '5b0c3f2e-1d2a-4c5b-9e8f-0a1b2c3d4e5f'
  expect((await findRuns(`claude -p --session-id ${id} --model claude-opus-5-5 "go"`, 'D:/repo', read))[0]?.session).toBe(id)
  expect((await findRuns(`claude -p --resume=${id} "fix"`, 'D:/repo', read))[0]?.session).toBe(id)
  expect((await findRuns(`claude -p -r ${id} "fix"`, 'D:/repo', read))[0]?.session).toBe(id)
  expect((await findRuns(`claude -p --resume ${id} --fork-session "fix"`, 'D:/repo', read))[0]?.session).toBe(undefined)
  const fork = '6c1d4f3a-2e3b-4d6c-8f9a-1b2c3d4e5f60'
  expect((await findRuns(`claude -p --resume ${id} --fork-session --session-id ${fork} "fix"`, 'D:/repo', read))[0]?.session).toBe(fork)
  expect((await findRuns('claude -p --no-session-persistence "go"', 'D:/repo', read))[0]?.resumable).toBe(false)
  // The CLI's other commands, an interactive session, and text that only names it are no run.
  for (const command of ['claude plugin validate cockpit', 'claude --version', 'claude', 'claude --model opus', 'grep -n "claude -p" notes.md', 'echo use claude -p'])
    expect(await findRuns(command, 'D:/repo', read)).toEqual([])
})

test("a run is the program a pipeline stage starts, read from its words: quoted text and heredocs are data", async () => {
  const run = (command: string, read = async (_: string) => undefined as string | undefined) => findRuns(command, 'D:/repo', read)
  const one = (family: 'codex' | 'claude', model?: string, effort?: string, output?: string) => [{ family, model, effort, output }]
  expect(await run('codex exec -m gpt-6.2-sol -c model_reasoning_effort="high" "fix it"')).toEqual(one('codex', 'gpt-6.2-sol', 'high'))
  expect(await run('cd D:/repo && codex -m gpt-6-luna exec resume --last')).toEqual(one('codex', 'gpt-6-luna'))
  expect(await run(`codex exec -c 'model="gpt-6.2-astra"' "review"`)).toEqual(one('codex', 'gpt-6.2-astra'))
  expect(await run('& "C:\\Tools\\codex.exe" exec --model=gpt-6.2-astra "review"')).toEqual(one('codex', 'gpt-6.2-astra'))
  expect(await run('node "C:/plugins/codex/scripts/codex-companion.mjs" task --effort medium')).toEqual(one('codex', undefined, 'medium'))
  // A program path with spaces, each stage of a pipeline, a run behind nohup.
  expect(await run(`& 'C:\\Program Files\\Claude\\claude.exe' -p hello`)).toEqual(one('claude'))
  expect((await run('codex exec "draft" | claude -p "review" > review.md')).map(f => [f.family, f.output])).toEqual([['codex', undefined], ['claude', 'D:/repo/review.md']])
  expect(await run('nohup claude -p --model opus "go" > out.md &')).toEqual(one('claude', 'opus', undefined, 'D:/repo/out.md'))
  // Quoted words are the prompt: the flags and the redirect are the real ones after it.
  expect(await run('claude -p "use --model haiku --effort low > x.md" --model opus --effort high > real.md')).toEqual(one('claude', 'opus', 'high', 'D:/repo/real.md'))
  expect(await run('claude -p "Explain codex-companion and codex exec"')).toEqual(one('claude'))
  // Lines after a heredoc are read again.
  expect(await run("cat > notes.md <<'EOF'\ncodex exec -m gpt-6.2-sol\nEOF\ncodex exec -m gpt-6-luna go")).toEqual(one('codex', 'gpt-6-luna'))
  // Text that only names a run, another program's options, a heredoc's body, and -c text of a program that is no shell.
  for (const command of [
    'Select-String -Path "C:\\Users\\me\\.codex\\config.toml" -Pattern exec',
    'git commit -m "codex exec notes"',
    'claude "Explain the -p flag"',
    'echo "example: cat brief | claude -p < brief.md"',
    'ls ~/.claude/plugins/codex/scripts/codex-companion.mjs',
    'claude mcp add web -- npx server -p 3000',
    "cat > notes.md <<'EOF'\nRun codex exec -m gpt-6.2-sol for this.\nclaude -p hello\nEOF",
    `python -c "import os; os.system('codex exec go')"`,
  ])
    expect(await run(command)).toEqual([])
  // A program started as ./x is not read as shell text, whatever its bytes spell.
  expect(await run('./tool --go', async path => (path === 'D:/repo/tool' ? 'MZ\0\0\ncodex exec -m gpt-6.2-sol go\n' : undefined))).toEqual([])
  // One with an extension that is no script's is not opened at all.
  const opened: string[] = []
  expect(await run('./tool.exe --go', async path => (opened.push(path), 'codex exec go\n'))).toEqual([])
  expect(opened).toEqual([])
})

test('groups, branches, shells inside a pipeline and their own options are read as the shell runs them', async () => {
  const launch: Record<string, string> = { 'D:/repo/launch.sh': 'codex exec -m gpt-6.2-sol real\n', 'D:/repo/run.ps1': 'claude -p --model opus go\n' }
  const opened: string[] = []
  const run = (command: string) => findRuns(command, 'D:/repo', async path => (opened.push(path), launch[path]))
  const families = async (command: string) => (await run(command)).map(f => f.family)
  // Heredoc bodies end only at their exact word: a quoted word with a dash, an indented look-alike, <<- with tabs.
  expect(await families("cat > p.md <<'END-PROMPT'\nclaude -p example\nEND-PROMPT\ncodex exec go")).toEqual(['codex'])
  expect(await families("cat > p.md <<'EOF'\n  EOF\nclaude -p example\nEOF\ncodex exec go")).toEqual(['codex'])
  expect(await families('cat > p.md <<-EOF\n\tclaude -p example\n\tEOF\ncodex exec go')).toEqual(['codex'])
  // A shell's -c text in either stage of a pipeline.
  expect(await families("cat brief | bash -c 'claude -p review'")).toEqual(['claude'])
  expect(await families("bash -c 'codex exec draft' | claude -p review")).toEqual(['codex', 'claude'])
  // Groups and substitutions, and the keywords that open a branch or a loop.
  expect(await families('(codex exec draft)')).toEqual(['codex'])
  expect(await families('out=$(claude -p "summarize")')).toEqual(['claude'])
  expect(await families('if true; then codex exec a; else claude -p b; fi')).toEqual(['codex', 'claude'])
  expect(await families('for f in a b; do codex exec "$f"; done')).toEqual(['codex'])
  // A -c after the script is the script's argument; the shell's own options before it, valued ones included.
  expect(await run("bash ./launch.sh -c 'claude -p example'")).toEqual([{ family: 'codex', model: 'gpt-6.2-sol', effort: undefined, name: undefined, output: undefined }])
  expect(await families('bash -ex launch.sh')).toEqual(['codex'])
  expect(await families('pwsh -NoProfile -ExecutionPolicy Bypass -File run.ps1')).toEqual(['claude'])
  // A comment, also right after an operator, and a path a method call only names, start nothing.
  opened.length = 0
  expect(await families('claude hello # -p')).toEqual([])
  expect(await families('true;# note | claude -p fake')).toEqual([])
  expect(await families("[IO.File]::ReadAllText('launch.sh')")).toEqual([])
  expect(opened).toEqual([])
  // A subshell's cd stays in it; a substitution keeps its place as a word; a quoted path may hold brackets; a runner's
  // `--` and a shell's grouped -o value are skipped.
  await run('(cd sub; bash inside.sh); bash outside.sh')
  expect(opened).toEqual(['D:/repo/sub/inside.sh', 'D:/repo/outside.sh'])
  expect(await families('claude $(cat prompt.md) -p')).toEqual(['claude'])
  launch['D:/repo/launch (copy).sh'] = 'codex exec go\n'
  expect(await families("bash 'launch (copy).sh'")).toEqual(['codex'])
  expect(await families('nohup -- bash launch.sh')).toEqual(['codex'])
  expect(await families('bash -eo pipefail launch.sh')).toEqual(['codex'])
  // Groups after the words that start a command; a # inside a word after a substitution; a substitution as the first
  // argument names nothing.
  expect(await families('if (claude -p check); then echo yes; fi')).toEqual(['claude'])
  expect(await families('time (codex exec hi)')).toEqual(['codex'])
  expect(await families('echo $(pwd)#fragment; claude -p check')).toEqual(['claude'])
  expect(await families('(echo ok)# note; claude -p fake')).toEqual([])
  expect(await families('echo $((1+2))#x; claude -p check')).toEqual(['claude'])
  // An escaped bracket is part of the word, so is the # after it.
  expect(await families('echo literal\\)#suffix; claude -p check')).toEqual(['claude'])
  expect(await families('echo literal\\(x; claude -p check')).toEqual(['claude'])
  // Two backslashes are one literal backslash: the space after them starts a word, so the # starts a comment;
  // an escaped quote opens no quoted text.
  expect(await families('echo literal\\\\ # comment; claude -p fake')).toEqual([])
  expect(await families('echo \\" ; claude -p check')).toEqual(['claude'])
  launch['D:/repo/f.sh'] = 'codex exec go > report.log\n'
  expect((await run('bash f.sh $(date +%F)')).map(f => f.name)).toEqual([undefined])
})

test('a call for help or the version, and a shell that only checks syntax, start no run', async () => {
  const launch: Record<string, string> = {
    'D:/repo/launch.sh': 'codex exec -m gpt-6.2-sol real\n',
    'D:/repo/review scripts/launch.sh': 'codex exec go\n',
    'D:/repo/forward.sh': 'claude "$@"\n',
    'D:/repo/stop.cmd': 'set STOP=--\r\ncodex exec %STOP% --help\r\n',
    'D:/repo/quoted.cmd': 'set STOP=--\ncodex exec "%STOP%" --help\nnode codex-companion.mjs \'help\'\n',
    'D:/repo/crlf.sh': 'codex exec help\r\n',
  }
  const families = async (command: string) => (await findRuns(command, 'D:/repo', async path => launch[path])).map(f => f.family)
  expect(await families('codex exec --help | head -2')).toEqual([])
  expect(await families('codex exec -h')).toEqual([])
  expect(await families('codex --version exec')).toEqual([])
  expect(await families('claude -p --help')).toEqual([])
  expect(await families('bash -n launch.sh')).toEqual([])
  expect(await families("& 'C:\\Program Files\\Git\\bin\\bash.exe' -n D:/repo/launch.sh; 'syntax ok'")).toEqual([])
  expect(await families("bash -nc 'codex exec go'")).toEqual([])
  expect(await families('codex exec help')).toEqual([])
  expect(await families('codex help exec')).toEqual([])
  expect(await families('claude -p -v')).toEqual([])
  expect(await families('node codex-companion.mjs --help')).toEqual([])
  expect(await families('bash -xn launch.sh')).toEqual([])
  // Help after other options and their values, after a prompt, and after a subcommand of exec.
  expect(await families('codex exec -m gpt-6.2-sol --help')).toEqual([])
  expect(await families('claude -p --model opus --help')).toEqual([])
  expect(await families("claude 'Review this' -p --help")).toEqual([])
  expect(await families('codex exec resume --help')).toEqual([])
  // Help as a prompt's word, an option's value or anything after a word the reader is not sure of, a -n after the
  // script, and shell options that only contain an n or a c still start their runs. After a redirect, an escape or an
  // expansion a word may not reach the program as the reader sees it, so a run there is kept, even one that only asks
  // for help.
  expect(await families('claude < brief.md -p --help')).toEqual(['claude'])
  expect(await families('codex exec explain\\ --help')).toEqual(['codex'])
  expect(await families('claude -p explain\\ --version')).toEqual(['claude'])
  expect(await families("flag=--help; claude -p '$flag'")).toEqual(['claude'])
  expect(await families('flag=--help; claude -p $flag')).toEqual(['claude'])
  expect(await families('p=--help; claude -p ${p:-a>b}')).toEqual(['claude'])
  expect(await families("$opts = , '--'; codex exec @opts --help")).toEqual(['codex'])
  expect(await families("codex exec 'he''lp'")).toEqual(['codex'])
  expect(await families('codex exec explain --help')).toEqual(['codex'])
  expect(await families('codex exec help ')).toEqual(['codex'])
  expect(await families('codex exec explain\r--help')).toEqual(['codex'])
  expect(await families('stop.cmd')).toEqual(['codex'])
  // A batch file's words and a CR are read by rules the reader does not follow: no call for help is found there.
  expect(await families('quoted.cmd')).toEqual(['codex', 'codex'])
  expect(await families('bash crlf.sh')).toEqual(['codex'])
  // A shell's -c text comes out of the outer shell's quoting, which the reader does not decode as each shell does.
  expect(await families("powershell -NoProfile -Command 'claude -p ''explain --help'''")).toEqual(['claude'])
  expect(await families("bash -c 'codex exec --help'")).toEqual(['codex'])
  // zsh runs the script after all when a later option turns execution back on.
  expect(await families('zsh -n -o exec launch.sh')).toEqual(['codex'])
  expect(await families('zsh -no exec launch.sh')).toEqual(['codex'])
  expect(await families('zsh -o exec -n launch.sh')).toEqual([])
  expect(await families('zsh -n -o e_x_e_c launch.sh')).toEqual(['codex'])
  expect(await families('zsh -n -o noexec launch.sh')).toEqual([])
  expect(await families('bash -o noexec launch.sh')).toEqual([])
  expect(await families('zsh -n --ex-ec launch.sh')).toEqual(['codex'])
  // Only a name as written counts: a variable's value may differ when the shell runs.
  expect(await families("opt=pipefail; bash -c 'opt=noexec'; bash -o \"$opt\" launch.sh")).toEqual(['codex'])
  expect(await families("zsh -n -o \"$opt\" -c 'codex exec go'")).toEqual(['codex'])
  // Nor does a word that could still be an option end them, as a variable.
  expect(await families('opt=--exec; zsh -n "$opt" launch.sh')).toEqual(['codex'])
  expect(await families('bash --rcfile cfg -n launch.sh')).toEqual(['codex'])
  // The -c text starts in this level's folder, with its own shell state.
  const nested: Record<string, string> = { ...launch, 'D:/repo/sub/nested.sh': 'codex exec go\n' }
  expect((await findRuns("dir=sub; bash -c 'cd sub; dir=.'; bash \"$dir/nested.sh\"", 'D:/repo', async path => nested[path])).map(f => f.family)).toEqual(['codex'])
  expect(await families("claude.exe -p --append-system-prompt '' --help review")).toEqual(['claude'])
  // An option the reader does not know, or one that takes several values, may take the next word as its value.
  expect(await families('claude -p --system-prompt-file --help review')).toEqual(['claude'])
  expect(await families('codex exec -i a.png help')).toEqual(['codex'])
  expect(await families("pwsh -Command 'codex exec *> all.log help'")).toEqual(['codex'])
  expect(await families("pwsh -Command 'claude -p --append-system-prompt *>out.log --help go'")).toEqual(['claude'])
  expect(await families('claude -p --append-system-prompt \\${name > --help explain}')).toEqual(['claude'])
  expect(await families('codex -C help exec review')).toEqual(['codex'])
  expect(await families("bash -norc './review scripts/launch.sh'")).toEqual(['codex'])
  expect(await families("zsh -onoclobber './review scripts/launch.sh'")).toEqual(['codex'])
  expect(await families('bash -cO extglob ./launch.sh')).toEqual(['codex'])
  expect(await families('codex exec "print --help for me"')).toEqual(['codex'])
  expect(await families('codex exec explain > --help')).toEqual(['codex'])
  expect(await families('codex exec explain> --help')).toEqual(['codex'])
  expect(await families('codex exec "explain > --help"')).toEqual(['codex'])
  expect(await families("claude 'Review this' -p --append-system-prompt >out --help")).toEqual(['claude'])
  expect(await families("codex exec >'agent-'--help explain")).toEqual(['codex'])
  expect(await families('codex exec explain\\> --help')).toEqual(['codex'])
  expect(await families('claude explain\\> -p')).toEqual(['claude'])
  expect(await families("./forward.sh 'List<T>' -p")).toEqual(['claude'])
  expect(await families('codex exec >&help explain')).toEqual(['codex'])
  expect((await findRuns('p=opus; claude -p --model ${p:-<default>} go', 'D:/repo', async () => undefined))[0]?.model).toBe('opus')
  expect(await families('claude -p --append-system-prompt --help "Explain that option"')).toEqual(['claude'])
  expect(await families('node codex-companion.mjs task explain --help')).toEqual(['codex'])
  expect(await families('bash launch.sh -n')).toEqual(['codex'])
  expect(await families('bash -x launch.sh')).toEqual(['codex'])
  expect(await families('bash -noprofile launch.sh')).toEqual(['codex'])
  expect(await families('zsh -onounset launch.sh')).toEqual(['codex'])
})

test('the shell reader splits, unquotes, expands and resolves as bash does for these scripts', () => {
  expect(statements('a && b; c || d & e\n# note\nf > x 2>&1 &')).toEqual(['a', 'b', 'c', 'd', 'e', 'f > x 2>&1'])
  expect(statements(`x 'a; b' "c && d"`)).toEqual([`x 'a; b' "c && d"`])
  expect(words(`run "a b" 'c' -c model="\\"high\\""`)).toEqual(['run', 'a b', 'c', '-c', 'model="high"'])
  expect(expand('$1 ${2} "$@" ${X:-dflt} ${SP:?}/$name', { SP: '/d/s', name: 'n', X: null }, ['a', 'b'])).toBe('a b a b dflt /d/s/n')
  expect(resolve('/d/W/x.sh', 'C:/')).toBe('D:/W/x.sh')
  expect(resolve('./run.sh', 'D:\\W\\Repos')).toBe('D:/W/Repos/run.sh')
  expect(resolve('C:\\t\\a.out', 'D:/')).toBe('C:/t/a.out')
})

test('Bash joins continued launch lines but not literal or escaped backslashes', async () => {
  const run = (command: string) => findRuns(command, 'D:/repo', read)
  const card = { family: 'codex', model: 'test-model', effort: 'high', output: 'D:/repo/run.log' }
  expect(await run('codex exec \\\n -m test-model \\\n -c model_reasoning_effort=high ok > run.log 2>&1')).toEqual([card])
  expect(await run('codex exec -m "test-\\\nmodel" -c model_reasoning_effort=high ok > run.log 2>&1')).toEqual([card])
  expect(await run("codex exec -m 'test-\\\nmodel' ok 2> run.log")).toEqual([{ ...card, model: undefined, effort: undefined }])
  expect(await run('codex exec \\\\\n -m test-model ok 2> run.log')).toEqual([{ ...card, model: undefined, effort: undefined, output: undefined }])
  expect(await run("cat <<'EOF'\nignored \\\nEOF\ncodex exec -m test-model -c model_reasoning_effort=high ok 2> run.log")).toEqual([card])
})

test('run cards follow the ordered redirects of the stream the CLI writes', async () => {
  const run = (command: string, shell: 'Bash' | 'PowerShell' = 'Bash') => findRuns(command, 'D:/repo', read, shell)
  const codex = (output?: string) => [{ family: 'codex', model: undefined, effort: undefined, output }]
  expect(await run('codex exec ok > answer.log 2> header.log')).toEqual(codex('D:/repo/header.log'))
  expect(await run('codex exec ok 2> err.log')).toEqual(codex('D:/repo/err.log'))
  expect(await run('codex exec x>run.log 2>&1')).toEqual(codex('D:/repo/run.log'))
  expect(await run('codex exec ok 2>&1 > answer.log')).toEqual(codex())
  expect(await run('codex exec ok 1>> first.log 2>&1 > answer.log')).toEqual(codex('D:/repo/first.log'))
  expect(await run('codex exec ok 2>> err.log &> all.log')).toEqual(codex('D:/repo/all.log'))
  expect(await run('codex exec ok *> all.log', 'PowerShell')).toEqual(codex('D:/repo/all.log'))
  expect(await run('codex exec ok > "$UNKNOWN/run.log" 2>&1')).toEqual(codex())
  expect(await run('claude -p ok > answer.log 2> header.log')).toEqual([{ family: 'claude', model: undefined, effort: undefined, output: 'D:/repo/answer.log' }])
})

test('runs inherit their group redirects in the outer folder', async () => {
  const run = (command: string) => findRuns(command, 'D:/repo', read)
  const codex = (output?: string) => ({ family: 'codex', model: undefined, effort: undefined, output })
  expect(await run('( cd D:/repo/sub && codex exec ok ) > d.log 2>&1')).toEqual([codex('D:/repo/d.log')])
  expect(await run('( cd D:/repo/sub && codex exec ok 2> inner.log ) > d.log 2>&1')).toEqual([codex('D:/repo/sub/inner.log')])
  expect(await run('( codex exec ok 2>&1 > answer.log ) > d.log')).toEqual([codex('D:/repo/d.log')])
  expect(await run('( codex exec ok 2> "$UNKNOWN/run.log" ) > d.log 2>&1')).toEqual([codex()])
  expect(await run('echo $(codex exec ok) > outer.log')).toEqual([codex()])
  expect(await run('( codex exec ok; codex exec again ) > d.log 2>&1')).toEqual([codex('D:/repo/d.log'), codex('D:/repo/d.log')])
})

test('PowerShell uses literal assignments and case-insensitive variables in log paths', async () => {
  const run = (command: string) => findRuns(command, 'D:/repo', read, 'PowerShell')
  const codex = (output?: string) => [{ family: 'codex', model: undefined, effort: undefined, output }]
  for (const assignment of ["$d = 'D:\\repo\\sub'", "$d='D:\\repo\\sub'", '$d = "D:\\repo\\sub"']) {
    expect(await run(assignment + '; codex exec ok > "$D\\h.log" 2>&1')).toEqual(codex('D:/repo/sub/h.log'))
  }
  expect(await run('$d = "D:\\repo\\sub\\"; codex exec ok > "${D}h.log" 2>&1')).toEqual(codex('D:/repo/sub/h.log'))
  expect(await run('$d = "D:\\repo\\a space"; codex exec ok > "$d\\h.log" 2>&1')).toEqual(codex('D:/repo/a space/h.log'))
  expect(await run("$d = 'sub'; codex exec ok > '$d\\h.log' 2>&1")).toEqual(codex('D:/repo/$d/h.log'))
  expect(await run('codex exec ok > "$d\\h.log" 2>&1')).toEqual(codex())
  expect(await run("$d = 'sub'; $D = Get-Location; codex exec ok > \"$d\\h.log\" 2>&1")).toEqual(codex())
})

test('PowerShell scalar expansion keeps each argument intact', async () => {
  const run = (command: string) => findRuns(command, 'D:/repo', read, 'PowerShell')
  expect(await run("$p = 'describe -- please'; claude $p -p")).toEqual([{ family: 'claude', model: undefined, effort: undefined, output: undefined }])
  const codex = { family: 'codex', model: undefined, effort: undefined, output: undefined }
  expect(await run("$p = 'summarize --model opus'; codex exec $p")).toEqual([codex])
  expect(await run("$p = 'say \"hello\" --model opus'; codex exec \"$p\"")).toEqual([codex])
  expect(await run("$p = 'test-model'; codex exec -m $p ok")).toEqual([{ ...codex, model: 'test-model' }])
  expect(await run("$p = 'a space/header.log'; codex exec ok 2> $p")).toEqual([{ ...codex, output: 'D:/repo/a space/header.log' }])
  expect(await run("$exe = 'codex'; & $exe --model test-model exec ok")).toEqual([{ ...codex, model: 'test-model' }])
})

test('PowerShell redirects start at a token boundary, unlike Bash', async () => {
  const command = 'codex exec x>old.log 2>&1'
  const codex = { family: 'codex', model: undefined, effort: undefined }
  expect(await findRuns(command, 'D:/repo', read, 'PowerShell')).toEqual([{ ...codex, output: undefined }])
  expect(await findRuns(command, 'D:/repo', read)).toEqual([{ ...codex, output: 'D:/repo/old.log' }])
  expect(await findRuns('codex exec x2>old.log 2>new.log', 'D:/repo', read, 'PowerShell')).toEqual([{ ...codex, output: 'D:/repo/new.log' }])
  expect(await findRuns('codex exec x> 2>&1 > both.log', 'D:/repo', read, 'PowerShell')).toEqual([{ ...codex, output: 'D:/repo/both.log' }])
})

test('PowerShell merges errors into the final success stream', async () => {
  const command = 'codex exec ok 2>&1 > both.log'
  const codex = { family: 'codex', model: undefined, effort: undefined }
  expect(await findRuns(command, 'D:/repo', read, 'PowerShell')).toEqual([{ ...codex, output: 'D:/repo/both.log' }])
  expect(await findRuns(command, 'D:/repo', read)).toEqual([{ ...codex, output: undefined }])
  expect(await findRuns('codex exec ok 2>&1 | tee current.log', 'D:/repo', read, 'PowerShell')).toEqual([{ ...codex, output: 'D:/repo/current.log' }])
})

test('Bash pipe-and merges stderr after the stage redirects', async () => {
  const run = (command: string) => findRuns(command, 'D:/repo', read)
  const codex = { family: 'codex', model: undefined, effort: undefined }
  expect(await run('codex exec ok 2>> stale.log |& tee current.log')).toEqual([{ ...codex, output: 'D:/repo/current.log' }])
  expect(await run('codex exec ok > both.log 2> stale.log |& tee current.log')).toEqual([{ ...codex, output: 'D:/repo/both.log' }])
  expect(await run('codex exec ok 2>> stale.log | tee current.log')).toEqual([{ ...codex, output: 'D:/repo/stale.log' }])
})

test('unsupported PowerShell assignments forget the previous literal', async () => {
  const run = (command: string) => findRuns("$d='old'; " + command + '; codex exec ok 2>> "$d/header.log"', 'D:/repo', read, 'PowerShell')
  const codex = { family: 'codex', model: undefined, effort: undefined, output: undefined }
  for (const mutation of ["$D += '-new'", '$d = Get-Location', 'Set-Variable -Name d -Value new', '$d++', "[string]$d = 'new'"]) {
    expect(await run(mutation)).toEqual([codex])
  }
})

test('a PowerShell environment assignment keeps the other variables, a scoped one forgets its own', async () => {
  const run = (command: string) => findRuns("$d='D:/logs'; " + command + '; codex exec ok 2>> "$d/header.log"', 'D:/repo', read, 'PowerShell')
  const codex = { family: 'codex', model: undefined, effort: undefined }
  expect(await run("$env:LIMIT = '128000'")).toEqual([{ ...codex, output: 'D:/logs/header.log' }])
  expect(await run("${env:LIMIT}='1'")).toEqual([{ ...codex, output: 'D:/logs/header.log' }])
  expect(await run("$script:d = 'E:/other'")).toEqual([{ ...codex, output: undefined }])
  expect(await run("$global:x = 'E:/other'")).toEqual([{ ...codex, output: 'D:/logs/header.log' }])
})

test('an unresolved location change leaves relative files unknown until an absolute location is known', async () => {
  const readPaths: string[] = []
  const readScript = async (path: string) => {
    readPaths.push(path)
    return 'codex exec -m script-model ok'
  }
  const codex = { family: 'codex', model: undefined, effort: undefined }
  expect(await findRuns('Set-Location $env:TEMP; codex exec ok 2> header.log; bash launch.sh; codex exec ok 2> D:/repo/absolute.log; cd D:/repo/sub; codex exec ok 2> header.log', 'D:/repo', readScript, 'PowerShell')).toEqual([
    { ...codex, output: undefined },
    { ...codex, output: 'D:/repo/absolute.log' },
    { ...codex, output: 'D:/repo/sub/header.log' },
  ])
  expect(readPaths).toEqual([])
  expect(await findRuns('Set-Location $env:TEMP; bash D:/repo/launch.sh', 'D:/repo', readScript, 'PowerShell')).toEqual([{ ...codex, model: 'script-model', name: undefined, output: undefined }])
  expect(readPaths).toEqual(['D:/repo/launch.sh'])
  expect(await findRuns('cd "$UNKNOWN"; codex exec ok 2> header.log', 'D:/repo', read)).toEqual([{ ...codex, output: undefined }])
  expect(await findRuns('cd "$(pwd)"; codex exec ok 2> header.log', 'D:/repo', read)).toEqual([{ ...codex, output: undefined }])
  expect(await findRuns('cd; codex exec ok 2> header.log', 'D:/repo', read)).toEqual([{ ...codex, output: undefined }])
  expect(await findRuns('cd [ab]; codex exec ok 2> header.log', 'D:/repo', read)).toEqual([{ ...codex, output: undefined }])
})

test('Bash parameter expansion is the same for flags and redirect targets', async () => {
  const run = (command: string) => findRuns(command, 'D:/repo', read)
  const card = { family: 'codex', model: 'kept', effort: undefined, output: 'D:/repo/kept.log' }
  expect(await run('m=kept; log=kept.log; codex exec -m "${m-default}" ok > "${log-default.log}" 2>&1')).toEqual([card])
  expect(await run('m=kept; log=kept.log; codex exec -m "${m:-default}" ok > "${log:-default.log}" 2>&1')).toEqual([card])
  expect(await run('codex exec -m "$UNKNOWN" ok 2> "$UNKNOWN/header.log"')).toEqual([{ ...card, model: undefined, output: undefined }])
  expect(await run('log=$UNKNOWN; codex exec -m kept ok 2> "${log:+default.log}"')).toEqual([{ ...card, output: undefined }])
  expect(await run('log=""; codex exec -m kept ok > "${log:-default.log}" 2>&1')).toEqual([{ ...card, output: 'D:/repo/default.log' }])
  expect(await run('log=""; codex exec -m kept ok > "${log-default.log}" 2>&1')).toEqual([{ ...card, output: undefined }])
})

test('a program kept in a variable set from an unknown one is still found; the unknown parts stay unknown', async () => {
  const run = (command: string) => findRuns(command, 'D:/repo', read)
  expect(await run('AGY="$HOME/.gemini/bin/agy.exe"; MODEL=gemini-4-neon-high; "$AGY" -p x --model "$MODEL" --log-file a.log > out.md')).toEqual([
    { family: 'antigravity', model: 'gemini-4-neon', effort: 'high', launchModel: 'gemini-4-neon-high', log: 'D:/repo/a.log', output: 'D:/repo/out.md' },
  ])
  expect(await run('CODEX="$HOME/bin/codex"; "$CODEX" exec -m kept ok 2> run.log')).toEqual([{ family: 'codex', model: 'kept', effort: undefined, output: 'D:/repo/run.log' }])
  // What came from the unknown variable names no file and no model, and may be empty for an operator.
  expect(await run('LOG="$TMP/a.log"; M="$MODEL"; codex exec -m "$M" ok 2> "$LOG"')).toEqual([{ family: 'codex', model: undefined, effort: undefined, output: undefined }])
  expect(await run('LOG="$TMP/a.log"; codex exec -m kept ok 2> "${LOG:-default.log}"')).toEqual([{ family: 'codex', model: 'kept', effort: undefined, output: undefined }])
  // Only the program word takes such a value: never another word, a child shell's text, a value with quotes, spaces
  // or an =, a substitution's value, or a batch file's text.
  expect(await run('M="$HOME"; export HOME=wrong; bash -c "codex exec -m $M ok"')).toEqual([{ family: 'codex', model: undefined, effort: undefined, output: undefined }])
  expect(await run('M="$MODEL"; bash -c "MODEL=wrong; codex exec -m $M ok"')).toEqual([{ family: 'codex', model: undefined, effort: undefined, output: undefined }])
  const forwards = async (path: string) => (path.endsWith('run.sh') ? 'MODEL=wrong; codex exec "$@" ok' : undefined)
  expect(await findRuns('M="$MODEL"; ./run.sh -m "$M"', 'D:/repo', forwards)).toEqual([{ family: 'codex', model: undefined, effort: undefined, output: undefined }])
  expect(await run(`P='x" --model fake "$HOME'; claude -p "$P"`)).toEqual([{ family: 'claude', model: undefined, effort: undefined, output: undefined }])
  expect(await run('P="tag=$HOME"; "$P" codex exec ok')).toEqual([])
  // Quoted, x=y is the program; unquoted, Bash splits the value at IFS; a shell that only checks syntax runs nothing.
  expect(await run(`P="$HOME/bin/codex"; 'x=y' "$P" exec ok`)).toEqual([])
  expect(await run('P="$HOME/bin/codex"; IFS=/; $P exec ok')).toEqual([])
  expect(await findRuns('S="$HOME/bin/bash"; "$S" -n run.sh', 'D:/repo', async p => (p.endsWith('run.sh') ? 'codex exec ok' : undefined))).toEqual([])
  expect(await run(`P='$${'ab$'.repeat(40)}!'; "$P" exec ok`)).toEqual([])
  // The program word is empty when it is expanded; a later argument setting P does not change it.
  expect(await run('unset P; "$P" exec "${P:=$HOME/bin/codex}"')).toEqual([])
  expect(await run('CODEX=$(command -v codex); "$CODEX" exec -m kept ok')).toEqual([])
  expect(await findRuns('TOOL="$HOME/bin/codex" ./job.cmd', 'D:/repo', async p => (p.endsWith('job.cmd') ? '"$TOOL" exec ok' : undefined))).toEqual([])
})

test('Windows launcher bodies do not use Bash backslash continuation', async () => {
  const body = 'cd C:\\work\\\ncodex exec -m test ok'
  for (const extension of ['cmd', 'bat', 'ps1']) {
    expect(await findRuns('.\\launch.' + extension, 'D:/repo', async () => body, 'PowerShell')).toEqual([
      { family: 'codex', model: 'test', effort: undefined, name: undefined, output: undefined },
    ])
  }
})

test('Bash defaults require a known unset variable and export sets its value', async () => {
  const run = (command: string) => findRuns(command, 'D:/repo', read)
  const card = { family: 'codex', model: undefined, effort: undefined, output: undefined }
  expect(await run('export LOG=actual.log; codex exec ok 2>> "${LOG-stale.log}"')).toEqual([{ ...card, output: 'D:/repo/actual.log' }])
  for (const op of ['-', ':-']) {
    const command = 'codex exec ok 2>> "${LOG' + op + 'stale.log}"'
    expect(await run(command)).toEqual([card])
    expect(await run('unset LOG; ' + command)).toEqual([{ ...card, output: 'D:/repo/stale.log' }])
  }
})

test('PowerShell quoted words and escaped spaces share the redirect tokenizer', async () => {
  const run = (command: string) => findRuns(command, 'D:/repo', read, 'PowerShell')
  const card = { family: 'codex', model: undefined, effort: undefined, output: undefined }
  expect(await run("codex exec 'ok'>both.log 2>&1")).toEqual([{ ...card, output: 'D:/repo/both.log' }])
  expect(await run('codex exec tag\x60 >old.log 2>&1')).toEqual([card])
  expect(await run('codex exec x>old.log 2>&1')).toEqual([card])
  expect(await run('codex exec tag\x60 >old.log 2>&1 >actual.log')).toEqual([{ ...card, output: 'D:/repo/actual.log' }])
})

test('redirects do not count as location operands', async () => {
  const paths: string[] = []
  const reader = async (path: string) => (paths.push(path), 'codex exec ok 2> header.log')
  const card = { family: 'codex', model: undefined, effort: undefined, name: undefined, output: 'D:/repo/work/header.log' }
  expect(await findRuns('cd work >/dev/null && bash launch.sh', 'D:/repo', reader)).toEqual([card])
  expect(await findRuns("Set-Location 'work'>ignored.log; & './launch.ps1'", 'D:/repo', reader, 'PowerShell')).toEqual([card])
  expect(paths).toEqual(['D:/repo/work/launch.sh', 'D:/repo/work/launch.ps1'])
})

test('literal script and folder paths retain their quoting', async () => {
  const paths: string[] = []
  const reader = async (path: string) => (paths.push(path), 'codex exec ok')
  const card = { family: 'codex', model: undefined, effort: undefined, name: undefined, output: undefined }
  expect(await findRuns("bash '100%/launch.sh'", 'D:/repo', reader)).toEqual([card])
  expect(await findRuns("& '.\\$tools\\launch.ps1'", 'D:/repo', reader, 'PowerShell')).toEqual([card])
  expect(await findRuns("cd '$tools'; bash launch.sh", 'D:/repo', reader)).toEqual([card])
  expect(await findRuns('bash "$UNKNOWN/launch.sh"', 'D:/repo', reader)).toEqual([])
  expect(paths).toEqual(['D:/repo/100%/launch.sh', 'D:/repo/$tools/launch.ps1', 'D:/repo/$tools/launch.sh'])
})

test('PowerShell writes forget only the variables on the left of an assignment', async () => {
  const paths: string[] = []
  const reader = async (path: string) => (paths.push(path), 'codex exec ok')
  const run = (command: string) => findRuns("$s='.\\launch.ps1'; $x='old'; $y='old'; " + command + '; & $s; codex exec ok 2> "$x/$y/header.log"', 'D:/repo', reader, 'PowerShell')
  const card = { family: 'codex', model: undefined, effort: undefined, output: undefined }
  expect(await run("$s.Contains('=')")).toEqual([{ ...card, name: undefined }, { ...card, output: 'D:/repo/old/old/header.log' }])
  expect(await run('$x,$y = 1,2')).toEqual([{ ...card, name: undefined }, card])
  expect(paths).toEqual(['D:/repo/launch.ps1', 'D:/repo/launch.ps1'])
})

test('an explicit interpreter takes precedence over the script extension', async () => {
  const paths: string[] = []
  const reader = async (path: string) => (paths.push(path), 'codex \\\nexec -m known ok')
  const card = { family: 'codex', model: 'known', effort: undefined, name: undefined, output: undefined }
  expect(await findRuns('bash launch.ps1', 'D:/repo', reader)).toEqual([card])
  expect(await findRuns('bash launch.cmd', 'D:/repo', reader)).toEqual([card])
  expect(paths).toEqual(['D:/repo/launch.ps1', 'D:/repo/launch.cmd'])
})

test('Bash assignment defaults set the variable and absent script arguments are empty', async () => {
  const card = { family: 'codex', model: 'known', effort: undefined, output: undefined }
  expect(await findRuns('unset m; codex exec -m "${m:=known}" ok; codex exec -m "$m" ok', 'D:/repo', read)).toEqual([card, card])
  expect(await findRuns('codex exec -m "${m:=known}" ok', 'D:/repo', read)).toEqual([{ ...card, model: undefined }])
  expect(await findRuns('bash launch.sh', 'D:/repo', async () => '$1 codex exec ok')).toEqual([{ ...card, model: undefined, name: undefined }])
})

test('path-qualified commands are not PowerShell aliases', async () => {
  const paths: string[] = []
  const reader = async (path: string) => (paths.push(path), 'codex exec ok')
  const card = { family: 'codex', model: undefined, effort: undefined, name: undefined, output: undefined }
  expect(await findRuns('.\\sv.cmd; ./rv', 'D:/repo', reader, 'PowerShell')).toEqual([card, card])
  expect(paths).toEqual(['D:/repo/sv.cmd', 'D:/repo/rv'])
})

test('unknown Bash if and elif branches are marked but conditions, later launches and chains are not', async () => {
  const command = 'if check "$MODE"; then codex exec go 2> a.log; elif check other; then (claude -p go > b.log); else bash launch.sh; fi; codex exec final 2> final.log; cmd && codex exec chained; cmd || claude -p fallback'
  const runs = await findRuns(command, 'D:/repo', async path => path === 'D:/repo/launch.sh' ? 'claude -p go > c.log' : undefined)
  expect(runs.map(r => [r.family, r.output, r.conditional])).toEqual([
    ['codex', 'D:/repo/a.log', true], ['claude', 'D:/repo/b.log', true], ['claude', 'D:/repo/c.log', true],
    ['codex', 'D:/repo/final.log', undefined], ['codex', undefined, undefined], ['claude', undefined, undefined],
  ])
  expect((await findRuns('if (claude -p check); then codex exec go; fi', 'D:/repo', read)).map(r => r.conditional)).toEqual([undefined, true])
  // The mark alone cannot distinguish two possible launches that write the very same file.
  const shared = await findRuns('if check; then codex exec go 2> shared.log; else claude -p go > shared.log; fi', 'D:/repo', read)
  expect(shared.map(r => [r.output, r.conditional])).toEqual([['D:/repo/shared.log', true], ['D:/repo/shared.log', true]])
})

test('Bash case marks each arm, including alternatives and optional parentheses, not the following command', async () => {
  const runs = await findRuns('case "$MODE" in\n (codex|other) codex exec go 2> a.log;;\n claude) claude -p go > b.log;; esac; codex exec final', 'D:/repo', read)
  expect(runs.map(r => [r.family, r.output, r.conditional])).toEqual([
    ['codex', 'D:/repo/a.log', true], ['claude', 'D:/repo/b.log', true], ['codex', undefined, undefined],
  ])
  expect((await findRuns('case $(claude -p check) in yes) codex exec go;; esac', 'D:/repo', read)).map(r => r.conditional)).toEqual([undefined, true])
})

test('PowerShell if, elseif, else and switch arms mark runs even on the same line', async () => {
  const command = 'if ($mode -eq "codex") { codex exec go *> a.log } elseif ($mode -eq "other") { codex exec other } else { claude -p go > b.log }; switch ($mode) { "codex" { codex exec go }; default { claude -p go } }; codex exec final'
  const runs = await findRuns(command, 'D:/repo', read, 'PowerShell')
  expect(runs.map(r => [r.family, r.output, r.conditional])).toEqual([
    ['codex', 'D:/repo/a.log', true], ['codex', undefined, true], ['claude', 'D:/repo/b.log', true],
    ['codex', undefined, true], ['claude', undefined, true], ['codex', undefined, undefined],
  ])
})

test('timeout follows the program after its duration and known options, not an unknown option', async () => {
  const run = (command: string) => findRuns(command, 'D:/repo', read)
  const codex = { family: 'codex', model: 'test-model', effort: undefined, output: 'D:/repo/header.log' }
  for (const options of ['', '-s TERM -k 5s --preserve-status --foreground -v', '--signal=TERM --kill-after=5s']) {
    expect(await run(`timeout ${options} 30s codex exec -m test-model go 2> header.log`)).toEqual([codex])
  }
  expect(await run('timeout --unknown 30s codex exec go')).toEqual([])
  expect(await run('timeout 30s codex exec --help')).toEqual([])
})

test('env handles options and assignments in the child folder without changing the shell folder', async () => {
  const paths: string[] = []
  const reader = async (path: string) => (paths.push(path), 'claude -p --model "${MODEL:-fallback}" go > answer.log')
  const run = (command: string) => findRuns(command, 'D:/repo', reader)
  const claude = { family: 'claude', model: 'test-model', effort: undefined, name: undefined, output: 'D:/repo/sub/answer.log' }
  expect(await run('env -i -u UNUSED -C sub MODEL=test-model bash launch.sh; claude -p go > outer.log')).toEqual([
    claude, { family: 'claude', model: undefined, effort: undefined, output: 'D:/repo/outer.log' },
  ])
  expect(await run('MODEL=old env --unset=MODEL --chdir=sub bash launch.sh')).toEqual([{ ...claude, model: 'fallback' }])
  expect(await run('MODEL=old env -i -C sub bash launch.sh')).toEqual([{ ...claude, model: 'fallback' }])
  expect(await run('env -C sub claude -p go > outer.log')).toEqual([{ family: 'claude', model: undefined, effort: undefined, output: 'D:/repo/outer.log' }])
  expect(await run('env --unknown bash launch.sh')).toEqual([])
  expect(await run('env -i bash -n launch.sh')).toEqual([])
  expect(paths).toEqual(['D:/repo/sub/launch.sh', 'D:/repo/sub/launch.sh', 'D:/repo/sub/launch.sh'])
})

test('npx recognizes only the supported CLI packages, with or without versions and yes flags', async () => {
  const run = (command: string) => findRuns(command, 'D:/repo', read)
  for (const flags of ['', '-y', '--yes']) for (const version of ['', '@latest', '@1.2.3']) {
    expect(await run(`npx ${flags} @openai/codex${version} exec -m test-model go 2> header.log`)).toEqual([{ family: 'codex', model: 'test-model', effort: undefined, output: 'D:/repo/header.log' }])
    expect(await run(`npx ${flags} @anthropic-ai/claude-code${version} -p --model opus go > answer.log`)).toEqual([{ family: 'claude', model: 'opus', effort: undefined, output: 'D:/repo/answer.log' }])
  }
  expect(await run('npx --unknown @openai/codex exec go')).toEqual([])
  expect(await run('npx @other/codex exec go')).toEqual([])
  expect(await run('npx -y @openai/codex@latest exec --help')).toEqual([])
  expect(await run('npx --yes @anthropic-ai/claude-code -p --help')).toEqual([])
})

test('Bash if alternatives do not inherit another arm’s folder', async () => {
  const runs = await findRuns('if use_codex; then cd backend && codex exec review 2>run.log; else claude -p review >run.log; fi', '/repo', read)
  expect(runs.map(r => [r.family, r.output, r.conditional])).toEqual([
    ['codex', '/repo/backend/run.log', true], ['claude', '/repo/run.log', true],
  ])
})

test('Bash if alternatives do not inherit another arm’s variables', async () => {
  const runs = await findRuns('if x; then model=gpt-6-luna; codex exec -m "$model" >a.log 2>&1; else claude -p --model "$model" >b.log; fi', '/repo', read)
  expect(runs.map(r => [r.family, r.model, r.output, r.conditional])).toEqual([
    ['codex', 'gpt-6-luna', '/repo/a.log', true], ['claude', undefined, '/repo/b.log', true],
  ])
})

test('after a Bash branch only untouched state is known, including nested changes', async () => {
  const runs = await findRuns('model=old; keep=kept; unset log; if x; then cd backend; if y; then export model=new; log=new.log; fi; else unset model; fi; codex exec -m "$model" 2> "${log:-fallback.log}"; claude -p --model "$keep" >outer.log; codex exec final 2> /repo/absolute.log', '/repo', read)
  expect(runs.map(r => [r.model, r.output, r.conditional])).toEqual([
    [undefined, undefined, undefined], ['kept', undefined, undefined], [undefined, '/repo/absolute.log', undefined],
  ])
  const vars = await findRuns('log=old.log; keep=kept.log; if x; then unset log; fi; codex exec final 2> "${log:-fallback.log}"; codex exec final 2> "$keep"', '/repo', read)
  expect(vars.map(r => r.output)).toEqual([undefined, '/repo/kept.log'])
})

test('Bash elif restores the preceding arm but keeps condition effects', async () => {
  const runs = await findRuns('if cd base; then cd first; codex exec go 2>run.log; elif model=other; then claude -p --model "$model" >run.log; else codex exec -m "$model" 2>run.log; fi; claude -p --model "$model" >run.log', '/repo', read)
  expect(runs.map(r => [r.model, r.output, r.conditional])).toEqual([
    [undefined, '/repo/base/first/run.log', true], ['other', '/repo/base/run.log', true], ['other', '/repo/base/run.log', true], ['other', undefined, undefined],
  ])
})

test('Bash case arms start from the same state and forget their changes afterwards', async () => {
  const runs = await findRuns('model=old; case "$MODE" in first) cd backend; model=new; codex exec -m "$model" 2>run.log;; second) claude -p --model "$model" >run.log;; esac; codex exec -m "$model" 2>run.log', '/repo', read)
  expect(runs.map(r => [r.model, r.output, r.conditional])).toEqual([
    ['new', '/repo/backend/run.log', true], ['old', '/repo/run.log', true], [undefined, undefined, undefined],
  ])
})

test('PowerShell if, elseif and else forget changed state after the whole chain', async () => {
  const runs = await findRuns("$model='old'; $keep='kept'; if ($x) { Set-Location backend; $model='new'; codex exec -m $model 2>run.log } elseif ($y) { Set-Variable -Name model -Value other; claude -p --model $model > run.log } else { claude -p --model $model > run.log }; codex exec -m $model 2>run.log; claude -p --model $keep >run.log", '/repo', read, 'PowerShell')
  expect(runs.map(r => [r.model, r.output, r.conditional])).toEqual([
    ['new', '/repo/backend/run.log', true], [undefined, '/repo/run.log', true], ['old', '/repo/run.log', true],
    [undefined, undefined, undefined], ['kept', undefined, undefined],
  ])
})

test('PowerShell switch isolates each arm, including nested branches', async () => {
  const runs = await findRuns('switch ($x) { first { if ($y) { Set-Location backend }; codex exec go 2>run.log } default { claude -p go > run.log } }; codex exec go 2>run.log', '/repo', read, 'PowerShell')
  expect(runs.map(r => [r.output, r.conditional])).toEqual([
    [undefined, true], ['/repo/run.log', true], [undefined, undefined],
  ])
})

test('timeout passes known shell variables to a shell command', async () => {
  const reader = async (path: string) => path === '/repo/jobs/review.sh' ? 'claude -p review >run.log' : undefined
  const runs = await findRuns('export RUN_DIR=jobs; timeout 60 bash -c \'bash "$RUN_DIR/review.sh"\'', '/repo', reader)
  expect(runs.map(r => [r.family, r.output])).toEqual([['claude', '/repo/run.log']])
})

test('env -i clears inherited shell variables in bash -c', async () => {
  const runs = await findRuns('export MODEL=old; env -i bash -c \'claude -p --model "${MODEL:-fallback}" >run.log\'', '/repo', read)
  expect(runs.map(r => r.model)).toEqual(['fallback'])
})

test('env -u removes only the named variable in bash -c', async () => {
  const runs = await findRuns('export MODEL=old LOG=run.log; env -u MODEL bash -c \'claude -p --model "${MODEL:-fallback}" >"$LOG"\'', '/repo', read)
  expect(runs.map(r => [r.model, r.output])).toEqual([['fallback', '/repo/run.log']])
})

test('env assignments override inherited shell variables in bash -c', async () => {
  const runs = await findRuns('export MODEL=old LOG=run.log; env MODEL=new bash -c \'claude -p --model "$MODEL" >"$LOG"\'', '/repo', read)
  expect(runs.map(r => [r.model, r.output])).toEqual([['new', '/repo/run.log']])
})

for (const wrapper of ['', 'timeout 60 ']) {
  test(`a local assignment after unset is not inherited by ${wrapper}bash -c`, async () => {
    const runs = await findRuns(`unset REVIEW_MODEL; REVIEW_MODEL=opus; ${wrapper}bash -c 'claude -p --model "\${REVIEW_MODEL:-sonnet}" review >run.log'`, '/repo', read)
    expect(runs.map(r => [r.model, r.output])).toEqual([['sonnet', '/repo/run.log']])
  })
}

test('local variables stay unknown to children but expand in the outer shell', async () => {
  const runs = await findRuns('MODEL=opus; timeout 60 bash -c \'claude -p --model "$MODEL" review\'; bash -c "claude -p --model $MODEL review"; timeout 60 claude -p --model "$MODEL" review', '/repo', read)
  expect(runs.map(r => r.model)).toEqual([undefined, 'opus', 'opus'])
})

test('export marks survive later assignments and export without a value', async () => {
  for (const declarations of ['export MODEL; MODEL=opus', 'MODEL=opus; export MODEL', 'export MODEL=old; MODEL=opus']) {
    for (const wrapper of ['', 'timeout 60 ']) {
      const runs = await findRuns(`${declarations}; ${wrapper}bash -c 'claude -p --model "$MODEL" review'`, '/repo', read)
      expect(runs.map(r => r.model)).toEqual(['opus'])
    }
  }
})

test('prefix assignments are exported to the child without changing the parent', async () => {
  for (const wrapper of ['', 'timeout 60 ']) {
    const runs = await findRuns(`MODEL=old; MODEL=new ${wrapper}bash -c 'claude -p --model "$MODEL" review'; claude -p --model "$MODEL" review`, '/repo', read)
    expect(runs.map(r => r.model)).toEqual(['new', 'old'])
  }
})

test('unset removes the export mark, including for a subsequent assignment', async () => {
  const runs = await findRuns('export MODEL=opus; unset MODEL; bash -c \'claude -p --model "${MODEL:-sonnet}" review\'; MODEL=opus; timeout 60 bash -c \'claude -p --model "${MODEL:-sonnet}" review\'', '/repo', read)
  expect(runs.map(r => r.model)).toEqual(['sonnet', 'sonnet'])
})

test('set -a exports the assignments made while it is on', async () => {
  const reader = async (path: string) => path === '/repo/jobs/review.sh' ? 'claude -p review >run.log' : undefined
  const launcher = await findRuns('set -a; RUN_DIR=jobs; set +a; timeout 60 bash -c \'bash "$RUN_DIR/review.sh"\'', '/repo', reader)
  expect(launcher.map(r => r.output)).toEqual(['/repo/run.log'])
  const child = ' bash -c \'claude -p --model "${MODEL:-none}" review\';'
  // A child shell starts with set -a off: its own assignment stays local.
  const grandchild = ' set -o allexport; bash -c "MODEL=fast; timeout 60 bash -c \'claude -p --model \\"\\${MODEL:-none}\\" review\'"'
  const runs = await findRuns('set -euo pipefail -a; MODEL=opus;' + child + ' set +o allexport; MODEL=sonnet;' + child + ' unset MODEL; MODEL=haiku;' + child + grandchild, '/repo', read)
  expect(runs.map(r => r.model)).toEqual(['opus', 'sonnet', 'none', 'none'])
})

test('set -a in a branch holds only in that branch, and is unknown after it', async () => {
  const child = 'bash -c \'claude -p --model "${MODEL:-none}" review\''
  const arms = await findRuns(`if x; then set -a; MODEL=opus; ${child}; else MODEL=opus; ${child}; fi`, '/repo', read)
  expect(arms.map(r => r.model)).toEqual(['opus', undefined])
  // Bash runs sonnet when .env is absent; the reader cannot tell, so it names no model rather than opus.
  const after = await findRuns('unset REVIEW_MODEL; if [ -f .env ]; then set -a; source .env; fi; REVIEW_MODEL=opus; timeout 60 bash -c \'claude -p --model "${REVIEW_MODEL:-sonnet}" review\'', '/repo', read)
  expect(after.map(r => r.model)).toEqual([undefined])
})

test('conditional export marks and subshell exports do not leak', async () => {
  const runs = await findRuns('MODEL=opus; if x; then export MODEL; bash -c \'claude -p --model "$MODEL" review\'; else bash -c \'claude -p --model "$MODEL" review\'; fi; (export MODEL); bash -c \'claude -p --model "$MODEL" review\'; claude -p --model "$MODEL" review', '/repo', read)
  expect(runs.map(r => r.model)).toEqual(['opus', undefined, undefined, 'opus'])
})

test('append follows the run stream through redirects and child shells', async () => {
  for (const [command, shell] of [
    ['codex exec go 2>> run.log', 'Bash'],
    [': > run.log; codex exec go 2>> run.log', 'Bash'],
    ['mkdir -p D:/repo && : > run.log && codex exec go 2>> run.log', 'Bash'],
    ['if test -f READY; then : >run.log && codex exec go 2>>run.log; fi', 'Bash'],
    ['codex exec go &>> run.log', 'Bash'],
    ['codex exec go >> run.log 2>&1', 'Bash'],
    ['claude -p go >> run.log', 'Bash'],
    ['claude -p go 2>> run.log >&2', 'Bash'],
    ['{ codex exec go; } 2>> run.log', 'Bash'],
    ['( codex exec go ) 2>> run.log', 'Bash'],
    ["bash -c 'codex exec go' 2>> run.log", 'Bash'],
    ['codex exec go 2>> run.log', 'PowerShell'],
    ['codex exec go *>> run.log', 'PowerShell'],
    ['codex exec go 2>&1 >> run.log', 'PowerShell'],
    ['claude -p go >> run.log', 'PowerShell'],
  ] as const) {
    const [run] = await readRuns(command, 'D:/repo', read, shell)
    expect([run?.output, run?.append, run?.toCall]).toEqual(['D:/repo/run.log', true, undefined])
  }
})

test('only streams inherited to the call are toCall', async () => {
  for (const command of ['codex exec go', 'codex exec go 2>&1 >> run.log', 'claude -p go >&2', '( codex exec go )', "bash -c 'codex exec go'"]) {
    const [run] = await readRuns(command, 'D:/repo', read)
    expect([run?.output, run?.append, run?.toCall]).toEqual([undefined, undefined, true])
  }
  for (const command of ['codex exec go 2>/dev/null', 'codex exec go |& grep x', 'claude -p go | grep x', 'codex exec go 2> "$UNKNOWN/run.log"', 'codex exec go 2> run.log']) {
    const [run] = await readRuns(command, 'D:/repo', read)
    expect([run?.append, run?.toCall]).toEqual([undefined, undefined])
  }
})

test('all runs in a group or child shell keep their inherited destination', async () => {
  for (const command of ['(codex exec a; codex exec b)', '{ codex exec a; codex exec b; }', "bash -c 'codex exec a; codex exec b'", 'bash launch.sh']) {
    const reader = async () => 'codex exec a; codex exec b'
    const call = await readRuns(command, 'D:/repo', reader)
    expect(call.map(r => r.toCall)).toEqual([true, true])
    const file = await readRuns(command + ' 2>> run.log', 'D:/repo', reader)
    expect(file.map(r => [r.output, r.append])).toEqual([['D:/repo/run.log', true], ['D:/repo/run.log', true]])
  }
})

test('a piped stream follows tee file output and stdout', async () => {
  for (const [command, shell, output, append, toCall] of [
    ['codex exec go 2>&1 | tee run.log', 'Bash', 'D:/repo/run.log', undefined, true],
    ['codex exec go |& tee -a x.log', 'Bash', 'D:/repo/x.log', true, true],
    ['codex exec go 2>> stale.log |& tee -ip x.log y.log', 'Bash', 'D:/repo/x.log', undefined, true],
    ['codex exec go 2>&1 | Tee-Object -FilePath x.log', 'PowerShell', 'D:/repo/x.log', undefined, true],
    ['codex exec go 2>&1 | tee x.log', 'PowerShell', 'D:/repo/x.log', undefined, true],
    ['codex exec go 2>&1 | tee run.log > /dev/null', 'Bash', 'D:/repo/run.log', undefined, undefined],
    ['codex exec go 2>&1 | grep x', 'Bash', undefined, undefined, undefined],
    ['codex exec go 2>&1 | tee run.log | cat', 'Bash', 'D:/repo/run.log', undefined, undefined],
    ['codex exec go 2>&1 | tee run.log > actual.log', 'Bash', 'D:/repo/run.log', undefined, undefined],
    ['codex exec go 2>&1 | tee run.log >> actual.log', 'Bash', 'D:/repo/run.log', undefined, undefined],
    ['codex exec go 2>&1 | tee > actual.log', 'Bash', 'D:/repo/actual.log', undefined, undefined],
    ['codex exec go 2>&1 | tee >> actual.log', 'Bash', 'D:/repo/actual.log', true, undefined],
    ['codex exec go 2>&1 | Tee-Object -FilePath x.log > $null', 'PowerShell', 'D:/repo/x.log', undefined, undefined],
  ] as const) {
    const [run] = await readRuns(command, 'D:/repo', read, shell)
    expect([run?.output, run?.append, run?.toCall]).toEqual([output, append, toCall])
  }
})

test('substitutions capture stdout but inherit the enclosing stderr', async () => {
  for (const command of ['answer=$(codex exec first)', 'cat <(codex exec first)', 'cat >(codex exec first)']) {
    const [run] = await readRuns(command, 'D:/repo', read)
    expect([run?.output, run?.toCall]).toEqual([undefined, true])
  }
  expect((await readRuns('answer=$(codex exec first); codex exec second', 'D:/repo', read)).map(r => r.toCall)).toEqual([true, true])
  const [file] = await readRuns('answer=$(codex exec first) 2>> run.log', 'D:/repo', read)
  expect([file?.output, file?.append, file?.toCall]).toEqual([undefined, undefined, true])
  expect((await readRuns('answer=$(claude -p first)', 'D:/repo', read))[0]?.toCall).toBe(undefined)
})

test('only cat without file operands forwards a pipeline', async () => {
  for (const suffix of ['cat', 'cat -', 'cat -- -', 'cat -u']) {
    const [run] = await readRuns('codex exec first 2>&1 | ' + suffix, 'D:/repo', read)
    expect(run?.toCall).toBe(true)
  }
  for (const suffix of ['cat earlier.log', 'cat - earlier.log', 'cat > /dev/null', 'cat | grep x']) {
    const [run] = await readRuns('codex exec first 2>&1 | ' + suffix, 'D:/repo', read)
    expect(run?.toCall).toBe(undefined)
  }
})

test('a background or piped brace group does not change the parent folder or variables', async () => {
  const reader = async (path: string) => path === 'D:/repo/launch.sh' ? 'codex exec go' : undefined
  for (const command of ['{ cd sub; } & wait; bash launch.sh', 'cat input | { cd sub; cat; }; bash launch.sh', '{ cd sub; } | cat; bash launch.sh']) {
    expect((await readRuns(command, 'D:/repo', reader)).map(r => r.family)).toEqual(['codex'])
  }
  for (const group of ['{ model=changed; } & wait', 'cat input | { model=changed; cat; }', '{ model=changed; } | cat']) {
    expect((await readRuns('model=kept; ' + group + '; codex exec -m "$model" go', 'D:/repo', read))[0]?.model).toBe('kept')
  }
  expect((await readRuns('{ cd sub; model=changed; }; codex exec -m "$model" 2> run.log', 'D:/repo', read)).map(r => [r.model, r.output])).toEqual([['changed', 'D:/repo/sub/run.log']])
})

test('tee names its first file and also whether its stdout reaches the call', async () => {
  for (const [command, shell, append] of [
    ['codex exec first 2>&1 | tee -a run.log other.log', 'Bash', true],
    ['codex exec first 2>&1 | tee run.log -a other.log', 'Bash', true],
    ['codex exec first |& tee -ip run.log', 'Bash', undefined],
    ['codex exec first 2>&1 | Tee-Object -FilePath run.log -Append', 'PowerShell', true],
    ['codex exec first 2>&1 | Tee-Object -FilePath run.log', 'PowerShell', undefined],
  ] as const) {
    const [run] = await readRuns(command, 'D:/repo', read, shell)
    expect([run?.output, run?.append, run?.toCall]).toEqual(['D:/repo/run.log', append, true])
  }
  expect((await readRuns("(codex exec first 2>&1 | tee -a run.log) 1>/dev/null", 'D:/repo', read))[0]?.toCall).toBe(undefined)
})

test('B: a background and-or list isolates every brace group in that list', async () => {
  const reader = async (path: string) => path === 'D:/repo/launch.sh' ? 'codex exec go' : undefined
  expect((await readRuns('{ cd sub; make; } && echo built & wait; bash launch.sh', 'D:/repo', reader)).map(r => r.family)).toEqual(['codex'])
  expect((await readRuns('model=kept; { model=changed; } || echo failed & wait; codex exec -m "$model" go', 'D:/repo', read))[0]?.model).toBe('kept')
  expect((await readRuns('{ model=kept; }; { model=changed; } && echo built & wait; codex exec -m "$model" go', 'D:/repo', read))[0]?.model).toBe('kept')
})

test('F: Bash expands substitutions before the simple command redirects', async () => {
  for (const command of ['answer=$(codex exec A) 2>/dev/null', 'x=$(codex exec A) true 2>/dev/null', 'x=$(codex exec A) true |& cat']) {
    const [run] = await readRuns(command, 'D:/repo', read)
    expect([run?.output, run?.toCall]).toEqual([undefined, true])
  }
  expect((await readRuns('{ x=$(codex exec A); } 2>/dev/null', 'D:/repo', read))[0]?.toCall).toBe(undefined)
})

test('a background and-or list shares its own folder and variables, not the parent shell', async () => {
  const reader = async (path: string) => path === 'D:/repo/sub/launch.sh' ? 'codex exec go' : undefined
  expect((await readRuns('{ echo Building; cd sub && make; } && bash launch.sh & wait', 'D:/repo', reader)).map(r => r.family)).toEqual(['codex'])
  const runs = await readRuns('model=outer; { cd sub; model=inner; } && codex exec -m "$model" first 2> run.log & wait; codex exec -m "$model" second 2> run.log', 'D:/repo', read)
  expect(runs.map(r => [r.model, r.output])).toEqual([['inner', 'D:/repo/sub/run.log'], ['outer', 'D:/repo/run.log']])
})


test('an OR fallback can select the launcher, folder and exported variables used later', async () => {
  const reader = async (path: string) => path === 'D:/repo/review.sh' ? 'codex exec review' : undefined
  expect((await readRuns('launcher=local.sh; test -f "$launcher" || launcher=review.sh; bash "$launcher"', 'D:/repo', reader)).map(r => r.family)).toEqual(['codex'])
  const command = `export MODEL=kept; true || { cd backup; export MODEL=backup; codex exec -m "$MODEL" fallback 2>fallback.log; }; bash -c 'codex exec -m "$MODEL" later 2>later.log'`
  expect((await readRuns(command, 'D:/repo', read)).map(r => [r.model, r.output])).toEqual([['backup', 'D:/repo/backup/fallback.log'], ['backup', 'D:/repo/backup/later.log']])
})

test('unscoped npx passes through the program after its options', async () => {
  expect(await findRuns('npx codex exec -m gpt-6-luna "review" 2> run.log', 'D:/repo', read)).toEqual([{ family: 'codex', model: 'gpt-6-luna', effort: undefined, output: 'D:/repo/run.log' }])
  expect(await findRuns('npx -y claude -p --model opus "review" > run.log', 'D:/repo', read)).toEqual([{ family: 'claude', model: 'opus', effort: undefined, output: 'D:/repo/run.log' }])
  expect(await findRuns('MODEL=opus; env -C sub npx --yes claude -p --model "$MODEL" --effort high "review" > run.log', 'D:/repo', read)).toEqual([{ family: 'claude', model: 'opus', effort: 'high', output: 'D:/repo/run.log' }])
})

test('PowerShell tee accepts positional files after switches and skips their values', async () => {
  for (const tee of ['tee -Append run.log', 'Tee-Object -Append run.log', 'tee -Encoding utf8 -Append run.log', 'Tee-Object -Append -FilePath run.log']) {
    const [run] = await readRuns(`codex exec "review" 2>&1 | ${tee} > $null`, 'D:/repo', read, 'PowerShell')
    expect([run?.output, run?.append, run?.toCall]).toEqual(['D:/repo/run.log', true, undefined])
  }
  const [run] = await readRuns('codex exec "review" 2>&1 | tee -Variable result > $null', 'D:/repo', read, 'PowerShell')
  expect([run?.output, run?.append, run?.toCall]).toEqual([undefined, undefined, undefined])
})

test('PowerShell tee skips common valued parameters and accepts LiteralPath', async () => {
  for (const flag of ['ErrorAction', 'WarningAction', 'InformationAction', 'ErrorVariable', 'WarningVariable', 'InformationVariable', 'OutVariable', 'OutBuffer', 'PipelineVariable', 'InputObject']) {
    const [run] = await readRuns(`codex exec review 2>&1 | Tee-Object -${flag} Stop -Append run.log > $null`, 'D:/repo', read, 'PowerShell')
    expect([run?.output, run?.append, run?.toCall]).toEqual(['D:/repo/run.log', true, undefined])
  }
  const [run] = await readRuns('codex exec review 2>&1 | Tee-Object -ErrorAction Stop -LiteralPath run.log -Append > $null', 'D:/repo', read, 'PowerShell')
  expect([run?.output, run?.append, run?.toCall]).toEqual(['D:/repo/run.log', true, undefined])
})

test('PowerShell tee skips common parameter aliases and leaves the path after inline values', async () => {
  for (const [name, alias, value] of [
    ['ErrorAction', 'ea', 'Stop'], ['WarningAction', 'wa', 'Stop'], ['InformationAction', 'infa', 'Stop'],
    ['ErrorVariable', 'ev', 'errors'], ['WarningVariable', 'wv', 'warnings'], ['InformationVariable', 'iv', 'info'],
    ['OutVariable', 'ov', 'output'], ['OutBuffer', 'ob', '1'], ['PipelineVariable', 'pv', 'item'],
  ]) {
    for (const option of [`-${alias} ${value}`, `-${alias}:${value}`, `-${name}:${value}`]) {
      const [run] = await readRuns(`codex exec review 2>&1 | Tee-Object ${option} -Append run.log > $null`, 'D:/repo', read, 'PowerShell')
      expect([run?.output, run?.append, run?.toCall]).toEqual(['D:/repo/run.log', true, undefined])
    }
  }
})


test('Antigravity print runs use stdout and their named log, through the same shell reader', async () => {
  const bash = '~/.gemini/bin/agy.exe -p "$(cat brief.md)" --model gemini-4-neon-xhigh --mode plan --sandbox --settings s.json --add-dir "D:/x" --output-format text --log-file a.log > out.md 2> err.txt'
  const expected = { family: 'antigravity', model: 'gemini-4-neon', effort: 'xhigh', launchModel: 'gemini-4-neon-xhigh', log: 'D:/repo/a.log', output: 'D:/repo/out.md' }
  expect(await findRuns(bash, 'D:/repo', read)).toEqual([expected])
  expect(await findRuns('& "$env:USERPROFILE\\.gemini\\bin\\agy.exe" --prompt "review" --model gemini-4-neon-xhigh --log-file a.log > out.md', 'D:/repo', read, 'PowerShell')).toEqual([expected])
  expect(await findRuns('bash launch.sh', 'D:/repo', async path => path.endsWith('launch.sh') ? 'if true; then timeout 60 env X=1 agy --print "review" --model gemini-4-neon-xhigh --log-file a.log > out.md & fi' : undefined)).toEqual([{ ...expected, conditional: true }])
})

test('Antigravity print aliases, effort and conversation options are read as options, not values', async () => {
  const session = '5b0c3f2e-1d2a-4c5b-9e8f-0a1b2c3d4e5f'
  for (const flag of ['-r', '--resume', '--conversation']) {
    expect(await findRuns(`agy ${flag} ${session} --model gemini-4-neon --effort high -p "review"`, 'D:/repo', read)).toEqual([{ family: 'antigravity', model: 'gemini-4-neon', effort: 'high', launchModel: 'gemini-4-neon', launchEffort: 'high', session, output: undefined }])
  }
  for (const flag of ['-c', '--continue']) {
    expect(await findRuns(`agy ${flag} --print=x --model=gemini-4-neon-preview --log-file="a b.log"`, 'D:/repo', read)).toEqual([{ family: 'antigravity', model: 'gemini-4-neon-preview', effort: undefined, launchModel: 'gemini-4-neon-preview', log: 'D:/repo/a b.log', output: undefined }])
  }
  for (const effort of ['low', 'medium', 'high', 'xhigh', 'max']) {
    expect((await findRuns(`agy --prompt "x" --model gemini-4-neon-${effort}`, 'D:/repo', read))[0]?.effort).toBe(effort)
  }
  expect((await findRuns('agy -p x --model gemini-4-neon-low --effort high', 'D:/repo', read))[0]?.effort).toBe('high')
  for (const format of ['json', 'stream-json']) {
    const [run] = await findRuns(`agy -p x --output-format ${format} --log-file out.log > answer.json 2> errors.log`, 'D:/repo', read)
    expect([run?.output, run?.log]).toEqual(['D:/repo/answer.json', 'D:/repo/out.log'])
  }
})

test('Antigravity help, subcommands, interactive prompts and flag-like option values start no run', async () => {
  for (const command of ['agy -h', 'agy --help', 'agy --version', 'agy help', 'agy models', 'agy conversations list', 'agy usage', 'agy models -p x', 'agy -i "x"', 'agy --prompt-interactive "x"', 'agy -i x -p y', 'agy -p x --help', '~/.gemini/bin/agy.exe --help 2>&1 | grep model', 'timeout 60 ~/.gemini/bin/agy.exe --version', '~/bin/codex exec --help']) {
    expect(await findRuns(command, 'D:/repo', read)).toEqual([])
  }
  expect((await findRuns('agy --settings --help -p x --project --model --model gemini-4-neon', 'D:/repo', read))[0]?.model).toBe('gemini-4-neon')
})

test('Antigravity reads its prompt from standard input when no -p is given, as a shell call has no terminal', async () => {
  const session = '6715836f-18ea-41a0-85bd-ed1ee1c6fada'
  expect(await findRuns(`~/.gemini/bin/agy.exe --conversation ${session} --model gemini-4-neon-xhigh --mode plan --sandbox --settings s.json --add-dir d:/x --output-format text --log-file n.log < brief.md > answer.md`, 'D:/repo', read))
    .toEqual([{ family: 'antigravity', model: 'gemini-4-neon', effort: 'xhigh', launchModel: 'gemini-4-neon-xhigh', session, log: 'D:/repo/n.log', output: 'D:/repo/answer.md' }])
  expect(await findRuns('agy --model gemini-4-neon-high < brief.md', 'D:/repo', read)).toEqual([{ family: 'antigravity', model: 'gemini-4-neon', effort: 'high', launchModel: 'gemini-4-neon-high', output: undefined }])
  // A value that looks like a flag is a value: the run still reads standard input.
  expect((await findRuns('agy --settings -p --agent --print', 'D:/repo', read)).map(r => r.family)).toEqual(['antigravity'])
  // The prompt flags take no option as their prompt; this run read its prompt from standard input with this model.
  expect(await findRuns('timeout 580 "C:/Users/me/.gemini/bin/agy.exe" --print --model gemini-4-neon-medium --settings s.json --log-file join.log < prompt.txt > join.out', 'D:/repo', read))
    .toEqual([{ family: 'antigravity', model: 'gemini-4-neon', effort: 'medium', launchModel: 'gemini-4-neon-medium', log: 'D:/repo/join.log', output: 'D:/repo/join.out' }])
})


test('Antigravity only treats known subcommands at the first operand and certain help flags as non-runs', async () => {
  for (const subcommand of ['acp', 'agent', 'agents', 'changelog', 'conversations', 'help', 'install', 'mcp', 'mic-serve', 'models', 'plugin', 'plugins', 'remote-control', 'update', 'usage']) {
    expect(await findRuns(`agy --model demo ${subcommand}`, 'D:/repo', read)).toEqual([])
  }
  for (const command of ['agy prompt models', 'agy $OPTS -p x --help', 'agy $OPTS --version', 'agy --future-option value --model demo', 'agy "positional prompt" --model demo', 'agy -p -- --help']) {
    expect((await findRuns(command, 'D:/repo', read))[0]?.family).toBe('antigravity')
  }
  expect(await findRuns('agy --model demo --help', 'D:/repo', read)).toEqual([])
  expect(await findRuns('agy -p "-h" --model demo', 'D:/repo', read)).toEqual([])
  expect(await findRuns('agy -p -- --model demo-high', 'D:/repo', read)).toEqual([{ family: 'antigravity', model: undefined, effort: undefined, output: undefined }])
  expect((await findRuns('agy -p x -- --help', 'D:/repo', read))[0]?.family).toBe('antigravity')
  // A quoted value is the plain name; an unexpanded one is no model, so the log's resolved model shows instead.
  expect(await findRuns('agy -p x --model "gemini-4-neon-xhigh" --effort \'high\'', 'D:/repo', read)).toEqual([{ family: 'antigravity', model: 'gemini-4-neon', effort: 'high', launchModel: 'gemini-4-neon-xhigh', launchEffort: 'high', output: undefined }])
  expect(await findRuns('agy -p x --model "$MODEL" --effort $EFFORT', 'D:/repo', read)).toEqual([{ family: 'antigravity', model: undefined, effort: undefined, output: undefined }])
})
