# Morse

Agent-agnostic GUI for coding agents (**OpenCode**, **Antigravity**, **Pi**, **Oh My Pi**, **Command Code**, **Codex**, **Claude Code**, **GitHub Copilot**, **Hermes Agent**, **OpenClaw**) inside **VS Code**, **VSCodium**, and **Antigravity IDE**.

## Features

- **Activity Bar Chat Sidebar** (`morse.chat`) — chat with your coding agents without leaving your editor.
- **Editor Tab Sessions** (`Morse: Open Session in Editor Tab`) — pop any conversation into a full editor tab that restores automatically across reloads.
- **Attach Selection** (`Morse: Attach Selection to Next Prompt`) — send selected code with file path and line range directly into the composer.
- **Multi-Engine Support** — switch between available coding agents (`OpenCode`, `Antigravity`, `Pi`, `Oh My Pi`, `Command Code`, `Codex`, `Claude Code`, `GitHub Copilot`, `Hermes Agent`, `OpenClaw`), models, modes, and thinking levels.
- **Shared Sessions** — sessions are stored in the same `~/.morse` data directory as `morse` web.

## Commands

- `Morse: Open Chat`
- `Morse: New Session`
- `Morse: Open Session in Editor Tab`
- `Morse: Attach Selection to Next Prompt`
- `Morse: Show Log`

## Settings

- `morse.engine`: Preferred default coding engine for new sessions (`""`, `"opencode"`, `"agy"`, `"pi"`, `"omp"`, `"command-code"`, `"codex"`, `"claude"`, `"copilot"`, `"hermes"`, `"openclaw"`).

## Compatibility

Requires VS Code API `^1.96.0` (compatible with Antigravity IDE, VSCodium, and VS Code).
