#!/usr/bin/env bash
#
# dev.sh — run a test copy of the viewer from this checkout or worktree.
#
# Usage:
#   ./dev.sh start      # Start on a free port, print the URL and the log path
#   ./dev.sh restart    # Restart after a change (same port while it is free)
#   ./dev.sh stop       # Stop it
#   ./dev.sh status     # Show whether it is running
#
# Each checkout has one copy of its own. Its state is in .dev/ (not in git).

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
STATE_DIR="${SCRIPT_DIR}/.dev"
STATE="${STATE_DIR}/state"   # three lines: PID, port, start time of the process
LOG="${STATE_DIR}/server.log"

PID="" PORT="" STARTED=""
if [ -f "$STATE" ]; then
  { read -r PID; read -r PORT; read -r STARTED; } < "$STATE" || true
fi

# ── Helpers ────────────────────────────────────────────────────────────
log() { echo "$*"; }

started_at() {
  { LC_ALL=C TZ=UTC ps -o lstart= -p "$1" 2>/dev/null || true; } | xargs
}

# A PID can be reused after a crash or a reboot, the pair with the start time cannot.
is_running() {
  [ -n "$PID" ] && [ -n "$STARTED" ] && [ "$(started_at "$PID")" = "$STARTED" ]
}

answers() {
  curl -s -o /dev/null --noproxy '*' --max-time 2 "http://localhost:${PORT}/"
}

# The previous port if nothing listens there now, else a random one. The range
# is below the ports macOS gives to outgoing connections.
pick_port() {
  local port="$1"
  while [ -z "$port" ] || nc -z localhost "$port" &>/dev/null; do
    port=$((20000 + RANDOM % 20000))
  done
  echo "$port"
}

print_details() {
  log "  URL: http://localhost:${PORT}/"
  log "  PID: $PID"
  log "  Log: $LOG"
}

# ── Commands ───────────────────────────────────────────────────────────
do_start() {
  if is_running; then
    log "Test copy is already running"
    print_details
    return
  fi

  # `node` can be a shim (Volta) that runs the real one as a child, and stop
  # would end only the shim. So start the real one.
  local node
  node="$(node -p process.execPath)"

  mkdir -p "$STATE_DIR"
  PORT="$(pick_port "$PORT")"
  PORT="$PORT" nohup "$node" "${SCRIPT_DIR}/server.js" </dev/null >"$LOG" 2>&1 &
  PID=$!
  STARTED="$(started_at "$PID")"
  printf '%s\n' "$PID" "$PORT" "$STARTED" > "$STATE"

  local deadline=$((SECONDS + 10))
  while is_running && [ "$SECONDS" -lt "$deadline" ]; do
    if answers; then
      log "Test copy started"
      print_details
      return
    fi
    sleep 0.2
  done

  echo "Error: the test copy did not start. End of $LOG:" >&2
  tail -n 20 "$LOG" >&2
  if is_running; then do_stop >&2; fi
  exit 1
}

do_stop() {
  if ! is_running; then
    log "Test copy is not running"
    return
  fi

  local signal
  for signal in TERM KILL; do
    kill -s "$signal" "$PID" 2>/dev/null || true
    for _ in $(seq 1 25); do
      if ! is_running; then
        log "Test copy stopped (PID $PID)"
        return
      fi
      sleep 0.2
    done
  done
  echo "Error: PID $PID did not stop" >&2
  exit 1
}

do_status() {
  if ! is_running; then
    log "Test copy is not running"
  elif answers; then
    log "Test copy is running"
    print_details
  else
    log "Test copy is running but does not answer"
    print_details
  fi
}

# ── Main ───────────────────────────────────────────────────────────────
case "${1:-}" in
  start)   do_start ;;
  restart) do_stop; do_start ;;
  stop)    do_stop ;;
  status)  do_status ;;
  *)
    echo "Usage: $0 {start|restart|stop|status}"
    echo ""
    echo "Commands:"
    echo "  start    Start a test copy of this checkout on a free port"
    echo "  restart  Restart it after a change"
    echo "  stop     Stop it"
    echo "  status   Show whether it is running, its URL, PID and log"
    exit 1
    ;;
esac
