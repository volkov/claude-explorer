# Claude Transcript Viewer

Local web viewer for Claude Code transcripts from `~/.claude/projects/`, plus
Codex rollouts and Antigravity CLI conversations.

## Features

- Browse all projects and sessions
- Full transcript rendering (messages, thinking, tool calls, results)
- Images are shown inline — screenshots pasted into a prompt and images
  returned by tools (`Read` on a PNG, browser captures, Codex `input_image`
  outputs); click one to view it full size.
- Codex sessions open at `#/codex/<session_id>` from any Codex home on the
  machine: `$CODEX_HOME`, `~/.codex` and the `~/.codex-<login>` folders of other
  logins. A login added while the server runs is found too.
- Codex setup context (plugins, instructions, environment) is labeled System and
  collapsed by default; expand it to inspect the content or its original JSON.
  Several System messages in a row collapse into one line with their count.
- Consecutive tool calls and thinking blocks collapse into a summary; expand any
  group to inspect its calls and results. Expanded details stay open during live updates.
- Subagent runs (`Agent` / `Task` calls and forked skills) stay inside a
  collapsed group but get their own chip on its summary line — description and
  agent type, linking straight to the subagent transcript (dashed when no
  transcript is linked yet, red when the call failed). Inside the group the
  call itself is marked with an accent border.
- The skill body Claude Code injects after a `Skill` call or a typed `/skill`
  command folds to a one-line `Loaded skill <name>`; expand it to read the
  instructions or view the original JSON.
- Long prompts show only their first ~10 lines with a **Show full prompt**
  button; an opened prompt stays open during live updates.
- The reasoning effort (`low` … `max`) is shown next to the model, both in the
  session header and on every assistant message (Claude Code: `perTurnEffort`
  / `effort`; Codex: `turn_context` effort).
- Context usage (`281k/828k ctx`) is shown in the same two places; hover it for
  the token breakdown. Claude Code messages count the input sent to the model,
  Codex ones input + output, against the window recorded in the rollout.
- The session name — set with `/rename` or generated automatically by Claude
  Code — labels the session in the project list (short id dimmed beside it)
  and ends the breadcrumb of an open session, tagged `renamed` or `auto`.
- Navigate from parent session into subagent transcripts (Task/Skill)
- Antigravity CLI (`agy`) conversations: an **Antigravity** card on the home
  page lists every conversation in `~/.gemini/antigravity-cli/brain/` (and the
  desktop app's `~/.gemini/antigravity/brain/`), newest first, with the prompt
  (or title) and the folder it ran in. A conversation opens at
  `#/antigravity/<conversation_id>` and renders like a Claude session: prompt,
  thinking, replies, tool calls (`run_command`, `read_file`, `write_file`,
  `edit_file` use the Bash/Read/Write/Edit views) with their results, model and
  context usage, live updates while it runs, and the `agy --conversation=<id>`
  command to resume it. The context the CLI appends to the prompt (local time,
  model change) is folded as System.
- Agent sessions that exist only in Langfuse (an agent that ran on another
  machine) open like local ones, see [Langfuse sessions](#langfuse-sessions).
- Sessions being written right now show a compact, pulsing "Working" pill in the
  header with the age of the latest message; it stays visible while scrolling.
- Search/filter projects and sessions
- Dark theme

## Usage

```
node server.js
```

Open http://localhost:3939

Set custom port: `PORT=8080 node server.js`

The server listens on loopback only (`127.0.0.1` and `::1`), so other machines
cannot open your transcripts. There is no setting to change that. Requests whose
`Host` is not `localhost` or a loopback address are refused too: otherwise a
website could point its own domain at your machine and read them (DNS rebinding).

### Test copy

To try a change, run a test copy from your checkout or worktree:

```bash
./dev.sh start      # start on a free port, print the URL and the log path
./dev.sh restart    # restart after a change (same port while it is free)
./dev.sh stop       # stop it
./dev.sh status     # show whether it is running, its URL, PID and log
```

Every checkout has its own test copy, independent of the others and of the
[service](#install-as-macos-service-launchd) on port 3939. It shows the same
sessions as the service. Its PID, port and log are in `.dev/`, which git ignores.

## Langfuse sessions

`#/langfuse/<session_id>` shows a session from [Langfuse](https://langfuse.com):
prompts, replies, tool calls with results, model and tokens, with a link to the
session in Langfuse. It reads one trace per turn, tagged `claude-code`, `codex`
or `antigravity`. The links of local sessions (`#/session/…`, `#/codex/…`,
`#/antigravity/…`) open the Langfuse copy when there is no local file. A local
file always wins. With neither, the page says that there is no local transcript
and names the folders it checked.

A turn reaches Langfuse after it ends. Until then the page says that there is no
trace yet, and it opens the session when the first turn arrives. A copy has no
thinking and no subagent transcripts, and it can lack more (cut fields, redacted
secrets, text before tool calls), depending on what the sender leaves out.

This is off until you create `~/.config/claude-explorer/langfuse.json`:

```json
{
  "baseUrl": "https://langfuse.example.com",
  "projectId": "<project ID from the Langfuse URL>",
  "publicKey": "pk-lf-...",
  "userId": "<your user ID in the traces>",
  "secretKeyCommand": ["your-vault-cli", "read", "langfuse-secret-key"]
}
```

- `secretKeyCommand` is a program and its arguments, run without a shell. It must
  print the secret key. It runs on first use, and again if Langfuse stops
  accepting the key. The key stays in the memory of the server: it is not written
  to disk, logged or sent to the browser.
- A Langfuse key can read the traces of everybody in the project. Only sessions
  whose traces all have your `userId` are shown.
- Nothing is written to Langfuse. Changes to the file apply without a restart.
- When the program works in a terminal but is not found by the
  [service](#install-as-macos-service-launchd), give its full path: the service
  has a short `PATH`.

## Supervisor (auto-restart on GitHub changes)

The `supervisor.sh` script monitors the repository for new commits and automatically restarts the server when changes are detected.

```bash
# Default: checks current branch every 60 seconds
./supervisor.sh

# Custom branch and interval
./supervisor.sh -b main -i 30

# Via npm
npm run supervisor
```

Environment variables: `SV_BRANCH`, `SV_INTERVAL`, `SV_CMD`.

The supervisor also restarts the process if it crashes unexpectedly.

## Install as macOS Service (launchd)

Run the viewer as a background service that starts automatically at login.

### Install

```bash
./service.sh install
```

After installation:
- The service starts immediately and will auto-start on every login
- Open http://localhost:3939 in your browser
- The supervisor monitors the repo for updates and restarts the server automatically

Custom port:

```bash
PORT=8080 ./service.sh install
```

### Status

```bash
./service.sh status
```

Shows whether the service is running, its PID, port, and log file locations.

### Logs

```bash
./service.sh logs
```

Tails the service stderr log. Log files are stored at:
- `~/Library/Logs/claude-transcript-viewer.stdout.log`
- `~/Library/Logs/claude-transcript-viewer.stderr.log`

### Uninstall

```bash
./service.sh uninstall
```

Stops the service and removes the launchd plist. Log files are preserved.

### How it works

`service.sh install` creates a launchd plist at `~/Library/LaunchAgents/com.claude-transcript-viewer.plist` that runs `supervisor.sh` as a background daemon.

Key properties:
- **RunAtLoad** — starts at login
- **KeepAlive (SuccessfulExit: false)** — launchd restarts the supervisor if it crashes (exit code != 0)
- **ThrottleInterval: 10** — minimum 10 seconds between restarts
- Logs go to `~/Library/Logs/`

The chain is: **launchd** -> `supervisor.sh` -> `node server.js`. The supervisor handles code updates and graceful restarts, while launchd ensures the supervisor itself stays alive.

### Manual launchctl commands

```bash
# Stop the service
launchctl unload ~/Library/LaunchAgents/com.claude-transcript-viewer.plist

# Start the service
launchctl load ~/Library/LaunchAgents/com.claude-transcript-viewer.plist

# Check if loaded
launchctl list | grep claude-transcript-viewer
```

## Requirements

- **Node.js 18+**, zero npm dependencies
- **macOS** for launchd service installation (the viewer itself works on any OS)
