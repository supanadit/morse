# Morse

> [!IMPORTANT]
> **Pre-release notice (`rewrite/v1`)**
>
> This branch has **not yet been published or merged into the main branch (`master`)**. It contains the rewrite that will become Morse's **stable v1 release**.
>
> Before merging into `master`, this branch will undergo a thorough, high-precision cleanup and polish pass. Expect refactoring, package/version alignment, and documentation refinements prior to the final v1 release.

Morse is an agent-agnostic GUI for coding agents, available both as a **standalone web app / CLI (`morse`)** and as an **editor extension** for VS Code, VSCodium, and Antigravity IDE. It provides a unified interface across multiple agent CLIs and shares session data locally in `~/.morse`.

> [!NOTE]
> Apologies in advance for the time it takes to reach stable. Even with substantial engineering experience, getting AI to consistently understand and match the expected code quality takes adaptation — so you will see commits along the way that focus on cleaning up and refactoring existing code rather than adding new features.

## Try It Now (Before Release)

Even though this branch is not yet released on `master`, you can build and install Morse locally right away:

> [!WARNING]
> **Not yet rebuilt in `rewrite/v1`:** **SSO**, **multi-user support**, **authentication**, and **bot integrations** have not yet been re-implemented in this branch. Treat this version accordingly if you expose it beyond your local machine.

```bash
git clone -b rewrite/v1 https://github.com/supanadit/morse.git
cd morse
npm install
```

### Standalone Web App / CLI

Build and install the `morse` CLI globally:

```bash
npm run cli:install
morse start --open
```

### Editor Extension (`.vsix`)

Build and package the extension to `dist/morse.vsix`:

```bash
npm run package:ext
```

Then install the generated `.vsix` into your editor:

```bash
# VS Code
code --install-extension dist/morse.vsix

# VSCodium
codium --install-extension dist/morse.vsix

# Antigravity IDE (if the CLI is on your PATH)
antigravity-ide --install-extension dist/morse.vsix
```

You can also install `dist/morse.vsix` directly from any VS Code-compatible editor via the Command Palette: **Extensions: Install from VSIX...**.

### Updating

While this branch has not yet been released, simply pull the latest changes and re-install whichever target you use:

```bash
git pull
npm install

# Re-install the CLI
npm run cli:install

# Or rebuild and re-install the extension
npm run package:ext
code --install-extension dist/morse.vsix
# (replace `code` with `codium`, `antigravity-ide`, etc.)
```

## Supported Engines

Morse is designed to support any coding agent engine. For the initial release, it focuses on popular engines out of the box, and additional engines will be added upon request (feel free to open an issue).

Morse is **ACP-first** — it communicates with coding agents through the [Agent Client Protocol (ACP)](https://agentclientprotocol.com/) whenever possible. When a capability is missing in ACP or better handled natively (such as compaction, session history, quota lookup, or interactive auth/MCP/TUI flows), Morse cleanly falls back to the engine's own CLI/interface with unified, seamless management.

Currently supported engines:

| Engine | ID | ACP Command | Notes |
| --- | --- | --- | --- |
| OpenCode | `opencode` | `opencode acp` | Built into the `opencode` CLI |
| Antigravity | `agy` | `agy acp` | Built into the `agy` CLI |
| Pi | `pi` | `pi-acp` | Requires `pi-acp` bridge + `pi` CLI |
| Oh My Pi | `omp` | `omp acp` | Built into the `omp` CLI |
| Command Code | `command-code` | `command-code acp` | Built into the `command-code` CLI |
| Codex | `codex` | `codex-acp` | Requires `@agentclientprotocol/codex-acp` + `codex` CLI |
| Claude Code | `claude` | `claude-agent-acp` | Requires `@agentclientprotocol/claude-agent-acp` + `claude` CLI |
| GitHub Copilot | `copilot` | `copilot --acp` | Built into the `copilot` CLI |
| Hermes Agent | `hermes` | `hermes acp` | Built into the `hermes` CLI (Python, install with `hermes-agent[acp]`) |
| OpenClaw | `openclaw` | `openclaw acp` | Built into the `openclaw` CLI (requires running Gateway) |

### Extra Setup for Engines That Need an ACP Bridge

Some engines do not speak ACP directly from their main CLI, so installing the main engine alone is **not enough**. Install their ACP bridge package globally as well:

```bash
# Pi (keep the `pi` CLI installed too for native compaction and TUI actions)
npm install -g pi-acp

# Codex (keep the `codex` CLI installed too for login/MCP TUI actions)
npm install -g @agentclientprotocol/codex-acp

# Claude Code (keep the `claude` CLI installed too for native compaction and MCP TUI actions)
npm install -g @agentclientprotocol/claude-agent-acp
```

> Make sure each main CLI (`pi`, `codex`, `claude`) is also authenticated and available on your `PATH`.

If a binary lives outside your `PATH` (Morse also probes common locations such as `~/.opencode/bin`, `~/.local/bin`, `~/.pi/agent/bin`, and `%LOCALAPPDATA%\omp`), you can override it with an environment variable:

- `BINARY_PATH_ACP_OPENCODE`
- `BINARY_PATH_ACP_ANTIGRAVITY`
- `BINARY_PATH_ACP_PI`
- `BINARY_PATH_ACP_OMP`
- `BINARY_PATH_ACP_COMMAND_CODE`
- `BINARY_PATH_ACP_CODEX`
- `BINARY_PATH_ACP_CLAUDE`
- `BINARY_PATH_ACP_COPILOT`
- `BINARY_PATH_ACP_HERMES`
- `BINARY_PATH_ACP_OPENCLAW`

## Highlights

- **Multi-engine sessions** — switch between available coding agents, models, modes, and thinking levels, including mid-session engine switching with compaction fallback.
- **Shared local state** — sessions and logs live in `~/.morse` (configurable via `MORSE_HOME`), shared between the web host and the IDE extension.
- **Web workspace** — session tabs, turn traces and minimap, context usage indicator, command palette, file explorer, code viewer/editor, Markdown editor, Git panel/log with multi-repo support, and integrated terminal.
- **IDE extension** — activity bar chat sidebar (`morse.chat`), editor tab sessions, attach-selection shortcut (`Ctrl+Alt+M` / `Cmd+Alt+M`), and preferred default engine setting (`morse.engine`).
- **Standalone CLI** — daemonized local server with optional LAN binding, health checks, status reporting, and log tailing. `morse stop` parks the listener so live agent turns keep running in the background until `morse start` re-attaches.

## Requirements

- **Node.js** `>= 20.0.0`
- **npm** (`packageManager` is set to `npm@11.20.0`)
- At least one supported coding agent CLI installed locally
- For the editor extension: VS Code API `^1.96.0` (VS Code, VSCodium, or Antigravity IDE)

## Development

Install dependencies from the repository root:

```bash
npm install
```

Common workspace commands:

```bash
# Start backend (NestJS) and frontend (Angular) dev servers together
npm run dev:server

# Watch the extension and web frontend during extension development
npm run dev:ext

# Build all packages
npm run build

# Run tests, linting, and type checks
npm run test
npm run lint
npm run check-types

# Build and package the VS Code extension to dist/morse.vsix
npm run package:ext

# Build @supanadit/morse-web and install the `morse` CLI globally from a packed tarball
npm run cli:install
```

## CLI Usage

Once installed with `npm run cli:install`, run `morse` from your terminal:

```bash
morse start [options]       # Start the daemon, or re-attach to a parked one (alias: serve)
morse stop                  # Stop serving; running sessions keep working in the background
morse stop --all [--force]  # Terminate the daemon and everything it owns
morse restart [options]     # Stop serving, then re-attach on the same sessions
morse status [--json]       # Show the daemon mode, URL and live session census
morse logs [--follow]       # Print or follow ~/.morse/logs/server.log
morse help                  # Show full usage
morse version               # Print CLI version
```

The daemon owns the agent engines, the in-memory sessions, the terminals and the
HTTP listener. `morse stop` only closes the listener: an in-flight agent turn keeps
streaming in the background, and `morse start` re-attaches to it on the same port
without replaying or restarting anything. Terminating the engines is an explicit
`morse stop --all`, which refuses while sessions are running unless `--force` is
passed.

Common options:

- `-p, --port <n>` — server port (defaults to `4399`, or the next free port)
- `--host <addr>` — bind address (defaults to `127.0.0.1`)
- `--lan` — bind `0.0.0.0` for LAN access
- `-f, --foreground` — start, then follow the log (Ctrl-C detaches, it does not stop)
- `--open` — open the browser once the health check passes
- `--all` — terminate instead of parking
- `--force` — interrupt running sessions / replace a running daemon

Re-attaching keeps the daemon's current bind address and port; `MORSE_HOST` and
`MORSE_PORT` are cold-start defaults and only explicit flags move a running surface.

Environment variables:

- `MORSE_HOME` — override the data directory (default: `~/.morse`)
- `MORSE_HOST` / `HOST` — default bind address
- `MORSE_PORT` / `PORT` — default port

## Editor Extension

Extension commands:

- `Morse: Open Chat`
- `Morse: New Session`
- `Morse: Open Session in Editor Tab`
- `Morse: Attach Selection to Next Prompt` (`Ctrl+Alt+M` / `Cmd+Alt+M`)
- `Morse: Show Log`

Configuration:

- `morse.engine` — preferred default coding engine (`""`, `"opencode"`, `"agy"`, `"pi"`, `"omp"`, `"command-code"`, `"codex"`, `"claude"`, `"copilot"`, `"hermes"`, `"openclaw"`). Leave empty to auto-select the first available engine.

## Engineering Workflow

This version is **not** built by vibe coding. Writing code manually from scratch is obsolete — the real engineering work is directing AI to deliver the right behavior and reviewing the result with rigor:

1. **Implement for behavior first** — let AI write the feature, even if the initial code is rough, as long as the behavior matches expectations.
2. **Review with discipline** — carefully audit the diff for correctness, edge cases, and design flaws instead of accepting output blindly.
3. **Refine and tighten** — clean up and reshape the implementation until the codebase is slim, well-structured, and built around solid abstractions, facades, and clear boundaries.

That review-and-refine loop is also what will take this branch from working pre-release code to the stable v1 merge into `master`.

## License

The distributable packages (`morse` and `@supanadit/morse-web`) declare the **MIT** license.
