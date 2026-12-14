# Changelog

## 0.2.2

### Chat
- **Long prompts collapse.** A user message longer than 12 lines or 800 characters is clipped to a
  readable height with a fade at the bottom and a `Show full message (N more lines)` toggle. Pasting a
  log or a code block no longer fills the viewport. Only the display is clipped — copy and `Ctrl+F`
  still see the whole text, and an active search opens the message so highlights are visible.

### Fixes
- **Restart keeps the current session.** `Restart pi process` (and the automatic restart after a
  crash) used to start a blank conversation when the tab had been created fresh, because the launch
  arguments were built from the values captured when the tab was created — for a new tab that is "no
  session". It now reloads the session file the controller already knows about.

### Release
- Open VSX publishing actually runs now. The previous guard read `env.OVSX_PAT` from the step's own
  `env:`, which GitHub Actions has not applied yet when it evaluates `if:` — so the step was silently
  skipped. The variable moved to job level.

## 0.2.1

Follow-up to 0.2.0: the waits and the tree made clearer, plus Open VSX on the release pipeline.

### Waiting
- The "pi is working…" row now says **what** it is waiting for — `waiting for the model…` when the
  agent is between steps, `running bash…` when a tool is executing — and how long that particular
  step has taken. Measured latency on a real session was 100% provider time-to-first-token
  (1.5–6.5 s per model call; 14 tool calls added up to 50 s of pure waiting), so the point is to make
  the wait legible rather than to hide it.
- A `[timing]` line in the output channel records `prompt→ack | preflight | first token` for every
  run, for anyone who wants to see where the time goes.

### Session tree
- **`edit+resend` now marks the correct turn as current.** pi moves the leaf to the *parent* when you
  navigate to a user message (so resending produces a sibling branch), but Radian was pinning the
  selected prompt itself — the tree showed a prompt as "current" that had not run and would not run.
  `go here` and `edit+resend` now visibly differ: the first leaves the cursor on the prompt you
  picked, the second on the turn before it.
- The rewind notice says plainly that **files are not rolled back**. pi's `branch()` only moves a
  pointer; the working tree keeps whatever later turns changed.

### Release
- Publishing now also goes to **Open VSX** (VSCodium, code-server, Theia, Gitpod), in the same
  workflow run, guarded so a missing token or an Open VSX outage cannot break the Marketplace
  release.

## 0.2.0

Long sessions were the theme of this release: the session tree now reads the session file directly
instead of asking the running agent, and the transcript window is measured in turns rather than
message count.

### Session tree
- **Reads the session file directly.** The tree no longer depends on the `pi` process being alive:
  it still works while the agent restarts or after it crashed. Corrupted lines in the file are
  skipped and reported (`N entries were corrupted and skipped`) instead of making the whole tree
  fail to load. Files written with thousands of entries no longer hit a stack overflow.
- A vertical `↳ your current branch` / `↳ other branch` separator marks where one branch ends and
  another begins — previously, with indentation capped at 200px, an old branch tail could look like
  the parent of the current branch.
- The **current** marker now follows the branch you rewound to, not whatever the file happens to
  end with. The visible window always contains the current entry.
- `go here` gained an optional **summarize the branch I leave** checkbox (off by default — it costs
  an extra model call). The choice persists across reloads.

### Transcript
- The visible window is measured in **turns** (12), not message count. On tool-heavy sessions the
  old 150-message window was almost entirely tool rows, so the earliest thing you could scroll to
  was a `bash` card rather than a prompt.
- New **conversation only** toggle hides assistant messages that carry nothing but a tool call.
- `Show N earlier turns` reports turns, and `Load earlier messages` fetches older history from the
  host in windows instead of dropping it.

### Workspace and authentication
- With no folder open the panel now shows the directory `pi` actually runs in and offers an
  `Open Folder` entry, instead of claiming it runs in "your workspace folder".
- Radian now tells you when the selected provider has no usable credentials (`ready` /
  `not_ready` / `invalid`, probed with `pi auth check`), instead of only failing on the first send.
  Radian does **not** try to run the sign-in flow itself — it points at `pi` in a terminal, where
  the interactive login actually works.
- `prompt failed` messages no longer append absolute documentation paths containing your username.

### Compatibility
- Verified against `pi` **1.10.0** as well as 1.5.2. The RPC surface and the session-file format are
  unchanged between the two (no commands added or removed; `SessionEntryBase` fields identical), and
  the injected bridge extension loads on both.

### Fixes
- `pathKey` resolves paths using the platform it was asked about rather than the platform it runs
  on. The previous behaviour made the extension treat `E:\proj\a.ts` and `e:/proj/a.ts` as two
  files on some systems, and broke the cross-platform test suite.

## 0.1.0

First public release: turns the [`pi`](https://github.com/earendil-works/pi) terminal agent into a
full chat panel inside VS Code.

### Chat
- Streaming transcript with a timeline rail: prompts, assistant text, thinking blocks and tool
  calls are visually separated, and the rail only breaks where a turn actually ended.
- Markdown rendering (code highlighting, tables, links), copy buttons on every message, and
  `Ctrl+F` search across the transcript with match count and jump-to-next.
- Images: paste or drag into the composer; click a sent image to reopen it full size.
- Auto-scroll follows new content, stops when you scroll up, and resumes when you return to the
  bottom. A pinned card keeps the prompt you are answering visible while you read a long output;
  click it to jump back.
- Messages queued while the agent is running (`steer` / `follow-up`) appear as chips above the
  composer with their attached images, each removable on its own — or all at once.

### Tool calls and diff review
- Tool cards show the command, its live output and its status, collapse while running, expand with
  an animation, and scroll internally when output is long.
- **Pre-apply review**: writes and edits become a native diff and are held until you accept or
  reject them — a rejection can carry a note back to the agent.
- One-click undo restores files to the snapshot taken before `pi` changed them.

### Permissions
- Three modes (ask / accept edits / full auto), plus always-allow rules per tool and per
  shell-command prefix, stored per workspace folder.
- Every decision is a centred modal that blocks the run: `1`/`2`/`3`, arrows, Enter, Esc, and Tab
  stays inside the dialog.
- Full-auto mode requires an explicit confirmation before it can be enabled.
- Workspace containment recognises paths written with 8.3 short names (`RUNNER~1`), different
  letter casing, symlinks or subst drives. Opening a folder through a non-canonical path no longer
  makes every write/edit/read look like a request outside the workspace.

### Sessions
- One conversation per editor tab, each with its own `pi` process. Tabs survive a restart and every
  panel gets **its own** session back.
- History picker with search, session tree with checkpoint rewind, fork from any user message,
  retry, edit-and-resend, pin to top, delete, and export to markdown or HTML.
- Crash recovery: a `pi` process that exits unexpectedly is restarted and its session restored
  (gives up after three crashes within 30 seconds).

### Composer
- `@` completes files and folders, `/` opens the command menu (built-in commands run inside the
  extension; extension and skill commands are proxied to `pi`), `!` runs a shell command directly.
- The `@ context` chip attaches the active file and selection to every message — including while
  the chat panel has focus.
- Model, thinking level and permission mode are one click away. The footer shows token and cost
  usage; clicking it offers to compact the context.

### Editor integration
- The chat always owns an editor column: files and diffs opened from chat land in a code column,
  and files opened elsewhere never displace the chat tab.
- Send selection (`Ctrl+Alt+E`), explain selection, add tests, refactor, and fix diagnostics.
- Status-bar launch button, so the panel opens without hunting the command palette.

### Known limitations
- Requires `pi` installed and logged in (`pi` → `/login`). The extension does not bundle `pi`.
- Sessions are per workspace folder; switching folders rebuilds the tabs.
- Permission gating relies on a small bridge extension that is loaded into `pi` at startup.

## Migrating from Pi Chat
The extension id changed (`pi-chat` → `radian`), so VS Code treats this as a different extension.
Settings, the remembered tab list and the permission rules are not carried over — configure once
more, then uninstall the old one.
