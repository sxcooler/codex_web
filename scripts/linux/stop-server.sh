#!/usr/bin/env bash
source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"
[[ $# == 0 ]] || fail 'Usage: bash scripts/linux/stop-server.sh'
check_node
if [[ -f "$data/server-control.json" ]]; then "$node" "$repo/scripts/server-control.ts" --stop; fi
if command -v systemctl >/dev/null && systemctl --user is-active --quiet "$unit" 2>/dev/null; then
  [[ $(systemctl --user show "$unit" -p FragmentPath --value) == "$unit_file" ]] && grep -Fxq -- "$marker" "$unit_file" || fail 'The systemd unit belongs to another workspace.'
  [[ -f "$data/server.pid" ]] || fail 'The active systemd unit has no verified server PID record.'
  unit_pid=$(systemctl --user show "$unit" -p MainPID --value)
fi
[[ -f "$data/server.pid" ]] || { printf 'No managed Web process.\n'; exit 0; }
read -r pid tick extra < "$data/server.pid"
[[ $pid =~ ^[0-9]+$ && $pid -gt 1 && $tick =~ ^[0-9]+$ && -z $extra ]] || fail 'Invalid PID record; nothing was stopped.'
[[ -z ${unit_pid:-} || $unit_pid == "$pid" ]] || fail 'The systemd main PID changed; nothing was stopped.'
[[ -d /proc/$pid ]] || { rm -- "$data/server.pid"; printf 'Web already stopped.\n'; exit 0; }
[[ -O /proc/$pid && $(start_tick "$pid") == "$tick" ]] || fail 'PID identity changed; nothing was stopped.'
mapfile -d '' -t args < "/proc/$pid/cmdline"
[[ $(readlink -f "/proc/$pid/cwd") == "$repo" && (
  ( ${#args[@]} == 2 && ${args[1]} == "$entry" ) ||
  ( ( ${#args[@]} == 4 || ( ${#args[@]} == 5 && ${args[4]} == --diagnostics ) ) &&
    ${args[1]} == --report-exclude-env && ${args[2]} == --report-exclude-network && ${args[3]} == "$entry" )
) ]] || fail 'PID is not this workspace Web server; nothing was stopped.'
kill -TERM "$pid"
# Only the Web process can accept shutdown after the final activity check.
for ((i=0; i<550; i++)); do
  if [[ ! -d /proc/$pid ]] || [[ $(start_tick "$pid" || true) != "$tick" ]]; then
    rm -- "$data/server.pid"
    printf 'Stopped this workspace Web server.\n'
    exit 0
  fi
  sleep 0.1
done
fail 'Web did not exit after the guarded stop request; check active work and service logs.'
