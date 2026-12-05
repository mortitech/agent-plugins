# agent-plugins

Plugins for coding agents, as one plugin catalog (a marketplace) named `agent-plugins`. The repository is private for now, so only GitHub accounts with access to it can install from it.

| Plugin | Needs | What it does |
| --- | --- | --- |
| [cockpit](cockpit) | Claude Code 2.1.335 or later | A row above the prompt and a pane beside the chat that show the prompt cache, the context, the plan's usage and every agent Claude runs, with an optional switch that keeps an idle session's cache warm. |

## cockpit

### The row above the prompt

The prompt cache draining to its expiry, the main model and its effort, every running agent by model, and a **Map** button that opens the pane. While Keep warm is on, the row also shows `↻ warm`.

### The pane

`/cockpit` or the row's Map button opens it. It draws at the pane's width: the session's figures first, then its agents.

**Session**

- **Layout:** like the app's own panel. First the Keep warm setting, with its switch at the right. Then each figure gets a line (its name and value on the left, details on the right) over a thin bar the width of the pane: the cache, its hits (the share of the last turn's prompt read from the cache), the context and each plan window. The scheduled wakes come last.
- **Context:** how full the window is that auto-compact empties, counted as `/context` and the app's Context panel count it, with the point where it compacts. With auto-compact off, the model's whole window.
- **On the desktop:** the bars are rounded, exactly 4 px tall on every row, and live. The cache bar drains by itself, and a new reading springs its bar to the new value while the figure counts along. The switch matches the app's own (36 × 20 px, with a round knob).
- **Elsewhere:** in the terminal, VS Code and the phone apps, the bars are drawn in text.

**Agents**

Every agent Claude runs is drawn as a tree under the session: its own subagents, and the Codex runs it starts, directly or through scripts (see below). Each shows its model, effort, status, running time and current step. A background Codex run is marked done or failed, with its exit code, as soon as it ends.

- **Heading:** counts what runs and what has finished. It reads "All N finished ✓" once nothing runs, or names how many failed.
- **Open and close:** each agent has a ▸/▾ button. Open, it shows its model and task, its current step or exit code, its output file and the agents it started. Closed, it is one line. A running agent starts open and a finished one closed, until you choose.
- **Running and finished:** a running agent's mark pings and the line to it streams. A finished agent gets a ✓, a failed one a ✕. With reduced motion on, the marks and lines stay still.
- **Older finished agents:** past the three that ended last, they fold behind a "Show N more finished" button. Finished agents stay on the map for an hour.
- **Timeline:** a pane about 1000 px wide or more (for example after ⤢) draws a timeline beside the tree, with a bar per agent from its start to its end or to now.
- **Details:** hover a card for its full step, and for a Codex run's output file. In the terminal the map is a text tree with the same open and close buttons.

### Codex runs started through scripts

A shell command that runs a script is read the way the shell would run it. The cockpit opens the script, follows any scripts it calls (four levels at most), fills in their variables and arguments, and adds one card for each `codex exec` it reaches. A batch script that starts three runs shows three cards. Each card is named after the run's output file or first argument, with the model and effort the Codex line passes. The live step comes from the file that Codex line writes to.

Some cases are not followed: `eval`, shell functions, and scripts in languages other than shell (such as a Node launcher). A run they start doesn't show.

### Keep warm

The prompt cache lapses when a session sits idle past its lifetime (1 hour or 5 minutes), and the next message then pays to cache the whole conversation again. With **Keep warm** on, an idle session sends one silent request shortly before its cache expires (3 minutes before for a 1-hour cache, 1 minute for a 5-minute one). The request reads the cached conversation, which renews it, and adds nothing to the chat.

- **Switching it:** click the Keep warm switch at the top of the pane; after a click, Return or Space also flips it on the desktop. It is off by default and is one setting for the computer: turning it on covers every session there, and turning it off stops all of them within seconds.
- **What it shows:** the line under the switch says how often it has renewed the cache in this idle stretch. The cache's details say when it renews next, or why it waits, and a tick on the cache bar marks that point.
- **When it pings:** only while Claude is idle, and only for a conversation of 20k tokens or more.
- **When it stops:** after 8 idle hours (1 idle hour for a 5-minute cache), or once a ping fails to read the cache. Past that point the pings would cost more than the re-cache they save.
- **Cost:** each ping is billed as a cache read of the conversation, a small share of what caching it again costs, plus a one-word reply.

## Install

You need Claude Code 2.1.335 or later, and while the repository is private, a GitHub sign-in on the computer that can read it.

At the prompt of a Claude Code session:

```
/plugin install cockpit --marketplace mortitech/agent-plugins
```

Answer `y` to add the catalog, then pick the user scope. The same in two steps:

```
/plugin marketplace add mortitech/agent-plugins
```
```
/plugin install cockpit@agent-plugins
```

From a shell:

```
claude plugin install cockpit --marketplace mortitech/agent-plugins
```

In the desktop app: click + next to the prompt box, then Plugins, Add marketplace with `mortitech/agent-plugins`, then Add plugin.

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

## Change a plugin

1. Edit it here and raise `version` in its `.claude-plugin/plugin.json`.
2. Run `claude plugin validate <plugin folder>` and `claude plugin test <plugin folder>`.
3. Commit and push.
4. Update every computer that has it installed, as above.
