import { expect, test } from 'claude-code/testing'

import { findRuns, resolve, statements, words } from './shell'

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

test('Codex runs are found inside the scripts a command runs, whatever the scripts are called', async () => {
  // A batch started from PowerShell through Git Bash: both literal launchers and their passed details survive.
  const batch = `& 'C:\\Program Files\\Git\\bin\\bash.exe' -c 'cd ${S} && ./batch-fixes.sh'`
  expect(await findRuns(batch, 'D:/elsewhere', read, 'PowerShell')).toEqual([
    { family: 'codex', cwd: 'D:/code/shop/web', model: 'gpt-6.2-sol', effort: 'high', resumable: false, name: 'coupon-fix-sol', output: `${LOG}/coupon-fix-sol-run.log` },
    { family: 'codex', cwd: 'D:/code/shop/api', model: 'gpt-6-luna', effort: 'medium', resumable: false, name: 'cart-tests-luna', output: `${LOG}/cart-tests-luna-run.log` },
  ])
  // One wrapper call from the session's folder, its own output redirected and grepped after.
  const one = `cd ${S} && ./run-codex.sh gift-card-sol gpt-6.2-sol high /d/code/shop/api ${S}/brief.md > gift-card-sol.out 2>&1; grep -E "attempt|^model:" gift-card-sol.out`
  expect(await findRuns(one, 'D:/elsewhere', read)).toEqual([{ family: 'codex', cwd: 'D:/code/shop/api', model: 'gpt-6.2-sol', effort: 'high', resumable: false, name: 'gift-card-sol', output: `${LOG}/gift-card-sol-run.log` }])
  // codex itself, as before; it keeps its session unless told not to.
  expect(await findRuns('codex exec -m gpt-6.2-sol "fix it" > run.out', 'D:/repo', read)).toEqual([{ family: 'codex', cwd: 'D:/repo', model: 'gpt-6.2-sol', effort: undefined, output: undefined }])
  expect((await findRuns('codex exec --ephemeral -m gpt-6.2-sol "fix it" > run.out', 'D:/repo', read))[0]?.resumable).toBe(false)
  // Reading or naming a script runs nothing, and a script that never reaches codex is no run.
  for (const command of [`Get-Content ${S}/run-codex.sh`, `cat ${S}/codex-run.sh | head`, 'grep -n codex notes.md', './gradlew test'])
    expect(await findRuns(command, 'D:/repo', read)).toEqual([])
})

test('Claude CLI runs (claude -p or --print) are found as Codex runs are, with the model and effort their flags name', async () => {
  expect(await findRuns('claude -p --model claude-opus-5-5 --effort high "Review the diff" > review.md', 'D:/repo', read)).toEqual([
    { family: 'claude', cwd: 'D:/repo', model: 'claude-opus-5-5', effort: 'high', output: 'D:/repo/review.md' },
  ])
  // Through a script, reading its prompt from a pipe: its literal caller supplies the model and output name.
  expect(await findRuns(`${S}/review.sh pr-42 claude-opus-5-5`, 'D:/elsewhere', read)).toEqual([
    { family: 'claude', cwd: LOG, model: 'claude-opus-5-5', effort: 'xhigh', name: 'pr-42', output: `${LOG}/pr-42-review.md` },
  ])
  // The engine's own file from PowerShell, and --print with a model alias and no effort.
  const exe = '& "C:\\Users\\me\\AppData\\Roaming\\Claude\\claude-code\\2.1.335\\claude.exe" -p "Reply ok." --model claude-haiku-5-5 --max-turns 1'
  expect(await findRuns(exe, 'D:/repo', read, 'PowerShell')).toEqual([{ family: 'claude', cwd: 'D:/repo', model: 'claude-haiku-5-5', effort: undefined, output: undefined }])
  expect(await findRuns('claude --print --model sonnet < brief.md', 'D:/repo', read)).toEqual([{ family: 'claude', cwd: 'D:/repo', model: 'sonnet', effort: undefined, output: undefined }])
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
  const one = (family: 'codex' | 'claude', model?: string, effort?: string, output?: string) => [{ family, cwd: 'D:/repo', model, effort, output }]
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
  expect(await run("bash ./launch.sh -c 'claude -p example'")).toEqual([{ family: 'codex', cwd: 'D:/repo', model: 'gpt-6.2-sol', effort: undefined, name: undefined, output: undefined }])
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
  // A child shell's literal location never changes the parent folder.
  const nested: Record<string, string> = { ...launch, 'D:/repo/sub/nested.sh': 'codex exec go\n' }
  expect((await findRuns("bash -c 'cd sub'; bash sub/nested.sh", 'D:/repo', async path => nested[path])).map(f => f.family)).toEqual(['codex'])
  expect(await findRuns("dir=sub; bash -c 'cd sub; dir=.'; bash \"$dir/nested.sh\"", 'D:/repo', async path => nested[path])).toEqual([])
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
  expect((await findRuns('p=opus; claude -p --model ${p:-<default>} go', 'D:/repo', async () => undefined))[0]?.model).toBe(undefined)
  expect(await families('claude -p --append-system-prompt --help "Explain that option"')).toEqual(['claude'])
  expect(await families('node codex-companion.mjs task explain --help')).toEqual(['codex'])
  expect(await families('bash launch.sh -n')).toEqual(['codex'])
  expect(await families('bash -x launch.sh')).toEqual(['codex'])
  expect(await families('bash -noprofile launch.sh')).toEqual(['codex'])
  expect(await families('zsh -onounset launch.sh')).toEqual(['codex'])
})

test('the shell reader splits, unquotes and resolves as bash does for these scripts', () => {
  expect(statements('a && b; c || d & e\n# note\nf > x 2>&1 &')).toEqual(['a', 'b', 'c', 'd', 'e', 'f > x 2>&1'])
  expect(statements(`x 'a; b' "c && d"`)).toEqual([`x 'a; b' "c && d"`])
  expect(words(`run "a b" 'c' -c model="\\"high\\""`)).toEqual(['run', 'a b', 'c', '-c', 'model="high"'])
  expect(resolve('/d/W/x.sh', 'C:/')).toBe('D:/W/x.sh')
  expect(resolve('./run.sh', 'D:\\W\\Repos')).toBe('D:/W/Repos/run.sh')
  expect(resolve('C:\\t\\a.out', 'D:/')).toBe('C:/t/a.out')
})

test('Bash joins continued launch lines but not literal or escaped backslashes', async () => {
  const run = (command: string) => findRuns(command, 'D:/repo', read)
  const card = { family: 'codex', cwd: 'D:/repo', model: 'test-model', effort: 'high', output: 'D:/repo/run.log' }
  expect(await run('codex exec \\\n -m test-model \\\n -c model_reasoning_effort=high ok > run.log 2>&1')).toEqual([card])
  expect(await run('codex exec -m "test-\\\nmodel" -c model_reasoning_effort=high ok > run.log 2>&1')).toEqual([card])
  expect(await run("codex exec -m 'test-\\\nmodel' ok 2> run.log")).toEqual([{ ...card, model: undefined, effort: undefined }])
  expect(await run('codex exec \\\\\n -m test-model ok 2> run.log')).toEqual([{ ...card, model: undefined, effort: undefined, output: undefined }])
  expect(await run("cat <<'EOF'\nignored \\\nEOF\ncodex exec -m test-model -c model_reasoning_effort=high ok 2> run.log")).toEqual([card])
})

test('run cards use simple literal redirects of the stream the CLI writes', async () => {
  const run = (command: string, shell: 'Bash' | 'PowerShell' = 'Bash') => findRuns(command, 'D:/repo', read, shell)
  const codex = (output?: string) => [{ family: 'codex', cwd: 'D:/repo', model: undefined, effort: undefined, output }]
  expect(await run('codex exec ok > answer.log 2> header.log')).toEqual(codex('D:/repo/header.log'))
  expect(await run('codex exec ok 2> err.log')).toEqual(codex('D:/repo/err.log'))
  expect(await run('codex exec x>run.log 2>&1')).toEqual(codex('D:/repo/run.log'))
  expect(await run('codex exec ok 2>&1 > answer.log')).toEqual(codex())
  expect(await run('codex exec ok 1>> first.log 2>&1 > answer.log')).toEqual(codex())
  expect(await run('codex exec ok 2>> err.log &> all.log')).toEqual(codex())
  expect(await run('codex exec ok *> all.log', 'PowerShell')).toEqual(codex('D:/repo/all.log'))
  expect(await run('codex exec ok > "$UNKNOWN/run.log" 2>&1')).toEqual(codex())
  expect(await run('claude -p ok > answer.log 2> header.log')).toEqual([{ family: 'claude', cwd: 'D:/repo', model: undefined, effort: undefined, output: 'D:/repo/answer.log' }])
})

test('a single run inherits its group redirects in the outer folder', async () => {
  const run = (command: string) => findRuns(command, 'D:/repo', read)
  const codex = (output?: string) => ({ family: 'codex', cwd: 'D:/repo', model: undefined, effort: undefined, output })
  expect(await run('( cd D:/repo/sub && codex exec ok ) > d.log 2>&1')).toEqual([{ ...codex('D:/repo/d.log'), cwd: 'D:/repo/sub' }])
  expect(await run('( cd D:/repo/sub && codex exec ok 2> inner.log ) > d.log 2>&1')).toEqual([{ ...codex('D:/repo/sub/inner.log'), cwd: 'D:/repo/sub' }])
  expect(await run('( codex exec ok 2>&1 > answer.log ) > d.log')).toEqual([codex('D:/repo/d.log')])
  expect(await run('( codex exec ok 2> "$UNKNOWN/run.log" ) > d.log 2>&1')).toEqual([{ ...codex(), cwd: 'D:/repo' }])
  expect(await run('echo $(codex exec ok) > outer.log')).toEqual([codex()])
  expect(await run('( codex exec ok; codex exec again ) > d.log 2>&1')).toEqual([codex(), codex()])
})

test('PowerShell single top-level assignments supply literal log paths; single quotes do not interpolate', async () => {
  const run = (command: string) => findRuns(command, 'D:/repo', read, 'PowerShell')
  const codex = (output?: string) => [{ family: 'codex', cwd: 'D:/repo', model: undefined, effort: undefined, output }]
  for (const assignment of ["$d = 'D:\\repo\\sub'", "$d='D:\\repo\\sub'", '$d = "D:\\repo\\sub"']) {
    expect(await run(assignment + '; codex exec ok > "$D\\h.log" 2>&1')).toEqual(codex('D:/repo/sub/h.log'))
  }
  expect(await run('$d = "D:\\repo\\sub\\"; codex exec ok > "${D}h.log" 2>&1')).toEqual(codex('D:/repo/sub/h.log'))
  expect(await run('$d = "D:\\repo\\a space"; codex exec ok > "$d\\h.log" 2>&1')).toEqual(codex('D:/repo/a space/h.log'))
  expect(await run("$d = 'sub'; codex exec ok > '$d\\h.log' 2>&1")).toEqual(codex('D:/repo/$d/h.log'))
  expect(await run('codex exec ok > "$d\\h.log" 2>&1')).toEqual(codex())
  expect(await run("$d = 'sub'; $D = Get-Location; codex exec ok > \"$d\\h.log\" 2>&1")).toEqual(codex())
})

test('PowerShell literal variable values supply details without interpreting prompt text as flags', async () => {
  const run = (command: string) => findRuns(command, 'D:/repo', read, 'PowerShell')
  expect(await run("$p = 'describe -- please'; claude $p -p")).toEqual([{ family: 'claude', cwd: 'D:/repo', model: undefined, effort: undefined, output: undefined }])
  const codex = { family: 'codex', cwd: 'D:/repo', model: undefined, effort: undefined, output: undefined }
  expect(await run("$p = 'summarize --model opus'; codex exec $p")).toEqual([codex])
  expect(await run("$p = 'say \"hello\" --model opus'; codex exec \"$p\"")).toEqual([codex])
  expect(await run("$p = 'test-model'; codex exec -m $p ok")).toEqual([{ ...codex, model: 'test-model' }])
  expect(await run("$p = 'a space/header.log'; codex exec ok 2> $p")).toEqual([{ ...codex, output: 'D:/repo/a space/header.log' }])
  expect(await run("$exe = 'codex'; & $exe --model test-model exec ok")).toEqual([{ ...codex, model: 'test-model' }])
})

test('PowerShell redirects start at a token boundary, unlike Bash', async () => {
  const command = 'codex exec x>old.log 2>&1'
  const codex = { family: 'codex', cwd: 'D:/repo', model: undefined, effort: undefined }
  expect(await findRuns(command, 'D:/repo', read, 'PowerShell')).toEqual([{ ...codex, output: undefined }])
  expect(await findRuns(command, 'D:/repo', read)).toEqual([{ ...codex, output: 'D:/repo/old.log' }])
  expect(await findRuns('codex exec x2>old.log 2>new.log', 'D:/repo', read, 'PowerShell')).toEqual([{ ...codex, output: 'D:/repo/new.log' }])
  expect(await findRuns('codex exec x> 2>&1 > both.log', 'D:/repo', read, 'PowerShell')).toEqual([{ ...codex, output: 'D:/repo/both.log' }])
})

test('PowerShell merges errors into the final success stream', async () => {
  const command = 'codex exec ok 2>&1 > both.log'
  const codex = { family: 'codex', cwd: 'D:/repo', model: undefined, effort: undefined }
  expect(await findRuns(command, 'D:/repo', read, 'PowerShell')).toEqual([{ ...codex, output: 'D:/repo/both.log' }])
  expect(await findRuns(command, 'D:/repo', read)).toEqual([{ ...codex, output: undefined }])
  expect(await findRuns('codex exec ok 2>&1 | tee current.log', 'D:/repo', read, 'PowerShell')).toEqual([{ ...codex, output: undefined }])
})

test('Bash pipe-and merges stderr after the stage redirects', async () => {
  const run = (command: string) => findRuns(command, 'D:/repo', read)
  const codex = { family: 'codex', cwd: 'D:/repo', model: undefined, effort: undefined }
  expect(await run('codex exec ok 2>> stale.log |& tee current.log')).toEqual([{ ...codex, output: undefined }])
  expect(await run('codex exec ok > both.log 2> stale.log |& tee current.log')).toEqual([{ ...codex, output: 'D:/repo/both.log' }])
  expect(await run('codex exec ok 2>> stale.log | tee current.log')).toEqual([{ ...codex, output: 'D:/repo/stale.log' }])
})

test('PowerShell variable mutations never establish a redirect path', async () => {
  const run = (command: string) => findRuns("$d='old'; " + command + '; codex exec ok 2>> "$d/header.log"', 'D:/repo', read, 'PowerShell')
  const codex = { family: 'codex', cwd: 'D:/repo', model: undefined, effort: undefined, output: undefined }
  for (const mutation of ["$D += '-new'", '$d = Get-Location', 'Set-Variable -Name d -Value new', '$d++', "[string]$d = 'new'"]) {
    expect(await run(mutation)).toEqual([codex])
  }
})

test('PowerShell scoped and environment writes invalidate only the same name', async () => {
  const run = (command: string) => findRuns("$d='D:/logs'; " + command + '; codex exec ok 2>> "$d/header.log"', 'D:/repo', read, 'PowerShell')
  const codex = { family: 'codex', cwd: 'D:/repo', model: undefined, effort: undefined }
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
  const codex = { family: 'codex', cwd: 'D:/repo', model: undefined, effort: undefined }
  expect(await findRuns('Set-Location $env:TEMP; codex exec ok 2> header.log; bash launch.sh; codex exec ok 2> D:/repo/absolute.log; cd D:/repo/sub; codex exec ok 2> header.log', 'D:/repo', readScript, 'PowerShell')).toEqual([
    { ...codex, cwd: undefined, output: undefined },
    { ...codex, cwd: undefined, output: 'D:/repo/absolute.log' },
    { ...codex, cwd: 'D:/repo/sub', output: 'D:/repo/sub/header.log' },
  ])
  expect(readPaths).toEqual([])
  expect(await findRuns('Set-Location $env:TEMP; bash D:/repo/launch.sh', 'D:/repo', readScript, 'PowerShell')).toEqual([{ ...codex, cwd: undefined, model: 'script-model', name: undefined, output: undefined }])
  expect(readPaths).toEqual(['D:/repo/launch.sh'])
  expect(await findRuns('cd "$UNKNOWN"; codex exec ok 2> header.log', 'D:/repo', read)).toEqual([{ ...codex, cwd: undefined, output: undefined }])
  expect(await findRuns('cd "$(pwd)"; codex exec ok 2> header.log', 'D:/repo', read)).toEqual([{ ...codex, cwd: undefined, output: undefined }])
  expect(await findRuns('cd; codex exec ok 2> header.log', 'D:/repo', read)).toEqual([{ ...codex, cwd: undefined, output: undefined }])
  expect(await findRuns('cd [ab]; codex exec ok 2> header.log', 'D:/repo', read)).toEqual([{ ...codex, cwd: undefined, output: undefined }])
})

test('Bash parameter expansions never supply flag or redirect details', async () => {
  const run = (command: string) => findRuns(command, 'D:/repo', read)
  const card = { family: 'codex', cwd: 'D:/repo', model: undefined, effort: undefined, output: undefined }
  expect(await run('m=kept; log=kept.log; codex exec -m "${m-default}" ok > "${log-default.log}" 2>&1')).toEqual([card])
  expect(await run('m=kept; log=kept.log; codex exec -m "${m:-default}" ok > "${log:-default.log}" 2>&1')).toEqual([card])
  expect(await run('codex exec -m "$UNKNOWN" ok 2> "$UNKNOWN/header.log"')).toEqual([{ ...card, model: undefined, output: undefined }])
  expect(await run('log=$UNKNOWN; codex exec -m kept ok 2> "${log:+default.log}"')).toEqual([{ ...card, model: 'kept' }])
  expect(await run('log=""; codex exec -m kept ok > "${log:-default.log}" 2>&1')).toEqual([{ ...card, model: 'kept' }])
  expect(await run('log=""; codex exec -m kept ok > "${log-default.log}" 2>&1')).toEqual([{ ...card, model: 'kept' }])
})

test('Windows launcher bodies do not use Bash backslash continuation', async () => {
  const body = 'cd C:\\work\\\ncodex exec -m test ok'
  for (const extension of ['cmd', 'bat', 'ps1']) {
    expect(await findRuns('.\\launch.' + extension, 'D:/repo', async () => body, 'PowerShell')).toEqual([
      { family: 'codex', cwd: 'C:/work', model: 'test', effort: undefined, name: undefined, output: undefined },
    ])
  }
})

test('Bash export and unset do not establish redirect paths', async () => {
  const run = (command: string) => findRuns(command, 'D:/repo', read)
  const card = { family: 'codex', cwd: 'D:/repo', model: undefined, effort: undefined, output: undefined }
  expect(await run('export LOG=actual.log; codex exec ok 2>> "${LOG-stale.log}"')).toEqual([card])
  for (const op of ['-', ':-']) {
    const command = 'codex exec ok 2>> "${LOG' + op + 'stale.log}"'
    expect(await run(command)).toEqual([card])
    expect(await run('unset LOG; ' + command)).toEqual([card])
  }
})

test('PowerShell quoted prompts and escaped spaces distinguish literal redirects', async () => {
  const run = (command: string) => findRuns(command, 'D:/repo', read, 'PowerShell')
  const card = { family: 'codex', cwd: 'D:/repo', model: undefined, effort: undefined, output: undefined }
  expect(await run("codex exec 'ok'>both.log 2>&1")).toEqual([{ ...card, output: 'D:/repo/both.log' }])
  expect(await run('codex exec tag\x60 >old.log 2>&1')).toEqual([card])
  expect(await run('codex exec x>old.log 2>&1')).toEqual([card])
  expect(await run('codex exec tag\x60 >old.log 2>&1 >actual.log')).toEqual([{ ...card, output: 'D:/repo/actual.log' }])
})

test('redirects do not count as location operands', async () => {
  const paths: string[] = []
  const reader = async (path: string) => (paths.push(path), 'codex exec ok 2> header.log')
  const card = { family: 'codex', cwd: 'D:/repo/work', model: undefined, effort: undefined, name: undefined, output: 'D:/repo/work/header.log' }
  expect(await findRuns('cd work >/dev/null && bash launch.sh', 'D:/repo', reader)).toEqual([card])
  expect(await findRuns("Set-Location 'work'>ignored.log; & './launch.ps1'", 'D:/repo', reader, 'PowerShell')).toEqual([card])
  expect(paths).toEqual(['D:/repo/work/launch.sh', 'D:/repo/work/launch.ps1'])
})

test('literal script and folder paths retain their quoting', async () => {
  const paths: string[] = []
  const reader = async (path: string) => (paths.push(path), 'codex exec ok')
  const card = { family: 'codex', cwd: 'D:/repo', model: undefined, effort: undefined, name: undefined, output: undefined }
  expect(await findRuns("bash '100%/launch.sh'", 'D:/repo', reader)).toEqual([card])
  expect(await findRuns("& '.\\$tools\\launch.ps1'", 'D:/repo', reader, 'PowerShell')).toEqual([card])
  expect(await findRuns("cd '$tools'; bash launch.sh", 'D:/repo', reader)).toEqual([{ ...card, cwd: 'D:/repo/$tools' }])
  expect(await findRuns('bash "$UNKNOWN/launch.sh"', 'D:/repo', reader)).toEqual([])
  expect(paths).toEqual(['D:/repo/100%/launch.sh', 'D:/repo/$tools/launch.ps1', 'D:/repo/$tools/launch.sh'])
})

test('PowerShell unrelated writes preserve launcher names and invalidate only written details', async () => {
  const paths: string[] = []
  const reader = async (path: string) => (paths.push(path), 'codex exec ok')
  const run = (command: string) => findRuns("$s='.\\launch.ps1'; $x='old'; $y='old'; " + command + '; & $s; codex exec ok 2> "$x/$y/header.log"', 'D:/repo', reader, 'PowerShell')
  const card = { family: 'codex', cwd: 'D:/repo', model: undefined, effort: undefined, output: undefined }
  expect(await run("$s.Contains('=')")).toEqual([{ ...card, name: undefined }, { ...card, output: 'D:/repo/old/old/header.log' }])
  expect(await run('$x,$y = 1,2')).toEqual([{ ...card, name: undefined }, card])
  expect(paths).toEqual(['D:/repo/launch.ps1', 'D:/repo/launch.ps1'])
})

test('an explicit interpreter takes precedence over the script extension', async () => {
  const paths: string[] = []
  const reader = async (path: string) => (paths.push(path), 'codex \\\nexec -m known ok')
  const card = { family: 'codex', cwd: 'D:/repo', model: 'known', effort: undefined, name: undefined, output: undefined }
  expect(await findRuns('bash launch.ps1', 'D:/repo', reader)).toEqual([card])
  expect(await findRuns('bash launch.cmd', 'D:/repo', reader)).toEqual([card])
  expect(paths).toEqual(['D:/repo/launch.ps1', 'D:/repo/launch.cmd'])
})

test('Bash assignment defaults do not establish model flags', async () => {
  const card = { family: 'codex', cwd: 'D:/repo', model: undefined, effort: undefined, output: undefined }
  expect(await findRuns('unset m; codex exec -m "${m:=known}" ok; codex exec -m "$m" ok', 'D:/repo', read)).toEqual([card, card])
  expect(await findRuns('codex exec -m "${m:=known}" ok', 'D:/repo', read)).toEqual([{ ...card, model: undefined }])
  expect(await findRuns('bash launch.sh', 'D:/repo', async () => '$1 codex exec ok')).toEqual([{ ...card, cwd: undefined, name: undefined }])
})

test('path-qualified commands are not PowerShell aliases', async () => {
  const paths: string[] = []
  const reader = async (path: string) => (paths.push(path), 'codex exec ok')
  const card = { family: 'codex', cwd: 'D:/repo', model: undefined, effort: undefined, name: undefined, output: undefined }
  expect(await findRuns('.\\sv.cmd; ./rv', 'D:/repo', reader, 'PowerShell')).toEqual([card, card])
  expect(paths).toEqual(['D:/repo/sv.cmd', 'D:/repo/rv'])
})

test('unknown variable details and command text never supply a log or launch folder', async () => {
  const card = { family: 'codex', cwd: 'D:/repo', model: undefined, effort: undefined, output: undefined }
  expect(await findRuns('MODEL="${MODEL:-gpt-5.4}"; codex exec -m "$MODEL" ok > "$LOG" 2>&1', 'D:/repo', read)).toEqual([card])
  expect(await findRuns("CMD='codex exec -m gpt-5.4 \"fix\" > run.log 2>&1'; bash -c \"$CMD\"", 'D:/repo', read)).toEqual([{ family: 'codex', model: undefined, effort: undefined, cwd: undefined, output: undefined }])
  expect(await findRuns('cd "$DIR"; codex exec -m "$MODEL" -C "$OTHER" ok 2> log', 'D:/repo', read)).toEqual([{ ...card, cwd: undefined }])
  expect(await findRuns('bash -c "codex exec ok 2> \'$LOG\'"; codex exec ok 2> here.log', 'D:/repo', read)).toEqual([
    { family: 'codex', model: undefined, effort: undefined, cwd: undefined, output: undefined },
    { ...card, output: 'D:/repo/here.log' },
  ])
})

test('literal location changes are local to the shell that executes them', async () => {
  const run = (command: string, shell: 'Bash' | 'PowerShell' = 'Bash') => findRuns(command, 'D:/repo', read, shell)
  const card = { family: 'codex', cwd: 'D:/repo', model: undefined, effort: undefined, output: 'D:/repo/header.log' }
  expect(await run("cd D:\\repo\\ # don't change\ncodex exec ok 2> header.log", 'PowerShell')).toEqual([card])
  expect(await run('pushd sub && npm test && popd && codex exec ok 2> header.log')).toEqual([{ ...card, cwd: undefined, output: undefined }])
  expect(await run('Push-Location sub; codex exec ok 2> header.log; Pop-Location; codex exec ok 2> header.log', 'PowerShell')).toEqual([
    { ...card, cwd: 'D:/repo/sub', output: 'D:/repo/sub/header.log' },
    { ...card, cwd: undefined, output: undefined },
  ])
  expect(await run("bash -c 'cd sub; codex exec ok 2> header.log'; codex exec ok 2> header.log")).toEqual([
    { ...card, cwd: 'D:/repo/sub', output: 'D:/repo/sub/header.log' }, card,
  ])
  expect(await run('cd sub; cd -; codex exec ok 2> header.log')).toEqual([{ ...card, cwd: undefined, output: undefined }])
  expect(await findRuns('bash launch.sh; codex exec ok 2> header.log', 'D:/repo', async () => 'cd sub; codex exec ok 2> header.log')).toEqual([
    { ...card, name: undefined, cwd: 'D:/repo/sub', output: 'D:/repo/sub/header.log' }, card,
  ])
})

test('Codex working-folder flags do not relocate shell redirects; literal session IDs are kept', async () => {
  const id = '5b0c3f2e-1d2a-4c5b-9e8f-0a1b2c3d4e5f'
  const card = { family: 'codex', cwd: 'D:/repo/sub folder', model: undefined, effort: undefined, output: 'D:/repo/header.log' }
  expect(await findRuns('codex -C "sub folder" exec ok 2> header.log', 'D:/repo', read)).toEqual([card])
  expect(await findRuns('codex exec --cd="sub folder" ok 2> header.log', 'D:/repo', read)).toEqual([card])
  expect(await findRuns('codex exec "--cd=sub folder" ok 2> header.log', 'D:/repo', read)).toEqual([card])
  expect(await findRuns('codex exec --cd D:/elsewhere ok 2> header.log', 'D:/repo', read)).toEqual([{ ...card, cwd: 'D:/elsewhere' }])
  expect(await findRuns('codex exec -Csub ok 2> header.log', 'D:/repo', read)).toEqual([{ ...card, cwd: 'D:/repo/sub' }])
  expect(await findRuns('codex exec resume ' + id + ' ok 2> header.log', 'D:/repo', read)).toEqual([{ ...card, cwd: 'D:/repo', session: id }])
  expect(await findRuns('codex exec --session-id ' + id + ' ok 2> header.log', 'D:/repo', read)).toEqual([{ ...card, cwd: 'D:/repo', session: id }])
})

test('literal launcher filenames and forwarded print flags still yield a card', async () => {
  const files: Record<string, string> = {
    'D:/repo/launch.sh': 'claude "$@"',
    'D:/repo/stale.sh': 'codex exec ok',
  }
  const paths: string[] = []
  const reader = async (path: string) => (paths.push(path), files[path])
  expect((await findRuns('f=launch.sh; bash "$f" -p', 'D:/repo', reader)).map(f => f.family)).toEqual(['claude'])
  expect(await findRuns('f=stale.sh; f+=.new; bash "$f"', 'D:/repo', reader)).toEqual([])
  expect(paths).toEqual(['D:/repo/launch.sh'])
})


test('a literal folder binding preserves relative launcher cards in Bash and from a PowerShell-launched script', async () => {
  const launcher = 's=/d/code/app/.scratch; cd $s; ./run-codex.sh name test-model high > name.log 2>&1'
  const path = 'D:/code/app/.scratch/run-codex.sh'
  const files: Record<string, string> = {
    'D:/repo/launch.sh': launcher,
    [path]: 'codex exec -m test-model -c model_reasoning_effort=high ok',
  }
  const paths: string[] = []
  const reader = async (p: string) => (paths.push(p), files[p])
  const card = { family: 'codex', cwd: 'D:/code/app/.scratch', model: 'test-model', effort: 'high', name: 'name', output: 'D:/code/app/.scratch/name.log' }
  expect(await findRuns(launcher, 'D:/repo', reader)).toEqual([card])
  expect(await findRuns("& 'C:\\Program Files\\Git\\bin\\bash.exe' D:/repo/launch.sh", 'D:/repo', reader, 'PowerShell')).toEqual([card])
  expect(await findRuns("cat > launch.sh <<'EOF'\n" + launcher + "\nEOF\nbash launch.sh", 'D:/repo', reader)).toEqual([card])
  expect(paths).toEqual([path, 'D:/repo/launch.sh', path, 'D:/repo/launch.sh', path])
})

test('PowerShell assignment values are not launcher calls; a command RHS is', async () => {
  const paths: string[] = []
  const reader = async (p: string) => (paths.push(p), 'codex exec -m test-model ok')
  const run = (command: string) => findRuns(command, 'D:/repo', reader, 'PowerShell')
  const card = { family: 'codex', cwd: 'D:/repo', model: 'test-model', effort: undefined, output: undefined, name: undefined }
  expect(await run("$f = 'launch.sh'; bash \"$F\"")).toEqual([card])
  expect(await run("$p = 'D:\\x\\launch.sh'; $t = [IO.File]::ReadAllText($p).Replace('a', 'b'); [IO.File]::WriteAllText($p, $t)")).toEqual([])
  expect(await run("$out = codex exec -m test-model ok 2> header.log")).toEqual([{ family: 'codex', cwd: 'D:/repo', model: 'test-model', effort: undefined, output: 'D:/repo/header.log' }])
  expect(await run("$out = (claude -p --model sonnet ok)")).toEqual([{ family: 'claude', cwd: 'D:/repo', model: 'sonnet', effort: undefined, output: undefined }])
  expect(await run("$out = & './launch.sh'")).toEqual([card])
  expect(paths).toEqual(['D:/repo/launch.sh', 'D:/repo/launch.sh'])
})

test('only a single earlier unconditional literal assignment establishes details in either shell', async () => {
  const run = (command: string, shell: 'Bash' | 'PowerShell' = 'Bash') => findRuns(command, 'D:/repo', read, shell)
  const card = { family: 'codex', cwd: 'D:/repo', model: undefined, effort: undefined, output: undefined }
  expect(await run('d=sub; m=test-model; e=high; log=header.log; cd "$d"; codex exec -m "$m" -c model_reasoning_effort="$e" ok 2> "$log"')).toEqual([
    { ...card, cwd: 'D:/repo/sub', model: 'test-model', effort: 'high', output: 'D:/repo/sub/header.log' },
  ])
  expect(await run("$d='sub'; $m='test-model'; $e='high'; $log='header.log'; Set-Location $D; codex exec -m $M -c \"model_reasoning_effort=$E\" ok 2> $LOG", 'PowerShell')).toEqual([
    { ...card, cwd: 'D:/repo/sub', model: 'test-model', effort: 'high', output: 'D:/repo/sub/header.log' },
  ])
  expect(await run('codex exec -m "$m" ok; m=test-model')).toEqual([card])
  expect(await run('m=test-model; codex exec -m "$m" ok; m=other')).toEqual([card])
  for (const mutation of ['d=other', 'd+=x', 'unset d', 'export d=other', 'read -r d', 'if true; then d=other; fi', 'if d=other; then true; fi', 'for x in a; do d=other; done', 'f() { d=other; }', '(d=other)', 'echo "$(d=other)"', "bash -c 'd=other'"]) {
    expect(await run('d=header.log; ' + mutation + '; codex exec ok 2> "$d"')).toEqual([card])
  }
  for (const assignment of ['if true; then d=header.log; fi', 'for x in a; do d=header.log; done', 'f() {\nd=header.log\n}', '(d=header.log)', 'd=header.log & true']) {
    expect(await run(assignment + '; codex exec ok 2> "$d"')).toEqual([card])
  }
  for (const mutation of ["$D='other'", "$d += 'x'", "Remove-Variable d", "$script:D='other'", "$env:D='other'", "if ($true) { $D='other' }", "function f { $d='other' }", "++$D", "Set-Item Env:D other"]) {
    expect(await run("$d='header.log'; " + mutation + '; codex exec ok 2> $D', 'PowerShell')).toEqual([card])
  }
  expect(await run("$d='header.log'; $x='other'; $x='new'; codex exec ok 2> $D", 'PowerShell')).toEqual([{ ...card, output: 'D:/repo/header.log' }])
  expect(await run('d=header.log; export d; codex exec ok 2> "$d"')).toEqual([{ ...card, output: 'D:/repo/header.log' }])
  expect(await run('export d=header.log; codex exec ok 2> "$d"')).toEqual([{ ...card, output: 'D:/repo/header.log' }])
  expect(await run('d=~/header.log; codex exec ok 2> "$d"')).toEqual([card])
  expect(await run("function f {\n$d='header.log'\n}; codex exec ok 2> $D", 'PowerShell')).toEqual([card])
  expect(await run("if ($true) {$d='other'\n$d='header.log'}; codex exec ok 2> $D", 'PowerShell')).toEqual([card])
})


const positionalFiles: Record<string, string> = {
  'D:/x/.scratch/run-codex.sh': 'exec bash /d/x/.scratch/codex-run.sh "$@"',
  'D:/x/.scratch/codex-run.sh': [
    'SP="/d/x/.scratch"',
    'name=$1; model=$2; effort=$3; dir=$4; brief=$5',
    'for i in 1 2; do',
    '  if true; then',
    '    cat "$SP/codex-preamble.md" "$brief" | codex exec --ephemeral "${sandbox[@]}" "${add[@]}" -m "$model" -c model_reasoning_effort="\\"$effort\\"" -C "$dir" -o "$SP/$name-result.md" - > "$SP/$name-run.log" 2>&1',
    '  fi',
    'done',
  ].join('\n'),
  'D:/x/.scratch/c343.sh': 'cd /d/x/.scratch\n./run-codex.sh task-b gpt-6.2-sol high /d/x/wt/backend brief.md > out 2>&1',
}
const positionalRead = async (path: string) => positionalFiles[path]

test('a wrapper forwards literal positional parameters into an ephemeral run inside a loop and condition', async () => {
  expect(await findRuns('cd "D:/x/.scratch" && (bash run-codex.sh task-a gpt-6.2-astra xhigh "D:/x/wt/backend review" "D:/x/.scratch/brief.md")', 'D:/elsewhere', positionalRead)).toEqual([
    { family: 'codex', name: 'task-a', model: 'gpt-6.2-astra', effort: 'xhigh', cwd: 'D:/x/wt/backend review', output: 'D:/x/.scratch/task-a-run.log', resumable: false },
  ])
})

test('a batch launcher passes positional details from either shell', async () => {
  const card = { family: 'codex', name: 'task-b', model: 'gpt-6.2-sol', effort: 'high', cwd: 'D:/x/wt/backend', output: 'D:/x/.scratch/task-b-run.log', resumable: false }
  expect(await findRuns("& 'C:\\Program Files\\Git\\bin\\bash.exe' D:/x/.scratch/c343.sh", 'D:/elsewhere', positionalRead, 'PowerShell')).toEqual([card])
  expect(await findRuns('bash D:/x/.scratch/c343.sh', 'D:/elsewhere', positionalRead)).toEqual([card])
})

test('a line of positional assignments feeds a resumed run in a conditional subshell', async () => {
  const id = '5b0c3f2e-1d2a-4c5b-9e8f-0a1b2c3d4e5f'
  const body = 'name=$1 state=$2 runtime=$3 session=$4 model=$5 effort=$6 workdir=$7 extra=${8:-}\nif true; then (cd "$workdir" && codex exec resume "$session" -m "$model" -c model_reasoning_effort="$effort" ok 2> "$name-header.log"); fi'
  expect(await findRuns('bash attend.sh task-c state runtime ' + id + ' test-model high D:/x/wt/attend', 'D:/repo', async () => body)).toEqual([
    { family: 'codex', name: 'task-c', session: id, model: 'test-model', effort: 'high', cwd: 'D:/x/wt/attend', output: 'D:/x/wt/attend/task-c-header.log' },
  ])
})

test('shift or set that replaces arguments makes positional details unknown without hiding the run', async () => {
  const run = 'name=$1 model="$2" effort=$3 dir=$4\ncodex exec --ephemeral -m "$model" -c model_reasoning_effort="$effort" -C "$dir" ok 2> "$name.log"'
  const command = 'bash launch.sh task test-model high D:/x/wt'
  const card = { family: 'codex', name: 'task', model: undefined, effort: undefined, cwd: undefined, output: undefined, resumable: false }
  for (const mutation of ['shift', 'set -- replacement', 'set replacement', 'set -e replacement', 'set -u -- replacement', 'if true; then shift; fi', 'builtin shift']) {
    expect(await findRuns(command, 'D:/repo', async () => mutation + '\n' + run)).toEqual([card])
    expect(await findRuns(command, 'D:/repo', async () => run + '\n' + mutation)).toEqual([card])
  }
})

test('known literal variables and parameters forward as arguments without re-parsing values', async () => {
  const card = { family: 'codex', name: 'task', model: 'test-model', effort: 'high', cwd: 'D:/x/work', output: 'D:/repo/task.log' }
  const run = 'name=$1 model=$2 effort=$3 dir=$4\ncodex exec -m "$model" -c model_reasoning_effort="$effort" -C "$dir" ok 2> "$name.log"'
  const command = 'm=test-model; bash wrapper.sh task "$m" high D:/x/work'
  for (const forwarding of ['"$@"', '$@', '$*', '"$1" "${2}" $3 "$4"']) {
    const files: Record<string, string> = { 'D:/repo/wrapper.sh': 'exec bash run.sh ' + forwarding, 'D:/repo/run.sh': run }
    expect(await findRuns(command, 'D:/repo', async path => files[path])).toEqual([card])
  }
  expect(await findRuns('bash launch.sh task "$UNKNOWN" high D:/x/work', 'D:/repo', async () => run)).toEqual([{ ...card, model: undefined }])
  expect(await findRuns('bash launch.sh task test-model high D:/x/work', 'D:/repo', async () => 'set\n' + run)).toEqual([card])
  expect(await findRuns('bash launch.sh test-model', 'D:/repo', async () => 'm=$1; model="$m"; codex exec -m "$model" ok')).toEqual([
    { family: 'codex', name: 'test-model', model: 'test-model', effort: undefined, cwd: 'D:/repo', output: undefined },
  ])
  expect(await findRuns('bash launch.sh test-model', 'D:/repo', async () => "bash -c 'codex exec -m \"$1\" ok'")).toEqual([
    { family: 'codex', name: 'test-model', model: undefined, effort: undefined, cwd: 'D:/repo', output: undefined },
  ])
  expect(await findRuns('bash launch.sh test-model high', 'D:/repo', async () => 'name="$*"; codex exec -m "$name" ok 2> "$name.log"')).toEqual([
    { family: 'codex', name: 'test-model', model: undefined, effort: undefined, cwd: 'D:/repo', output: 'D:/repo/test-model high.log' },
  ])
})


test('an unknown loop argument leaves later positional details known; a script run is named by its redirect, else its first argument', async () => {
  const card = { family: 'codex', model: 'gpt-6-luna', effort: 'medium', cwd: 'D:/x/Repos', output: undefined, name: 'o', resumable: false }
  const command = 'for k in plan community; do (./run-codex.sh task-art-$k gpt-6-luna medium /d/x/Repos /d/x/brief.md > o.out 2>&1 &); done'
  expect(await findRuns(command, 'D:/x/.scratch', positionalRead)).toEqual([card])
  const reader = async () => 'codex exec ok'
  const plain = { family: 'codex', model: undefined, effort: undefined, cwd: 'D:/repo', output: 'D:/repo/o.out' }
  expect(await findRuns('bash launch.sh actual-name > o.out 2>&1', 'D:/repo', reader)).toEqual([{ ...plain, name: 'o' }])
  expect(await findRuns('bash launch.sh actual-name', 'D:/repo', reader)).toEqual([{ ...plain, output: undefined, name: 'actual-name' }])
})

test('option-only set preserves independent positional assignments in an attend launcher', async () => {
  const id = '5b0c3f2e-1d2a-4c5b-9e8f-0a1b2c3d4e5f'
  const body = [
    'set -u',
    'name=$1 state=$2 runtime=$3 session=$4 model=$5 effort=$6 workdir=$7 extra=${8:-}',
    'roots=""',
    'IFS=\';\' read -ra more <<< "$extra"; for r in "${more[@]}"; do [ -n "$r" ] && roots="$roots,$r"; done',
    'dir="D:/repo/room-agents"',
    'log() { printf "%s\\n" "$1" >> "$dir/attend-$name.log"; }',
    'while true; do',
    '  if [ "$runtime" = codex ]; then',
    '    (cd "$workdir" && codex exec resume "$session" -c "model=\\"$model\\"" -c "model_reasoning_effort=\\"$effort\\"" ok) > "$dir/$name-run.log" 2>&1',
    '  else',
    '    (cd "$workdir" && claude -p --resume "$session" --model "$model" --effort "$effort" ok) > "$dir/$name-run.json" 2> "$dir/$name-run.err"',
    '  fi',
    'done',
  ].join('\n')
  const args = 'task C:/x codex ' + id + ' test-model high D:/x/work'
  const details = { model: 'test-model', effort: 'high', session: id, cwd: 'D:/x/work' }
  const cards = [
    { family: 'codex', ...details, output: 'D:/repo/room-agents/task-run.log' },
    { family: 'claude', ...details, output: 'D:/repo/room-agents/task-run.json' },
  ]
  for (const option of ['set -u', 'set -euo pipefail', 'set +o nounset']) {
    const reader = async (path: string) => path === 'D:/repo/room-agents/attend.sh' ? body.replace('set -u', option) : undefined
    expect(await findRuns('bash room-agents/attend.sh ' + args, 'D:/repo', reader)).toEqual(cards)
    expect(await findRuns("Set-Location D:/repo; & 'C:\\Program Files\\Git\\bin\\bash.exe' room-agents/attend.sh " + args, 'D:/elsewhere', reader, 'PowerShell')).toEqual(cards)
  }
})

test('a single assignment in a top-level and-or list supplies a literal redirect', async () => {
  const card = { family: 'codex', model: 'm1', effort: undefined, cwd: 'D:/repo', output: 'D:/x/x.log' }
  expect(await findRuns('cd /d/repo && S=/d/x; date; codex exec -m m1 ok > $S/x.log 2>&1', 'D:/elsewhere', read)).toEqual([card])
  expect(await findRuns('cd /d/repo; false || S=/d/x; codex exec -m m1 ok > $S/x.log 2>&1', 'D:/elsewhere', read)).toEqual([card])
})
