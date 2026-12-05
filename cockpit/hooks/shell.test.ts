import { expect, test } from 'claude-code/testing'

import { expand, findCodex, resolve, statements, words } from './shell'

// The launcher chain one project uses: a batch script, two wrappers, and the one runner that calls codex.
const S = '/d/W/Repos/.scratch'
const FILES: Record<string, string> = {
  'D:/W/Repos/.scratch/c374-fixes.sh': [
    '#!/bin/bash',
    `cd ${S}`,
    `s=${S}`,
    './run-codex-full.sh or615-fix11-sol gpt-6.2-sol high /d/W/wt/web $s/brief-or615.md > or615-fix11-sol.out 2>&1 &',
    './run-codex.sh or594-fix22-luna gpt-6-luna medium /d/W/wt/ai $s/brief-or594.md > or594-fix22-luna.out 2>&1 &',
    'wait',
    'for n in or615-fix11-sol or594-fix22-luna; do echo == $n; grep -E "attempt|^model:" $n.out; done',
  ].join('\n'),
  'D:/W/Repos/.scratch/run-codex-full.sh': `#!/usr/bin/env bash\n# no sandbox\nCODEX_SANDBOX_ARGS="-s danger-full-access" exec bash ${S}/codex-run.sh "$@"\n`,
  'D:/W/Repos/.scratch/run-codex.sh': `#!/usr/bin/env bash\nexec bash ${S}/codex-run.sh "$@"\n`,
  'D:/W/Repos/.scratch/codex-run.sh': [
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
}
const read = async (path: string) => FILES[path]
const LOG = 'D:/W/Repos/.scratch'

test('Codex runs are found inside the scripts a command runs, whatever the scripts are called', async () => {
  // A batch started from PowerShell through Git Bash: two runs, each named, with the model, effort and log its runner uses.
  const batch = `& 'C:\\Program Files\\Git\\bin\\bash.exe' -c 'cd ${S} && ./c374-fixes.sh'`
  expect(await findCodex(batch, 'D:/elsewhere', read)).toEqual([
    { model: 'gpt-6.2-sol', effort: 'high', name: 'or615-fix11-sol', output: `${LOG}/or615-fix11-sol-run.log` },
    { model: 'gpt-6-luna', effort: 'medium', name: 'or594-fix22-luna', output: `${LOG}/or594-fix22-luna-run.log` },
  ])
  // One wrapper call from the session's folder, its own output redirected and grepped after.
  const one = `cd ${S} && ./run-codex.sh or594-fix23-sol gpt-6.2-sol high /d/W/wt/ai ${S}/brief.md > or594-fix23-sol.out 2>&1; grep -E "attempt|^model:" or594-fix23-sol.out`
  expect(await findCodex(one, 'D:/elsewhere', read)).toEqual([{ model: 'gpt-6.2-sol', effort: 'high', name: 'or594-fix23-sol', output: `${LOG}/or594-fix23-sol-run.log` }])
  // codex itself, as before.
  expect(await findCodex('codex exec -m gpt-6.2-sol "fix it" > run.out', 'D:/repo', read)).toEqual([{ model: 'gpt-6.2-sol', effort: undefined, output: 'D:/repo/run.out' }])
  // Reading or naming a script runs nothing, and a script that never reaches codex is no run.
  for (const command of [`Get-Content ${S}/run-codex.sh`, `cat ${S}/codex-run.sh | head`, 'grep -n codex notes.md', './gradlew test'])
    expect(await findCodex(command, 'D:/repo', read)).toEqual([])
})

test('the shell reader splits, unquotes, expands and resolves as bash does for these scripts', () => {
  expect(statements('a && b; c || d & e\n# note\nf > x 2>&1 &')).toEqual(['a', 'b', 'c', 'd', 'e', 'f > x 2>&1'])
  expect(statements(`x 'a; b' "c && d"`)).toEqual([`x 'a; b' "c && d"`])
  expect(words(`run "a b" 'c' -c model="\\"high\\""`)).toEqual(['run', 'a b', 'c', '-c', 'model="high"'])
  expect(expand('$1 ${2} "$@" ${X:-dflt} ${SP:?}/$name', { SP: '/d/s', name: 'n' }, ['a', 'b'])).toBe('a b a b dflt /d/s/n')
  expect(resolve('/d/W/x.sh', 'C:/')).toBe('D:/W/x.sh')
  expect(resolve('./run.sh', 'D:\\W\\Repos')).toBe('D:/W/Repos/run.sh')
  expect(resolve('C:\\t\\a.out', 'D:/')).toBe('C:/t/a.out')
})
