# Claude Transcript Viewer

A local web viewer for agent transcripts: Claude Code, Codex, Antigravity CLI,
and sessions that exist only in Langfuse. Plain Node.js 18+, no dependencies and
no build step. What it shows and how to set it up: [README.md](README.md).

**This repository is public.** Test fixtures are synthetic. Real transcripts, host
names, keys and emails do not go into code, tests, docs, commits, PRs or screenshots.

## Files

- `server.js`: HTTP server and API routes, loopback only
- `parser.js`: reads local transcripts and turns them into the messages the page shows
- `langfuse.js`: builds the same messages from Langfuse traces
- `public/index.html`: the whole front end (HTML, CSS, JS)
- `test/`: tests; `server-helper.js` starts the real server with an empty home folder
- `dev.sh`: test copy
- `service.sh`, `supervisor.sh`: installed service

## Tests

```bash
npm test                           # all
node --test test/codex.test.js     # one file
```

## Test copy

```bash
./dev.sh start      # start on a free port, print the URL and the log path
./dev.sh restart    # restart after a change (same port while it is free)
./dev.sh stop       # stop it
./dev.sh status     # show whether it is running, its URL, PID and log
```

Each checkout or worktree has its own copy. It shows the real sessions of this
machine. A change in `public/index.html` needs only a page reload, a change in
the `.js` files needs a restart.

## Installed service

`./service.sh install` runs the viewer on port 3939 from the checkout where it was
called. `supervisor.sh` restarts it within a minute after the `HEAD` of that checkout
changes, and pulls the branch itself when `HEAD` has not changed for 5 minutes. So a
merge to `main` goes live on its own.
