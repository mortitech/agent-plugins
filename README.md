<div align="center">

<img src="cockpit/.claude-plugin/icon.png" width="112" alt="">

# cockpit

**Everything Claude is doing, at a glance, inside Claude Code.**<br>
The prompt cache draining to its expiry, the context filling up, the plan's usage, and every agent Claude runs, live.

[![MIT license](https://img.shields.io/badge/license-MIT-3B3B39)](LICENSE) [![Claude Code 2.1.335 or later](https://img.shields.io/badge/Claude_Code-2.1.335%2B-D97757)](#install) [![Latest release](https://img.shields.io/github/v/release/mortitech/agent-plugins?label=release&color=53C556)](https://github.com/mortitech/agent-plugins/releases)

```
/plugin install cockpit --marketplace mortitech/agent-plugins
```

<img src="assets/pane.gif" width="920" alt="The cockpit pane in the Claude Code desktop app at work: a Keep warm switch, bars for the cache, cache hits, context and the plan's usage windows, a scheduled wake, and a live map of the Antigravity, Codex and Claude CLI runs Claude started, with their model requests and steps updating and a timeline beside it.">

</div>

## What it shows

<img src="assets/band.png" width="720" alt="The cockpit's row above the prompt: the cache bar with 56 minutes left and keep warm on, Opus 5.5 at xhigh effort, running agents by model (two Carbon, Neon, Sol and Astra), and a Cockpit button.">

**A row above the prompt.** The prompt cache draining to its expiry, the main model and its effort, every running agent by model, and a **Cockpit** button that opens the pane. While Keep warm is on, the row also shows `↻ warm`.

**A pane beside the chat.** `/cockpit` or the Cockpit button opens it. It shows the session's figures first, then its agents:

- **Cache:** minutes left before the prompt cache expires, when it renews, and how much of the last turn's prompt it served.
- **Context:** how full the window is that auto-compact empties, counted the way `/context` counts it, and where it compacts, which a tick on the bar marks.
- **Plan:** each usage window of your plan, and when it resets.
- **Wakes:** the times Claude has scheduled itself to check back.
- **Agents:** every agent Claude runs, as a live tree under the session: its own subagents, and the Codex, Claude CLI and Antigravity CLI runs it starts, also through scripts. Each shows its model, effort, status and running time; subagents, Codex and Antigravity runs also show their current step. Open a subagent or Codex card to see its input, cache read, cache write and output token totals when available. In a wide pane, a timeline sits beside the tree.
- **Keep warm:** an optional switch that renews an idle session's cache before it expires, so your next message doesn't pay to cache the whole conversation again. Two lines under the switch show this session's last long break (kept warm and what it saved, or why it went cold) and the week on this computer: how many long breaks were kept warm and what that saved after ping costs. A long break is an idle stretch longer than the cache's lifetime. `/cockpit savings` breaks down the last 14 days, including ping costs, missed cache writes and savings from reusing finished agents. Dollar figures are list-price estimates. Your subscription covers usage within its plan. The event log stays on your computer.
- **Warm reuse:** the `warm_agents` tool lists finished agents whose caches are expected to be warm, with their context size and how to continue them. Tell a returning agent what changed in its files.

It draws at the pane's width on the desktop, with smooth live bars. In the terminal, VS Code and the phone apps, the same figures are drawn in text, each bar's filled part in its colour and the rest dimmed. If the desktop fails to load the live bars or the switch, the pane shows them as text and tries again a minute later, up to three times.

The pane's footer shows the version and adds `dev`, the branch and the commit when cockpit runs from its own git checkout.

## Install

You need Claude Code 2.1.335 or later. At the prompt of a Claude Code session:

```
/plugin install cockpit --marketplace mortitech/agent-plugins
```

Answer `y` to add the catalog, then pick the user scope. The same in two steps:

```
/plugin marketplace add mortitech/agent-plugins
/plugin install cockpit@agent-plugins
```

From a shell:

```
claude plugin install cockpit --marketplace mortitech/agent-plugins
```

In the desktop app: click **+** next to the prompt box, then **Plugins**, **Add marketplace** with `mortitech/agent-plugins`, then **Add plugin**.

## How it works

<details>
<summary><b>The agent map</b></summary>

<br>

Every agent Claude runs is drawn as a tree under the session: its own subagents, and the Codex, Claude CLI (`claude -p`) and Antigravity CLI (`agy`) runs it starts. A background run is marked done or failed, with its exit code, as soon as it ends.

- **Heading:** counts what runs and what has finished. It reads "All N finished ✓" once nothing runs, or names how many failed.
- **Title:** every card reads family · model · effort · kind · task, with the family word in its colour and the kind dim, for example `Claude · Haiku 5.5 · web-fetch · Read the model docs` or `Codex · gpt-6-luna · low · Review the parser`. An unknown effort is left out.
- **Open and close:** each agent has a ▸/▾ button beside its first line. Open, it shows its model and task, its current step or exit code, its output file and the agents it started. Closed, it is one line. A running agent starts open and a finished one closed, until you choose.
- **Running and finished:** a running agent's mark pings in its family's colour (Claude orange ●, Codex blue ■, Antigravity purple ◆) and the line to it streams. A finished agent gets a green ✓, a failed one a red ✕. With reduced motion on, the marks and lines stay still.
- **Warm cache:** a finished agent says until when its prompt cache stays warm, counted from its last model request: a Claude agent's own cache tier, an hour for a Codex run. Its last context size is shown beside it. Antigravity runs show no warm time; their cache lifetime is unknown. It reads `warm until` in green, then `cooling until` in amber for the cache's last 10 minutes (1 minute on a 5-minute cache), and then `cold`. The time is exact only where the engine reports the request's start and its cache tier. A `~` marks an estimate: a Codex run's time is logged after the response, and an agent whose last request is unknown counts from its end. A Claude agent's context reads `≤`, as its figure counts all its output. A run started with `--ephemeral` or `--no-session-persistence` reads `not resumable`.
- **Resume:** open a finished agent to see how to continue it in its own session, on the same model and effort. A subagent continues with `SendMessage` to its id. A Codex run continues with `codex exec resume <session id> -m … -c model_reasoning_effort=…`. A Claude CLI run started with `--session-id` continues with `claude -p --resume <id> …`. An Antigravity run continues with `agy --conversation <id>` and its original model ID and explicit effort, when known; this opens the conversation in a terminal. Supply the next prompt with `-p "…"` or on standard input. The command is shown only for a session UUID and plain model and effort names.
- **Model check:** when a Codex run's header names a different model than its launch asked for, the model is shown in amber with `asked <model>`.
- **Older finished agents:** past the three that ended last, they fold away. Those whose cache is still warm or cooling stay, up to 20 shown in all, so the agents that are cheap to resume stay in reach. A closed finished agent whose agents have all finished folds as one row with them. Below the map, one row counts what is folded: "Show 20 more" brings back the next 20 that ended last, and "Hide" folds them again. Finished agents stay on the map for the rest of the session: up to the 500 subagents and the 500 CLI runs that ended last. An agent the map first sees already finished counts from its last model request, and its times read `~`.
- **Timeline:** a pane about 1000 px wide or more (for example after ⤢) draws a timeline beside the tree, with a bar per agent from its start to its end or to now: in its family's colour while it runs, faded once it finishes, and red if it failed.
- **Details:** hover a card for its full step, and for a run's output file. In the terminal the map is a text tree with the same open and close buttons.

The live map stays through a plugin reload. When you return to a conversation after a restart, the cockpit brings back its recent cards and what you chose to open or fold. It keeps the running cards first, then the newest finished ones that fit in the conversation. A card that was still running reads `stopped`, with a `~` at its last known time. Those cards show the details the cockpit already had. `/clear` starts with an empty map.

</details>

<details>
<summary><b>Runs started through scripts</b></summary>

<br>

A shell command that runs a script is read the way the shell would run it. The cockpit opens the script, follows any scripts it calls (four levels at most), fills in their variables and arguments, and adds one card for each `codex exec`, each `claude -p` (or `claude --print`) and each `agy` run (its prompt from `-p` or from standard input) it reaches, also behind `timeout`, `env` or `npx` (`@openai/codex`, `@anthropic-ai/claude-code`). A batch script that starts three runs shows three cards. A child shell started with `bash -c` sees only the variables the script exported (`export`, `set -a` or a prefix assignment), as Bash passes them. A run inside an `if`, `elif`, `else` or `case` branch shows once its output or named log file is written after the call began, so the branch that didn't run gets no card. A branch run that writes no file shows as before. When branches of different CLI families write the same file, what the file holds decides which one ran. A call that starts one run names its card after the call's description. Otherwise a card is named after the file the line that starts it writes to, or the first argument of the script that line runs, or else the file the run itself writes to, or its kind ("Codex run"). Each card shows the model and effort the line passes (`--model` and `--effort` for Claude and Antigravity; Antigravity also accepts effort as a model suffix). A Codex run's live step comes from the file its line writes to, and once its header there names its session, from that session's own file, along with the model and effort it runs on. A file the run appends to (`>>`) is read from where it ended when the call began, so an older run's header there is never taken, and a file rewritten while the run ran is read from its start. A file that `tee` writes is the run's output. The call's own output names a session only when the call starts one Codex run, and two Codex runs of one call that write one file show no session, since the file cannot say whose header is whose. A Claude CLI run started with `--session-id` or `--resume <id>` takes its model from its own transcript; it writes its answer only at the end, so its card shows no step. An Antigravity run uses its named `--log-file` for its model, effort, conversation ID and request count, never account details or request URLs. A session file holds every run of that session, so a card reads only the records written while its run ran, and when one call starts several runs of one kind, which share its start and end, their cards keep what their lines and output files say.

A command may write the launcher it runs. So the cockpit reads a call's scripts again every few seconds for half a minute, and once more when a foreground call returns, and when the runs they start have changed, it changes the call's cards to match: a new launcher's runs appear, and a rewritten one's card shows its new run. When a background task ends within that half minute, its scripts are read a last time, so its cards show the runs it started, with its end. A launcher another call runs later counts as that call's from then on. A launcher written later than the half minute is not read, and a plugin reload stops the reading for the calls it was following. A run that ended before a reload keeps what the cockpit had read of it, as a later run may have written over its output file since.

If you use your own launcher scripts, set **Launchers** under Cockpit in `/config`. Enter comma-separated file names and families, for example `build-notes.mjs=antigravity, check-index.py=codex`. The families are `codex`, `antigravity` and `claude`. The file name match ignores case. The card shows the model and effort passed to the launcher, and there is no session or log to open from the card. Leave the field blank to use the built-in detection alone.

Cockpit does not follow `eval` or read the contents of non-shell launchers. A shell function's runs show once, where the function is defined, however often it is called. A run the command detaches with a trailing `&`, with or without `nohup`, is marked done when the shell call returns; run it as a background task instead to follow it to its end.

</details>

<details>
<summary><b>Keep warm</b></summary>

<br>

The prompt cache lapses when a session sits idle past its lifetime (1 hour or 5 minutes), and the next message then pays to cache the whole conversation again. With **Keep warm** on, an idle session sends one silent request shortly before its cache expires (3 minutes before for a 1-hour cache, 1 minute for a 5-minute one). The request reads the cached conversation, which renews it, and adds nothing to the chat.

- **Switching it:** click the Keep warm switch at the top of the pane; after a click, Return or Space also flips it on the desktop. It is off by default and is one setting for the computer: turning it on covers every session there, and turning it off stops all of them within seconds.
- **What it shows:** the line under the switch says how often it has renewed the cache in this idle stretch. The cache's details say when it renews next, or why it waits, and a tick on the cache bar marks that point.
- **When it pings:** only while Claude is idle, and only for a conversation of 20k tokens or more.
- **When it pauses:** after 16 idle hours (1 idle hour for a 5-minute cache), or once a ping fails or two in a row miss the cache. Your next message starts it again. Switching it off and on also gives it a fresh try after a failed ping or two misses, but not past the idle limit. A single miss doesn't pause it: that ping caches the conversation again, and Keep warm carries on from there.
- **Cost:** each ping is billed as a cache read of the conversation, a small share of what caching it again costs, plus a one-word reply. A ping that misses is billed as caching it again.

When you return to a conversation after a restart, the cache row counts down from its last known expiry until the session reports a new one. Keep warm uses that expiry too, with the same idle limits.

</details>

## Questions

**Does it send my data anywhere?**
No. Everything it shows comes from your Claude Code session and from the files its CLI runs write on your computer. The only request it makes itself is Keep warm's ping, to the model your session already uses, and only while you have that switched on.

**Does it work outside the desktop app?**
Yes. The terminal, VS Code and the phone apps show the same row and pane, with the bars and the agent map drawn in text.

**Does it work in Codex?**
It shows the Codex runs Claude starts. Codex itself can't host it yet, because Codex plugins have no interface of their own.

## Update and remove

Update the catalog, then the plugin, then run `/reload-plugins` in sessions that are open:

```
claude plugin marketplace update agent-plugins
claude plugin update cockpit@agent-plugins
```

Remove it:

```
claude plugin uninstall cockpit@agent-plugins
```

## About this repository

This repository is `agent-plugins`, a plugin catalog (a marketplace) for AI coding agents. cockpit is its first plugin.

| Plugin | Needs | What it does |
| --- | --- | --- |
| [cockpit](cockpit) | Claude Code 2.1.335 or later | A row above the prompt and a pane beside the chat that show the prompt cache, the context, the plan's usage and every agent Claude runs, with an optional switch that keeps an idle session's cache warm. |

To change a plugin:

1. Edit it here and raise `version` in its `.claude-plugin/plugin.json`.
2. Run `claude plugin validate <plugin folder>` and `claude plugin test <plugin folder>`.
3. Commit and push, then update every computer that has it installed, as above.

## License

[MIT](LICENSE)
