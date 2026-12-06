# Changelog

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
