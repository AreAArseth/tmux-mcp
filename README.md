# Tmux MCP Server

Model Context Protocol server that enables Claude Desktop to interact with and view tmux session content. This integration allows AI assistants to read from, control, and observe your terminal sessions.

## Features

- List and search tmux sessions
- View and navigate tmux windows and panes
- Capture and expose terminal content from any pane
- Execute commands in tmux panes and retrieve results across bash, zsh, fish, and tclsh shells (use it at your own risk ⚠️)
- Create new tmux sessions and windows
- Split panes horizontally or vertically with customizable sizes
- Kill tmux sessions, windows, and panes

Check out this short video to get excited!

</br>

[![youtube video](http://i.ytimg.com/vi/3W0pqRF1RS0/hqdefault.jpg)](https://www.youtube.com/watch?v=3W0pqRF1RS0)

## Prerequisites

- Node.js
- tmux installed and running

## Usage

### Configure Claude Desktop

Add this MCP server to your Claude Desktop configuration:

```json
"mcpServers": {
  "tmux": {
    "command": "npx",
    "args": ["-y", "tmux-mcp"]
  }
}
```

### MCP server options

You can optionally specify the default shell the server should assume when wrapping commands. If unspecified it defaults to `bash`.

```json
"mcpServers": {
  "tmux": {
    "command": "npx",
    "args": ["-y", "tmux-mcp", "--shell-type=fish"]
  }
}
```

The CLI flag only sets the server-wide default. You can still override individual panes (or change the default at runtime) with the `set-shell-type` tool described below. The MCP server needs to know the shell when executing commands so it can wrap and read exit statuses correctly.

### Command log

Commands run through `execute-command` are recorded in a small per-tmux-session log, so you can see what a session is doing (and whether a long command is still running) without guessing from `ps` or `capture-pane`:

```
tail -f <log dir>/<session>.log
```

- Location: `TMUX_MCP_LOG_DIR` if set, otherwise `<os temp dir>/tmux-mcp-<username>/command-logs` (the OS temp dir honours `$TMPDIR`). Point it at a durable location if you want logs to survive temp cleanup. Set it to an empty string or `off` to disable logging. The directory is created with mode `0700` and files with mode `0600`; the resolved directory is printed to stderr at startup. For the default location the per-user `tmux-mcp-<username>` parent must be a real directory (not a symlink) owned by you with no group or other permissions; otherwise logging is refused with one stderr message. A directory set through `TMUX_MCP_LOG_DIR` is not restricted beyond that. Log writes are asynchronous, so a slow log volume does not stall the server.
- One file per tmux session, named `<session>.log` (characters other than letters, digits, `.`, `_` and `-` become `_`, and a short hash of the original name is appended in that case so different sessions never share a file). At about 1 MiB the file is rotated to `<session>.log.1` (then `.2`, `.3`; the oldest is dropped).
- Format: JSON Lines. A `start` record is written when the command is sent and a `finish` record when completion is detected. The `finish` record is written when the server observes completion, which happens when the command's status is checked (`get-command-result` or the command-result resource), so `end` and `durationMs` are detection time. A command with a `start` record and no `finish` record (same `id`) is either still running or has not been checked since it ended. Commands sent with `rawMode` have no completion tracking and only get a `start` record with `"raw":true`; keystroke-only (`noEnter`) calls are not logged.
- Fields: `event` (`start` or `finish`), `id` (command id), `session`, `pane`, `start` and `end` (ISO 8601, `end` only on finish), `durationMs`, `status` (`completed` or `error`), `exit` (exit status, when known), `cmd` (command text, clipped to 2000 chars) and `tail` (last 5 non-empty output lines, each clipped to 500 chars; finish only).

```json
{"event":"finish","id":"5f0c...","session":"worker-1","pane":"%3","start":"2026-12-10T09:00:00.000Z","cmd":"make test","end":"2026-12-10T09:20:12.345Z","durationMs":1212345,"status":"completed","exit":0,"tail":["...","PASS"]}
```

Logging is best-effort: write errors are reported once on stderr and never affect the command, and file rotation is not coordinated between several server processes writing to the same directory.

## Available Resources

- `tmux://sessions` - List all tmux sessions
- `tmux://pane/{paneId}` - View content of a specific tmux pane
- `tmux://command/{commandId}/result` - Results from executed commands

## Available Tools

### Session & Window Management
- `list-sessions` - List all active tmux sessions
- `find-session` - Find tmux sessions by exact name, substring, or regex pattern
- `create-session` - Create a new tmux session
- `kill-session` - Kill a tmux session by ID
- `list-windows` - List windows in a tmux session
- `create-window` - Create a new window in a tmux session
- `kill-window` - Kill a tmux window by ID

### Pane Management
- `list-panes` - List panes in a tmux window
- `capture-pane` - Capture content from a tmux pane (line count accepts a number or numeric string)
- `split-pane` - Split a tmux pane horizontally or vertically
- `kill-pane` - Kill a tmux pane by ID

### Command Execution
- `set-shell-type` - Configure the shell for command execution (bash, zsh, fish, tclsh)
- `execute-command` - Execute a command in a tmux pane
- `get-command-result` - Get the result of an executed command
- `wait-command-completion` - Poll until a command completes or `timeoutMs` (milliseconds, default 10000) expires. A pending answer states the timeout used and shows only the command's own output so far. Unknown parameters (for example `timeout`) are rejected with a hint; every tool validates its parameters strictly.
- `grep-command-output` - Search completed command output using regex
