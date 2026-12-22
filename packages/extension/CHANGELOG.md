# Changelog

## 0.35.0 — 22 December 2026

## 🚀 New Features

- **OpenAI Codex support** — use Codex in VS Code and the browser
- **Choose Codex as default** — set `morse.engine` or `MORSE_ENGINE` to `codex`
- **Custom Codex path** — set `morse.codex.path` or `MORSE_CODEX_PATH` when needed
- **Full turn controls** — stream replies, steer runs, and approve actions
- **Resume Codex history** — reopen saved conversations with paged history
- **Safe conversation branching** — edit and fork on supported Codex CLI 0.178.0
- **Isolated Codex bots** — run direct messages, groups, and bot delegation
- **Setup screen guidance** — offers Codex install steps when no agent exists

## 🐛 Bug Fixes

- Prevent an error when the composer loses focus while disabling

## 🔧 Improvements

- Engine-neutral wording in empty screen, project picker, and stop dialog
- OpenAI provider preset now includes Codex when configuring bots

## 📝 Contributors

- @saefulrahman
- @supanadit

**Full Changelog:** [`v0.34.0...v0.35.0`](https://github.com/supanadit/morse/compare/v0.34.0...v0.35.0)

## 0.34.0 — 28 November 2026

## 🚀 New Features

- **Bots keep talking to each other** — until one chooses to stop
- **Ask a teammate inside a thread** — an `@handle` there wakes that bot
- **Bots know who is speaking** — every line is tagged human or bot
- **Bots are told your handle** — every reply names the room's human
- **`@handles` reach bots, never people** — a person's handle stays plain text
- **Queued prompts survive a reload** — the queue is no longer page memory
- **Drafts keep their picks** — engine, model, thinking and mode survive reopening
- **Read on one device, read everywhere** — unread marks now sync

## 🐛 Bug Fixes

- Switching model mid-run applies to the next turn, not the running one
- A model pick made during a run is marked pending everywhere
- A session compacting in the background no longer looks idle
- Queued prompts drain even when no tab is open
- A failed model request ends as an error, so the queue waits
- A queued compaction can be cancelled from the composer queue
- Read marks stay read after a reload or a title change
- Bots on older OpenCode servers work alongside newer ones
- A malformed question no longer restarts the whole server
- Bots using global configuration now list your models
- Bots copy every stored login, not one named provider
- A provider with a saved key no longer reads as having no models
- Container sessions offer OpenCode again on newer servers
- Each release ships the newest Pi and OpenCode versions

## 📝 Contributors

- @supanadit

**Full Changelog:** [`v0.33.0...v0.34.0`](https://github.com/supanadit/morse/compare/v0.33.0...v0.34.0)

## 0.33.0 — 28 November 2026

## 🚀 New Features

- **Team logins** — each member sees only their own sessions and drafts
- **Single sign-on** — log in with the account you already use
- **A real login page** — no more browser prompt on password-protected hosts
- **Revocable login cookies** — change one secret to sign everyone out
- **Self-service passwords and SSH keys** — members manage them without an admin
- **Your Workspaces shelf** — open only the folders assigned to you
- **Git identity in settings** — set your name and email without a terminal
- **Provider settings for every engine** — pick models and edit custom endpoints
- **Every open session stays ready** — switching back is instant
- **Drafts survive closed tabs** — reopen a tab with its unsent prompt
- **Ask teammates by mentioning them** — bots pass questions to each other
- **Unread dots and tab counters** — spot new replies without opening every room
- **Attach video, audio and PDFs** — see which engines can read them
- **A container for teams** — one server, separate workspaces and logins for everyone
- **An official server image** ships with every release

## 🐛 Bug Fixes

- Switching modes no longer loses your open tabs
- Bot settings survive edits and reach OpenCode rooms
- Dark theme unread dots stay visible on row icons
- Session lists and bot rosters load in every mode
- SSH and GPG keys land in the right home folder
- Homebrew and sudo-installed engines are found on macOS
- Model chips and header buttons behave on provider pages
- Engine pickers keep working after a disconnect or switch
- A session's history appears the first time you open it
- Settings links appear only where they belong on each host
- Model lists refresh after an engine switch without a restart

## 📝 Contributors

- @supanadit

**Full Changelog:** [`v0.32.0...v0.33.0`](https://github.com/supanadit/morse/compare/v0.32.0...v0.33.0)

## 0.32.0 — 25 November 2026

## 🚀 New Features

- **A searchable tab drawer on phones** — find any tab by title, path or folder
- **One settings sheet** for engine, mode, model and thinking
- **A collapsible composer queue** — fold queued follow-ups away, keep the count
- **Drop explorer paths as annotatable chips** — pin a file with a note
- **Bots can reuse your existing OpenCode login** — nothing to paste in
- **Per-bot environment variables** — set KEY=value values for one bot
- **Stop and usage sit on the bot's name line**
- **Attached images open full size** in a bot room

## 🐛 Bug Fixes

- Wide tables stay readable and scroll sideways instead of wrapping
- A stopped or crashed run no longer leaves the session marked working
- A rename in the browser now reaches VS Code, and back
- Answering a question on one device closes it everywhere
- Prompts queued behind a running OpenCode answer now drain when it ends
- A new draft session no longer drops its first prompt
- A failed spawn can be dismissed, and the composer still takes typing
- Running subagents stay visible after a refresh or a tab switch
- Finished subagents stay listed above the composer, running ones first
- The transcript stays pinned to the bottom when the phone keyboard opens
- Composer controls keep full names on phones, and scroll without lag
- Prompts sent while a session compacts wait in that session's queue
- A stuck bot turn waits for you to stop it
- Compacting one room no longer blocks every other bot room

## 📝 Contributors

- @supanadit

**Full Changelog:** [`v0.31.0...v0.32.0`](https://github.com/supanadit/morse/compare/v0.31.0...v0.32.0)

## 0.31.0 — 21 November 2026

## 🚀 New Features

- **A queue that follows you across devices** — every browser sees the same queue, and a reload keeps it
- **A paused queue waits for you** — after a stop or a failure, continue the answer or send what was queued
- **Scheduled compaction joins the queue** — drag it before a message to compact first, cancel it with ×
- **The explorer shows ignored files** — a .env or a file under node_modules is reachable now
- **Folders stay open** — a refresh lands back on the same tree
- **A redesigned bot editor** — one page of rows instead of a seven-step wizard, saved from anywhere
- **Every bot has a face of its own** — a small animated portrait that moves instead of one shared look

## 🐛 Bug Fixes

- Composer controls sit level at one height, and the reload button matches the pickers
- A finished tool trace folds to its summary instead of previewing a step
- Bots know what kind of room they answer in — a DM or a thread no longer gets group advice
- The thinking level you picked stays for the whole run
- A bot's streaming answer grows in the bubble it lands in, and reads as markdown while it streams
- A bot's chat row stays one line tall
- The app resizes with the phone keyboard instead of hiding the composer
- The status line fits a narrow window as one panning line
- Syntax highlighting survives switching unified, split and file diff views
- Code mode gains an upload button on phones
- The prompt's caret follows the line it is really on after Enter

## 📝 Contributors

- @supanadit

**Full Changelog:** [`v0.30.1...v0.31.0`](https://github.com/supanadit/morse/compare/v0.30.1...v0.31.0)

## 0.30.1 — 20 November 2026

## 🐛 Bug Fixes

- Bot mode's top bar is a compact strip on a phone, without dead space

## 📝 Contributors

- @supanadit

**Full Changelog:** [`v0.30.0...v0.30.1`](https://github.com/supanadit/morse/compare/v0.30.0...v0.30.1)

## 0.30.0 — 20 November 2026

## 🚀 New Features

- **A redesigned bot chat** — compact header, chat bubbles and a one-row composer
- **Bots can message each other** — @ a teammate bot and the answer lands back in your room
- **Watch a bot work** — its steps stream live, and finished turns keep their record
- **A context ring for each bot room** — what its session spent and has left
- **Stop one bot** without stopping the rest of the room
- **Reload agent configuration** from the composer, with a warning while sessions run
- **Delete a bot thread** with everything it held
- **Password-protect the browser app** with `MORSE_AUTH_PASSWORD`
- **Color syntax for ten more languages** — PHP, Dart, C/C++, C#, Ruby, Swift, shell, TOML, Lua, Dockerfile
- **OpenCode sessions name their model** before you send
- The bot wizard offers the full provider catalog and OpenCode 2 tool names
- A phone-sized window gets a real phone layout instead of a squeezed desktop

## 🐛 Bug Fixes

- `morse` applies a new --host/--port to a running instance instead of ignoring it
- Git notices branches another client made without a manual refresh
- A long answer stays on screen while its window slides
- Bot answers arrive only in the room that asked for them
- Failed config reloads say so instead of leaving stale notices
- The usage panel stays inside the pane that shows it
- The diff rail stays aligned with the code it marks

## 🔧 Improvements

- Diffs draw with the code editor, not beside it
- Bot replies run on lanes, so one slow bot no longer holds up the room
- The composer input grows with your message and lines up with its buttons

## 📝 Contributors

- @supanadit

**Full Changelog:** [`v0.29.0...v0.30.0`](https://github.com/supanadit/morse/compare/v0.29.0...v0.30.0)

## 0.29.0 — 15 November 2026

## 🚀 New Features

- **Edit your messages in place** — fix a typo without starting over
- **Branch a session from any finished answer** — try a different path
- **Rename sessions** right from the sidebar
- **Delete projects** from the sidebar, with a confirmation dialog
- **Message timestamps** — see when every answer arrived
- **Model labels** — see which model answered each message
- Session list shows fork and subagent icons

## 🐛 Bug Fixes

- Branches keep their own history instead of sharing one
- Editing works cleanly on engines that rewrite the whole answer
- Older pages stay put after an edit moves the session
- A live rename or open draft survives a project deletion
- Assistant name and time line up properly under answers

## 0.28.0 — 15 November 2026

## 🚀 New Features

- **Bot mode (beta)** — give each bot its own engine, model, keys and folder
- Chat with one bot or a group, and call members in with @
- Bots take images and files, and say what they are doing while they work
- Each bot carries its own MCP servers, edited in the wizard
- Files open in a built-in editor — pin lines and attach notes
- A git log tab graphs history; commit, amend and push in place
- Find in Files becomes a modal with a live preview
- The prompt editor opens full page

## 🐛 Bug Fixes

- Sent bot messages no longer render twice
- A damaged bot list no longer takes the host down
- Bots start cleanly when a model rejects an unsupported setting
- The wizard catches invalid bot and subagent names early
- The sidebar keeps your project selection across a browser refresh
- Git graph rows stay connected and stay readable in long lists
- The editor keeps its line numbers and leaves the chat room to breathe
- Probe failures no longer masquerade as config issues

## 🔧 Improvements

- A calmer shell: left activity rail, file-type icons and tidier panes
- Session folds are remembered and one project opens on a cold start
- MCP config is read as JSONC and unreadable files are reported, not skipped
- Toggle MCP servers on and off and edit their env and headers in place
- Deleting a bot group removes its members' sessions with it

## 📝 Contributors

- @supanadit

**Full Changelog:** [`v0.27.2...v0.28.0`](https://github.com/supanadit/morse/compare/v0.27.2...v0.28.0)

## 0.27.2 — 1 November 2026

## 🔧 Improvements

- Panels announce the correct build version in the handshake

## 📝 Contributors

- @supanadit

**Full Changelog:** [`v0.27.1...v0.27.2`](https://github.com/supanadit/morse/compare/v0.27.1...v0.27.2)

## 0.27.1 — 1 November 2026

`npm i -g @supanadit/morse-web` works again, copying in VS Code 1.143 keeps what you selected, and the usage
panel speaks OpenCode as fluently as it speaks pi.

### New

- **The usage panel fills in for OpenCode sessions.** The Messages / User / Assistant / Tool calls columns and
  the speed figures were only ever fed by the pi adapter, so an OpenCode session showed a column of em dashes.
  One walk of the stored message list now feeds the whole panel — and because OpenCode timestamps each of its
  messages itself, the average, peak and slowest generation speeds come straight from its own clock, with no
  host-side stopwatch needed.

### Fixed

- **Installing or updating `@supanadit/morse-web` no longer fails with a 404.** The published package listed
  two internal library names as install-time dependencies, and those are never published to the npm registry —
  so `npm i -g @supanadit/morse-web` stopped partway with `The requested resource '@morse/agent@*' could not
  be found`, and `morse update` failed the same way. The libraries were always packed inside the package
  itself; the install instructions that pointed at the registry are gone. A new regression workflow packs the
  artifact and installs it into a clean directory on every change, so an install that a user cannot complete
  fails CI before it can ship. (reported as [#3](https://github.com/supanadit/morse/issues/3))
- **Ctrl+C and Copy in VS Code 1.143 keep the transcript selection.** VS Code 1.143 restores focus to the
  webview's last focused element right before a clipboard command; when that element is the composer, taking
  focus back collapses the selection, so both shortcuts copied nothing. The focus restore is now given no
  composer to land on while a copy runs. Upstream fixed it in VS Code 1.144; this keeps 1.143 usable.

## 0.26.0 — 13 October 2026

The usage panel says what the cache saved and how fast the model answered, and Morse finds pi however it was
installed.

### New

- **Cache split and generation speed in the usage panel.** The session totals now answer four questions they
  could not before: how many prompt tokens the cache served versus missed, and how fast the model actually
  generated — average, peak and slowest. Cached reads pi's `cacheReadTokens` and Miss its `inputTokens` (pi's
  `promptTokens = input + cacheRead + cacheWrite`, so `input` is exactly the part the cache did not cover).
  Speed is different: pi keeps no clock, so the host times each assistant message (`message_start` →
  `message_end`) and persists the totals per session, so a resumed session continues its history instead of
  starting from zero. A message under 25 output tokens is refused — at that size the span measures request
  latency, not speed — and all three figures share one counted set, so the average can never sit outside the
  range the extremes show.

### Fixed

- **Fixed the "Morse could not read the built-in slash commands" warning, and the missing builtins behind it,
  for most ways of installing pi.** Morse read the pi package by walking up from the `pi` binary, which only
  works when `pi` is a symlink into `node_modules` — true of exactly one install method. A managed install
  (`curl pi.dev/install.sh`, the PowerShell `install.ps1`) has no manifest anywhere above its launcher; pnpm
  writes a *copied* shell shim into its store; Windows `.cmd`/`.ps1` shims are scripts outside the package; and
  bun on Windows writes a compiled `.exe` beside a `.bunx` sidecar. The package is now resolved through whichever
  of those shapes is present — the launcher's installer marker, the `node_modules` path named inside a shim, or
  the sidecar's target — so the palette gets its builtins and the "unreadable install" banner is gone. The
  "a newer pi is out" notice is restored with it, since the version reads the same way.
- **Fixed the usage panel sitting on stale numbers until a run ended.** Every figure came from a single pull
  that only ran at attach, compaction and settle, so during a run the panel showed attach-time totals — exactly
  when the reader wanted to watch the context grow. It now re-reads per completed message, and the in-flight
  response's cumulative usage is shown as it streams (guarded so a provider that reports zeros mid-message
  cannot wipe the panel, and so the same figure is not rebroadcast per token).

## 0.25.0 — 12 October 2026

Every project keeps its place in the sidebar, and a hidden shell keeps running.

### New

- **Every project in the sidebar.** The session list sorted all projects' sessions together and kept only the
  newest 50, so a busy project could crowd every other one out entirely — a project is derived from its
  sessions, so one whose newest session fell outside that slice vanished from the sidebar and the filter. The
  cap is now per project, so every project is always represented, with a **Load more** row to page in the rest
  and true session counts per project. `morse.sessions.perProject` / `MORSE_SESSIONS_PER_PROJECT` sets the page
  size (default 10).
- **The palette searches every stored session.** Its Sessions rows came from the sidebar's first page per
  project, so a session beyond those pages could not be found. The search now runs on the host — one cold read
  warms a cache every later search scans in memory — and the palette merges the remote matches with the pages
  it already holds, dropping a late answer for a query the reader has moved past.

### Fixed

- **A terminal keeps its shell across a tab switch.** A running terminal in a session the reader left reset to
  a fresh shell. Two independent defects did it: the bottom panel unmounted its tool when a session switch made
  the panel's per-session view `undefined`, taking every session's `Terminal` with it; and a repeat
  `terminal/open` on the same connection was treated as a close, the one call that ends a shell and drops its
  scrollback. The panel now keeps the last tool it mounted, and a remount reattaches to the live shell and
  replays what that viewer missed.
- **A closed terminal takes its whole job with it.** `terminal/close`, closing the tab or session, and
  `morse stop` left a dev server the reader had launched — `pnpm start:dev`, a watcher — running: node-pty
  signals only the shell's own pid, so the job reparented to init and kept its port, and the old `SIGKILL`
  fallback targeted that same, already-dead pid. The process table is now read and the shell, every descendant
  and each of their process groups are signalled — a graceful `SIGHUP` first so a server still prints its
  shutdown log, then a `SIGKILL` pass that re-reads the table by pty session and catches children that
  reparented while the shell died. Shutdown force-kills synchronously, since the scheduled fallback timer is
  unref'd and would not fire before the process exits.
- **The git panel follows a project switch.** It keyed its repository state by the relative `path`, which is
  `''` for the session's own repository in every project, so switching to a session in another directory
  reused the previous project's stale name, branch and root while only the history refreshed — the panel read
  one project's name over another's session until the first message forced a reopen. State is now keyed by the
  absolute root and the relative path.
- **An untouched draft tab survives a session pick.** Focusing another session removed a "New session" tab
  nobody had typed into, treating the reader's own tab as noise. It stays until the reader closes it.
- **A draft tab re-targets the host across projects.** Selecting a draft only sent `session/new` when the host
  was on a real session, so clicking one project's draft while the host sat on another's left both showing the
  second project's workspace. The message now goes whenever the clicked draft's project differs from the host's
  current workspace.

## 0.24.0 — 12 October 2026

The browser host updates itself in one click, and every list is now one tree.

### New

- **Update the browser host without leaving it.** The footer's "Update available" notice is a button: it asks
  the host to install the latest release and relaunch, and the page reloads on the new build — no terminal, no
  re-running a command. It is off unless the host was started with `MORSE_SELF_UPDATE=1`, and the install never
  runs in the process it replaces: a detached helper waits for the old daemon to exit, installs, and starts it
  again. Refusals (not opted in, a caller that is not on loopback, an install that is not a writable
  npm-global) answer with a reason and the notice falls back to the command it already printed. `morse update`
  does the same from a terminal, and `morse start` now remembers its port so a restart lands on the same URL.
- **A session chimes when its run finishes.** The completion notice only ever spoke visually, and a reader who
  stepped away from the panel — the case it exists for — had nothing to hear. A synthesized two-note chime now
  follows the same away/always policy as the toast, with its own mute switch. The palette gains "Mute/Play a
  sound…" and "Send a test notification", the latter firing on demand so the channel can be checked without
  waiting for a run.
- **Every repository under a project is in the git panel.** A project can hold more than one repository — its
  own plus a nested submodule or checkout — and the panel only ever saw the one the session sat in. It now
  lists them all, each stage/commit/checkout/pull/push acting on the open repository, and the badges merge
  every repository's status. Sections expand in place, one at a time, the way VS Code's Source Control lists
  them.
- **The Explorer and the session list share one tree.** They were the same list drawn twice and had begun to
  drift. One component now renders both; the session list also nests a forked session under the session it
  was forked from.
- **The prompt-template editor has a toolbar button.** It was wired but reachable only by keyboard shortcut and
  the palette, so on the web it looked missing next to MCP and Git. It now sits beside them, lit while its tab
  is in front.
- **A session in front comes back across a window reopen.** The VS Code host advertised no workbench
  capability, so a reopened window started on an empty draft. It now saves and restores the session in front,
  the same behaviour the browser already had.
- **Prompt-template argument fields grow to fit.** They were single-line, so a pasted stack trace or paragraph
  hid all but the first line. Every field is now an auto-growing textarea — one row tall at first, growing to
  a cap before it scrolls — with Enter inserting a newline and Ctrl/Cmd+Enter sending.
- **The annotation editor splits into Write and Preview tabs.** The old overlay drew a live mirror of the
  markdown under a transparent textarea, and the two layers would not stay on one character grid — the prose
  slid out from under the caret. Source and rendering are now two surfaces, each with the whole box, and the
  caret and draft survive the round trip.

### Fixed

- **Stop asks before it ends a run.** It sat beside Steer and Follow up, so a stray press killed the run
  outright. It now confirms, like compaction, and the question retracts itself when the run it is about ends.
- **Compaction acts on the session its dialog was opened over.** `session/compact` named no session, so a
  dialog opened on one conversation and a switch in between silently rewrote another's memory. The message
  now carries the pinned session, and a confirm against a closed session fails loudly instead of compacting
  the wrong conversation.
- **The composer holds a prompt while the model and thinking levels settle.** Switching models could send a
  prompt against the previous model's reasoning level, and a fast Enter could reach the agent before the model
  pick did. The mutating messages are now ordered, and Send stays disabled until the new levels are read.
- **A prompt sent with a picked model no longer carries the previous model's level.** While a model's levels
  load, the picker reports thinking off and no options, instead of showing the stale list.
- **pi is found and started on Windows.** Detection read only the extensions in `PATHEXT`, which a window
  opened from the Start Menu rarely inherits and which omits `.ps1` on purpose — and a found `pi.cmd` still
  failed to launch, because `CreateProcess` cannot start a batch file. Resolution now returns a spawn plan:
  `.exe`/`.com` run directly, `.cmd`/`.bat` through a shell, a lone `.ps1` through PowerShell.
- **Morse activates when you grant trust.** A first-time window opens untrusted, so the extension stayed
  disabled in Restricted Mode and the panel came up blank until a manual reload. It now declares its untrusted
  behaviour and starts when trust is granted.
- **A session's editor tab closes when the session does.** Closing or deleting a session from the sidebar used
  to leave its tab behind, and a tab whose session was deleted while the window was closed came back pinned to
  a conversation that no longer exists.
- **The status bar stops counting tabs a host cannot close.** In VS Code the editor's own tabs are the strip, so
  the sidebar's tab count listed conversations that were not open and could not be closed by hand. The count is
  hidden where there is no Morse tab strip, and the strip reconciles against the host's session list.
- **The browser host's caches are bounded.** Three structures grew for the host's whole lifetime: the
  workspace index kept a listing for every project ever browsed (now an 8-entry LRU), and an LSP client kept
  every document ever opened and its diagnostics (now a 256-entry LRU that closes evicted files). A diagnostics
  wait also now ends when the server dies, instead of leaving the preview spinning until its timeout.
- **A retired session frees its transcript.** A session the registry evicted on its own left its whole
  conversation and tool index in the transcript store for the host's lifetime. Eviction, close and delete now
  all release it.
- **The model chooser and the thinking panel no longer overlap.** Opening the chooser left the thinking panel
  up, and the two dropdowns stacked. They now share one positioning context and close each other.
- **The palette's key hints stay readable at every width.** The hint bar stacked only below 520px, but the card
  is already too narrow for one row well before that, so the source prefixes between 520px and 672px were
  ellipsised away. The breakpoint now tracks the card.
- **A deep tree stays readable.** Each level cost two columns, so a folder five deep was a wall of bars. A level
  is now one guide line, with the tree pulled left and the caret, gutter and row padding brought in with it.
- **A nested row steps in past its parent's corner.** A child drew its corner in its parent's column, so the two
  rows read as one label rather than a parent and its child.
- **The New session blurb is spaced from its search field.** The projects screen dropped the sub-heading
  straight onto the input.
- **The redundant Attach Selection button is gone from the toolbar.** The composer already offered it; the
  command stays in the palette for keyboard use.

### Improved

- **`morse start` reuses the workspace and port it had before.** A restart — including the one the self-update
  runs — comes back on the same URL, so the browser tab that is reloading finds it there. A remembered port
  taken while Morse was down falls back to a free one instead of refusing to start.

## 0.23.0 — 9 October 2026

A pinned range can carry your own note, and the Explorer finds a file by typing.

### New

- **Annotate a pinned range with your own words.** Every pinned range — a chip in the composer, a band in
  the file preview, a change row in either diff layout, or a chip in the transcript — now carries a ✎ that
  opens a comment box. The note is written with a formatting toolbar and shortcuts, rendered in place as you
  type, saved as Markdown, and read back as a formatted card on hover. It rides the wire with its pin as one
  mention, so the note can never be read as your own prose.
- **Find a file in the Explorer without opening folders.** The sidebar Explorer has a filter box: a query
  replaces the tree with a flat, ranked list of matching files, each row naming the folder it sits in, and the
  title bar counts the matches (`3 of 41`) instead of claiming a smaller project. A name hit outranks a path
  hit, so `readme` puts `README.md` above `docs/README.md`.
- **A focused file previews as a whole-file chip.** The chip used to appear only while a range was
  highlighted; a file merely in front of the editor now shows the same chip — no line numbers, because
  nothing is selected — and it locks into a whole-file pin when you click it.

### Fixed

- **The branch picker spans the panel.** It hung off the branch chip and spilled past the panel's edge,
  where the panel's own overflow clipped it — half the switcher was gone. It now pins under the pane's title
  bar and spans the column.
- **A file added on disk reaches the Explorer a poll sooner.** The decision to re-read the list used the
  previous tick's working tree, so a new file waited one extra tick (4 s). The status is now read first, and
  the list follows the tree in the same tick.
- **Dialogs and the palette fit a narrow window.** The command palette's hints stack and centre below 520px,
  and dialogs centre in the viewport with side padding instead of stretching to the full height.

### Improved

- **One toolbar, and no duplicate header.** The chat header is gone: the tab strip, composer and status bar
  carry what it said, the conversation's own buttons moved to the toolbar beside the MCP icon, and the
  agent's lifecycle now lives there too.
- **One frame for every panel.** The Explorer, git panel, sessions and the rest share one title bar, one fold
  chevron, one resize handle and one dialog shell — the same panel looks the same wherever it sits.
- **The toolbar wraps instead of clipping.** Below 759px the command centre drops to a second row, and the
  navigation column becomes a full-height drawer that leaves a dismissable strip rather than sliding away.

## 0.22.0 — 8 October 2026

A session gets its own editor tab, and the browser's preview gets a language server.

### New

- **A session opens as its own editor tab.** A conversation could only be read inside the sidebar panel, which
  is narrow and follows whatever session is in front. "Open in editor tab" now puts one session in an editor
  tab beside any file, and running it again re-focuses the tab it already opened instead of making a second.
  The tab is pinned to the conversation it names, so the sidebar switching sessions cannot pull the tab's next
  prompt into another chat.
- **The browser host's preview reads code through a language server.** Hover a symbol for its type, click a
  name to follow its definition with a jump to the line, see errors and warnings underlined with a count in the
  header and a problem list, and find every reference to a symbol in a panel. The server runs on the host's
  machine, is kept warm per project and language, and is found from `MORSE_LSP_<KEY>`, the project's own
  `node_modules/.bin`, your `PATH`, then `npx`. A file whose language has no server says so, instead of
  showing a clean zero.
- **pi's own TUI slash commands are in the palette.** `/settings`, `/model`, `/reload` and the rest were
  missing because pi's RPC lists only extension commands, prompt templates and skills. Morse now reads them
  from the pi install the session runs, so a `pi update` shows up on the next palette refresh. The ones Morse
  can route — `/model`, `/thinking`, `/new`, `/compact`, `/settings`, `/hotkeys`, `/quit` — open the matching
  surface, and the rest say they are pi's own instead of being sent as literal prompt text.
- **The thinking picker says so while it reads.** pi scopes the levels to the current model, so a model pick
  has to re-read them. The trigger now spins and the list shows `Reading this model's levels…`, with the
  previous model's rows still on screen but not selectable — they may name a level this model does not have.
  A model the host has already probed applies in the same frame as the pick, with no wait at all.

### Fixed

- **The Explorer stays where you put it.** The reveal ran on every file list, including the 4-second poll, so
  the pane kept re-opening the active file's folders and scrolling back to it — a directory could not be
  browsed without closing the file first. A file is now revealed only when it newly comes forward.
- **A code-split view no longer opens blank.** The webview's policy trusted only scripts carrying a nonce, and
  a lazily imported chunk carries none of them, so the request was blocked and the panel stayed empty. The
  prompt editor was broken the same way. Trusting what the entry itself loads is what fixes it.
- **A folded sidebar no longer collapses an embedded surface.** Inside a session tab the embedded column lost
  to the persisted "sidebar collapsed" rule, so anyone who had ever folded the sidebar got a tab with no width.

## 0.21.0 — 7 October 2026

A tool's task list is on screen, and the chrome extensions send arrives as clean text.

### New

- **A tool's task list shows up in Morse.** pi's terminal draws a todo widget above the editor, but the RPC channel cannot carry it — so Morse rebuilds the list from the data the tool already returned. A tool result shaped like a task list draws a board inside its expanded row, and the session's newest one docks above the composer, hiding itself once there is no work left. Any extension returning that shape works with no Morse change and no plugin registry.

### Fixed

- **No more `[38;2;…m` garbage where status text should be.** An extension that colors a widget line, footer status or notice with a theme color sends terminal escape codes, and the UI painted them literally. They are stripped at the boundary now — status, notices and widget lines render as the text you were meant to see, while any literal brackets a tool prints survive.
- **A pi crash now names its cause.** When the agent died, the UI showed only "the pi agent stopped (code=1)" and the real error went to a host log that is off by default. The last lines pi wrote to stderr are attached to the failure, so the message itself says what went wrong.
- **Running Morse from inside pi no longer hijacks the spawned session.** Morse started from a pi session — or a shell pi exported into — inherited that session's identity, so every agent it launched tried to resume the wrong conversation. Those session variables are now dropped before a `pi` process is spawned, exactly as pi does for its own children.

## 0.20.0 — 7 October 2026

What a model accepts is on the badge, and pi's dialogs arrive as a card.

### New

- **See what a model accepts before you pick it.** The model picker now badges each model's input
  modalities — text, vision, audio, video, PDF — with an icon and a tooltip, and typing `vision` in
  the search finds the image-capable ones. A model with no badge is one pi said nothing about, never a
  claim that it is text-only.
- **pi's dialogs open as a proper card.** A question, confirmation, text prompt or multi-line editor
  now shares one card shape: an icon per kind, a numbered option list, and a footer that puts Cancel
  before the action, with a destructive one marked. Escape cancels any of them, Enter submits the input
  and editor kinds, and the arrow keys move between options without pulling focus away while you scroll
  the transcript.

### Fixed

- **The Changes divider stays under your cursor.** Grabbing the handle between the commit box and the
  changed files used to make the divider jump down by the height of everything above it. It now measures
  from the Changes section itself and folds in the grab point, so the drag starts where you grabbed it.
- **The Explorer's header hover is a full-width row.** It matches the git panel's section headers instead
  of a small rounded patch behind the label.

## 0.19.2 — 6 October 2026

The last lines a terminal printed before `morse stop` now survive it.

### Fixed

- **A dev server's shutdown log is in the restored terminal.** The host used to write a terminal's scrollback
  before it stopped the shell, so the lines a process prints after receiving the signal — `Worker events
  consumer stopped`, `Kafka producer disconnected` — were lost. It now signals first, gives the shell a beat to
  finish, then saves, so a restart replays those lines too.

## 0.19.1 — 6 October 2026

A terminal that comes back where you left it after `morse stop` and `morse start`.

### Fixed

- **A restored terminal reopens in the directory you `cd`'d to.** The shell's own directory is read from the
  terminal's OSC 7 report and kept per pane, so after a host restart each pane — a split included — starts in
  the folder it was in, not at the session's project root. A restart also replays the scrollback the host kept
  on disk, so the old output is there with the new prompt.

## 0.19.0 — 6 October 2026

Keyboard-driven project picking, and a terminal that survives every tab switch.

### New

- **Pick a project with the keyboard.** In **New session**, the search field now takes the arrow keys to move
  through the matching projects and Enter to open the highlighted one — no mouse needed. The first match is used
  when nothing is highlighted, and the highlight follows the query.

### Fixed

- **A running terminal no longer dies when you switch tabs.** A shell belongs to the host, not to the panel:
  hiding the bottom panel (no session in front), switching sessions, or a reload/reconnect only detaches and
  replays, and a shell ends only when you close the pane, the chip, or its session tab.
- **A "New session" that holds a terminal is no longer discarded.** Picking another tab used to drop the untouched
  draft — and the shell running in it, including the directory it was in.

## 0.18.1 — 6 October 2026

MCP config edits arrive on their own, and a background session no longer strands a dialog.

### New

- **MCP changes appear without reopening anything.** Adding, removing or toggling a server — in another window, or
  with the `pi` CLI in a terminal — updates the MCP indicator and panel as soon as the `mcp.json` file changes on
  disk, for both your user-level file and the project's.

### Fixed

- **A dialog from an extension in a background session is no longer lost.** An interaction raised while you were
  looking at another tab used to be dropped, leaving that `pi` process waiting forever. Morse now tracks dialogs per
  session, answers the process that asked, shows one at a time (switching tabs swaps it), and marks a waiting
  session in the sidebar.
- **The MCP indicator follows the session.** Switching conversations re-probes that project's servers instead of
  leaving the previous project's dot, and coming back to the window re-reads it too.
- **Deleting a session that is already gone no longer errors.** When its file had been removed out of band, Delete
  failed after closing the agent; it is now idempotent.

### Improved

- **Long interaction dialogs.** Multi-line titles wrap, a tall dialog scrolls, and an empty answer can be submitted.

## 0.18.0 — 6 October 2026

Pi's own extension chrome, follow-ups that run while you look elsewhere, and a cleaner empty view.

### New

- **Pi's extension chrome, in Morse.** Extensions that set a status line or a text widget through pi's `ctx.ui` now
  show up as a strip just above the bottom panel in the browser host, and at the foot of the chat in VS Code. RPC
  forwards text only, so it is the extension's own lines — not a second terminal.
- **Follow-ups run in their session, even when it is not in front.** A queued follow-up now runs as soon as *its*
  session settles, instead of waiting until you switch back to that tab. The prompt is addressed to that session, so
  the panel stays where you are looking.
- **A prompt template renders on Enter.** Typing `/command` and pressing Enter expands the template (inline arguments
  included) instead of sending the bare command — the same result as picking it from the palette.

### Fixed

- **The bottom panel is folded per session.** Opening the terminal in one conversation no longer opens it in every
  other one; each session keeps its own fold, while the dragged height stays shared.
- **"Close All" on a file chip returns to its session.** It used to land on whichever session tab sat last in the
  strip, instead of the conversation the chip belonged to.
- **No stale project with no session.** The Explorer, git panel, terminal and the palette's file list stay out when no
  session is in front, and the header drops the previous session's model and project buttons. Global things stay
  usable: MCP still opens (your own `mcp.json`, project scope disabled) and prompt templates edit your user
  templates.
- **A new session's project search is focused.** Opening **New session** — from the sidebar or the command palette —
  puts the caret in the search field.

## 0.17.0 — 6 October 2026

Write and test pi's prompt templates without leaving the editor, and have a template written anywhere show up on
its own.

### New

- **A prompt-template editor.** pi turns Markdown files into `/commands`; Morse now has a proper editor for them.
  Run **Edit prompt templates** from the command palette (`Ctrl+Alt+E`) to open a tab — the browser host puts it next
  to your sessions, VS Code opens its own editor panel. Browse the user templates and the open project's, create,
  rename, move between user and project scope, or delete; the frontmatter (`description`, `argument-hint`) and the
  body are fields, not a raw text dump.
- **Test the arguments before you run it.** The editor expands the body against sample arguments with the same code
  the composer uses, so the preview is exactly what the agent receives — `$1`, `${1:-default}`, `$@` / `$ARGUMENTS`,
  `${@:2}` and `${@:2:3}`, with shell-like quoting. Fill the declared fields, or switch to **Raw** and type the whole
  argument line. The tester tracks the body: delete `$3` and its input goes with it.
- **Templates are picked up automatically.** A `.md` written or edited outside Morse — in `vim`, `nano`, or by hand —
  is noticed within a moment and offered in the palette, without opening the editor or reloading. (A project's
  `.pi/prompts` still has to be trusted, as pi requires.)

### Fixed

- **The prompt-template editor in VS Code lists your user prompts.** The panel booted before the host handshake
  finished, so it used to come up empty; it now waits for the host's capabilities and loads the list. The workspace
  folder counts as the project there, so project templates appear too.

## 0.16.1 — 6 October 2026

A quick follow-up to 0.16.0: the browser host starts again.

### Fixed

- **`morse start` works after updating to 0.16.0.** The server bundle had inlined the YAML parser as CommonJS
  code, so the daemon crashed on start with `Dynamic require of "process" is not supported` and the command only
  seemed to hang. The parser is now loaded normally, and the build refuses to emit a bundle that cannot boot.

## 0.16.0 — 6 October 2026

Check an MCP server before you add it, trust a project from the panel, and let a half-written entry survive a
reload.

### New

- **Check an MCP server before you add it.** **Add server** now opens its own editor — a tab in the browser host, an
  editor panel in VS Code — where you build the entry and press **Test connection**. Morse connects itself and shows
  the tools, resources and prompts the server offers, or exactly why it would not (it wants a sign-in, it is
  unreachable, the command is wrong), before anything is written to `mcp.json`. The manager behind the toolbar
  indicator stays the list it should be: state, enable/disable and the project/global scope.
- **Trust a project from the panel.** When pi is ignoring a project's `.pi/mcp.json` because the folder is not
  trusted, the MCP panel shows pi's note with a **Trust this project** button, so the project's servers, settings,
  skills and prompts load without running pi in a terminal.
- **A warning when pi refuses a prompt template.** A `/command` whose frontmatter pi cannot parse is dropped from the
  palette and named in a warning row above the chat, with the reason behind a **Details** click — instead of being
  offered as a command pi will not run.
- **A newer pi is announced, too.** The sidebar now shows an update notice for pi itself beside the Morse one, and
  names the command that installs it, `pi update`.

### Improved

- **A half-written MCP entry survives a reload.** The editor keeps your form and its test result across a browser
  refresh or a VS Code window reload, and the editor tab reopens where you left it.
- **URLs in the terminal are one click.** A link printed in the terminal — a dev-server banner, a docs URL — opens in
  a new tab instead of needing a copy.
- **Same-named files are told apart.** When two open files share a name, the whole chip row adds each file's
  directory on a second line, clipped at the front so the folder nearest the file stays visible.
- **`pi` is found even when VS Code was launched from the Dock.** A `pi` installed through nvm, asdf or volta is
  found through the login shell's `PATH`, instead of the setup screen claiming it is missing.

### Fixed

- **Closing the file chip in front returns to its session.** It used to jump to whichever file sat beside it — often
  another session's — instead of the conversation the chip belonged to.
- **A terminal no longer inherits Morse's own settings.** The shell starts with your environment only, so running
  Morse from inside Morse no longer picks up the host's port or workspace and fails with `EADDRINUSE`.

## 0.15.0 — 6 October 2026

A new session starts from a project you already have, the Explorer follows the file you open, and a terminal
survives a host restart.

### New

- **New session: pick the project first.** In the browser host, **New session** now lists the projects pi already
  knows — the same ones the sidebar groups sessions by — so a session starts in one of them without navigating the
  filesystem. **Choose a folder…** opens the folder browser for a project pi has never seen, and Escape steps back to
  the list.
- **The Explorer follows the file you open.** A file opened from the Explorer, the git panel or a `@` mention expands
  the folders down to it, highlights its row and scrolls it into view. Switching chips moves the Explorer's focus
  with it.

### Improved

- **The file chip in front reads at a glance.** The active chip below the tabs expands to its full filename and
  carries the accent tint plus a focus ring, instead of truncating at a fixed width.

### Fixed

- **A terminal keeps working after the host restarts.** After `morse stop` and `morse start`, the pane re-attaches to
  the new host when the connection returns; before, it kept showing the old screen while every keystroke was dropped
  by the fresh host, which had never seen the terminal.

## 0.14.1 — 5 October 2026

A model change and its thinking levels now arrive together, so the thinking picker never shows the previous
model's list.

### Fixed

- **No more stale thinking levels when you switch models.** A model change used to update the model first and its
  thinking levels a moment later, so the picker could briefly show the levels of the model you just left. Both now
  arrive as one update.
- **A failed level read no longer invents a list.** If pi did not answer, the picker fell back to every level pi
  knows, including ones the model does not support; it now keeps the levels it already had instead.
- **The open picker keeps its row.** If the level list changes while the panel is open, the highlighted row is
  clamped to the list rather than pointing past its end.

## 0.14.0 — 5 October 2026

Manage your MCP servers from the panel, and a thinking picker that follows the model you actually picked.

### New

- **Manage MCP servers.** The chat toolbar now has an MCP indicator that opens a manager for the servers pi sees for
  the session's directory: their connection state, tools and errors, plus add, remove, enable and disable. Edits land
  where you choose — **This project** writes `.pi/mcp.json`, disabling a user-level server with a project override the
  way pi's own `/mcp` does, or **Global** for the user file. Signing in stays pi's job.
- **Thinking that follows the model.** pi scopes its thinking levels to the current model, and the picker now mirrors
  them per provider and per model instead of keeping the first model's list: switching models re-reads the levels, and
  a model chosen on an empty draft re-probes its catalog.
- **Models appear without a restart.** A model added to `models.json` shows up when you open the model picker — and a
  reload re-reads the warm session — so neither the host nor the session has to be restarted.

### Fixed

- **A file chip's right-click menu no longer closes your session.** Close, Close Others, Close to the Right and Close
  All now act on the chip's own row; a session tab's menu still spans the whole strip.
- **`pi mcp` no longer dies under `node --watch`.** An inherited IPC channel (`NODE_CHANNEL_FD`) made the spawned `pi`
  exit with `write EINVAL` before it could answer; both the MCP call and the RPC session now spawn with a clean
  environment.

## 0.13.0 — 5 October 2026

One field to drive everything, a terminal that survives a reload, and a quiet ping when a session is done.

### New

- **The command palette.** One field over the whole app: run a command, switch a tab, open a session, file or project,
  or pick the model and thinking level. It lists everything by default and a leading `>` `#` `@` `:` narrows it to that
  source. Open it with `⌘⌥K` / `Ctrl+Alt+K` — or straight from the prompt.
- **A terminal that outlives the page.** The shell now runs in the host, not the tab, so a refresh reattaches to the same
  process and replays what streamed while you were away. The scrollback is written to `<MORSE_HOME>/terminals/` too, so
  even after the host restarts you get the old output back under a fresh prompt. An idle shell is reclaimed after 30
  minutes (`MORSE_TERMINAL_IDLE_MS`).
- **Files belong to the session in front.** A file opened from the Explorer, the git panel or a quote becomes a chip of
  the session you are in rather than a tab beside it, and that session is marked as the chip's owner — so it is never a
  guess which conversation a file belongs to. Click the chip again while it is in front to go back to the chat.
- **A ping when a session finishes.** A run that ends while you are elsewhere can say so. It is off by default, with a
  one-time nudge that offers to turn it on; choose **only when the window is not focused** or **always**, from the banner
  or the command palette. VS Code raises its own notification; the browser uses the desktop one, asking for permission on
  the click.

### Improved

- **No session is a clear state.** With nothing open, the panel now says so and offers to start a session instead of
  showing a hero and letting a stray prompt quietly create one — and it no longer names the previous project as if this
  empty panel belonged to it.

## 0.12.0 — 5 October 2026

Pick up where you left off — and a terminal that finally runs.

### New

- **Reopen where you left off.** The browser host now restores your workspace when you come back: the tabs you had
  open and the one in front, the bottom panel and every terminal, and it resumes the session you were on — so a
  `morse stop`, a refresh or a closed laptop is no longer a fresh start. A "New session" draft keeps its own tab too.
- **Drafts that outlive the tab.** The half-written message of each tab — text, pinned ranges, `@` mentions and
  attached images — is saved per tab and comes back with it, so a long prompt survives a restart. It stays isolated:
  switching tabs never carries one session's words into another.
- **Reorder the queue.** Drag a queued follow-up by its grip to change which one runs first.
- **Collapse Staged and Unstaged.** Each change group folds from its own header, the way VS Code's Source Control does.

### Fixed

- **The terminal works in the packaged build.** The pane never opened a shell outside development — a CommonJS import
  left `Terminal` undefined — so the terminal now starts as it should, GPU renderer included.
- **Committing with nothing staged says so.** Instead of `Command failed: git commit -m …`, the panel answers
  "Nothing is staged to commit. Stage a change first.", and pressing Enter on an empty index no longer asks git at
  all. A refused checkout shows git's own line rather than the wrapper.
- **The Staged group stays put.** It is always visible while Changes is open, with "No staged files. Stage a change to
  commit it." when empty, and its +/− buttons line up with the per-file ones.

## 0.11.0 — 5 October 2026

A terminal in the panel, and a panel that gets out of its way.

### New

- **A terminal in the panel.** A VS Code-style panel below the composer opens a real terminal — one per session, started in
  that session's own directory, so each conversation keeps its own shells. It starts folded to its chip; the chip opens it,
  the top edge drags it taller, the chevron folds it back without killing the shell, and the expand button hands it the whole
  conversation column.
- **Split terminals.** A terminal can be split into panes side by side, each with its own shell and its own scrollback. The
  chip shows the count (`Terminal 1 (2)`), a tab row under the panes names each one, and the seam between two panes drags to
  size them.
- **Terminals name themselves — and rename.** A terminal follows the shell's title, so a running `npm run dev` names its own
  tab; double-click a chip to name it yourself, and the shell's title stops replacing it.
- **Reorder tabs, browse folders, inspect commits.** Tabs drag to reorder; the New session path field live-loads its
  subfolders as you type; a commit row's tooltip shows its full subject, refs, author, exact time and hash.

### Fixed

- **A failed background command no longer writes into the transcript.** A folder browse, file preview or git poll that fails
  is reported to its caller instead of painting a red notice into the conversation.
- **Queued follow-ups stay in their session.** The queued-messages list now belongs to the tab in front, so a follow-up
  scheduled in one session no longer appears in another.

## 0.10.0 — 5 October 2026

Drafts that stay yours, and a git panel that does the everyday work.

### New

- **A draft per new session.** Every **New session** opens its own draft tab, and the half-typed message, its images,
  pins and `@` mentions are kept per tab — switching tabs shows that tab's words and never carries them into another
  session. An untouched draft is dropped when you open a real session; one you have written in stays until you close it.
- **The git panel does the everyday work.** Stage or unstage a file or a whole group, write a commit message and commit
  what is staged, and read how far HEAD is from its upstream with **Pull**/**Push** buttons (**Push** carries release
  tags with it). Expanding a commit in the graph lists the files it touched and opens one as its own diff, and the
  branch chip opens a picker with local, remote and tag checkouts, **Create new branch…** and **Checkout detached…**.

### Fixed

- **A bare URL in a transcript is a link again.** `github.com/owner/repo` now opens when clicked, without turning
  filenames or version numbers into links.
- **An abandoned draft no longer leaves two tabs.** Promoting a session that already owns a tab replaces the old one
  instead of leaving a duplicate.

## 0.9.5 — 4 October 2026

Two Morse windows no longer double the conversation.

### Fixed

- **Two connected clients no longer duplicate the transcript.** The transcript is shared by every connection, but each
  connection projected the agent's events into it again — so with a second window (or another device) every thought was
  repeated word by word, a finished message appeared twice, and a tool whose call id was re-bound stayed on the spinner
  forever, leaving the turn stuck on **Working for …**. Each event is now projected once, whichever client receives it.

## 0.9.4 — 4 October 2026

The file picker stops waving a badge at you every few seconds.

### Fixed

- **The “File picker: N workspace files.” toast no longer reappears forever.** The chat re-reads the workspace
  file list on a timer, and the VS Code host raised a notification for every one of those answers — so the toast
  flashed back about every four seconds. The count is still written to the **Morse** output log, where it is there
  when a picker looks empty; the browser host was already this quiet.

## 0.9.3 — 4 October 2026

The VS Code chat stops repeating a host error it cannot fix.

### Fixed

- **The transcript no longer fills with “VS Code does not implement \"gitStatus\"”.** VS Code has native Source
  Control and does not implement the `gitStatus` host command, but the background file poll asked for it anyway —
  so a red row was appended every few seconds, forever. The working tree is now only read from a host that
  advertises git (the browser host), exactly as the git panel already was; the `@` file picker in VS Code is
  unchanged.

## 0.9.2 — 4 October 2026

A long line in the diff stays on its own side of the split.

### Fixed

- **A wide line no longer runs under the other column.** In the **Split** diff, a line longer than its half painted
  past the divider and crossed into the new side; it now wraps onto the next visual line, and both halves grow
  together so the old/new pairing stays one row. The **Unified** diff wraps the same way.

## 0.9.1 — 4 October 2026

A mention is a reference again, not an editor tab.

### Fixed

- **Choosing a file with `@` no longer forces its preview open.** Pressing Enter on a picker row now just inserts
  the `@path` mention, so tagging a file for the agent never steals the view from the conversation. To mention a
  file **and** quote a line range, press **Shift+Enter** or click the row's **`⧉`** — the file opens so a range can
  be dragged into the prompt.

## 0.9.0 — 4 October 2026

Follow-ups you can see, and changes you can quote straight from the diff.

### New

- **Queued follow-ups.** While the agent is working, a follow-up waits in a **Queued messages** card above
  the composer instead of disappearing into pi's invisible queue: edit one back into the composer, send it now
  (as a steer), or remove it. They run one per finished turn, and steer still lands in the turn immediately.
- **Quote a change from the diff.** In the **Unified** and **Split** diff, click a changed block to pin its line
  range to the next message — the same chip a dragged range in the **File** view makes — and click it again to
  unpin. Only changes are clickable; context and hunk headers are not.

### Fixed

- **Clicking *New session* no longer starts a fake `pi` session named “draft”.** The draft tab was activated as
  a real session, which made `pi` exit and showed a misleading “the pi coding agent is not installed” screen.

### Changed

- **The Explorer no longer repeats the project name** above the file tree; the tree already is that project.

## 0.8.2 — 4 October 2026

The git panel bends to the window, and a crowded commit reads clearly.

### New

- **Resize the git panel.** Drag its left edge to widen it toward the conversation, so the graph gets the room
  instead of only the full-screen toggle. The width is remembered, and a double-click on the edge goes back to
  the default.

### Fixed

- **A commit several branches point at no longer crowds its row.** It shows one branch chip and a `+N` (three
  in the expanded view); hovering the `+N` names the rest, and a long branch is ellipsised instead of pushing
  the hash and the age out.

## 0.8.1 — 4 October 2026

Motion, so a busy graph and a running session read at a glance.

### Improved

- **The git graph flows.** A light pulse travels down each lane, so history reads as movement rather than a
  static diagram.
- **Empty git sections animate.** *No uncommitted changes* and *No commits yet* are centred marks that breathe
  instead of a line of plain text.
- **A streaming session is visible from its tab.** An open session whose agent is producing a turn shows a
  spinner on its tab even when another session or a file is in front — and it stops the moment the turn ends.

## 0.8.0 — 4 October 2026

A git panel and diffs arrive in the browser host, and thinking is readable while it happens.

### New

- **A git panel (browser host).** A right-hand panel — or the full width from its expand button — with the
  uncommitted changes on top and the commit graph below. Scroll the graph to keep loading older commits, back to
  the first one; drag the divider to resize the two sections, and fold either of them from its header.
- **Diff in the file preview.** A changed file opens with a **File / Unified / Split** switch: the unified diff,
  or an old-and-new side by side, syntax-highlighted like the file itself and totalled as *+N −M*. A changed file
  is badged in the Explorer, and the folder that holds one gets a dot.
- **The Explorer keeps up.** It re-reads the working tree on a timer, so a file added or deleted on disk appears
  without a server restart.
- **Thinking is readable while it streams.** A thinking note opens itself and follows its own text, then folds
  back when the answer starts; its star breathes while the note is live.

### Changed

- **Quoted files belong to their session.** A file opened from the `@` picker keeps its own row and shows only
  while that session is in front, read as small coloured chips rather than a second tab bar.

### Fixed

- No stray caret appears below a thinking note while the model reasons.

## 0.7.0 — 4 October 2026

The browser host gets an Explorer, editor tabs and quotable line ranges — the surfaces VS Code already had.

### New

- **Explorer and tabs (browser host).** The sidebar grows a file Explorer, and the chat a tab strip where
  sessions and files sit side by side. Drag the Explorer's top edge to resize it.
- **File preview.** A file opens read-only, line-numbered and highlighted. Drag across the line numbers to pin
  a range (`path:start-end`) to your next message; a range's top and bottom edges are handles you can pull,
  and ranges that touch or overlap coalesce into one chip.
- **A merge is visible.** When two highlights become one, the band throws colourful confetti from the seam and
  a rainbow border spins once around it.
- **Quoted files get their own tab row,** so opening a mentioned file never pushes a session tab aside.

### Changed

- Picking a file in the `@` picker opens it in the preview; clicking a pinned chip re-opens it there, where
  its range can be dragged.

## 0.6.0 — 4 October 2026

The sidebar shows what the agent is working on right now, and looks calmer doing it.

### New

- **An "In progress" section.** Sessions the agent is working in right now are lifted to the top of
  the sidebar — across every project — with a spinner and a line naming the step (*Reading
  about-acme.md*, *Running npm test*). A project filter narrows the section too, and a running
  session is not listed twice.
- **A cleaner sidebar.** Session rows are two lines (title, and time or status), section headings are
  quiet and uppercase, and the spacing is roomier.

### Fixed

- **A session no longer flickers into "In progress" when you open it.** Spawning the agent flipped
  `agentStarting`/`busy` for a beat, which the sidebar read as work; only an actually running turn
  counts now.

## 0.5.0 — 4 October 2026

Tool calls get a calmer default view, with every detail still one click away.

### New

- **A compact tree for tool calls, now the default.** A turn folds into a single summary line —
  *Worked for 6s · 5 actions · 2 thoughts* — with the newest step beneath it and the files that step
  changed hung off it behind a guide line. Every row opens its own input, output and thinking, so
  nothing is lost. The detailed, always-open timeline is still one click away in the toolbar, and the
  choice is remembered between sessions.

### Fixed

- **Elapsed time no longer disappears when a turn settles.** pi reports no duration with a tool
  result, so *Worked for Ns* only ever appeared while the agent was still working; the host now
  measures each tool's duration itself, and the total is shown for finished turns too.

### Improved

- **The thought count is back in the summary** — the compact view no longer drops it, and the
  expanded tree lists the thinking notes it counts.

## 0.4.1 — 4 October 2026

Three fixes surfaced by an unclean start, a restored `~/.pi`, and an honest token count.

### Fixed

- **`morse start` no longer claims a daemon is running when it is gone.** A force-kill
  leaves `~/.morse/server.json` behind, and the OS can hand that pid to an unrelated
  process; the CLI trusted the pid alone, so it reported a running server that was not
  there. It now mints a per-start `instance` token and requires `/api/health` to echo it,
  clearing the stale state instead. `morse stop` also refuses to signal a recycled pid.
- **The setup screen appears on load when `pi` is missing.** The draft probe that fills
  the empty panel's model pickers swallowed the "agent not found" error, so a machine
  with a restored `~/.pi` (old sessions in the sidebar) but no `pi` binary looked healthy
  until the first prompt failed. The missing agent is named as soon as the panel loads,
  and Retry re-probes so a later install is picked up.
- **The Context panel shows `—` for a token count the provider never reported.** pi turns
  a missing reasoning breakdown into `0`, so the panel read as "the model did not think"
  when Ollama or Anthropic simply does not count thinking tokens separately.

## 0.4.0 — 3 October 2026

Prompt templates become first-class in the composer.

### New

- **Prompt templates run from a form.** A template that declares `argument-hint` now opens a modal
  with one field per argument, an *Additional instructions* box appended below the expanded template,
  and a live preview of the exact prompt. Templates with no arguments are sent straight through.
- **Templates stay in sync with the files.** The command palette re-reads `~/.pi/agent/prompts`
  (and a trusted project's `.pi/prompts`) as it opens, so a template added, edited or deleted since
  the session started shows up without restarting pi.

### Fixed

- Clicking a row in the command palette now runs it, exactly like Enter. It used to insert the
  command text and leave it in the composer.

## 0.3.1 — 3 October 2026

### Fixed

- **A sidebar shortcut now reveals the sidebar.** `/` (session search) and `Ctrl+Alt+P` (`⌘⌥P`, project filter)
  opened their field or panel without opening the sidebar that holds it, so on a narrow host they stayed off
  screen until the sidebar was opened by hand.
- **The empty state only promises the ⧉ pin button where it exists.** The pin button needs an editor selection,
  which the browser host does not have, so the startup hint no longer mentions it there.

## 0.3.0 — 3 October 2026

Shortcuts, project filtering, an update notice, and a lighter host. The wire protocol moved to 17, so update both
hosts together: the panel and the host must be the same version.

### New

- **Keyboard shortcuts, with a list that cannot lie.** `Ctrl+Alt+…` (`⌘⌥…` on macOS) starts a session, narrows the
  sidebar to one project, changes the model or the thinking level, and opens the compaction question. `/` jumps to
  the session search, `?` prints every key Morse understands.
- **It says when a newer Morse is out.** The sidebar reads the published version once per load and shows an update
  notice beside the version it beats, with the command that installs it for your host. Turn it off with
  `MORSE_UPDATE_CHECK=0`.
- **Projects get their own control.** A full-width button above the session search opens a searchable project
  filter, so narrowing the sidebar to a project no longer means typing a project name into a box that searches
  session titles.
- **Compaction asks first.** `/compact` and the header button open a confirmation that names what pi will replace,
  with the safe choice focused.
- **A screen for "pi is not installed".** Instead of a spawn error, the panel names the install command and the
  setting or environment variable your host reads. The offline screen names the commands that start and stop the
  host.
- **The sidebar folds away** on a wide layout, and remembers that across reloads.
- **About Morse**, from the sidebar colophon or `/about`: the build and protocol talking to you, and every
  technology the project stands on with its licence.
- **JetBrains Mono ships with the panel** (SIL OFL 1.1), so code and prose look the same on a machine with no
  fonts installed. VS Code still uses your editor font.

### Improved

- **A lighter host, by measurement.** Refreshing the session list went from 624 ms of CPU to 2 ms; one prompt in a
  warm session, from 49% of a core to 2.3%; and streamed prose no longer re-renders the whole answer on every
  token. `docs/DEVELOPMENT.md` has the numbers and the method.
- **One "New session"**, in the sidebar, where the sessions are.
- **Which bundle is talking is visible**, in the panel and in the host log.

### Fixed

- The two pane headers line up again.
- The setup screen names the command a production install actually has.

### Under the hood

- **Both hosts must be updated together** — protocol 17. A mismatched panel is refused with a message instead of
  rendering half a conversation.
- `pi` is still spawned (`pi --mode rpc`) and never imported: what a live session costs is pi's, and
  `MORSE_HOT_SESSIONS` (default 4) caps how many stay alive.

## 0.2.1

- Live selection chip: what you highlight in the editor appears in the composer immediately, with the start and
  end line numbers updating in real time while you drag or re-select. Clicking the chip locks it (it keeps its
  numbers and rides with the next message); a new selection afterwards makes a new live chip. Locked chips are
  sent as `@path:start-end` mentions, and the ⧉ shortcut locks the live preview without a round trip.

## 0.1.0

Initial release.

- Chat sidebar that drives `pi --mode rpc` in the active workspace.
- Streaming answers, thinking blocks and tool cards with input/output.
- Steer, follow-up and abort while the agent is running.
- Model and thinking-level pickers, plus context compaction.
- Project browser: several sessions in several projects at once, activate/close, LRU-hot processes.
- Session list and resume from the pi session directory.
- Pi extension dialogs (select/confirm/input/editor) mapped to VS Code UI.
- Editor selection, active file and open editors attached as prompt context.
