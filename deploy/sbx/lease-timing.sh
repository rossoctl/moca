# shellcheck shell=bash
# deploy/sbx/lease-timing.sh -- sourced by deploy/sbx/setup.sh and deploy/sbx/install-host.sh.
# Not executable on its own.

# LEASE_TIMING_RULE: the rules, for the refusal messages.
# shellcheck disable=SC2034 # used by the scripts that source this file
LEASE_TIMING_RULE='after_turn:<s> or after_turn:off, with optional in_turn:<s> and waiting:<s>, comma-separated, each once, 1-86400 s'

# valid_lease_timing VALUE: microvm-worker's SH_LEASE_TIMING rules (vmpool.ParseLeaseTiming).
valid_lease_timing() {
  local part key val seen=' ' parts
  [[ "$1" != *',' ]] || return 1
  IFS=',' read -ra parts <<<"$1"
  for part in "${parts[@]}"; do
    key="${part%%:*}" val="${part#*:}"
    [[ "$part" == *:* && " in_turn after_turn waiting " == *" $key "* ]] || return 1
    [[ "$seen" != *" $key "* ]] || return 1
    seen+="$key "
    [[ "$key" == after_turn && "$val" == off ]] && continue
    [[ "$val" =~ ^[1-9][0-9]{0,4}$ ]] && ((val <= 86400)) || return 1
  done
  [[ "$seen" == *' after_turn '* ]]
}
