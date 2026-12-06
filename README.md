# Radian

**Your `pi` agent, in an editor pane instead of a terminal.**

[`pi`](https://github.com/earendil-works/pi) is a terminal coding agent: capable, but it only exists
as a scrollback of text. Radian gives it a real workspace inside VS Code — a chat panel that streams,
cards that show what the agent is doing, diffs you approve before they touch your files, and one
editor tab per conversation.

> **Why "Radian"?** 2π radians is a full turn. Radian is the same agent, turned all the way around
> from a terminal into a graphical workspace — without switching to a different tool.

![Radian chat panel](https://raw.githubusercontent.com/yangwqiu/radian/master/media/snapshot-1.png)

*A timeline of prompts, thinking and tool calls — errors included, with `diff` and re-run on every card.*

![Diff review before a write](https://raw.githubusercontent.com/yangwqiu/radian/master/media/snapshot-2.png)

*A permission prompt is not a yes/no box: the pending diff is right there. Reply `1`/`2`/`3`,
add a note, or type what to do instead.*

![Session tree](https://raw.githubusercontent.com/yangwqiu/radian/master/media/snapshot-3.png)

*One tab per conversation, plus a fork tree — branch off any earlier turn, jump back to it,
or re-send an edited prompt without losing this one.*

## What you get

### A transcript, not a log

Prompts, answers, thinking and tool calls each get their own row on a shared timeline, so you can
tell at a glance what the agent was thinking and what it actually ran. Markdown, tables and syntax
highlighting render inline; `Ctrl+F` searches the whole conversation with a match counter and
jump-to-next. Long transcripts skip off-screen layout, so a 500-message session still scrolls.

A pinned card keeps the prompt you are answering visible while you read a 300-line tool output — click
it to jump back.

### Tool calls you can read

Every tool call becomes a card with the command, its live output and its status. Cards stay collapsed
while running and open when you need them; long output scrolls inside the card instead of pushing the
conversation away.

### Review before it touches your files

Writes and edits become a **native diff** and the agent is held until you accept or reject. A
rejection can carry a note back to the agent, so it knows what to do differently. One click restores
any file to the snapshot taken before `pi` changed it.

### Permissions that actually stop the run

Three modes — **ask**, **accept edits**, **full auto** — plus always-allow rules per tool and per
shell-command prefix, stored per workspace folder. Read-only tools pass quietly; everything else
becomes a centred modal that blocks the turn (`1`/`2`/`3`, arrows, Enter, Esc). Full auto needs an
explicit confirmation first.

### One tab per conversation

Each chat is an editor tab with its own `pi` process. Close VS Code and every tab comes back to
**its own** conversation. Browse history, inspect the session tree, rewind to a checkpoint, fork from
any user message, retry, edit-and-resend, pin a session, or export to markdown / HTML. If `pi` crashes,
it is restarted and the session restored (three crashes in 30 seconds and it stops trying).

### A composer that knows your code

- `@` completes files and folders — `!` runs a shell command directly.
- `/` opens the command menu: built-in commands run inside the extension, while extension and skill
  commands are proxied to `pi`.
- The **`@ context`** chip attaches the active file and selection to every message, even while the
  chat panel has focus.
- Model, thinking level and permission mode are one click away; the footer shows token and cost
  usage, and clicking it offers to compact the context.

### It respects your editor

The chat owns an editor column, and it stays that way: files and diffs opened from chat land in a
code column, and anything you open elsewhere goes beside it instead of replacing the conversation.
Also available from the status bar and the editor title bar, so the panel is never more than a
keystroke away.

## Requirements

- [`pi`](https://pi.dev) installed and logged in — run `pi` in a terminal and `/login` once. Radian
  does not bundle or install `pi`.
- Node ≥ 22.19 (required by `pi` itself).
- VS Code ≥ 1.96.

## Getting started

1. Install this extension.
2. Open a workspace folder — each folder keeps its own set of conversations.
3. Press `Ctrl+Alt+P` (`Cmd+Alt+P` on macOS) or click the Radian icon in the editor title bar.
4. Ask something. The first run starts a new `pi` session in that folder.

## Configuration

| Setting | Default | What it does |
|---|---|---|
| `radian.piPath` | `""` | Path to the `pi` executable. Leave empty to auto-detect (PATH, then `~/.pi/agent/bin`). |
| `radian.continueSession` | `false` | Resume the most recent session when the panel opens. Off by default: opening Radian starts a new conversation; load history from the picker. |
| `radian.maxTabs` | `4` | Maximum parallel sessions per workspace folder. |
| `radian.autoAttachContext` | `true` | Attach the active file and selection as context when sending. |
| `radian.includeOpenEditors` | `false` | Also list open editor files when attaching context. |
| `radian.autoTitle` | `true` | Name sessions with a short side model call instead of truncating the first prompt. |
| `radian.compactThreshold` | `80` | Context usage percent at which compaction is suggested. `0` disables the warning. |
| `radian.autoCompaction` | `true` | Let `pi` compact the context automatically when it grows large. |
| `radian.autoRetry` | `true` | Let `pi` retry failed assistant turns automatically. |
| `radian.steeringMode` | `one-at-a-time` | How messages sent during a run are delivered. |
| `radian.autoRestart` | `true` | Restart `pi` after an unexpected exit and restore the session. |
| `radian.notifyOnPermission` | `true` | Notify when `pi` is waiting for a decision while the window is unfocused. |
| `radian.notifyOnComplete` | `false` | Notify when a run finishes while the window is unfocused. |

## Commands

All commands are available from the command palette under **Radian:**.

| Command | Default shortcut |
|---|---|
| Open Chat | `Ctrl+Alt+P` / `Cmd+Alt+P` |
| New Session | `Ctrl+Alt+N` / `Cmd+Alt+N` |
| Send Selection to Chat | `Ctrl+Alt+E` / `Cmd+Alt+E` |
| Toggle Chat Panel | — |
| Stop Current Run | — |
| Explain Selection | — |
| Add Tests for Selection | — |
| Refactor Selection | — |
| Fix Errors (from diagnostics) | — |
| Restart Agent Process | — |
| Clean Up Editor Layout | — |
| Show Logs / Export Logs | — |
| Search transcript | `Ctrl+F` (inside the panel) |

## How it works

```
VS Code extension host
 ├─ RPC client ── spawn `pi --mode rpc`  (cwd = workspace folder)
 ├─ Chat webview  (streaming transcript, tool cards, composer)
 ├─ Diffs        (file snapshots + native vscode.diff)
 └─ Permissions  (extension_ui_request → modal → tool_call hook)
pi subprocess
 └─ bridge extension: blockable tool_call hook + ctx.ui.confirm
```

`pi` runs as a child process speaking JSONL over stdio; no `pi` code is bundled. Permission gating
comes from a small bridge extension that Radian writes into `pi`'s global storage and loads with `-e`
at startup — that is what turns `pi`'s blocking question into the native dialog.

## Known limitations

- Sessions are scoped to a workspace folder; switching folders rebuilds the tabs.
- The extension is disabled in untrusted workspaces (`capabilities.untrustedWorkspaces`), because
  permission modes and always-allow rules would otherwise be meaningless.

## Not affiliated with pi

Radian is an independent, unofficial extension. It is not affiliated with, endorsed by, or sponsored
by the pi project. The name "pi" is used only to describe the CLI this extension connects to. `pi` is
created by Mario Zechner (earendil-works) and is licensed separately.

## License

MIT
