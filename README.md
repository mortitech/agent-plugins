# agent-plugins

Plugins for coding agents, as one plugin marketplace named `agent-plugins`.

| Plugin | Agent | What it does |
| --- | --- | --- |
| [cockpit](cockpit) | Claude Code 2.1.335 or later | One row above the prompt and a pane beside the chat. The row shows the prompt cache draining to its expiry, the main model and effort, every running agent by model, and a Map button. The pane draws every agent Claude runs (its subagents, and the Codex runs it starts, directly or through scripts that call `codex exec`) as a tree under the session, each with its model, effort, status, running time and current step; a background Codex run is marked done or failed, with its exit code, as soon as it ends. Above the tree: the cache, the context fill, the plan's usage windows and the session's scheduled wakes. `/cockpit` opens the pane. The pane's **Keep warm** switch (off by default) is one setting for every session on the computer: see below. |

## The map

The pane shows the session's figures first, then its agents, drawn at the pane's width.

- **Session:** laid out like the app's own panel. First comes the Keep warm setting, with its switch at the right. Then each figure gets a line (its name and value on the left, details on the right) over a thin bar the width of the pane: the cache, its hits (the share of the last turn's prompt read from the cache), the context and each plan window. The scheduled wakes come last. On the desktop the bars are rounded, exactly 4 px tall on every row, and live (the switch matches the app's own, 36 × 20 px with a round knob): the cache bar drains by itself, and a new reading springs its bar to the new value while the figure counts along. In the terminal, VS Code and the phone apps, the bars are drawn in text.
- **Context:** how full the window is that auto-compact empties, counted as `/context` and the app's Context panel count it, with the point where it compacts. With auto-compact off, the model's whole window.

- **Heading:** the Agents heading counts what runs and what has finished, and reads "All N finished ✓" once nothing runs, or names how many failed.
- **Open and close:** each agent has a ▸/▾ button. Open, it shows its model and task, its current step or exit code, its output file and the agents it started. Closed, it is one line. A running agent starts open and a finished one closed, until you choose.
- **Running and finished:** a running agent's mark pings and the line to it streams. A finished agent gets a ✓, a failed one a ✕. With reduced motion on, the marks and lines stay still.
- **Older finished agents:** past the three that ended last, they fold behind a "Show N more finished" button.
- **Timeline:** a pane about 1000 px wide or more (for example after ⤢) draws a timeline beside the tree, with a bar per agent from its start to its end or to now.

Finished agents stay on the map for an hour. Hover a card for its full step, and the output file of a Codex run. In the terminal the map is a text tree with the same open and close buttons.

## Codex runs started through scripts

A shell command that runs a script is read the way the shell would run it. The cockpit opens the script, follows any scripts it calls (four levels at most), fills in their variables and arguments, and adds one card for each `codex exec` it reaches. A batch script that starts three runs shows three cards. Each card is named after the run's output file or first argument, with the model and effort the Codex line passes. The live step comes from the file that Codex line writes to.

Some cases are not followed: `eval`, shell functions, and scripts in languages other than shell (such as a Node launcher). A run they start doesn't show.

## Keep warm

The prompt cache lapses when a session sits idle past its lifetime (1 hour or 5 minutes), and the next message then pays to cache the whole conversation again. With **Keep warm** on, an idle session sends one silent request shortly before its cache expires (3 minutes before for a 1-hour cache, 1 minute for a 5-minute one). The request reads the cached conversation, which renews it, and adds nothing to the chat.

- **Switching it:** click the Keep warm switch at the top of the Cockpit pane. After a click, Return or Space also flips it on the desktop. It is one setting for the computer. Turning it on covers every session there, and turning it off stops all of them within seconds. While it is on, the row above the prompt shows `↻ warm`. The line under the switch says how often it has renewed the cache in this idle stretch. The cache's details say when it renews next, or why it waits, and a tick on the cache bar marks that point.
- **When it pings:** only while Claude is idle, and only for a conversation of 20k tokens or more.
- **When it stops:** after 8 idle hours (1 idle hour for a 5-minute cache), or once a ping fails to read the cache. Past that point the pings would cost more than the re-cache they save.
- **Cost:** each ping is billed as a cache read of the conversation, a small share of what caching it again costs, plus a one-word reply.

## Install

At the prompt of a terminal session:

```
/plugin install cockpit --marketplace mortitech/agent-plugins
```

Answer `y` to add the marketplace, then pick the user scope.

From a shell:

```
claude plugin install cockpit --marketplace mortitech/agent-plugins
```

In the desktop app: click + next to the prompt box, then Plugins, Add marketplace with `mortitech/agent-plugins`, then Add plugin.

## Change a plugin

1. Edit it here and raise `version` in its `.claude-plugin/plugin.json`.
2. Run `claude plugin validate <plugin folder>` and `claude plugin test <plugin folder>`.
3. Commit and push.
4. Machines that installed it: `claude plugin update cockpit@agent-plugins`, then `/reload-plugins` in running sessions.
