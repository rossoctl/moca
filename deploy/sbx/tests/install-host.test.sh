#!/usr/bin/env bash
# Tests for deploy/sbx/install-host.sh with systemctl and journalctl mocked: what it writes, that
# two workers never share a slice, jail or workspace root (SBX0 §8.2), that --uninstall leaves
# workspace data alone, and that moca-egress is installed and wired beside the worker (#623).
set -euo pipefail
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
# Short: the worker's jail path must fit a Unix socket (install-host.sh checks it), and macOS's
# default temp directory is too long for that.
TMP="$(mktemp -d /tmp/ih.XXXX)"
# The reaper's tests below leave live `sleep`s in fake cgroup.procs files on a failure: end them too.
trap 'cat "$TMP"/cgroup/*/*/*/cgroup.procs 2>/dev/null | while read -r p; do kill -KILL "$p" 2>/dev/null || true; done; rm -rf "$TMP"' EXIT
export MOCK_LOG="$TMP/mock.log" MOCK_ENABLED_DIR="$TMP/enabled"
mkdir -p "$TMP/bin" "$MOCK_ENABLED_DIR"
fail() { echo "FAIL: $*" >&2; [[ -f "$TMP/out" ]] && sed 's/^/  | /' "$TMP/out" >&2; exit 1; }
pass() { echo "ok - $*"; }

cat >"$TMP/bin/systemctl" <<'MOCK'
#!/usr/bin/env bash
printf 'systemctl %s\n' "$*" >>"$MOCK_LOG"
# MOCK_SYSTEMCTL_FAIL: the one call (its exact arguments) that fails, with MOCK_SYSTEMCTL_FAIL_RC (default 1).
[[ -z "${MOCK_SYSTEMCTL_FAIL:-}" || "$*" != "$MOCK_SYSTEMCTL_FAIL" ]] || { echo "mock systemctl: $* failed" >&2; exit "${MOCK_SYSTEMCTL_FAIL_RC:-1}"; }
# MOCK_ACTIVE_STATE is every unit's ActiveState (show -p ActiveState); other shows answer an InvocationID.
# MOCK_MAINPID_DIR/<unit> is that unit's MainPID (show -p MainPID --value); none answers 0.
[[ "$1" == show && "$*" == *MainPID* ]] && { cat "${MOCK_MAINPID_DIR:-/nonexistent}/${!#}" 2>/dev/null || echo 0; exit 0; }
[[ "$1" == show ]] && { [[ "$*" == *ActiveState* ]] && { echo "${MOCK_ACTIVE_STATE:-inactive}"; exit 0; }; echo "InvocationID=abc123"; exit 0; }
# enable and disable keep each unit's boot state as a file in MOCK_ENABLED_DIR (the unit is the last
# argument: `disable --now UNIT` too), so a test can check what a re-install leaves enabled.
case "$1" in
enable) touch "$MOCK_ENABLED_DIR/${!#}" ;;
disable) rm -f "$MOCK_ENABLED_DIR/${!#}" ;;
esac
# MOCK_BUILD_SCOPES: the active units `list-units` answers, one per word, as systemd's --plain
# --no-legend lines (unit, load, active, sub, description); unset, none.
[[ "$1" == list-units ]] && { for u in ${MOCK_BUILD_SCOPES:-}; do printf '%s loaded active running [systemd-run] build\n' "$u"; done; exit 0; }
# MOCK_ACTIVE_RC is every unit's is-active answer; MOCK_EGRESS_ACTIVE_RC overrides moca-egress's.
[[ "$1" == is-active ]] && { [[ "$3" == moca-egress.service ]] && exit "${MOCK_EGRESS_ACTIVE_RC:-${MOCK_ACTIVE_RC:-0}}"; exit "${MOCK_ACTIVE_RC:-0}"; }
exit 0
MOCK
# journalctl: MOCK_JOURNAL_DIR holds the whole journal as the Nth look sees it (files 1, 2, ...;
# the last one keeps being served), so a test can script the worker's log growing between looks.
cat >"$TMP/bin/journalctl" <<'MOCK'
#!/usr/bin/env bash
printf 'journalctl %s\n' "$*" >>"$MOCK_LOG"
if [[ -n "${MOCK_JOURNAL_DIR:-}" ]]; then
  n=$(($(cat "$MOCK_JOURNAL_DIR/count" 2>/dev/null || echo 0) + 1))
  echo "$n" >"$MOCK_JOURNAL_DIR/count"
  while ((n > 1)) && [[ ! -f "$MOCK_JOURNAL_DIR/$n" ]]; do n=$((n - 1)); done
  cat "$MOCK_JOURNAL_DIR/$n"
  exit 0
fi
[[ -n "${MOCK_NO_ATTACH:-}" ]] || echo 'microvm-worker: attached, serving execs'
MOCK
# findmnt: MOCK_FINDMNT_MAJMIN is the MAJ:MIN of every path; unset, nothing is mounted, so the
# read-ahead is skipped with a warning (the blocks before the read-ahead one never touch it).
cat >"$TMP/bin/findmnt" <<'MOCK'
#!/usr/bin/env bash
printf 'findmnt %s\n' "$*" >>"$MOCK_LOG"
[[ -n "${MOCK_FINDMNT_MAJMIN:-}" ]] || exit 1
echo "$MOCK_FINDMNT_MAJMIN"
MOCK
chmod +x "$TMP/bin/systemctl" "$TMP/bin/journalctl" "$TMP/bin/findmnt"
export PATH="$TMP/bin:$PATH" SBX_UNIT_DIR="$TMP/units" SBX_ENV_DIR="$TMP/etc" SBX_SRV="$TMP/srv"
export SBX_SYSFS="$TMP/sys" # the read-ahead's sysfs, faked in its block
export SBX_CGROUP_ROOT="$TMP/cg-host" # the busy-worker check's cgroup tree, faked in its block
export SBX_SKIP_ROOT_CHECK=1 SBX_ATTACH_TIMEOUT=2 SBX_ATTACH_SETTLE=1 SBX_LIBEXEC_DIR="$TMP/libexec"
INSTALL="$SRC/deploy/sbx/install-host.sh"
# A snapshot as build-snapshot.sh writes it, as far as install-host.sh reads one: its guest RAM and,
# when given, its workspace drive (workspace_mb; a snapshot built before the field has none).
snap() {
  mkdir -p "$SBX_SRV/snapshots/$1"
  printf '{\n  "hash": "x",\n  "guest_ram_mb": %s%s\n}\n' "${2:-256}" "${3:+,
  \"workspace_mb\": $3}" >"$SBX_SRV/snapshots/$1/manifest.json"
}
snap default
snap py312
# moca-egress is the operator's binary, and the worker waits for its control socket: fake both, so
# every install below passes the binary check and the socket wait. A socket FILE is all `-S` tests.
export SBX_BIN_DIR="$TMP/usrbin" MOCA_EGRESS_SOCKET="$TMP/run/control.sock" MOCA_EGRESS_READY_TIMEOUT=2
mkdir -p "$SBX_BIN_DIR" "$TMP/run"
fake_egress() { : >"$SBX_BIN_DIR/moca-egress"; chmod +x "$SBX_BIN_DIR/moca-egress"; }
export SBX_WORKER_BIN="$SBX_BIN_DIR/microvm-worker"
# It names SH_LEASE_TIMING, as a worker that takes SH_LEASE_HINTS=on does.
echo SH_LEASE_TIMING >"$SBX_WORKER_BIN"; chmod +x "$SBX_WORKER_BIN"
fake_socket() { rm -f "$MOCA_EGRESS_SOCKET"; python3 -c 'import socket,sys; s=socket.socket(socket.AF_UNIX); s.bind(sys.argv[1])' "$MOCA_EGRESS_SOCKET"; }
fake_egress
fake_socket

bundle() { # bundle ID [EXTRA_LINES]: a worker bundle as setup.sh writes it, plus EXTRA_LINES
  local d="$TMP/bundles/$1"
  mkdir -p "$d"
  printf 'RELAY_ADDR=sbx-attach.apps.example.invalid:443\nRELAY_TLS=true\nSANDBOX_ID=%s\nSANDBOX_TOKEN=%s\n%s' \
    "$1" "$(printf '%064d' 7)" "${2-$'SH_WORKSPACE_IDLE=216h\nSH_WORKSPACE_IMAGE_MB=2048\nSH_LEASE_IDLE_CEILING_S=1800\n'}" >"$d/worker.env"
  printf -- '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n' >"$d/relay-ca.crt"
  echo "$d"
}

# Refusals
! bash "$INSTALL" "$(bundle sbx_default)" >"$TMP/out" 2>&1 || fail 'installed without --snapshot'
! bash "$INSTALL" "$(bundle sbx_default)" --snapshot missing >"$TMP/out" 2>&1 || fail 'installed a missing snapshot'
grep -q 'no snapshot' "$TMP/out" || fail 'missing-snapshot refusal does not say why'
b="$(bundle sbx_bad)"; sed -i.bak 's/^SANDBOX_TOKEN=.*/SANDBOX_TOKEN=short/' "$b/worker.env"
! bash "$INSTALL" "$b" --snapshot default >"$TMP/out" 2>&1 || fail 'accepted a malformed token'
! grep -q 'short' "$TMP/out" || fail 'the refusal printed the token value'
# The worker id probe is reserved: its slice, sbx.slice/sbx-probe.slice, is the host agent's copy
# probe's. Refused, naming the slice, before systemd is touched; --uninstall probe too.
: >"$MOCK_LOG"
! bash "$INSTALL" "$(bundle probe)" --snapshot default >"$TMP/out" 2>&1 || fail 'installed a worker with the reserved id probe'
grep -q 'sbx.slice/sbx-probe.slice' "$TMP/out" || fail 'the refusal of worker id probe does not name the probe slice'
! grep -q systemctl "$MOCK_LOG" || fail 'touched systemd before refusing worker id probe'
! bash "$INSTALL" --uninstall probe >"$TMP/out" 2>&1 || fail 'uninstalled the reserved worker id probe'
grep -q 'sbx-probe.slice' "$TMP/out" || fail 'the --uninstall refusal of probe does not name the probe slice'
for extra in 'SH_WORKSPACE_IDLE=9d' 'SH_WORKSPACE_IDLE=0h' \
  'SH_LEASE_IDLE_CEILING_S=30m' 'SH_LEASE_IDLE_CEILING_S=1.5' 'SH_LEASE_IDLE_CEILING_S=0' 'SH_LEASE_IDLE_CEILING_S=299' 'SH_LEASE_IDLE_CEILING_S=86401' 'SH_LEASE_IDLE_CEILING_S= ' \
  'SH_LEASE_CACHE_DROP_S=30s' 'SH_LEASE_CACHE_DROP_S=-1' 'SH_LEASE_CACHE_DROP_S=030' 'SH_LEASE_CACHE_DROP_S=86401' 'SH_LEASE_CACHE_DROP_S= ' \
  'SH_LEASE_CACHE_DROP_CEILING_S=0' 'SH_LEASE_CACHE_DROP_CEILING_S=29' 'SH_LEASE_CACHE_DROP_CEILING_S=060' 'SH_LEASE_CACHE_DROP_CEILING_S=86401' 'SH_LEASE_CACHE_DROP_CEILING_S= ' \
  'SH_LEASE_FPR_ORDER=11' 'SH_LEASE_FPR_ORDER=-1' 'SH_LEASE_FPR_ORDER=04' 'SH_LEASE_FPR_ORDER=4.5' 'SH_LEASE_FPR_ORDER=Kernel' 'SH_LEASE_FPR_ORDER= ' 'SH_LEASE_FPR_ORDER=' \
  'SH_LEASE_HINTS=On' 'SH_LEASE_HINTS=Shadow' 'SH_LEASE_HINTS=1' 'SH_LEASE_HINTS= ' 'SH_LEASE_HINTS=' \
  'SH_LEASE_TIMING=' 'SH_LEASE_TIMING=waiting:120' 'SH_LEASE_TIMING=after_turn:0' 'SH_LEASE_TIMING=after_turn:86401' \
  'SH_LEASE_TIMING=after_turn:60,' 'SH_LEASE_TIMING=after_turn:60,after_turn:61' 'SH_LEASE_TIMING=after_turn:60,in_turn:off' \
  'SH_LEASE_TIMING=after_turn:60,idle:30' 'SH_LEASE_TIMING=after_turn:60;waiting:120' \
  'SH_WORKER_SELF_FENCE_SECONDS=' 'SH_WORKER_SELF_FENCE_SECONDS=0' 'SH_WORKER_SELF_FENCE_SECONDS=1m' 'SH_WORKER_SELF_FENCE_SECONDS=060' \
  'SH_WORKER_SELF_FENCE_SECONDS=-3' 'SH_WORKER_SELF_FENCE_SECONDS=+60' 'SH_WORKER_SELF_FENCE_SECONDS=9223372037' 'SH_WORKER_SELF_FENCE_SECONDS= ' \
  'SH_EXEC_FSYNC_SECONDS=' 'SH_EXEC_FSYNC_SECONDS=0' 'SH_EXEC_FSYNC_SECONDS=1.5' 'SH_EXEC_FSYNC_SECONDS=99999999999999999' \
  'SH_RELAY_LIVENESS=' 'SH_RELAY_LIVENESS=2' 'SH_RELAY_LIVENESS=true' 'SH_RELAY_LIVENESS=01' 'SH_RELAY_LIVENESS= '; do
  : >"$MOCK_LOG"
  # The bad line last: env_value takes the last one, so it overrides the valid idle before it.
  ! bash "$INSTALL" "$(bundle sbx_bad $'SH_WORKSPACE_IDLE=216h\n'"$extra"$'\n')" --snapshot default >"$TMP/out" 2>&1 || fail "accepted $extra"
  grep -q "${extra%%=*} in" "$TMP/out" || fail "the $extra refusal does not name the setting"
  ! grep -q systemctl "$MOCK_LOG" || fail "touched systemd before refusing $extra"
done
# A bundle with no SH_WORKSPACE_IDLE predates 1b's rule (idle = lifetime + 2 days): refused, not defaulted.
: >"$MOCK_LOG"
! bash "$INSTALL" "$(bundle sbx_bad $'SH_WORKSPACE_IMAGE_MB=2048\n')" --snapshot default >"$TMP/out" 2>&1 || fail 'accepted a bundle with no SH_WORKSPACE_IDLE'
grep -q 'SH_WORKSPACE_IDLE' "$TMP/out" && grep -q 'deploy/sbx/setup.sh' "$TMP/out" ||
  fail 'the missing-idle refusal does not name SH_WORKSPACE_IDLE and setup.sh'
! grep -q systemctl "$MOCK_LOG" || fail 'touched systemd before refusing a bundle with no SH_WORKSPACE_IDLE'
# setup.sh's cap (review #4569829097): the ceiling's refusal names the 300-86400 range.
! bash "$INSTALL" "$(bundle sbx_bad $'SH_WORKSPACE_IDLE=216h\nSH_LEASE_IDLE_CEILING_S=86401\n')" --snapshot default >"$TMP/out" 2>&1 ||
  fail 'accepted a ceiling above 86400 s'
grep -q 'SH_LEASE_IDLE_CEILING_S in .* must be a whole number of seconds, 300-86400' "$TMP/out" ||
  fail "the ceiling refusal does not name 300-86400: $(cat "$TMP/out")"
! bash "$INSTALL" "$(bundle sbx_bad $'SH_WORKSPACE_IDLE=216h\nSH_LEASE_CACHE_DROP_S=86401\n')" --snapshot default >"$TMP/out" 2>&1 ||
  fail 'accepted a cache drop above 86400 s'
grep -q 'SH_LEASE_CACHE_DROP_S in .* must be a whole number of seconds, 0 (off) to 86400' "$TMP/out" ||
  fail "the cache drop refusal does not name 0-86400: $(cat "$TMP/out")"
! bash "$INSTALL" "$(bundle sbx_bad $'SH_WORKSPACE_IDLE=216h\nSH_LEASE_CACHE_DROP_CEILING_S=29\n')" --snapshot default >"$TMP/out" 2>&1 ||
  fail 'accepted a cache drop ceiling below 30 s'
grep -q 'SH_LEASE_CACHE_DROP_CEILING_S in .* must be a whole number of seconds, 30-86400' "$TMP/out" ||
  fail "the cache drop ceiling refusal does not name 30-86400: $(cat "$TMP/out")"
pass 'refuses a missing snapshot, a missing --snapshot, a malformed token (without printing it), a missing or bad idle, a bad or too large (#907) image size, idle ceiling, cache drop, cache drop ceiling, page order or fence term'

# py312 has a template record (template-build.sh's); default has none.
mkdir -p "$SBX_SRV/templates" && printf '{\n  "schema": "moca-sbx-template/1",\n  "id": "py312",\n  "worker": "sbx_py312"\n}\n' >"$SBX_SRV/templates/py312.json"
bash "$INSTALL" "$(bundle sbx_default)" --snapshot default >"$TMP/out" 2>&1 || fail 'install sbx_default'
bash "$INSTALL" "$(bundle sbx_py312 $'SH_WORKSPACE_IDLE=240h\nSH_WORKSPACE_IMAGE_MB=1536\nSH_LEASE_IDLE_CEILING_S=3600\nSH_LEASE_CACHE_DROP_S=0\nSH_LEASE_CACHE_DROP_CEILING_S=600\nSH_LEASE_FPR_ORDER=kernel\nSH_LEASE_HINTS=on\nSH_LEASE_TIMING=after_turn:60,waiting:120\nSH_WORKER_SELF_FENCE_SECONDS=90\nSH_EXEC_FSYNC_SECONDS=9223372036\nSH_RELAY_LIVENESS=1\n')" --snapshot py312 --budget-mb 8192 \
  >"$TMP/out" 2>&1 || fail 'install sbx_py312'

A="$SBX_ENV_DIR/workers/sbx_default.env" B="$SBX_ENV_DIR/workers/sbx_py312.env"
for f in "$A" "$B"; do
  [[ "$(stat -c %a "$f" 2>/dev/null || stat -f %Lp "$f")" == 600 ]] || fail "$f is not 0600"
  grep -qx 'RELAY_TLS=true' "$f" || fail "$f: RELAY_TLS"
done
grep -qx 'SH_WORKSPACE_IDLE=216h' "$A" || fail "$A: SH_WORKSPACE_IDLE is not the bundle's 216h"
grep -qx 'SH_WORKSPACE_IMAGE_MB=2048' "$A" || fail "$A: SH_WORKSPACE_IMAGE_MB is not snapshot default's 2048"
grep -qx 'SH_WORKSPACE_IDLE=240h' "$B" || fail "$B: SH_WORKSPACE_IDLE is not the bundle's 240h"
# The bundle's 1536 is not used: the image is the snapshot's drive (py312 records none: 2048).
grep -qx 'SH_WORKSPACE_IMAGE_MB=2048' "$B" || fail "$B: SH_WORKSPACE_IMAGE_MB is not snapshot py312's 2048"
grep -q 'SH_WORKSPACE_IMAGE_MB in .* (1536) is not used' "$TMP/out" || fail "the bundle's 1536 was dropped without saying so: $(cat "$TMP/out")"
grep -qx 'SH_LEASE_IDLE_CEILING_S=1800' "$A" || fail "$A: SH_LEASE_IDLE_CEILING_S is not the bundle's 1800"
grep -qx 'SH_LEASE_IDLE_CEILING_S=3600' "$B" || fail "$B: SH_LEASE_IDLE_CEILING_S is not the bundle's 3600"
[[ "$(grep -c '^SH_LEASE_IDLE_CEILING_S=' "$B")" == 1 ]] || fail "$B: SH_LEASE_IDLE_CEILING_S written twice"
grep -qx 'SH_LEASE_CACHE_DROP_S=30' "$A" || fail "$A: SH_LEASE_CACHE_DROP_S is not the 30 default"
grep -qx 'SH_LEASE_CACHE_DROP_S=0' "$B" || fail "$B: SH_LEASE_CACHE_DROP_S is not the bundle's 0"
[[ "$(grep -c '^SH_LEASE_CACHE_DROP_S=' "$B")" == 1 ]] || fail "$B: SH_LEASE_CACHE_DROP_S written twice"
grep -qx 'SH_LEASE_CACHE_DROP_CEILING_S=1800' "$A" || fail "$A: SH_LEASE_CACHE_DROP_CEILING_S is not the 1800 default"
grep -qx 'SH_LEASE_CACHE_DROP_CEILING_S=600' "$B" || fail "$B: SH_LEASE_CACHE_DROP_CEILING_S is not the bundle's 600"
[[ "$(grep -c '^SH_LEASE_CACHE_DROP_CEILING_S=' "$B")" == 1 ]] || fail "$B: SH_LEASE_CACHE_DROP_CEILING_S written twice"
grep -qx 'SH_LEASE_FPR_ORDER=4' "$A" || fail "$A: SH_LEASE_FPR_ORDER is not the 4 default"
grep -qx 'SH_LEASE_FPR_ORDER=kernel' "$B" || fail "$B: SH_LEASE_FPR_ORDER is not the bundle's kernel"
[[ "$(grep -c '^SH_LEASE_FPR_ORDER=' "$B")" == 1 ]] || fail "$B: SH_LEASE_FPR_ORDER written twice"
grep -qx 'SH_LEASE_HINTS=off' "$A" || fail "$A: SH_LEASE_HINTS is not the off default"
grep -qx 'SH_LEASE_HINTS=on' "$B" || fail "$B: SH_LEASE_HINTS is not the bundle's on"
[[ "$(grep -c '^SH_LEASE_HINTS=' "$B")" == 1 ]] || fail "$B: SH_LEASE_HINTS written twice"
! grep -q '^SH_LEASE_TIMING=' "$A" || fail "$A: SH_LEASE_TIMING written without one in the bundle"
grep -qx 'SH_LEASE_TIMING=after_turn:60,waiting:120' "$B" || fail "$B: SH_LEASE_TIMING is not the bundle's"
# The fence terms (host failover): the bundle's when set (the largest value the worker takes too),
# none otherwise, so the worker keeps its defaults.
! grep -q '^SH_WORKER_SELF_FENCE_SECONDS=\|^SH_EXEC_FSYNC_SECONDS=' "$A" || fail "$A: a fence term written without one in the bundle"
[[ "$(grep -c '^SH_WORKER_SELF_FENCE_SECONDS=90$' "$B")" == 1 ]] || fail "$B: SH_WORKER_SELF_FENCE_SECONDS is not the bundle's 90, once"
[[ "$(grep -c '^SH_EXEC_FSYNC_SECONDS=9223372036$' "$B")" == 1 ]] || fail "$B: SH_EXEC_FSYNC_SECONDS is not the bundle's, once"
# SH_RELAY_LIVENESS likewise (host failover §6.4): the bundle's when set, else none (off).
! grep -q '^SH_RELAY_LIVENESS=' "$A" || fail "$A: SH_RELAY_LIVENESS written without one in the bundle"
[[ "$(grep -c '^SH_RELAY_LIVENESS=1$' "$B")" == 1 ]] || fail "$B: SH_RELAY_LIVENESS is not the bundle's 1, once"
[[ "$(grep -c '^SH_WORKSPACE_IDLE=' "$B")" == 1 ]] || fail "$B: SH_WORKSPACE_IDLE written twice"
grep -qx 'SH_SNAPSHOT_IMAGE=py312' "$B" || fail 'snapshot not set'
grep -qx 'SH_MAX_COMMITTED_MB=8192' "$B" || fail 'budget not set'
for k in SH_PARENT_CGROUP SH_CHROOT_BASE SH_WORKSPACE_ROOT; do
  va="$(grep "^$k=" "$A" | cut -d= -f2-)" vb="$(grep "^$k=" "$B" | cut -d= -f2-)"
  [[ -n "$va" && "$va" != "$vb" ]] || fail "$k is shared between workers ($va)"
done
grep -qx 'SH_PARENT_CGROUP=sbx.slice/sbx-sbx_py312.slice' "$B" || fail 'parent cgroup is not the worker slice'
grep -qx "SH_TEMPLATE_RECORD=$SBX_SRV/templates/py312.json" "$B" || fail "$B: SH_TEMPLATE_RECORD does not name the snapshot's record"
! grep -q '^SH_TEMPLATE_RECORD=' "$A" || fail "$A: SH_TEMPLATE_RECORD set with no record"
grep -qx 'SANDBOX_TEMPLATE=py312' "$B" || fail "$B: SANDBOX_TEMPLATE is not the record's id"
! grep -q '^SANDBOX_TEMPLATE=' "$A" || fail "$A: SANDBOX_TEMPLATE set with no record"
grep -qx "SH_VERIFY_CACHE_DIR=$SBX_SRV/verify-cache" "$B" || fail 'the verify cache is not under SBX_SRV'
pass "two workers: 0600 env files, own slice, jail and workspace root, the bundle's idle, image size, idle ceiling, cache drop and page order, the template record and its id as SANDBOX_TEMPLATE when there is one"

# A shared worker is an agent's install (--agent, a worker token file): a static-token worker
# would never serve in shared mode (host failover plan 5, D12), and is refused (below). ash ID [ARGS]:
# the agent's install of template worker ID (sbx_<template>_<12 hex>), from its own snapshot, record
# and token file.
SH_HB="$TMP/sh-hostagent"
mkdir -p "$SH_HB"
printf 'RELAY_ADDR=sbx-attach.apps.example.invalid:443\nRELAY_TLS=true\nSH_WORKSPACE_IDLE=216h\nSH_WORKSPACE_IMAGE_MB=2048\nSH_LEASE_IDLE_CEILING_S=1800\n' >"$SH_HB/worker-defaults.env"
printf -- '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n' >"$SH_HB/relay-ca.crt"
ash() {
  local id="$1" t n
  shift
  t="${id#sbx_}"; t="${t%_*}"; n="$t-${id##*_}"
  [[ -d "$SBX_SRV/snapshots/$n" ]] || snap "$n"
  mkdir -p "$SBX_SRV/templates" "$SBX_ENV_DIR/workers"
  printf '{"schema":"moca-sbx-template/1","id":"%s","worker":"%s","snapshot":"%s","egress":true}\n' "$t" "$id" "$n" >"$SBX_SRV/templates/$n.json"
  [[ -f "$SBX_ENV_DIR/workers/$id.token" ]] || { (umask 077 && printf 'aaa.bbb.ccc\n' >"$SBX_ENV_DIR/workers/$id.token"); }
  bash "$INSTALL" --agent "$SH_HB" --token-file "$SBX_ENV_DIR/workers/$id.token" --snapshot "$n" "$@"
}
# SBX_SHARED (host failover spec §3): the workspace root moves to the shared directory and the worker
# runs in shared mode; the jail and the snapshots stay under SBX_SRV. Unset (sbx_default above), the
# env is as before: no SH_WORKSPACE_SHARED, the root under SBX_SRV.
! grep -q '^SH_WORKSPACE_SHARED=' "$A" || fail "$A: SH_WORKSPACE_SHARED set with SBX_SHARED unset"
grep -qx "SH_WORKSPACE_ROOT=$SBX_SRV/workspaces/sbx_default" "$A" || fail "$A: SH_WORKSPACE_ROOT is not under SBX_SRV with SBX_SHARED unset"
# Its own mock log: the checks below read what the two installs above logged.
MAIN_LOG="$MOCK_LOG" MOCK_LOG="$TMP/mock-shared.log"
mkdir -p "$TMP/shared"
# Every directory here is on one device, and SBX_SHARED must be on another than SBX_SRV (spec §3):
# a stat shim reports a device of its own for $TMP/shared and what is in it.
SHARED_REAL="$(cd "$TMP/shared" && pwd -P)"
mkdir -p "$TMP/devshim"
printf '#!/usr/bin/env bash\nd=; last=; for a in "$@"; do [[ "$a" != %%d ]] || d=1; last="$a"; done\n[[ -z "$d" || ( "$last" != %q && "$last" != %q/* ) ]] || { echo 4242424; exit 0; }\nexec %q "$@"\n' \
  "$SHARED_REAL" "$SHARED_REAL" "$(command -v stat)" >"$TMP/devshim/stat"
chmod +x "$TMP/devshim/stat"
# Without the shim, the shared directory is on SBX_SRV's device: refused, naming §3, before anything
# is written.
rc=0; SBX_SHARED="$TMP/shared" ash sbx_shared_0123456789ab >"$TMP/out" 2>&1 || rc=$?
[[ "$rc" != 0 ]] || fail 'installed with SBX_SHARED on the same filesystem as SBX_SRV'
grep -q 'is on the same filesystem as SBX_SRV .*spec §3.*fails closed at its own same-device check' "$TMP/out" ||
  fail "the same-device refusal does not name spec §3 and why: $(cat "$TMP/out")"
[[ ! -e "$SBX_ENV_DIR/workers/sbx_shared_0123456789ab.env" ]] || fail 'a same-device SBX_SHARED still wrote the worker env'
NOSHIM_PATH="$PATH" PATH="$TMP/devshim:$PATH"
# No shared-root recovery on this host (the host agent's install puts sbx-shared-root.sh and its two
# units there): refused before anything is written, naming what is missing and --host-agent (final
# review I1). Each of the three missing is refused alike.
RECOVERY=("$SBX_LIBEXEC_DIR/sbx-shared-root.sh" "$SBX_UNIT_DIR/sbx-shared-recover.path" "$SBX_UNIT_DIR/sbx-shared-recover.service")
: >"$MOCK_LOG"
rc=0; SBX_SHARED="$TMP/shared" ash sbx_shared_0123456789ab >"$TMP/out" 2>&1 || rc=$?
[[ "$rc" != 0 ]] || fail 'installed a shared worker on a host with no shared-root recovery'
grep -q "no shared-root recovery (missing: ${RECOVERY[0]} ${RECOVERY[1]} ${RECOVERY[2]}).*install-host.sh --host-agent" "$TMP/out" ||
  fail "the no-recovery refusal does not name what is missing and --host-agent: $(cat "$TMP/out")"
[[ ! -e "$SBX_ENV_DIR/workers/sbx_shared_0123456789ab.env" ]] && ! grep -q systemctl "$MOCK_LOG" || fail 'a refused no-recovery install wrote the worker env or touched systemd'
mkdir -p "$SBX_LIBEXEC_DIR" "$SBX_UNIT_DIR"
for miss in "${RECOVERY[@]}"; do
  for f in "${RECOVERY[@]}"; do [[ "$f" == "$miss" ]] || : >"$f"; done
  rm -f "$miss"
  rc=0; SBX_SHARED="$TMP/shared" ash sbx_shared_0123456789ab >"$TMP/out" 2>&1 || rc=$?
  [[ "$rc" != 0 ]] && grep -qF "(missing: $miss)" "$TMP/out" || fail "installed a shared worker without $miss (rc $rc): $(cat "$TMP/out")"
done
for f in "${RECOVERY[@]}"; do : >"$f"; done
SBX_SHARED="$TMP/shared" ash sbx_shared_0123456789ab >"$TMP/out" 2>&1 || fail "install sbx_shared_0123456789ab with SBX_SHARED: $(cat "$TMP/out")"
S="$SBX_ENV_DIR/workers/sbx_shared_0123456789ab.env"
grep -qx "SH_WORKSPACE_ROOT=$TMP/shared/workspaces/sbx_shared_0123456789ab" "$S" || fail "$S: SH_WORKSPACE_ROOT is not under SBX_SHARED"
grep -qx 'SH_WORKSPACE_SHARED=1' "$S" || fail "$S: no SH_WORKSPACE_SHARED=1"
[[ "$(grep -c '^SH_WORKSPACE_ROOT=' "$S")" == 1 ]] || fail "$S: SH_WORKSPACE_ROOT written twice"
[[ -d "$TMP/shared/workspaces/sbx_shared_0123456789ab" ]] || fail 'the shared workspace root was not created'
grep -q "^SH_CHROOT_BASE=$SBX_SRV/jail/" "$S" || fail "$S: SH_CHROOT_BASE is not under SBX_SRV"
grep -qx "SH_SNAPSHOT_DIR=$SBX_SRV/snapshots" "$S" || fail "$S: SH_SNAPSHOT_DIR is not under SBX_SRV"
# The start gate (host failover §6.7, plan 4b D8). An unshared worker never gets one.
GATE="$SBX_UNIT_DIR/sbx-worker@sbx_shared_0123456789ab.service.d/shared.conf"
[[ ! -e "$SBX_UNIT_DIR/sbx-worker@sbx_default.service.d/shared.conf" ]] || fail 'an unshared worker got the start gate'
# Exactly the drop-in, 0644, in the manifest. The gate closed (no ok in SBX_SHARED_STATE): systemd
# skips the start, so the install does not wait for an attach, and says so.
export SBX_SHARED_STATE="$TMP/shared-state"; mkdir -p "$SBX_SHARED_STATE"
: >"$MOCK_LOG"
SBX_SHARED="$TMP/shared" ash sbx_shared_0123456789ab >"$TMP/out" 2>&1 || fail "install sbx_shared_0123456789ab behind a closed gate: $(cat "$TMP/out")"
# ExecCondition, not ConditionPathExists: systemd re-runs it on its own auto-restart too (a unit
# whose restart is queued counts as activating, and its Condition= lines are skipped, systemd v254+).
[[ "$(cat "$GATE")" == $'[Service]\nExecCondition=/usr/bin/test -e /run/sbx/shared/ok\nRestartPreventExitStatus=76' ]] || fail "the start gate drop-in: $(cat "$GATE" 2>/dev/null)"
! grep -q '^Condition' "$GATE" || fail 'the start gate is a Condition= line, which an auto-restart skips'
grep -q '^ExecCondition=' "$SBX_UNIT_DIR/sbx-worker@.service" && fail 'the template unit has its own ExecCondition'

[[ "$(stat -c %a "$GATE" 2>/dev/null || stat -f %Lp "$GATE")" == 644 ]] || fail 'the start gate drop-in is not 0644'
grep -qxF "file $GATE" "$SBX_ENV_DIR/manifest" || fail 'the start gate drop-in is not in the manifest'
grep -q "sbx-worker@sbx_shared_0123456789ab: the shared root's gate is closed (no $SBX_SHARED_STATE/ok)" "$TMP/out" && ! grep -q '^journalctl' "$MOCK_LOG" ||
  fail "an install behind a closed gate waited for an attach, or did not say why it did not: $(cat "$TMP/out")"
# The gate open: the install waits for the attach, as any.
: >"$SBX_SHARED_STATE/ok"
SBX_SHARED="$TMP/shared" ash sbx_shared_0123456789ab >"$TMP/out" 2>&1 || fail 'install sbx_shared_0123456789ab behind an open gate'
grep -q 'sbx-worker@sbx_shared_0123456789ab attached to the relay' "$TMP/out" || fail "an install behind an open gate did not wait for the attach: $(cat "$TMP/out")"
# The script gone: a re-install is refused and leaves the drop-in and its line as they were.
mv "$SBX_LIBEXEC_DIR/sbx-shared-root.sh" "$TMP/shared-root.away"
! SBX_SHARED="$TMP/shared" ash sbx_shared_0123456789ab >"$TMP/out" 2>&1 || fail 're-installed sbx_shared_0123456789ab with no script'
[[ -f "$GATE" ]] && grep -qxF "file $GATE" "$SBX_ENV_DIR/manifest" || fail 'a refused re-install with no script removed the start gate'
mv "$TMP/shared-root.away" "$SBX_LIBEXEC_DIR/sbx-shared-root.sh"
# Mixed builds (the upgrade order): another shared worker on this host whose MainPID runs another
# build than SBX_WORKER_BIN is warned of, and nothing else is restarted; one on this build, an
# unshared one, and a stopped one (MainPID 0) are not.
SBX_SHARED="$TMP/shared" ash sbx_peer_0123456789ab >"$TMP/out" 2>&1 || fail "install the shared peer sbx_peer_0123456789ab: $(cat "$TMP/out")"
! grep -q "another build than" "$TMP/out" || fail "a shared install with no peer running warned: $(cat "$TMP/out")"
export MOCK_MAINPID_DIR="$TMP/mainpid" SBX_PROC_DIR="$TMP/proc"
mkdir -p "$MOCK_MAINPID_DIR" "$SBX_PROC_DIR/4242" "$SBX_PROC_DIR/4343"
echo 4242 >"$MOCK_MAINPID_DIR/sbx-worker@sbx_peer_0123456789ab.service"
echo 4343 >"$MOCK_MAINPID_DIR/sbx-worker@sbx_default.service"
: >"$TMP/old-build"
ln -sf "$TMP/old-build" "$SBX_PROC_DIR/4242/exe"
ln -sf "$TMP/old-build" "$SBX_PROC_DIR/4343/exe"
: >"$MOCK_LOG"
SBX_SHARED="$TMP/shared" ash sbx_shared_0123456789ab >"$TMP/out" 2>&1 || fail "re-install sbx_shared_0123456789ab beside an older peer: $(cat "$TMP/out")"
grep -q "WARNING: sbx-worker@sbx_peer_0123456789ab on this host still run(s) another build than $SBX_WORKER_BIN.*Stop every shared worker on this host, then start them all" "$TMP/out" ||
  fail "a shared install beside an older shared peer did not warn: $(cat "$TMP/out")"
! grep -q 'sbx_default' <(grep "another build than" "$TMP/out") || fail 'the mixed-build warning named an unshared worker'
! grep -q 'restart sbx-worker@sbx_peer_0123456789ab' "$MOCK_LOG" || fail 'the mixed-build warning restarted the peer'
ln -sf "$SBX_WORKER_BIN" "$SBX_PROC_DIR/4242/exe"
SBX_SHARED="$TMP/shared" ash sbx_shared_0123456789ab >"$TMP/out" 2>&1 || fail 're-install sbx_shared_0123456789ab beside a peer on this build'
! grep -q "another build than" "$TMP/out" || fail "a peer on this build was warned of: $(cat "$TMP/out")"
ln -sf "$TMP/old-build" "$SBX_PROC_DIR/4242/exe"; echo 0 >"$MOCK_MAINPID_DIR/sbx-worker@sbx_peer_0123456789ab.service"
SBX_SHARED="$TMP/shared" ash sbx_shared_0123456789ab >"$TMP/out" 2>&1 || fail 're-install sbx_shared_0123456789ab beside a stopped peer'
! grep -q "another build than" "$TMP/out" || fail "a stopped peer was warned of: $(cat "$TMP/out")"
unset MOCK_MAINPID_DIR SBX_PROC_DIR
SBX_SHARED="$TMP/shared" bash "$INSTALL" --uninstall sbx_peer_0123456789ab >"$TMP/out" 2>&1 || fail 'uninstall sbx_peer_0123456789ab'
# A re-install keeps the shared root's mode (other hosts' installs made it) and never writes there
# before the worker attaches: the boot marker stays, for the worker's Adopt to write.
SR="$TMP/shared/workspaces/sbx_shared_0123456789ab"
chmod 0750 "$SR" && mkdir -p "$SR/.lease-state" && echo marker >"$SR/.lease-state/.boot"
SBX_SHARED="$TMP/shared" ash sbx_shared_0123456789ab >"$TMP/out" 2>&1 || fail 're-install sbx_shared_0123456789ab'
[[ "$(stat -c %a "$SR" 2>/dev/null || stat -f %Lp "$SR")" == 750 ]] || fail 'a re-install changed the mode of an existing shared root'
[[ "$(cat "$SR/.lease-state/.boot")" == marker ]] || fail 'the install touched the boot marker on the shared root'
# Its open leases are counted on the shared root, and the refusal says another host may serve them.
echo '{"mode":"lease","epoch":2,"known":true,"root_wrote":false,"open":{"vm_id":"vm-7","mode":"lease","started":"2026-11-30T00:00:00Z"}}' >"$SR/.lease-state/sbx-open.json"
! SBX_SHARED="$TMP/shared" ash sbx_shared_0123456789ab >"$TMP/out" 2>&1 || fail 're-installed an active shared worker with an open lease'
grep -q "is busy: 0 VM cgroup(s) in use in .* and 1 open lease(s) in $SR/.lease-state" "$TMP/out" || fail "the shared open lease was not counted: $(cat "$TMP/out")"
grep -q 'may be served by another host: --force restarts this worker regardless' "$TMP/out" || fail "the shared busy refusal does not say another host may serve the leases: $(cat "$TMP/out")"
rm -f "$SR/.lease-state/sbx-open.json"
# A re-install of the shared worker without SBX_SHARED is refused, --force or not, naming SBX_SHARED
# and the shared root, and leaves the worker env as it was: it would move the root to local storage.
cp "$S" "$TMP/shared-env.before"
for force in '' --force; do
  rc=0; ash sbx_shared_0123456789ab $force >"$TMP/out" 2>&1 || rc=$?
  [[ "$rc" != 0 ]] || fail "re-installed a shared worker without SBX_SHARED (${force:-no --force})"
  grep -q "SBX_SHARED is unset" "$TMP/out" && grep -qF "SH_WORKSPACE_ROOT=$SR" "$TMP/out" && grep -q 'Re-run with SBX_SHARED set' "$TMP/out" ||
    fail "the shared re-install refusal does not name SBX_SHARED and the shared root: $(cat "$TMP/out")"
  cmp -s "$S" "$TMP/shared-env.before" || fail "a refused shared re-install changed $S"
done
# Any value but empty or 0 is shared, as the janitor reads it.
sed -i.bak 's/^SH_WORKSPACE_SHARED=1$/SH_WORKSPACE_SHARED=yes/' "$S" && rm -f "$S.bak"
! ash sbx_shared_0123456789ab >"$TMP/out" 2>&1 || fail 're-installed a worker with SH_WORKSPACE_SHARED=yes without SBX_SHARED'
grep -q "SBX_SHARED is unset" "$TMP/out" || fail "SH_WORKSPACE_SHARED=yes was not read as shared: $(cat "$TMP/out")"
cp "$TMP/shared-env.before" "$S"
# So is one with SBX_SHARED naming another directory than the one the root is under, --force or not:
# the root would move beside the data.
mkdir -p "$TMP/shared/other"
for force in '' --force; do
  rc=0; SBX_SHARED="$TMP/shared/other" ash sbx_shared_0123456789ab $force >"$TMP/out" 2>&1 || rc=$?
  [[ "$rc" != 0 ]] || fail "re-installed a shared worker with SBX_SHARED naming another directory (${force:-no --force})"
  grep -qF "SH_WORKSPACE_ROOT=$SR" "$TMP/out" && grep -qF "would move it to $TMP/shared/other/workspaces/sbx_shared_0123456789ab" "$TMP/out" ||
    fail "the moved shared root refusal does not name both roots: $(cat "$TMP/out")"
  cmp -s "$S" "$TMP/shared-env.before" || fail "a refused shared re-install with another SBX_SHARED changed $S"
done
[[ ! -e "$TMP/shared/other/workspaces" ]] || fail 'a refused shared re-install created a root under the other SBX_SHARED'
rmdir "$TMP/shared/other"
# A missing directory is refused, naming SBX_SHARED, before anything is written.
: >"$MOCK_LOG"
rc=0; SBX_SHARED="$TMP/missing" ash sbx_shared2_0123456789ab >"$TMP/out" 2>&1 || rc=$?
[[ "$rc" != 0 ]] || fail 'installed with SBX_SHARED naming a missing directory'
grep -q 'SBX_SHARED' "$TMP/out" || fail "the missing SBX_SHARED refusal does not name it: $(cat "$TMP/out")"
[[ ! -e "$SBX_ENV_DIR/workers/sbx_shared2_0123456789ab.env" ]] || fail 'a missing SBX_SHARED still wrote the worker env'
! grep -q systemctl "$MOCK_LOG" || fail 'touched systemd before refusing a missing SBX_SHARED'
# Not a plain path (a space, a trailing slash), or SBX_SRV itself, inside it or around it: refused.
mkdir -p "$TMP/sh space" "$SBX_SRV/shared"
for bad in "$TMP/sh space" "$TMP/shared/"; do
  ! SBX_SHARED="$bad" ash sbx_shared2_0123456789ab >"$TMP/out" 2>&1 || fail "installed with SBX_SHARED='$bad'"
  grep -q 'SBX_SHARED=.* an absolute path with no spaces and no trailing slash' "$TMP/out" || fail "the SBX_SHARED='$bad' refusal does not state the rule: $(cat "$TMP/out")"
done
for bad in "$SBX_SRV" "$SBX_SRV/shared" "$TMP"; do
  ! SBX_SHARED="$bad" ash sbx_shared2_0123456789ab >"$TMP/out" 2>&1 || fail "installed with SBX_SHARED='$bad'"
  grep -q 'SBX_SHARED=.* must not be SBX_SRV' "$TMP/out" || fail "the SBX_SHARED='$bad' refusal does not name SBX_SRV: $(cat "$TMP/out")"
done
[[ ! -e "$SBX_ENV_DIR/workers/sbx_shared2_0123456789ab.env" ]] || fail 'a refused SBX_SHARED still wrote the worker env'
rmdir "$TMP/sh space" "$SBX_SRV/shared"
# A static-token worker (an operator's bundle, SANDBOX_TOKEN) in shared mode would never serve: a
# shared worker serves only after an epoch-checked welcome, which a static token never gets (plan 5,
# D12). Refused, naming SBX_SHARED and SANDBOX_TOKEN, before anything is written; without SBX_SHARED
# the same bundle installs as before (sbx_default above).
: >"$MOCK_LOG"
rc=0; SBX_SHARED="$TMP/shared" bash "$INSTALL" "$(bundle sbx_static)" --snapshot default >"$TMP/out" 2>&1 || rc=$?
[[ "$rc" != 0 ]] || fail 'installed a static-token worker in shared mode'
grep -q 'SBX_SHARED is set and .*SANDBOX_TOKEN.*would never serve' "$TMP/out" && grep -q 'Install it without SBX_SHARED' "$TMP/out" ||
  fail "the static-token refusal does not name SBX_SHARED, SANDBOX_TOKEN and the ways out: $(cat "$TMP/out")"
[[ ! -e "$SBX_ENV_DIR/workers/sbx_static.env" && ! -e "$TMP/shared/workspaces/sbx_static" ]] && ! grep -q systemctl "$MOCK_LOG" ||
  fail 'a refused static-token shared install wrote the worker env or the root, or touched systemd'
SBX_SHARED="$TMP/shared" bash "$INSTALL" --uninstall sbx_shared_0123456789ab >"$TMP/out" 2>&1 || fail 'uninstall sbx_shared_0123456789ab'
grep -qF "left in place: $SR (shared workspace data: do not remove it by hand while another host may serve worker sbx_shared_0123456789ab)" "$TMP/out" ||
  fail "the uninstall does not name the shared root: $(cat "$TMP/out")"
[[ ! -e "$GATE" ]] && ! grep -qF "file $GATE" "$SBX_ENV_DIR/manifest" || fail 'the uninstall left the start gate or its manifest line'
rm -f "${RECOVERY[@]}"; rm -rf "$SBX_SHARED_STATE"; unset SBX_SHARED_STATE
MOCK_LOG="$MAIN_LOG" PATH="$NOSHIM_PATH"
pass 'SBX_SHARED puts an agent-installed worker'"'"'s workspace root on the shared directory, in shared mode, and a static-token worker is refused in it; behind the start gate drop-in, and is refused on a host without the shared-root recovery (sbx-shared-root.sh and its two units); not waiting for an attach while the gate is closed; removed by the uninstall; a shared peer on another build is warned of, never restarted; the jail and snapshots under SBX_SRV; a missing, non-plain, SBX_SRV-overlapping or same-device one is refused; open shared leases refuse a re-install; a shared worker is not re-installed without SBX_SHARED or with another one, even with --force; the shared root keeps its mode and marker; uninstall names it; unset, as before'

# The jail is keyed by a short digest of the worker id, so the longest worker id SBX0 can have
# (a 31-character template) still fits the VMs' API socket paths; too long a SBX_SRV is refused.
LONG=sbx_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa_0123456789ab
bash "$INSTALL" "$(bundle $LONG)" --snapshot default >"$TMP/out" 2>&1 || fail "install the longest worker id: $(cat "$TMP/out")"
jb="$(grep '^SH_CHROOT_BASE=' "$SBX_ENV_DIR/workers/$LONG.env" | cut -d= -f2-)"
[[ "$jb" =~ ^$SBX_SRV/jail/j[0-9a-f]{12}$ && -d "$jb" ]] || fail "the jail is not $SBX_SRV/jail/j<12 hex>: $jb"
p="$jb/firecracker/vm-99999999999999999999/root/run/firecracker.socket"
((${#p} < 108)) || fail "the worst-case API socket path is ${#p} bytes"
[[ "$(grep -h '^SH_CHROOT_BASE=' "$SBX_ENV_DIR"/workers/*.env | sort | uniq -d)" == '' ]] || fail 'two workers share a jail'
bash "$INSTALL" --uninstall $LONG >"$TMP/out" 2>&1 || fail 'uninstall the longest worker id'
grep -qF "left in place: $SBX_SRV/workspaces/$LONG and $jb" "$TMP/out" || fail "uninstall does not name the jail: $(cat "$TMP/out")"
DEEP="$TMP/$(printf 'x%.0s' {1..40})"
mkdir -p "$DEEP/snapshots/default"
cp "$SBX_SRV/snapshots/default/manifest.json" "$DEEP/snapshots/default/"
rc=0; SBX_SRV="$DEEP" bash "$INSTALL" "$(bundle sbx_deep)" --snapshot default >"$TMP/out" 2>&1 || rc=$?
[[ ! -e "$SBX_ENV_DIR/workers/sbx_deep.env" ]] || fail 'too long a SBX_SRV still wrote the worker env'
[[ "$rc" != 0 ]] && grep -q 'jail path is too long for a Unix socket' "$TMP/out" || fail "too long a SBX_SRV was not refused: $(cat "$TMP/out")"
pass 'the jail is <SBX_SRV>/jail/j<12 hex of the id>: the longest worker id fits; too long a SBX_SRV is refused'

# A snapshot with template-build.sh's record ($SBX_SRV/templates/<snapshot>.json): the worker env
# points the worker at it and names the template, so the worker checks the record at start. A record
# for another worker is refused before anything is written; no record writes neither line (above).
snap py-tools-0123456789ab && mkdir -p "$SBX_SRV/templates"
printf '{"schema":"moca-sbx-template/1","id":"py-tools","worker":"sbx_py_tools_0123456789ab","snapshot":"py-tools-0123456789ab"}\n' \
  >"$SBX_SRV/templates/py-tools-0123456789ab.json"
bash "$INSTALL" "$(bundle sbx_py_tools_0123456789ab)" --snapshot py-tools-0123456789ab >"$TMP/out" 2>&1 || fail 'install a worker with a template record'
R="$SBX_ENV_DIR/workers/sbx_py_tools_0123456789ab.env"
grep -qx "SH_TEMPLATE_RECORD=$SBX_SRV/templates/py-tools-0123456789ab.json" "$R" || fail "$R: SH_TEMPLATE_RECORD is not the snapshot's record"
grep -qx 'SANDBOX_TEMPLATE=py-tools' "$R" || fail "$R: SANDBOX_TEMPLATE is not the record's id"
! grep -q '^SH_TEMPLATE_RECORD=\|^SANDBOX_TEMPLATE=' "$A" || fail "$A: a snapshot without a record got SH_TEMPLATE_RECORD"
# The checks below read what the earlier installs logged: keep it, and look at this refusal alone.
cp "$MOCK_LOG" "$TMP/mock.kept"; : >"$MOCK_LOG"
! bash "$INSTALL" "$(bundle sbx_other_0123456789ab)" --snapshot py-tools-0123456789ab >"$TMP/out" 2>&1 || fail "installed another worker's bundle on a recorded snapshot"
grep -q 'is for worker sbx_py_tools_0123456789ab, not this bundle' "$TMP/out" || fail 'the record refusal does not name both workers'
[[ ! -e "$SBX_ENV_DIR/workers/sbx_other_0123456789ab.env" ]] && ! grep -q systemctl "$MOCK_LOG" || fail 'wrote or touched systemd before refusing the record'
printf '{"schema":"other/1"}\n' >"$SBX_SRV/templates/py-tools-0123456789ab.json"
! bash "$INSTALL" "$(bundle sbx_py_tools_0123456789ab)" --snapshot py-tools-0123456789ab >"$TMP/out" 2>&1 || fail 'accepted a record of another schema'
grep -q 'is not a template record' "$TMP/out" || fail 'the schema refusal does not say why'
bash "$INSTALL" --uninstall sbx_py_tools_0123456789ab >"$TMP/out" 2>&1 || fail 'uninstall the recorded worker'
rm -rf "$SBX_SRV/templates" "$SBX_SRV/snapshots/py-tools-0123456789ab"
cat "$TMP/mock.kept" >"$MOCK_LOG"
pass "a snapshot's template record is wired into the worker env (SH_TEMPLATE_RECORD, SANDBOX_TEMPLATE); another worker's is refused"

# A record with egress false (a template with no network, X11) must be installed with --no-egress
# (M15): without it the worker would get the host's egress allowlist. Refused before anything is
# written. With --no-egress it installs, with no egress socket in its env.
cp "$MOCK_LOG" "$TMP/mock.kept"; : >"$MOCK_LOG"
snap nonet-0123456789ab && mkdir -p "$SBX_SRV/templates"
printf '{"schema":"moca-sbx-template/1","id":"nonet","worker":"sbx_nonet_0123456789ab","snapshot":"nonet-0123456789ab","egress":false}\n' \
  >"$SBX_SRV/templates/nonet-0123456789ab.json"
! bash "$INSTALL" "$(bundle sbx_nonet_0123456789ab)" --snapshot nonet-0123456789ab >"$TMP/out" 2>&1 || fail 'installed an egress-false template without --no-egress'
grep -q 'has egress false (no network): install it with --no-egress' "$TMP/out" || fail 'the egress refusal does not say why'
[[ ! -e "$SBX_ENV_DIR/workers/sbx_nonet_0123456789ab.env" ]] && ! grep -q systemctl "$MOCK_LOG" || fail 'wrote or touched systemd before refusing the egress mismatch'
bash "$INSTALL" "$(bundle sbx_nonet_0123456789ab)" --snapshot nonet-0123456789ab --no-egress >"$TMP/out" 2>&1 || fail "install the egress-false template with --no-egress: $(cat "$TMP/out")"
! grep -q '^MOCA_EGRESS_CONTROL_SOCK=' "$SBX_ENV_DIR/workers/sbx_nonet_0123456789ab.env" || fail 'an egress-false worker got the egress control socket'
bash "$INSTALL" --uninstall sbx_nonet_0123456789ab >"$TMP/out" 2>&1 || fail 'uninstall the egress-false worker'
rm -rf "$SBX_SRV/templates" "$SBX_SRV/snapshots/nonet-0123456789ab"
cat "$TMP/mock.kept" >"$MOCK_LOG"
pass "a template record with egress false needs --no-egress (M15): refused without it, installed with it and no egress socket"

# A worker installed before the digest-keyed jail had $SBX_SRV/jail/<id>. A reinstall and an uninstall
# remove that worker's own old jail (its hard-linked files stay) and say so; another worker's is kept.
legacy_jail() { # legacy_jail ID: an old jail with a VM chroot holding a hard link to a workspace file
  mkdir -p "$SBX_SRV/jail/$1/firecracker/vm-1/root" "$SBX_SRV/workspaces/$1"
  printf 'DATA\n' >"$SBX_SRV/workspaces/$1/ws.img"
  ln "$SBX_SRV/workspaces/$1/ws.img" "$SBX_SRV/jail/$1/firecracker/vm-1/root/ws.img"
}
legacy_jail sbx_default
legacy_jail sbx_py312
bash "$INSTALL" "$(bundle sbx_default)" --snapshot default >"$TMP/out" 2>&1 || fail "reinstall over a legacy jail: $(cat "$TMP/out")"
[[ ! -e "$SBX_SRV/jail/sbx_default" ]] || fail 'the reinstall left the legacy jail'
grep -qF "removed $SBX_SRV/jail/sbx_default " "$TMP/out" || fail "the reinstall does not say it removed the legacy jail: $(cat "$TMP/out")"
[[ "$(cat "$SBX_SRV/workspaces/sbx_default/ws.img")" == DATA ]] || fail 'the legacy jail removal took the workspace file'
[[ -d "$SBX_SRV/jail/sbx_py312" ]] || fail "the reinstall removed another worker's legacy jail"
[[ -d "$(grep '^SH_CHROOT_BASE=' "$A" | cut -d= -f2-)" ]] || fail 'the reinstall has no current jail'
bash "$INSTALL" "$(bundle sbx_default)" --snapshot default >"$TMP/out" 2>&1 || fail 'reinstall with no legacy jail'
! grep -q "removed $SBX_SRV/jail/" "$TMP/out" || fail 'a reinstall with no legacy jail says it removed one'
bash "$INSTALL" "$(bundle sbx_unin)" --snapshot default >"$TMP/out" 2>&1 || fail 'install sbx_unin'
legacy_jail sbx_unin
bash "$INSTALL" --uninstall sbx_unin >"$TMP/out" 2>&1 || fail 'uninstall over a legacy jail'
[[ ! -e "$SBX_SRV/jail/sbx_unin" ]] || fail 'the uninstall left the legacy jail'
grep -qF "removed $SBX_SRV/jail/sbx_unin " "$TMP/out" || fail "the uninstall does not say it removed the legacy jail: $(cat "$TMP/out")"
[[ "$(cat "$SBX_SRV/workspaces/sbx_unin/ws.img")" == DATA ]] || fail 'the uninstall took the workspace file'
[[ -d "$SBX_SRV/jail/sbx_py312" ]] || fail "the uninstall removed another worker's legacy jail"
# An id shaped like a current jail's name could be another worker's jail: left, and said so.
mkdir -p "$SBX_SRV/jail/j0123456789ab/firecracker"
bash "$INSTALL" --uninstall j0123456789ab >"$TMP/out" 2>&1 || fail 'uninstall j0123456789ab'
[[ -d "$SBX_SRV/jail/j0123456789ab" ]] || fail 'removed a jail named like a current one'
grep -qF "left in place: $SBX_SRV/jail/j0123456789ab " "$TMP/out" || fail "the jail-shaped id's message is missing: $(cat "$TMP/out")"
rm -rf "$SBX_SRV/jail/j0123456789ab" "$SBX_SRV/jail/sbx_py312"
pass "a reinstall and an uninstall remove the worker's own legacy jail <SBX_SRV>/jail/<id>, keep its files' data, and say so"

# A bundle without SH_WORKSPACE_IMAGE_MB gets the snapshot's drive (default records none: 2048 MiB); one from before the
# lease policy (no SH_LEASE_IDLE_CEILING_S) gets 1800 s, the default of both the worker and setup.sh.
bash "$INSTALL" "$(bundle sbx_old $'SH_WORKSPACE_IDLE=216h\n')" --snapshot default >"$TMP/out" 2>&1 || fail 'install a bundle with no image size'
grep -qx 'SH_WORKSPACE_IMAGE_MB=2048' "$SBX_ENV_DIR/workers/sbx_old.env" || fail "SH_WORKSPACE_IMAGE_MB is not snapshot default's 2048"
grep -qx 'SH_LEASE_IDLE_CEILING_S=1800' "$SBX_ENV_DIR/workers/sbx_old.env" || fail 'SH_LEASE_IDLE_CEILING_S is not the 1800 default'
grep -qx 'SH_LEASE_CACHE_DROP_S=30' "$SBX_ENV_DIR/workers/sbx_old.env" || fail 'SH_LEASE_CACHE_DROP_S is not the 30 default'
grep -qx 'SH_LEASE_FPR_ORDER=4' "$SBX_ENV_DIR/workers/sbx_old.env" || fail 'SH_LEASE_FPR_ORDER is not the 4 default'
bash "$INSTALL" --uninstall sbx_old >"$TMP/out" 2>&1 || fail 'uninstall sbx_old'
# 0 is an order, not "unset": it reaches the worker's env as 0, not the 4 default.
bash "$INSTALL" "$(bundle sbx_zero $'SH_WORKSPACE_IDLE=216h\nSH_LEASE_FPR_ORDER=0\n')" --snapshot default >"$TMP/out" 2>&1 || fail 'install sbx_zero'
grep -qx 'SH_LEASE_FPR_ORDER=0' "$SBX_ENV_DIR/workers/sbx_zero.env" || fail 'SH_LEASE_FPR_ORDER=0 did not reach the worker env'
bash "$INSTALL" --uninstall sbx_zero >"$TMP/out" 2>&1 || fail 'uninstall sbx_zero'
pass 'a bundle without the image size or the idle ceiling gets the 2048 MiB and 1800 s defaults, and page order 0 is kept'

# A worker install deletes the lease boot marker (review #4569829075): a worker binary from before the
# marker never writes lease=off, so after a rollback past it the marker could still say lease=on. With
# none, the next lease-on boot marks root_wrote on every known state, conservatively.
WS="$SBX_SRV/workspaces/sbx_mark"
mkdir -p "$WS/.lease-state"
echo 'lease=on' >"$WS/.lease-state/.boot"
echo '{"known":true}' >"$WS/.lease-state/sbx-aaaa.json"
bash "$INSTALL" "$(bundle sbx_mark)" --snapshot default >"$TMP/out" 2>&1 || fail "install sbx_mark: $(cat "$TMP/out")"
[[ ! -e "$WS/.lease-state/.boot" ]] || fail 'the install left the lease boot marker'
[[ -f "$WS/.lease-state/sbx-aaaa.json" ]] || fail "the install removed a key's lease state file"
# A symlinked marker is removed as the link, never what it points to.
echo keep >"$TMP/elsewhere"
ln -s "$TMP/elsewhere" "$WS/.lease-state/.boot"
bash "$INSTALL" "$(bundle sbx_mark)" --snapshot default >"$TMP/out" 2>&1 || fail "reinstall sbx_mark: $(cat "$TMP/out")"
[[ ! -e "$WS/.lease-state/.boot" && ! -L "$WS/.lease-state/.boot" ]] || fail 'the symlinked marker is still there'
[[ "$(cat "$TMP/elsewhere")" == keep ]] || fail "the marker's symlink target was touched"
# A symlinked .lease-state is refused before systemd is touched, and nothing it points to is removed.
rm -rf "$WS/.lease-state"
mkdir -p "$TMP/planted"
echo 'lease=on' >"$TMP/planted/.boot"
ln -s "$TMP/planted" "$WS/.lease-state"
n0="$(wc -l <"$MOCK_LOG")" # the checks below read the log of the installs above: keep it
! bash "$INSTALL" "$(bundle sbx_mark)" --snapshot default >"$TMP/out" 2>&1 || fail 'installed over a symlinked .lease-state'
grep -q '.lease-state' "$TMP/out" || fail "the symlinked .lease-state refusal does not name it: $(cat "$TMP/out")"
! tail -n +$((n0 + 1)) "$MOCK_LOG" | grep -q systemctl || fail 'touched systemd before refusing a symlinked .lease-state'
[[ -f "$TMP/planted/.boot" ]] || fail 'removed a .boot through a symlinked .lease-state'
rm -f "$WS/.lease-state"
bash "$INSTALL" --uninstall sbx_mark >"$TMP/out" 2>&1 || fail 'uninstall sbx_mark'
pass "a worker install deletes the lease boot marker (a symlink as the link), keeps the keys' state, and refuses a symlinked .lease-state"

# #1066: a re-install restarts the worker, which ends its VMs and open leases, so an ACTIVE worker
# with a populated pool-N cgroup in its slice or an open lease state file is refused before anything
# is written, naming what it found; --force restarts it as before. A unit between states (activating,
# deactivating, reloading) counts as active. An inactive or failed unit, or an active one that is idle, is restarted as before.
SL="$SBX_CGROUP_ROOT/sbx.slice/sbx-sbx_busy.slice" LS="$SBX_SRV/workspaces/sbx_busy/.lease-state"
mkdir -p "$SL/pool-0" "$SL/pool-1" "$SL/sbx-worker@sbx_busy.service" "$LS"
printf 'populated 1\nfrozen 0\n' >"$SL/pool-0/cgroup.events"
echo "$$" >"$SL/pool-1/cgroup.procs" # no cgroup.events: a pid in cgroup.procs is a VM
printf 'populated 1\nfrozen 0\n' >"$SL/sbx-worker@sbx_busy.service/cgroup.events" # the unit's own: not a VM
OPEN='{"mode":"lease","epoch":2,"known":true,"root_wrote":false,"open":{"vm_id":"vm-7","mode":"lease","started":"2026-11-30T00:00:00Z"}}'
echo "$OPEN" >"$LS/sbx-open.json"
echo '{"mode":"lease","epoch":1,"known":true,"root_wrote":false}' >"$LS/sbx-closed.json"
cp "$MOCK_LOG" "$TMP/mock.keep" # the checks after this block read the log of the installs before it
: >"$MOCK_LOG"
MOCK_ACTIVE_RC=3 bash "$INSTALL" "$(bundle sbx_busy)" --snapshot default >"$TMP/out" 2>&1 || fail "install sbx_busy while inactive: $(cat "$TMP/out")"
[[ "$(grep -cx 'systemctl restart sbx-worker@sbx_busy.service' "$MOCK_LOG")" == 1 ]] || fail 'an inactive unit with VMs and leases was not started once'
cp "$SBX_ENV_DIR/workers/sbx_busy.env" "$TMP/busy.env"
: >"$MOCK_LOG"
! bash "$INSTALL" "$(bundle sbx_busy $'SH_WORKSPACE_IDLE=240h\n')" --snapshot default >"$TMP/out" 2>&1 || fail 're-installed an active worker with VMs and an open lease'
grep -q "sbx-worker@sbx_busy is busy: 2 VM cgroup(s) in use in $SL and 1 open lease(s) in $LS" "$TMP/out" && grep -q -- '--force' "$TMP/out" ||
  fail "the busy refusal does not name what it found and --force: $(cat "$TMP/out")"
[[ "$(cat "$MOCK_LOG")" == 'systemctl is-active --quiet sbx-worker@sbx_busy.service' ]] || fail "the busy refusal did more than ask is-active: $(cat "$MOCK_LOG")"
cmp -s "$TMP/busy.env" "$SBX_ENV_DIR/workers/sbx_busy.env" || fail 'the busy refusal rewrote the worker env file'
for st in activating deactivating reloading; do # between states: busy as when active
  : >"$MOCK_LOG"
  ! MOCK_ACTIVE_RC=3 MOCK_ACTIVE_STATE=$st bash "$INSTALL" "$(bundle sbx_busy)" --snapshot default >"$TMP/out" 2>&1 ||
    fail "re-installed a busy worker that is $st"
  ! grep -q 'restart sbx-worker' "$MOCK_LOG" || fail "restarted a busy worker that is $st"
done
: >"$MOCK_LOG"
MOCK_ACTIVE_RC=3 MOCK_ACTIVE_STATE=failed bash "$INSTALL" "$(bundle sbx_busy)" --snapshot default >"$TMP/out" 2>&1 ||
  fail "a failed unit with VMs and leases was refused: $(cat "$TMP/out")"
rm -f "$SL/pool-0/cgroup.events" "$SL/pool-1/cgroup.procs" # VMs gone, the open lease stays
: >"$MOCK_LOG"
! bash "$INSTALL" "$(bundle sbx_busy)" --snapshot default >"$TMP/out" 2>&1 || fail 're-installed an active worker with an open lease'
grep -q "sbx-worker@sbx_busy is busy: 0 VM cgroup(s) in use in $SL and 1 open lease(s) in $LS" "$TMP/out" || fail "the lease refusal does not count it: $(cat "$TMP/out")"
! grep -q 'restart sbx-worker' "$MOCK_LOG" || fail 'restarted a worker with an open lease'
: >"$MOCK_LOG"
bash "$INSTALL" "$(bundle sbx_busy)" --snapshot default --force >"$TMP/out" 2>&1 || fail "--force re-install of a busy worker: $(cat "$TMP/out")"
[[ "$(grep -cx 'systemctl restart sbx-worker@sbx_busy.service' "$MOCK_LOG")" == 1 ]] || fail '--force did not restart the busy worker once'
! grep -q 'is-active --quiet sbx-worker@sbx_busy' "$MOCK_LOG" || fail '--force still checked the worker'
echo '{"mode":"lease","epoch":2,"known":true,"root_wrote":false}' >"$LS/sbx-open.json" # the lease ended
printf 'populated 0\nfrozen 0\n' >"$SL/pool-0/cgroup.events"
: >"$MOCK_LOG"
bash "$INSTALL" "$(bundle sbx_busy)" --snapshot default >"$TMP/out" 2>&1 || fail "re-install of an idle active worker: $(cat "$TMP/out")"
[[ "$(grep -cx 'systemctl restart sbx-worker@sbx_busy.service' "$MOCK_LOG")" == 1 ]] || fail 'an idle active worker was not restarted once'
! bash "$INSTALL" --uninstall sbx_busy --force >"$TMP/out" 2>&1 || fail 'accepted --force with --uninstall'
bash "$INSTALL" --uninstall sbx_busy >"$TMP/out" 2>&1 || fail 'uninstall sbx_busy'
rm -rf "$SBX_CGROUP_ROOT"
cp "$TMP/mock.keep" "$MOCK_LOG"
pass 'a re-install refuses an active worker with VMs (pool-N cgroups) or open leases, naming them, before writing anything; --force, an inactive unit or an idle worker restart as before'

[[ -f "$SBX_UNIT_DIR/sbx-worker@.service" && -f "$SBX_UNIT_DIR/sbx.slice" ]] || fail 'template unit or parent slice missing'
[[ -f "$SBX_UNIT_DIR/sbx-sbx_py312.slice" ]] || fail 'per-worker slice missing'
# #1124: systemd, not a template build, keeps the memory controller on in sbx.slice, where a build
# bounds its own two VMs; recorded as a shared unit.
DROPIN="$SBX_UNIT_DIR/sbx.slice.d/memory-accounting.conf"
[[ -f "$DROPIN" ]] || fail 'sbx.slice has no memory-accounting drop-in'
[[ "$(grep -v '^#' "$DROPIN")" == "$(printf '[Slice]\nMemoryAccounting=yes')" ]] || fail "the drop-in is not [Slice] MemoryAccounting=yes: $(cat "$DROPIN")"
grep -qx "unit $DROPIN" "$SBX_ENV_DIR/manifest" || fail 'the drop-in is not a shared unit line in the manifest'
pass 'sbx.slice gets a drop-in with MemoryAccounting=yes, recorded as a shared unit (#1124)'
grep -qx 'Slice=sbx-%i.slice' "$SBX_UNIT_DIR/sbx-worker@.service" || fail 'unit is not in its worker slice'
grep -qx 'AssertPathExists=/dev/kvm' "$SBX_UNIT_DIR/sbx-worker@.service" || fail 'unit lacks AssertPathExists=/dev/kvm'
grep -qx 'StartLimitIntervalSec=300' "$SBX_UNIT_DIR/sbx-worker@.service" || fail 'unit lacks StartLimitIntervalSec=300'
grep -qx 'StartLimitBurst=5' "$SBX_UNIT_DIR/sbx-worker@.service" || fail 'unit lacks StartLimitBurst=5'
grep -qx 'systemctl enable sbx-worker@sbx_py312.service' "$MOCK_LOG" || fail 'unit not enabled'
! grep -q 'systemctl enable --now' "$MOCK_LOG" || fail 'enable --now plus restart starts a fresh unit twice'
[[ "$(grep -cx 'systemctl restart sbx-worker@sbx_py312.service' "$MOCK_LOG")" == 1 ]] || fail 'the worker is not restarted exactly once'
grep -q 'sbx-worker@sbx_py312' "$SBX_ENV_DIR/manifest" || fail 'manifest does not record the worker'
pass 'installs the template unit, the slices, enables and restarts the worker once and records it'

# The worker's control socket (drain-if-idle, self-serve templates §7.3): a root-only runtime
# directory per worker, and its path in every worker env file.
grep -qx 'RuntimeDirectory=sbx/workers/%i' "$SBX_UNIT_DIR/sbx-worker@.service" && grep -qx 'RuntimeDirectoryMode=0700' "$SBX_UNIT_DIR/sbx-worker@.service" ||
  fail 'unit lacks RuntimeDirectory=sbx/workers/%i with RuntimeDirectoryMode=0700'
grep -qx 'SH_CONTROL_SOCKET=/run/sbx/workers/sbx_py312/control.sock' "$SBX_ENV_DIR/workers/sbx_py312.env" || fail 'the operator install has no SH_CONTROL_SOCKET of its own'
pass 'the unit has a root-only runtime directory for the control socket, and the env file names the socket in it'

# A worker that crash-looped into `failed` refuses a restart until reset: reset-failed comes first.
grep -A1 -x 'systemctl reset-failed sbx-worker@sbx_py312.service' "$MOCK_LOG" | grep -qx 'systemctl restart sbx-worker@sbx_py312.service' ||
  fail 'reset-failed does not run right before the restart (a failed unit would refuse it)'
pass 'clears a failed state (reset-failed) right before restarting the worker'

# SBX_WORKER_AT_BOOT (#796): 1, the default, enables the unit for boot; 0 installs and starts it but
# leaves it disabled; a re-install applies the value it is given. A bad value is refused before any
# systemctl call or file.
! grep -qx 'systemctl disable sbx-worker@sbx_py312.service' "$MOCK_LOG" || fail 'the default install disabled the worker'
[[ -f "$MOCK_ENABLED_DIR/sbx-worker@sbx_py312.service" ]] || fail 'the default install left the worker disabled'
for v in 2 yes '' ' 1' 01; do
  : >"$MOCK_LOG"
  ! SBX_WORKER_AT_BOOT="$v" bash "$INSTALL" "$(bundle sbx_noboot)" --snapshot default >"$TMP/out" 2>&1 ||
    fail "accepted SBX_WORKER_AT_BOOT='$v'"
  grep -q "SBX_WORKER_AT_BOOT='$v' must be 1" "$TMP/out" || fail "the SBX_WORKER_AT_BOOT='$v' refusal does not say why"
  ! grep -q systemctl "$MOCK_LOG" || fail "touched systemd before refusing SBX_WORKER_AT_BOOT='$v'"
  [[ ! -e "$SBX_ENV_DIR/workers/sbx_noboot.env" ]] || fail "wrote the env file before refusing SBX_WORKER_AT_BOOT='$v'"
done
pass 'refuses SBX_WORKER_AT_BOOT other than 0 or 1 (2, yes, an explicit empty value, " 1", 01) before touching anything'

: >"$MOCK_LOG"
SBX_WORKER_AT_BOOT=0 bash "$INSTALL" "$(bundle sbx_noboot)" --snapshot default >"$TMP/out" 2>&1 || fail 'install with SBX_WORKER_AT_BOOT=0'
[[ -f "$SBX_ENV_DIR/workers/sbx_noboot.env" ]] || fail 'SBX_WORKER_AT_BOOT=0 did not install the worker'
! grep -q 'systemctl enable sbx-worker@sbx_noboot' "$MOCK_LOG" || fail 'SBX_WORKER_AT_BOOT=0 enabled the worker'
[[ ! -e "$MOCK_ENABLED_DIR/sbx-worker@sbx_noboot.service" ]] || fail 'SBX_WORKER_AT_BOOT=0 left the worker enabled'
[[ "$(grep -cx 'systemctl restart sbx-worker@sbx_noboot.service' "$MOCK_LOG")" == 1 ]] || fail 'SBX_WORKER_AT_BOOT=0 did not start the worker exactly once'
grep -A1 -x 'systemctl reset-failed sbx-worker@sbx_noboot.service' "$MOCK_LOG" | grep -qx 'systemctl restart sbx-worker@sbx_noboot.service' ||
  fail 'SBX_WORKER_AT_BOOT=0: reset-failed does not run right before the restart'
grep -q 'sbx-worker@sbx_noboot attached to the relay' "$TMP/out" || fail 'SBX_WORKER_AT_BOOT=0 did not wait for the attach'
bash "$INSTALL" --uninstall sbx_noboot >"$TMP/out" 2>&1 || fail 'uninstall sbx_noboot'
pass 'SBX_WORKER_AT_BOOT=0 installs the worker and starts it once (and waits for the attach) without enabling it for boot'

# sbx_default was enabled by its install above: a re-install with 0 disables it, one with 1 enables it again.
[[ -f "$MOCK_ENABLED_DIR/sbx-worker@sbx_default.service" ]] || fail 'sbx_default is not enabled before the re-install'
: >"$MOCK_LOG"
SBX_WORKER_AT_BOOT=0 bash "$INSTALL" "$(bundle sbx_default)" --snapshot default >"$TMP/out" 2>&1 || fail 're-install sbx_default with SBX_WORKER_AT_BOOT=0'
grep -qx 'systemctl disable sbx-worker@sbx_default.service' "$MOCK_LOG" || fail 'a re-install with 0 did not disable the worker'
[[ ! -e "$MOCK_ENABLED_DIR/sbx-worker@sbx_default.service" ]] || fail 'a re-install with 0 left the worker enabled'
[[ "$(grep -cx 'systemctl restart sbx-worker@sbx_default.service' "$MOCK_LOG")" == 1 ]] || fail 'a re-install with 0 did not restart the worker once'
: >"$MOCK_LOG"
SBX_WORKER_AT_BOOT=1 bash "$INSTALL" "$(bundle sbx_default)" --snapshot default >"$TMP/out" 2>&1 || fail 're-install sbx_default with SBX_WORKER_AT_BOOT=1'
grep -qx 'systemctl enable sbx-worker@sbx_default.service' "$MOCK_LOG" || fail 'a re-install with 1 did not enable the worker'
! grep -q 'systemctl disable sbx-worker@sbx_default' "$MOCK_LOG" || fail 'a re-install with 1 disabled the worker'
[[ -f "$MOCK_ENABLED_DIR/sbx-worker@sbx_default.service" ]] || fail 'a re-install with 1 left the worker disabled'
pass 'a re-install keeps the chosen boot behavior: 0 disables a unit an earlier install enabled, 1 enables it again'

# #795: the worker's VMs live in pool-N cgroups beside the unit's own, which KillMode=control-group
# does not reach; the unit's ExecStopPost= helper ends them after every exit.
REAP="$SBX_LIBEXEC_DIR/sbx-reap-vms.sh"
grep -qxF "ExecStopPost=-$REAP %i" "$SBX_UNIT_DIR/sbx-worker@.service" ||
  fail "the unit does not run $REAP %i after the worker exits: $(grep ExecStopPost "$SBX_UNIT_DIR/sbx-worker@.service")"
[[ -f "$REAP" && "$(stat -c %a "$REAP" 2>/dev/null || stat -f %Lp "$REAP")" == 755 ]] || fail "$REAP is not installed 0755"
cmp -s "$REAP" "$SRC/deploy/sbx/reap-vms.sh" || fail "$REAP is not deploy/sbx/reap-vms.sh"
grep -qx "unit $REAP" "$SBX_ENV_DIR/manifest" || fail "the manifest does not record $REAP as a shared unit file"
: >"$MOCK_LOG"
! SBX_LIBEXEC_DIR='/tmp/a b' bash "$INSTALL" "$(bundle sbx_default)" --snapshot default >"$TMP/out" 2>&1 || fail 'accepted a non-plain SBX_LIBEXEC_DIR'
grep -q 'SBX_LIBEXEC_DIR=.* must be a plain absolute path' "$TMP/out" || fail 'the SBX_LIBEXEC_DIR refusal does not say why'
! grep -q systemctl "$MOCK_LOG" || fail 'touched systemd before refusing a non-plain SBX_LIBEXEC_DIR'
pass "the unit's ExecStopPost= runs the installed, recorded VM reaper; a non-plain SBX_LIBEXEC_DIR is refused first"

: >"$MOCK_LOG"
! MOCK_NO_ATTACH=1 bash "$INSTALL" "$(bundle sbx_default)" --snapshot default >"$TMP/out" 2>&1 || fail 'reported success with no attach'
grep -q 'journalctl -u sbx-worker@sbx_default _SYSTEMD_INVOCATION_ID=abc123' "$TMP/out" || fail 'no-attach failure does not name the journal'
grep -q 'about a minute to reach the relay' "$TMP/out" || fail 'the timeout does not mention the Secret sync delay'
pass 'fails, naming the journal and the token-sync delay, when the worker never logs an attach'

# The attach rule of setup-microvm.sh: an earlier refusal does not fail the wait, a later attach that
# holds succeeds, and an attach followed by `stream ended` with no re-attach fails.
ATTACHED='microvm-worker: attached, serving execs'
ENDED='microvm-worker: stream ended (rpc error: code = Unauthenticated desc = bad token); reconnecting in 612ms'
journal() { # journal DIR LOOK... -- each LOOK is the full journal at that look, lines separated by |
  local d="$1" i=0 look
  rm -rf "$d" && mkdir -p "$d" && shift
  for look in "$@"; do i=$((i + 1)); printf '%s\n' "$look" | tr '|' '\n' >"$d/$i"; done
}
journal "$TMP/j1" "$ATTACHED" "$ATTACHED|$ENDED" "$ATTACHED|$ENDED|$ATTACHED"
MOCK_JOURNAL_DIR="$TMP/j1" SBX_ATTACH_TIMEOUT=10 bash "$INSTALL" "$(bundle sbx_default)" --snapshot default >"$TMP/out" 2>&1 ||
  fail 'a refusal followed by an attach that holds was reported as a failure'
grep -q 'sbx-worker@sbx_default attached to the relay' "$TMP/out" || fail 'no attached message'
pass 'an attach that holds after an earlier refusal (Secret not yet synced) succeeds'

journal "$TMP/j2" "$ATTACHED" "$ATTACHED|$ENDED"
! MOCK_JOURNAL_DIR="$TMP/j2" SBX_ATTACH_TIMEOUT=3 bash "$INSTALL" "$(bundle sbx_default)" --snapshot default >"$TMP/out" 2>&1 ||
  fail 'an attach followed by stream ended and no re-attach was reported as attached'
grep -q 'journalctl -u sbx-worker@sbx_default _SYSTEMD_INVOCATION_ID=abc123' "$TMP/out" || fail 'the failure does not name the journal'
pass 'an attach that ends and never comes back fails, naming the journal'

# On a host agent's host the wanted-state run stops a registered build's worker no lease wants: a
# failed wait whose worker is cleanly stopped (ActiveState inactive) says so, and only then: not for a
# failed (crashed) or activating (between restarts) worker, nor one running, nor without the agent's
# timer. is-active answers 3 for all three non-active states, so each case sets it so.
HINT="raise SBX_ATTACH_TIMEOUT). Or, for a registered build's worker, this host's agent stopped it, as no lease wants it: the install is complete; check it with mocactl sbx templates activate ID --wait, and pass --no-wait next time. The reason is in:"
mkdir -p "$SBX_UNIT_DIR" && touch "$SBX_UNIT_DIR/sbx-host-agent-wanted.timer"
! MOCK_NO_ATTACH=1 MOCK_ACTIVE_RC=3 MOCK_ACTIVE_STATE=inactive SBX_ATTACH_TIMEOUT=1 bash "$INSTALL" "$(bundle sbx_default)" --snapshot default >"$TMP/out" 2>&1 ||
  fail 'a worker the agent stopped was reported as attached'
grep -qF "$HINT" "$TMP/out" || fail "a failed wait on a host agent's host, its worker inactive, does not name the agent"
for st in failed activating; do
  ! MOCK_NO_ATTACH=1 MOCK_ACTIVE_RC=3 MOCK_ACTIVE_STATE=$st SBX_ATTACH_TIMEOUT=1 bash "$INSTALL" "$(bundle sbx_default)" --snapshot default >"$TMP/out" 2>&1 ||
    fail "a worker in state $st was reported as attached"
  ! grep -qF "agent stopped it" "$TMP/out" || fail "named the agent for a worker in state $st"
  grep -qF 'raise SBX_ATTACH_TIMEOUT). The reason is in:' "$TMP/out" || fail "the message for a worker in state $st changed"
done
! MOCK_NO_ATTACH=1 MOCK_ACTIVE_RC=0 MOCK_ACTIVE_STATE=active SBX_ATTACH_TIMEOUT=1 bash "$INSTALL" "$(bundle sbx_default)" --snapshot default >"$TMP/out" 2>&1 ||
  fail 'a worker that never attached was reported as attached'
! grep -qF "agent stopped it" "$TMP/out" || fail 'named the agent for a worker still running'
rm -f "$SBX_UNIT_DIR/sbx-host-agent-wanted.timer"
! MOCK_NO_ATTACH=1 MOCK_ACTIVE_RC=3 MOCK_ACTIVE_STATE=inactive SBX_ATTACH_TIMEOUT=1 bash "$INSTALL" "$(bundle sbx_default)" --snapshot default >"$TMP/out" 2>&1 ||
  fail 'a stopped worker was reported as attached'
grep -q 'did not stay attached within 1s' "$TMP/out" || fail 'no attach failure'
! grep -qF "agent stopped it" "$TMP/out" || fail 'named the agent on a host without one'
grep -qF 'raise SBX_ATTACH_TIMEOUT). The reason is in:' "$TMP/out" || fail 'the message without the hint changed'
pass 'a failed wait names the host agent only on its host and only with the worker inactive (not failed, activating or active)'

: >"$MOCK_LOG"
! SBX_ATTACH_SETTLE=0 bash "$INSTALL" "$(bundle sbx_default)" --snapshot default >"$TMP/out" 2>&1 || fail 'accepted SBX_ATTACH_SETTLE=0'
grep -q 'SBX_ATTACH_SETTLE' "$TMP/out" || fail 'the SBX_ATTACH_SETTLE refusal does not say why'
! grep -q 'systemctl' "$MOCK_LOG" || fail 'touched systemd before refusing SBX_ATTACH_SETTLE=0'
pass 'refuses SBX_ATTACH_SETTLE below 1 before touching anything'

: >"$MOCK_LOG"
mkdir -p "$SBX_SRV/workspaces/sbx_py312/sbx-keepme"
bash "$INSTALL" --uninstall sbx_py312 >"$TMP/out" 2>&1 || fail 'uninstall'
grep -q 'systemctl disable --now sbx-worker@sbx_py312.service' "$MOCK_LOG" || fail 'unit not disabled'
grep -A1 'systemctl disable --now sbx-worker@sbx_py312.service' "$MOCK_LOG" | grep -qx 'systemctl stop sbx-sbx_py312.slice' ||
  fail 'the worker slice is not stopped after the unit is disabled (VMs left by a timed-out stop stay resident)'
[[ ! -f "$B" && ! -f "$SBX_UNIT_DIR/sbx-sbx_py312.slice" ]] || fail 'env file or slice kept'
[[ -d "$SBX_SRV/workspaces/sbx_py312/sbx-keepme" ]] || fail 'uninstall removed workspace data'
grep -q "left in place: $SBX_SRV/workspaces/sbx_py312" "$TMP/out" || fail 'uninstall does not say what it kept'
pass '--uninstall stops and removes the worker, keeps (and names) its workspace data'

# Uninstall matches the worker's manifest lines exactly: removing `a` keeps `ba`'s.
bash "$INSTALL" "$(bundle a)" --snapshot default >"$TMP/out" 2>&1 || fail 'install a'
bash "$INSTALL" "$(bundle ba)" --snapshot default >"$TMP/out" 2>&1 || fail 'install ba'
bash "$INSTALL" --uninstall a >"$TMP/out" 2>&1 || fail 'uninstall a'
M="$SBX_ENV_DIR/manifest"
! grep -q 'sbx-worker@a \|/a-relay-ca\.crt' "$M" || fail "a's manifest lines kept: $(cat "$M")"
grep -qx "worker sbx-worker@ba $SBX_ENV_DIR/workers/ba.env $SBX_UNIT_DIR/sbx-ba.slice" "$M" || fail "uninstalling a dropped ba's worker line: $(cat "$M")"
grep -qx "file $SBX_ENV_DIR/workers/ba-relay-ca.crt" "$M" || fail "uninstalling a dropped ba's CA line: $(cat "$M")"
[[ -f "$SBX_ENV_DIR/workers/ba-relay-ca.crt" && -f "$SBX_ENV_DIR/workers/ba.env" ]] || fail "uninstalling a removed ba's files"
pass "--uninstall a keeps worker ba's manifest lines and files (fixed-string match)"

# The shared units stay while any worker is left, and go with the last one (spec §8.2's undo).
[[ -f "$SBX_UNIT_DIR/sbx-worker@.service" && -f "$SBX_UNIT_DIR/sbx.slice" ]] || fail 'shared units removed while workers remain'
grep -qx "unit $SBX_UNIT_DIR/sbx.slice" "$M" || fail 'the manifest lost the shared units while workers remain'
bash "$INSTALL" --uninstall ba >"$TMP/out" 2>&1 || fail 'uninstall ba'
bash "$INSTALL" --uninstall sbx_default >"$TMP/out" 2>&1 || fail 'uninstall sbx_default (no worker after it)'
[[ ! -e "$SBX_UNIT_DIR/sbx-worker@.service" && ! -e "$SBX_UNIT_DIR/sbx.slice" ]] || fail 'shared units kept after the last worker'
[[ ! -e "$SBX_UNIT_DIR/sbx.slice.d" ]] || fail 'the sbx.slice drop-in (or its directory) kept after the last worker'
[[ ! -e "$REAP" ]] || fail "$REAP kept after the last worker"
grep -q "removed $REAP" "$TMP/out" || fail "the last uninstall does not say it removed $REAP"
grep -q "removed $SBX_UNIT_DIR/sbx-worker@.service" "$TMP/out" && grep -q "removed $SBX_UNIT_DIR/sbx.slice" "$TMP/out" ||
  fail 'the last uninstall does not say it removed the shared units'
[[ ! -s "$M" ]] || fail "the manifest still lists something after the last worker: $(cat "$M")"
[[ -d "$SBX_SRV/workspaces/sbx_default" ]] || fail 'the last uninstall removed workspace data'
# daemon-reload runs after the unit files are gone, so systemd forgets them.
bash "$INSTALL" "$(bundle sbx_default)" --snapshot default >"$TMP/out" 2>&1 || fail 'reinstall sbx_default'
: >"$MOCK_LOG"
bash "$INSTALL" --uninstall sbx_default >"$TMP/out" 2>&1 || fail 'uninstall sbx_default again'
[[ "$(tail -1 "$MOCK_LOG")" == 'systemctl daemon-reload' ]] || fail "daemon-reload is not the last step of the undo: $(tail -1 "$MOCK_LOG")"
# sbx.slice is stopped before its file goes: removed alone, it stays loaded in systemd until a reboot.
grep -qx 'systemctl stop sbx.slice' "$MOCK_LOG" || fail 'the last uninstall does not stop sbx.slice'
[[ "$(grep -n 'systemctl stop sbx.slice' "$MOCK_LOG" | cut -d: -f1)" -lt "$(grep -n 'systemctl daemon-reload' "$MOCK_LOG" | tail -1 | cut -d: -f1)" ]] ||
  fail 'sbx.slice is stopped after the daemon-reload'
! grep -q 'systemctl stop sbx-worker@.service' "$MOCK_LOG" || fail 'tried to stop the template unit file itself'
[[ ! -e "$SBX_UNIT_DIR/sbx-worker@.service" ]] || fail 'reinstall + uninstall left the template unit'
pass '--uninstall of the last worker stops sbx.slice, removes it, the shared unit and its VM reaper, then daemon-reloads; workspace data stays'

# #1124: a template build runs in its own scope, sbx.slice/sbx-build-<pid>.scope, outside every
# worker's unit; one started by hand is bound to no service. The last worker's uninstall stops any
# that is still active, through systemd (never an rmdir of its cgroup), before the shared units go;
# with none active it stops nothing. A name that is not a build scope's is never stopped.
bash "$INSTALL" "$(bundle sbx_default)" --snapshot default >"$TMP/out" 2>&1 || fail 'reinstall sbx_default (build scopes)'
: >"$MOCK_LOG"
MOCK_BUILD_SCOPES='sbx-build-123.scope sbx-build-x.scope' bash "$INSTALL" --uninstall sbx_default >"$TMP/out" 2>&1 || fail 'uninstall sbx_default with a build scope active'
grep -qx "systemctl list-units --type=scope --state=active --plain --no-legend sbx-build-\*.scope" "$MOCK_LOG" || fail "the last uninstall does not list the active build scopes: $(cat "$MOCK_LOG")"
{ [[ "$(grep -c '^systemctl stop sbx-build-' "$MOCK_LOG")" == 1 ]] && grep -qx 'systemctl stop sbx-build-123.scope' "$MOCK_LOG"; } || fail "the last uninstall does not stop sbx-build-123.scope alone, once: $(grep '^systemctl stop' "$MOCK_LOG")"
[[ "$(grep -n 'systemctl stop sbx-build-123.scope' "$MOCK_LOG" | cut -d: -f1)" -lt "$(grep -n 'systemctl stop sbx.slice' "$MOCK_LOG" | cut -d: -f1)" ]] || fail 'the build scope is stopped after sbx.slice'
grep -q 'stopped sbx-build-123.scope' "$TMP/out" || fail 'the last uninstall does not say it stopped the build scope'
[[ ! -e "$SBX_UNIT_DIR/sbx.slice" ]] || fail 'sbx.slice kept after stopping a build scope'
bash "$INSTALL" "$(bundle sbx_default)" --snapshot default >"$TMP/out" 2>&1 || fail 'reinstall sbx_default (no build scope)'
: >"$MOCK_LOG"
bash "$INSTALL" --uninstall sbx_default >"$TMP/out" 2>&1 || fail 'uninstall sbx_default with no build scope'
! grep -q '^systemctl stop sbx-build-' "$MOCK_LOG" || fail "stopped a build scope where none is active: $(grep '^systemctl stop' "$MOCK_LOG")"
# --keep-shared (the host agent's retire of one build) never stops a build, the agent's own included.
bash "$INSTALL" "$(bundle sbx_default)" --snapshot default >"$TMP/out" 2>&1 || fail 'reinstall sbx_default (keep-shared)'
: >"$MOCK_LOG"
MOCK_BUILD_SCOPES='sbx-build-123.scope' bash "$INSTALL" --uninstall sbx_default --keep-shared >"$TMP/out" 2>&1 || fail 'uninstall sbx_default --keep-shared'
! grep -q 'sbx-build-' "$MOCK_LOG" || fail "--keep-shared touched a build scope: $(grep 'sbx-build-' "$MOCK_LOG")"
bash "$INSTALL" --uninstall sbx_default >"$TMP/out" 2>&1 || fail 'uninstall sbx_default after --keep-shared'
pass 'the last worker'"'"'s --uninstall stops an active sbx-build-<pid>.scope through systemctl before the shared units go; none active, none stopped; --keep-shared never (#1124)'

# The reaper itself (deploy/sbx/reap-vms.sh), on a fake cgroup v2 tree under SBX_CGROUP_ROOT. Each
# fake cgroup holds one real, detached `sleep` (not this shell's child, so a killed one is reaped
# and kill -0 sees it gone). A fake kernel in the background plays cgroup.kill and cgroup.events:
# a `1` in cgroup.kill kills the cgroup's pids, after a delay the reaper has to wait out; a cgroup
# whose pids are all gone is emptied. Either way the cgroup then reports `populated 0`.
CG="$TMP/cgroup"
fake_cg() { # fake_cg DIR [nokill]: a populated cgroup holding one live process; nokill = no cgroup.kill
  mkdir -p "$1"
  (sleep 300 >/dev/null 2>&1 &
    echo $! >"$1/cgroup.procs")
  printf 'populated 1\nfrozen 0\n' >"$1/cgroup.events"
  [[ "${2-}" == nokill ]] || : >"$1/cgroup.kill"
}
alive() { kill -0 "$(cat "$1/cgroup.procs")" 2>/dev/null; }
fake_kernel() {
  local d pid live
  for _ in $(seq 1 200); do
    for d in "$CG"/*/*/*/; do
      d="${d%/}"
      [[ -s "$d/cgroup.procs" ]] || continue
      if [[ -f "$d/cgroup.kill" ]] && grep -qx 1 "$d/cgroup.kill"; then
        sleep 0.5
        while read -r pid; do kill -KILL "$pid" 2>/dev/null || true; done <"$d/cgroup.procs"
      fi
      live=''
      while read -r pid; do ! kill -0 "$pid" 2>/dev/null || live=1; done <"$d/cgroup.procs"
      [[ -n "$live" ]] || { : >"$d/cgroup.procs"; printf 'populated 0\nfrozen 0\n' >"$d/cgroup.events"; }
    done
    sleep 0.05
  done
}
S1="$CG/sbx.slice/sbx-w1.slice" S2="$CG/sbx.slice/sbx-w2.slice"
fake_cg "$S1/pool-0"
fake_cg "$S1/pool-1" nokill # a kernel before 5.14: no cgroup.kill, so SIGKILL from cgroup.procs
fake_cg "$S1/sbx-worker@w1.service"
fake_cg "$S1/pool-x"
fake_cg "$S1/vm-vm-3.scope"
fake_cg "$S2/pool-0"
mkdir -p "$S1/pool-2" && printf 'populated 0\nfrozen 0\n' >"$S1/pool-2/cgroup.events" && : >"$S1/pool-2/cgroup.kill" # already empty
fake_kernel &
KPID=$!
SBX_CGROUP_ROOT="$CG" SERVICE_RESULT=timeout bash "$SRC/deploy/sbx/reap-vms.sh" w1 >"$TMP/out" 2>&1 || fail 'the reaper failed the stop'
kill "$KPID" 2>/dev/null || true
wait "$KPID" 2>/dev/null || true
for p in pool-0 pool-1; do
  grep -qx 'populated 0' "$S1/$p/cgroup.events" || fail "$p was not emptied before the reaper returned"
done
grep -qx 1 "$S1/pool-0/cgroup.kill" || fail 'pool-0 was not killed through cgroup.kill'
grep -q '2 VM cgroup(s) of worker w1 emptied' "$TMP/out" || fail 'the reaper does not report the two cgroups it emptied'
[[ ! -s "$S1/pool-2/cgroup.kill" ]] || fail 'the reaper wrote cgroup.kill of an already empty pool-2'
for d in "$S1/sbx-worker@w1.service" "$S1/pool-x" "$S1/vm-vm-3.scope" "$S2/pool-0"; do
  alive "$d" || fail "the reaper killed ${d#"$CG"/}, which is not one of worker w1's pool-N cgroups"
  [[ ! -f "$d/cgroup.kill" || ! -s "$d/cgroup.kill" ]] || fail "the reaper wrote ${d#"$CG"/}/cgroup.kill"
  kill -KILL "$(cat "$d/cgroup.procs")" 2>/dev/null || true
done
pass "the reaper kills worker w1's pool-N cgroups (cgroup.kill, or SIGKILL without it) and waits for them; w2's slice, the unit's own cgroup and other names untouched"

# It never fails the stop: a missing slice, a bad id and a cgroup that never empties all exit 0.
SBX_CGROUP_ROOT="$CG" bash "$SRC/deploy/sbx/reap-vms.sh" w9 >"$TMP/out" 2>&1 || fail 'a missing slice failed the stop'
[[ ! -s "$TMP/out" ]] || fail "a missing slice is not a silent no-op: $(cat "$TMP/out")"
SBX_CGROUP_ROOT="$CG" bash "$SRC/deploy/sbx/reap-vms.sh" '../w1' >"$TMP/out" 2>&1 || fail 'a bad id failed the stop'
grep -q 'not a worker id' "$TMP/out" || fail 'a bad id is not logged'
fake_cg "$S1/pool-5"
SBX_CGROUP_ROOT="$CG" SBX_REAP_TIMEOUT=1 bash "$SRC/deploy/sbx/reap-vms.sh" w1 >"$TMP/out" 2>&1 || fail 'a cgroup that never empties failed the stop'
grep -q 'pool-5: still populated after 1s' "$TMP/out" || fail "a cgroup that never empties is not logged: $(cat "$TMP/out")"
kill -KILL "$(cat "$S1/pool-5/cgroup.procs")" 2>/dev/null || true
pass 'the reaper exits 0 on a missing slice (silently), a bad id and a cgroup still populated at its timeout (logged)'

# The janitor (spec §8.3): --janitor BUNDLE_DIR installs the script, its env, its token and the two
# units, enables the timer and records all of it as its own manifest kind; --uninstall-janitor
# reverses it; uninstalling the last worker leaves it alone.
JTOKEN="$(printf 'k%.0s' {1..64})"
jbundle() { # jbundle [ENV_TEXT]: a janitor bundle as setup.sh writes it
  local d="$TMP/jbundle"
  rm -rf "$d" && mkdir -p "$d"
  printf '%s' "${1-$'SBX_API_URL=https://sbx-api.apps.example.invalid\nSBX_JANITOR_AGE=3900\n'}" >"$d/janitor.env"
  printf '%s' "$JTOKEN" >"$d/janitor.token"
  echo "$d"
}
mode() { stat -c %a "$1" 2>/dev/null || stat -f %Lp "$1"; }
M="$SBX_ENV_DIR/manifest"

# Refusals, before anything is written or systemd is touched.
for bad in 'SBX_API_URL=http://sbx-api.example.invalid' 'SBX_API_URL=https://x/../y' 'SBX_JANITOR_AGE=1h' \
  $'SBX_API_URL=https://sbx-api.example.invalid\nSBX_JANITOR_AGE=03600' $'SBX_API_URL=https://sbx-api.example.invalid\nSBX_JANITOR_AGE=0900' \
  $'SBX_API_URL=https://sbx-api.example.invalid\nSBX_JANITOR_AGE=60' $'SBX_API_URL=https://sbx-api.example.invalid\nSBX_JANITOR_AGE=0' \
  $'SBX_API_URL=https://sbx-api.example.invalid\nSBX_JANITOR_AGE=3900\nSBX_JANITOR_TOKEN=leaked'; do
  : >"$MOCK_LOG"
  ! bash "$INSTALL" --janitor "$(jbundle "$bad"$'\n')" >"$TMP/out" 2>&1 || fail "installed a janitor bundle with: $bad"
  ! grep -q systemctl "$MOCK_LOG" || fail "touched systemd before refusing: $bad"
  [[ ! -e "$SBX_LIBEXEC_DIR/sbx-janitor.sh" ]] || fail "wrote the janitor before refusing: $bad"
done
d="$(jbundle)"; printf 'tooShortSecret' >"$d/janitor.token"
! bash "$INSTALL" --janitor "$d" >"$TMP/out" 2>&1 || fail 'installed a token under 32 characters'
! grep -q tooShortSecret "$TMP/out" || fail 'the short-token refusal printed the token'
d="$(jbundle)"; printf 'not a cert' >"$d/api-ca.crt"
! bash "$INSTALL" --janitor "$d" >"$TMP/out" 2>&1 || fail 'installed an api-ca.crt that holds no certificate'
mkdir -p "$TMP/nojq"
for t in bash cat grep sed install mkdir chmod rm mv id tail cut touch dirname; do ln -sf "$(command -v "$t")" "$TMP/nojq/$t"; done
ln -sf "$TMP/bin/systemctl" "$TMP/nojq/systemctl"
! PATH="$TMP/nojq" "$TMP/nojq/bash" "$INSTALL" --janitor "$(jbundle)" >"$TMP/out" 2>&1 || fail 'installed the janitor on a host without jq and curl'
grep -q 'needs jq' "$TMP/out" || fail 'the missing-jq refusal does not say so'
pass '--janitor refuses a bad URL, a wait with a leading zero or of 60 s or less, a token in janitor.env, a short token, a bad CA, and a host without jq/curl'

: >"$MOCK_LOG"
d="$(jbundle)"
printf -- '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n' >"$d/api-ca.crt"
bash "$INSTALL" --janitor "$d" >"$TMP/out" 2>&1 || fail 'install the janitor'
JE="$SBX_ENV_DIR/janitor.env" JT="$SBX_ENV_DIR/janitor.token" JS="$SBX_LIBEXEC_DIR/sbx-janitor.sh"
[[ "$(mode "$JE")" == 600 && "$(mode "$JT")" == 600 && "$(mode "$JS")" == 755 ]] ||
  fail "modes: env $(mode "$JE"), token $(mode "$JT"), script $(mode "$JS")"
[[ "$(cat "$JT")" == "$JTOKEN" ]] || fail 'janitor.token is not the bundle token'
! grep -qF "$JTOKEN" "$JE" || fail 'the token is in janitor.env'
grep -qx 'SBX_API_URL=https://sbx-api.apps.example.invalid' "$JE" && grep -qx 'SBX_JANITOR_AGE=3900' "$JE" || fail "janitor.env: $(cat "$JE")"
grep -qx "SBX_API_CA_FILE=$SBX_ENV_DIR/janitor-api-ca.crt" "$JE" || fail 'janitor.env does not point at the installed API CA'
[[ -f "$SBX_ENV_DIR/janitor-api-ca.crt" ]] || fail 'the API CA was not installed'
cmp -s "$JS" "$SRC/deploy/sbx/janitor.sh" || fail 'the installed script is not deploy/sbx/janitor.sh'
S="$SBX_UNIT_DIR/sbx-janitor.service"
grep -qx "EnvironmentFile=$SBX_ENV_DIR/janitor.env" "$S" || fail 'the service does not read the installed janitor.env'
grep -qx "Environment=SBX_JANITOR_TOKEN_FILE=$SBX_ENV_DIR/janitor.token" "$S" || fail 'the service does not name the installed token'
grep -qx "Environment=SBX_ENV_DIR=$SBX_ENV_DIR" "$S" && grep -qx "Environment=SBX_SRV=$SBX_SRV" "$S" || fail 'the service does not name the env dir and srv'
grep -qx "ReadWritePaths=-$SBX_SRV/workspaces" "$S" || fail 'the service cannot write the workspace roots'
grep -qx "ExecStart=$JS" "$S" || fail 'the service does not run the installed script'
! grep -q '/etc/sbx\|/srv/sbx\|/usr/local/libexec' "$S" || fail "the service keeps a default path: $(grep -n '/etc/sbx\|/srv/sbx\|/usr/local/libexec' "$S")"
cmp -s "$SBX_UNIT_DIR/sbx-janitor.timer" "$SRC/deploy/sbx/sbx-janitor.timer" || fail 'the timer is not deploy/sbx/sbx-janitor.timer'
grep -A1 -x 'systemctl daemon-reload' "$MOCK_LOG" | grep -qx 'systemctl enable --now sbx-janitor.timer' || fail "the timer is not enabled after a daemon-reload: $(cat "$MOCK_LOG")"
! grep -qF "$JTOKEN" "$MOCK_LOG" "$TMP/out" || fail 'the token reached systemctl argv or the log'
for f in "$JE" "$JT" "$JS" "$S" "$SBX_UNIT_DIR/sbx-janitor.timer" "$SBX_ENV_DIR/janitor-api-ca.crt"; do
  grep -qx "janitor $f" "$M" || fail "the manifest does not record janitor $f: $(cat "$M")"
done
! grep -q '^unit .*janitor' "$M" || fail 'the janitor is recorded as a shared unit (the last worker uninstall would remove it)'
pass '--janitor installs the 0755 script, 0600 env and token, the CA and both units, enables the timer, records each as janitor'

# Re-run without a CA: the CA and its env line go; nothing else changes.
bash "$INSTALL" --janitor "$(jbundle)" >"$TMP/out" 2>&1 || fail 're-install the janitor without a CA'
! grep -q SBX_API_CA_FILE "$JE" && [[ ! -e "$SBX_ENV_DIR/janitor-api-ca.crt" ]] || fail 'a re-install without a CA keeps it'
! grep -qx "janitor $SBX_ENV_DIR/janitor-api-ca.crt" "$M" || fail 'the manifest keeps the dropped CA'
[[ "$(grep -c "^janitor $JE\$" "$M")" == 1 ]] || fail 'a re-install records janitor.env twice'
pass 'a re-install without api-ca.crt drops it and records nothing twice'

# The installed janitor runs from its unit's environment: SBX_ENV_DIR's env file and token.
mkdir -p "$TMP/jbin"
printf '#!/usr/bin/env bash\nprintf "%%s\\n" "$*" >>%q\necho %q\n' "$TMP/jcurl.log" '{"live":[],"terminated":[]}' >"$TMP/jbin/curl"
chmod +x "$TMP/jbin/curl"
(
  set -a
  # shellcheck disable=SC1090 # the installed env file
  . "$JE"
  set +a
  SBX_JANITOR_TOKEN_FILE="$JT" PATH="$TMP/jbin:$PATH" "$JS"
) >"$TMP/out" 2>&1 || fail 'the installed janitor does not run from its env file'
grep -q '"janitor":"summary"' "$TMP/out" || fail 'the installed janitor printed no summary'
pass 'the installed janitor runs from the installed env file and token'

# Uninstalling the last worker leaves the janitor; --uninstall-janitor removes exactly it.
bash "$INSTALL" "$(bundle sbx_default)" --snapshot default >"$TMP/out" 2>&1 || fail 'install sbx_default beside the janitor'
bash "$INSTALL" --uninstall sbx_default >"$TMP/out" 2>&1 || fail 'uninstall the last worker'
[[ ! -e "$SBX_UNIT_DIR/sbx-worker@.service" ]] || fail 'the last worker uninstall left the template unit'
[[ -f "$S" && -f "$SBX_UNIT_DIR/sbx-janitor.timer" && -f "$JS" && -f "$JE" && -f "$JT" ]] || fail 'the last worker uninstall removed the janitor'
grep -q '^janitor ' "$M" || fail 'the last worker uninstall dropped the janitor from the manifest'
bash "$INSTALL" "$(bundle sbx_py312)" --snapshot py312 >"$TMP/out" 2>&1 || fail 'install sbx_py312 beside the janitor'
: >"$MOCK_LOG"
bash "$INSTALL" --uninstall-janitor >"$TMP/out" 2>&1 || fail '--uninstall-janitor'
[[ -f "$SBX_ENV_DIR/workers/sbx_py312.env" && -f "$SBX_UNIT_DIR/sbx-worker@.service" && -f "$SBX_UNIT_DIR/sbx-sbx_py312.slice" ]] ||
  fail "--uninstall-janitor removed a worker's files"
grep -q '^worker sbx-worker@sbx_py312 ' "$M" && grep -q '^unit ' "$M" || fail "--uninstall-janitor dropped worker lines: $(cat "$M")"
! grep -q 'disable --now sbx-worker' "$MOCK_LOG" || fail '--uninstall-janitor stopped a worker'
grep -qx 'systemctl disable --now sbx-janitor.timer' "$MOCK_LOG" || fail 'the timer was not disabled'
[[ "$(tail -1 "$MOCK_LOG")" == 'systemctl daemon-reload' ]] || fail 'daemon-reload is not the last step of --uninstall-janitor'
for f in "$S" "$SBX_UNIT_DIR/sbx-janitor.timer" "$JS" "$JE" "$JT"; do [[ ! -e "$f" ]] || fail "--uninstall-janitor left $f"; done
! grep -q '^janitor ' "$M" || fail "--uninstall-janitor left manifest lines: $(cat "$M")"
[[ -d "$SBX_SRV/workspaces/sbx_default" ]] || fail '--uninstall-janitor removed workspace data'
bash "$INSTALL" --uninstall-janitor >"$TMP/out" 2>&1 || fail 'a second --uninstall-janitor fails (it should be a no-op)'
bash "$INSTALL" --uninstall sbx_py312 >"$TMP/out" 2>&1 || fail 'uninstall sbx_py312'
[[ ! -s "$M" ]] || fail "the manifest is not empty once the janitor and every worker are gone: $(cat "$M")"
! bash "$INSTALL" --janitor "$(jbundle)" --uninstall sbx_py312 >"$TMP/out" 2>&1 || fail 'accepted --janitor with --uninstall'
pass 'the last worker uninstall leaves the janitor; --uninstall-janitor removes exactly its files and lines, never a worker'

# Egress (#623): one moca-egress per host, a seeded allowlist, the worker wired to its socket. The
# state is clean here (no worker, no janitor, an empty manifest), so the first install installs the unit.
EM="$SBX_ENV_DIR/manifest"
sha_of() { shasum -a 256 "$1" 2>/dev/null | cut -d' ' -f1 || sha256sum "$1" | cut -d' ' -f1; }
# The default seed is deploy/sbx/egress-allow.env beside the installer.
EXPECTED_ALLOW="$(sed -n 's/^MOCA_EGRESS_ALLOW=//p' "$SRC/deploy/sbx/egress-allow.env" | tail -1)"
[[ -n "$EXPECTED_ALLOW" ]] || fail 'deploy/sbx/egress-allow.env has no MOCA_EGRESS_ALLOW line'
U="$SBX_UNIT_DIR/moca-egress.service" E="$SBX_ENV_DIR/moca-egress.env"
[[ ! -e "$U" && ! -s "$EM" ]] || fail 'the egress block does not start from a clean host'
: >"$MOCK_LOG"
bash "$INSTALL" "$(bundle sbx_eg)" --snapshot default >"$TMP/out" 2>&1 || fail 'install with egress'
grep -qx "EnvironmentFile=$E" "$U" || fail 'egress unit does not read this host env file'
! grep -q '^#' "$U" || fail 'egress unit kept source comments'
grep -qx 'ExecStart=/usr/local/bin/moca-egress' "$U" || fail 'egress unit lost its ExecStart'
[[ "$(mode "$E")" == 644 ]] || fail "the egress env file is not 0644 ($(mode "$E"))"
grep -qxF "MOCA_EGRESS_ALLOW=$EXPECTED_ALLOW" "$E" || fail 'allowlist not seeded from deploy/sbx/egress-allow.env'
grep -qx 'MOCA_EGRESS_CONTROL_SOCK=/run/moca-egress/control.sock' "$SBX_ENV_DIR/workers/sbx_eg.env" || fail 'worker not wired to the egress socket'
D="$SBX_UNIT_DIR/sbx-worker@sbx_eg.service.d/egress.conf"
[[ "$(cat "$D" 2>/dev/null)" == $'[Unit]\nAfter=moca-egress.service\nWants=moca-egress.service' ]] || fail "the egress worker's drop-in is not After=/Wants=moca-egress: $(cat "$D" 2>&1)"
! grep -v '^#' "$SBX_UNIT_DIR/sbx-worker@.service" | grep -q 'moca-egress' || fail 'the shared worker unit names moca-egress: every worker would start it'
grep -qx 'systemctl enable moca-egress.service' "$MOCK_LOG" || fail 'moca-egress not enabled'
e="$(grep -nx 'systemctl restart moca-egress.service\|systemctl start moca-egress.service' "$MOCK_LOG" | head -1 | cut -d: -f1)"
w="$(grep -nx 'systemctl restart sbx-worker@sbx_eg.service' "$MOCK_LOG" | cut -d: -f1)"
[[ -n "$e" && -n "$w" ]] && ((e < w)) || fail "moca-egress not started before the worker (egress line '$e', worker line '$w')"
grep -qx "egress unit $U $(sha_of "$U")" "$EM" && grep -qx "egress file $E $(sha_of "$E")" "$EM" || fail "egress files and their digests not in the manifest: $(cat "$EM")"
pass 'installs moca-egress before the worker, seeds the allowlist, wires the socket, records it'

# A --no-egress worker never depends on moca-egress, whatever unit of it the host has; re-installing
# the egress worker with --no-egress drops its drop-in, and --uninstall removes it.
bash "$INSTALL" "$(bundle sbx_noeg)" --snapshot default --no-egress >"$TMP/out" 2>&1 || fail "install --no-egress beside an egress worker: $(cat "$TMP/out")"
[[ ! -e "$SBX_UNIT_DIR/sbx-worker@sbx_noeg.service.d" ]] || fail 'a --no-egress worker got a moca-egress drop-in'
bash "$INSTALL" "$(bundle sbx_eg)" --snapshot default --no-egress >"$TMP/out" 2>&1 || fail 're-install the egress worker with --no-egress'
[[ ! -e "$SBX_UNIT_DIR/sbx-worker@sbx_eg.service.d" ]] || fail 'a re-install with --no-egress kept the moca-egress drop-in'
bash "$INSTALL" "$(bundle sbx_eg)" --snapshot default >"$TMP/out" 2>&1 || fail 're-install the egress worker with egress'
[[ -f "$D" ]] || fail 'the drop-in did not come back with egress'
bash "$INSTALL" --uninstall sbx_noeg >"$TMP/out" 2>&1 || fail 'uninstall the --no-egress worker'
pass 'only an egress worker depends on moca-egress (its own drop-in); --no-egress drops it'

# A second worker shares the one moca-egress: nothing to restart, and the unit stays when one worker goes.
: >"$MOCK_LOG"
bash "$INSTALL" "$(bundle sbx_eg2)" --snapshot default >"$TMP/out" 2>&1 || fail 'install a second worker with egress'
! grep -q 'systemctl \(re\)\{0,1\}start moca-egress' "$MOCK_LOG" || fail 'an unchanged moca-egress was restarted'
grep -qx 'systemctl enable moca-egress.service' "$MOCK_LOG" || fail 'the second install did not keep moca-egress enabled'
bash "$INSTALL" --uninstall sbx_eg2 >"$TMP/out" 2>&1 || fail 'uninstall the second worker'
[[ -f "$U" && -f "$E" ]] || fail 'uninstalling one of two workers removed the shared moca-egress'
pass 'a second worker shares moca-egress without restarting it; one uninstall leaves it'

# A moca-egress that is not running is started (after clearing a failed state), not just enabled.
: >"$MOCK_LOG"
MOCK_ACTIVE_RC=3 bash "$INSTALL" "$(bundle sbx_eg)" --snapshot default >"$TMP/out" 2>&1 || fail 're-install with moca-egress inactive'
grep -A1 -x 'systemctl reset-failed moca-egress.service' "$MOCK_LOG" | grep -qx 'systemctl start moca-egress.service' ||
  fail 'an inactive moca-egress was not reset and started'
pass 'starts an inactive moca-egress (reset-failed first)'

# An operator's edit survives a re-run.
echo 'MOCA_EGRESS_ALLOW=pypi.org' >"$E"
bash "$INSTALL" "$(bundle sbx_eg)" --snapshot default >"$TMP/out" 2>&1 || fail 're-install with egress'
grep -qx 'MOCA_EGRESS_ALLOW=pypi.org' "$E" || fail 'a re-run overwrote the allowlist'
pass 'a re-run keeps an edited allowlist'

# The last uninstall removes the unit it installed, and keeps an env file the operator edited.
bash "$INSTALL" --uninstall sbx_eg >"$TMP/out" 2>&1 || fail 'uninstall sbx_eg'
[[ ! -e "$U" ]] || fail 'the last uninstall kept the egress unit it installed'
grep -qx 'systemctl disable --now moca-egress.service' "$MOCK_LOG" || fail 'moca-egress was not stopped before its unit was removed'
[[ "$(cat "$E")" == 'MOCA_EGRESS_ALLOW=pypi.org' ]] && grep -q "kept $E (edited)" "$TMP/out" || fail 'the last uninstall dropped an edited allowlist'
! grep -q '^egress' "$EM" || fail "egress lines left in the manifest: $(cat "$EM")"
rm -f "$E"
bash "$INSTALL" "$(bundle sbx_eg)" --snapshot default >"$TMP/out" 2>&1 || fail 're-install sbx_eg'
bash "$INSTALL" --uninstall sbx_eg >"$TMP/out" 2>&1 || fail 'uninstall sbx_eg again'
[[ ! -e "$U" && ! -e "$E" ]] || fail 'the last uninstall kept an unedited egress env file'
pass 'the last uninstall removes the egress unit, and the env file unless it was edited'

# Without egress-allow.env beside it, the script falls back to the GitHub hosts and says so -- but
# only when the default is actually consumed: a run with MOCA_EGRESS_ALLOW exported, or --no-egress,
# never seeds from it and so never warns.
COPY="$TMP/scriptcopy/deploy/sbx"
mkdir -p "$COPY/../microvm"
cp "$SRC/deploy/sbx/install-host.sh" "$SRC/deploy/sbx/sbx.slice" "$SRC/deploy/sbx/sbx-worker@.service" "$SRC/deploy/sbx/reap-vms.sh" "$SRC/deploy/sbx/lease-timing.sh" "$COPY/"
cp "$SRC/deploy/microvm/moca-egress.service" "$COPY/../microvm/"
bash "$COPY/install-host.sh" "$(bundle sbx_fb)" --snapshot default >"$TMP/out" 2>&1 || fail 'install from a script copy without egress-allow.env'
grep -q 'falling back to the GitHub hosts' "$TMP/out" || fail 'no fallback warning beside a missing egress-allow.env'
grep -qx 'MOCA_EGRESS_ALLOW=api.github.com,github.com,codeload.github.com,objects.githubusercontent.com' "$E" ||
  fail 'the fallback did not seed the GitHub hosts'
bash "$INSTALL" --uninstall sbx_fb >"$TMP/out" 2>&1 || fail 'uninstall sbx_fb'
MOCA_EGRESS_ALLOW=pypi.org bash "$COPY/install-host.sh" "$(bundle sbx_fb2)" --snapshot default >"$TMP/out" 2>&1 ||
  fail 'install from a script copy with MOCA_EGRESS_ALLOW set'
! grep -q 'falling back to the GitHub hosts' "$TMP/out" || fail 'warned although MOCA_EGRESS_ALLOW was set'
grep -qx 'MOCA_EGRESS_ALLOW=pypi.org' "$E" || fail 'the exported allowlist was not seeded'
bash "$COPY/install-host.sh" "$(bundle sbx_fb3)" --snapshot default --no-egress >"$TMP/out" 2>&1 ||
  fail 'install from a script copy with --no-egress'
! grep -q 'falling back to the GitHub hosts' "$TMP/out" || fail 'warned although --no-egress was given'
for id in sbx_fb2 sbx_fb3; do bash "$INSTALL" --uninstall "$id" >"$TMP/out" 2>&1 || fail "uninstall $id"; done
# An install that fails part-way leaves no temp file behind: here the unit's source is missing, so
# writing the unit text fails after its temp file exists.
# mktemp is shimmed to create its files in one directory: macOS's ignores TMPDIR without a template.
rm "$COPY/../microvm/moca-egress.service"
mkdir -p "$TMP/mt" "$TMP/mtbin"
printf '#!/usr/bin/env bash\nexec %q "%s/mt/tmp.XXXXXX"\n' "$(command -v mktemp)" "$TMP" >"$TMP/mtbin/mktemp"
chmod +x "$TMP/mtbin/mktemp"
! PATH="$TMP/mtbin:$PATH" bash "$COPY/install-host.sh" "$(bundle sbx_fb4)" --snapshot default >"$TMP/out" 2>&1 ||
  fail 'installed with no moca-egress.service source beside the script'
[[ -z "$(ls -A "$TMP/mt")" ]] || fail "a failed egress install left its temp file: $(ls -A "$TMP/mt")"
grep -qF 'cannot read the moca-egress unit source' "$TMP/out" || fail 'the failure does not name the missing unit source'
rm -rf "$TMP/mtbin"; rmdir "$TMP/mt"
pass 'an egress install that fails part-way names the cause and leaves no temp file'
rm -rf "$TMP/scriptcopy"
pass 'seeds the GitHub hosts (with a warning) when egress-allow.env is missing beside the script, and stays quiet when the default is not used'

# A unit this script did not install is reused, not overwritten.
echo '# P6-owned' >"$U"
: >"$MOCK_LOG"
bash "$INSTALL" "$(bundle sbx_eg)" --snapshot default >"$TMP/out" 2>&1 || fail 'install beside a P6 moca-egress'
[[ "$(cat "$U")" == '# P6-owned' ]] || fail 'overwrote a moca-egress.service it did not install'
grep -q 'reusing the existing moca-egress.service' "$TMP/out" || fail 'did not say it reused the unit'
! grep -q '^egress' "$EM" || fail 'recorded a unit it does not own'
[[ ! -e "$E" ]] || fail 'wrote an allowlist beside a unit it does not own'
! grep -v 'is-active' "$MOCK_LOG" | grep -q 'moca-egress.service' || fail 'changed a moca-egress.service it does not own'
grep -qx 'MOCA_EGRESS_CONTROL_SOCK=/run/moca-egress/control.sock' "$SBX_ENV_DIR/workers/sbx_eg.env" || fail 'worker not wired to the reused moca-egress'
bash "$INSTALL" --uninstall sbx_eg >"$TMP/out" 2>&1 || fail 'uninstall beside P6'
[[ "$(cat "$U")" == '# P6-owned' ]] || fail 'uninstall removed a unit it did not install'
rm -f "$U"
pass 'reuses (and never removes) a moca-egress.service it did not install'

# Refusals and the opt-out.
rm "$SBX_BIN_DIR/moca-egress"; : >"$MOCK_LOG"
! bash "$INSTALL" "$(bundle sbx_eg)" --snapshot default >"$TMP/out" 2>&1 || fail 'installed with no moca-egress binary'
grep -q 'go build -o /usr/local/bin/moca-egress' "$TMP/out" || fail 'missing-binary refusal does not name the build'
! grep -q 'systemctl' "$MOCK_LOG" || fail 'touched systemd before refusing a missing binary'
[[ ! -e "$U" ]] || fail 'wrote the egress unit before refusing a missing binary'
bash "$INSTALL" "$(bundle sbx_ne)" --snapshot default --no-egress >"$TMP/out" 2>&1 || fail '--no-egress install'
! grep -q MOCA_EGRESS_CONTROL_SOCK "$SBX_ENV_DIR/workers/sbx_ne.env" || fail '--no-egress still wired the socket'
[[ ! -e "$U" ]] || fail '--no-egress installed the egress unit'
bash "$INSTALL" --uninstall sbx_ne >"$TMP/out" 2>&1 || fail 'uninstall sbx_ne'
pass 'refuses a missing binary before touching systemd; --no-egress installs a worker without egress'

# A socket that never appears fails, naming moca-egress's journal.
fake_egress; rm -f "$MOCA_EGRESS_SOCKET"
! bash "$INSTALL" "$(bundle sbx_eg)" --snapshot default >"$TMP/out" 2>&1 || fail 'succeeded with no control socket'
grep -q 'journalctl -u moca-egress' "$TMP/out" || fail 'socket timeout does not name the journal'
fake_socket
bash "$INSTALL" --uninstall sbx_eg >"$TMP/out" 2>&1 || fail 'uninstall after the socket timeout'
rm -f "$E"
[[ ! -s "$EM" ]] || fail "the manifest is not empty after the egress block: $(cat "$EM")"
pass 'fails naming journalctl -u moca-egress when the control socket never appears'

# Ownership is by content (review of #627). setup-microvm.sh (P6) overwrites moca-egress.service at the
# same path with its own copy; after that this script must reuse it, never rewrite or remove it.
bash "$INSTALL" "$(bundle sbx_eg)" --snapshot default >"$TMP/out" 2>&1 || fail 'install before the P6 overwrite'
printf '[Service]\nEnvironmentFile=/etc/serverless-harness/moca-egress.env\nExecStart=/usr/local/bin/moca-egress\n' >"$U"
P6="$(cat "$U")"
: >"$MOCK_LOG"
bash "$INSTALL" "$(bundle sbx_eg)" --snapshot default >"$TMP/out" 2>&1 || fail 're-run after the P6 overwrite'
[[ "$(cat "$U")" == "$P6" ]] || fail 'a re-run overwrote a unit another install had replaced'
grep -q 'changed by another install; reusing it' "$TMP/out" || fail 'did not say the unit was changed by another install'
! grep -q "^egress unit" "$EM" || fail 'kept its claim on a unit another install replaced'
! grep -q 'moca-egress.service' <(grep -v 'is-active' "$MOCK_LOG") || fail 'touched a unit another install replaced'
bash "$INSTALL" --uninstall sbx_eg >"$TMP/out" 2>&1 || fail 'uninstall after the P6 overwrite'
[[ "$(cat "$U")" == "$P6" ]] || fail 'the last uninstall removed a unit another install had replaced'
! grep -q 'disable --now moca-egress' "$MOCK_LOG" || fail 'the last uninstall stopped a moca-egress it no longer owns'
rm -f "$U" "$E"
pass 'a unit replaced by another install is reused on a re-run and kept on the last uninstall'

# Reusing a unit that is not running dies with its own message, before any worker restart.
echo '# P6-owned' >"$U"
: >"$MOCK_LOG"
! MOCK_EGRESS_ACTIVE_RC=3 bash "$INSTALL" "$(bundle sbx_eg)" --snapshot default >"$TMP/out" 2>&1 || fail 'reused an inactive moca-egress'
grep -q 'not installed by this script) is not running: start it or fix the install that owns it' "$TMP/out" || fail 'no inactive-reuse message'
! grep -q 'restart sbx-worker' "$MOCK_LOG" || fail 'restarted the worker beside an inactive moca-egress'
rm -f "$U"
# And a socket that never appears beside a reused unit names the env file THAT unit reads.
printf '[Service]\nEnvironmentFile=/etc/serverless-harness/moca-egress.env\n' >"$U"
rm -f "$MOCA_EGRESS_SOCKET"
! bash "$INSTALL" "$(bundle sbx_eg)" --snapshot default >"$TMP/out" 2>&1 || fail 'succeeded with no control socket beside a reused unit'
grep -q 'bad /etc/serverless-harness/moca-egress.env' "$TMP/out" || fail "the hint does not name the reused unit's env file"
fake_socket; rm -f "$U"
pass 'reusing a stopped unit fails before the worker restart; the socket hint names the reused unit'"'"'s env file'

# The env file is judged unedited by its recorded digest, not by the uninstaller's MOCA_EGRESS_ALLOW.
MOCA_EGRESS_ALLOW=pypi.org bash "$INSTALL" "$(bundle sbx_eg)" --snapshot default >"$TMP/out" 2>&1 || fail 'install with a custom allowlist'
grep -qx 'MOCA_EGRESS_ALLOW=pypi.org' "$E" || fail 'custom allowlist not seeded'
bash "$INSTALL" --uninstall sbx_eg >"$TMP/out" 2>&1 || fail 'uninstall without MOCA_EGRESS_ALLOW'
[[ ! -e "$E" && ! -e "$U" ]] || fail 'an unedited custom-seeded env file (or the unit) survived the uninstall'
MOCA_EGRESS_ALLOW=pypi.org bash "$INSTALL" "$(bundle sbx_eg)" --snapshot default >"$TMP/out" 2>&1 || fail 'install again'
echo 'MOCA_EGRESS_ALLOW=pypi.org,example.org' >"$E"
bash "$INSTALL" --uninstall sbx_eg >"$TMP/out" 2>&1 || fail 'uninstall with an edited env'
[[ -f "$E" ]] && grep -q "kept $E (edited)" "$TMP/out" || fail 'an edited env file was not kept'
rm -f "$E"
pass 'an env seeded from a custom allowlist is removed by its digest; an edited one is kept'

# A manifest from before digests (two fields) still uninstalls cleanly, and an unknown kind survives.
bash "$INSTALL" "$(bundle sbx_eg)" --snapshot default >"$TMP/out" 2>&1 || fail 'install for the old-manifest case'
sed -i.bak 's/^\(egress [a-z]* [^ ]*\) [0-9a-f]\{64\}$/\1/' "$EM"; rm -f "$EM.bak"
! grep -Eq '^egress .* [0-9a-f]{64}$' "$EM" && grep -q '^egress unit ' "$EM" || fail "could not build a two-field manifest: $(cat "$EM")"
echo "egress foo $TMP/foo.file" >>"$EM"; echo keep >"$TMP/foo.file"
bash "$INSTALL" --uninstall sbx_eg >"$TMP/out" 2>&1 || fail 'uninstall with a two-field manifest'
[[ ! -e "$U" && ! -e "$E" ]] || fail 'a two-field manifest did not uninstall the unit and env file'
grep -qx "egress foo $TMP/foo.file" "$EM" && [[ -f "$TMP/foo.file" ]] || fail 'an unknown egress kind was dropped'
sed -i.bak '/^egress foo /d' "$EM"; rm -f "$EM.bak"
[[ ! -s "$EM" ]] || fail "manifest not empty at the end: $(cat "$EM")"
pass 'a two-field manifest uninstalls cleanly; an unknown egress kind is left alone'

# An env file holding the legacy GitHub-only seed was written by an older script's fresh install,
# not by an operator: with no digest recorded, the last uninstall removes it too.
bash "$INSTALL" "$(bundle sbx_eg)" --snapshot default >"$TMP/out" 2>&1 || fail 'install for the legacy-seed case'
printf 'MOCA_EGRESS_ALLOW=api.github.com,github.com,codeload.github.com,objects.githubusercontent.com\n' >"$E"
sed -i.bak 's/^\(egress [a-z]* [^ ]*\) [0-9a-f]\{64\}$/\1/' "$EM"; rm -f "$EM.bak"
bash "$INSTALL" --uninstall sbx_eg >"$TMP/out" 2>&1 || fail 'uninstall with the legacy seed'
[[ ! -e "$E" && ! -e "$U" ]] || fail 'an untouched legacy seed was kept as an edit'
pass 'an env file holding the legacy GitHub-only seed is removed by the last uninstall'

# Egress credentials (SBX0.2b, spec §6.2): --egress installs the host CA, the token and a unit drop-in;
# a worker install checks the snapshot's egress_ca_sha256 once the drop-in exists.
CD="$SBX_ENV_DIR/egress" DROPIN="$SBX_UNIT_DIR/moca-egress.service.d/sbx-credentials.conf"
TOKEN="$(printf 'ab%.0s' $(seq 32))"
ebundle() { # ebundle [API_CA]: an egress bundle as setup.sh writes it
  local d="$TMP/ebundle"
  rm -rf "$d"; mkdir -p "$d"
  printf 'MOCA_EGRESS_CREDENTIALS_URL=https://sbx-api.apps.example.invalid\n' >"$d/egress.env"
  printf '%s' "$TOKEN" >"$d/egress.token"
  [[ -z "${1:-}" ]] || printf -- '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n' >"$d/api-ca.crt"
  echo "$d"
}
fp_of() { openssl x509 -in "$1" -outform DER | { sha256sum 2>/dev/null || shasum -a 256; } | cut -d' ' -f1; }
snap_with() { # snap_with NAME FINGERPRINT-or-empty
  mkdir -p "$SBX_SRV/snapshots/$1"
  if [[ -n "$2" ]]; then
    printf '{\n  "hash": "x",\n  "guest_ram_mb": 256,\n  "egress_ca_sha256": "sha256:%s"\n}\n' "$2" >"$SBX_SRV/snapshots/$1/manifest.json"
  else
    printf '{\n  "hash": "x",\n  "guest_ram_mb": 256\n}\n' >"$SBX_SRV/snapshots/$1/manifest.json"
  fi
}
[[ ! -s "$EM" ]] || fail 'the credentials block does not start from a clean host'
bash "$INSTALL" "$(bundle sbx_cr)" --snapshot default >"$TMP/out" 2>&1 || fail 'install the worker before --egress'
# No drop-in yet: no fingerprint check (chunk 1's behaviour), the snapshot above has no manifest.json.

# A bad bundle is refused before anything is written.
: >"$MOCK_LOG"
b="$(ebundle)"; printf 'MOCA_EGRESS_CREDENTIALS_URL=http://x\n' >"$b/egress.env"
! bash "$INSTALL" --egress "$b" >"$TMP/out" 2>&1 || fail 'accepted an http credentials URL'
b="$(ebundle)"; printf 'MOCA_EGRESS_CREDENTIALS_URL=https://x.invalid\nOTHER=1\n' >"$b/egress.env"
! bash "$INSTALL" --egress "$b" >"$TMP/out" 2>&1 || fail 'accepted an extra line in egress.env'
b="$(ebundle)"; printf 'short' >"$b/egress.token"
! bash "$INSTALL" --egress "$b" >"$TMP/out" 2>&1 || fail 'accepted a short token'
! grep -q short "$TMP/out" || fail 'the refusal printed the token'
[[ ! -e "$CD" && ! -e "$DROPIN" ]] || fail 'wrote credential files before refusing a bad bundle'
pass '--egress refuses a bad URL, an extra line and a malformed token before writing anything'

: >"$MOCK_LOG"
bash "$INSTALL" --egress "$(ebundle api)" >"$TMP/out" 2>&1 || fail '--egress'
[[ "$(mode "$CD/ca.crt")" == 644 && "$(mode "$CD/ca.key")" == 600 && "$(mode "$CD/token")" == 600 ]] ||
  fail "credential file modes are not 644/600/600 ($(mode "$CD/ca.crt") $(mode "$CD/ca.key") $(mode "$CD/token"))"
FP1="$(fp_of "$CD/ca.crt")"
openssl x509 -in "$CD/ca.crt" -noout -text | grep -q 'CA:TRUE' || fail 'the host CA is not a CA'
for l in "LoadCredential=egress-token:$CD/token" "LoadCredential=egress-ca.crt:$CD/ca.crt" "LoadCredential=egress-ca.key:$CD/ca.key" \
  "LoadCredential=egress-api-ca.crt:$CD/api-ca.crt" 'Environment=MOCA_EGRESS_CREDENTIALS_URL=https://sbx-api.apps.example.invalid'; do
  grep -qx "$l" "$DROPIN" || fail "the drop-in lacks $l"
done
! grep -rq "$TOKEN" "$SBX_UNIT_DIR" "$TMP/out" || fail 'the token appears in a unit file or the output'
! grep -q "$TOKEN" "$MOCK_LOG" || fail 'the token appears in a command line'
! grep -q 'PRIVATE KEY' "$TMP/out" || fail 'the CA key was printed'
[[ "$(cat "$CD/token")" == "$TOKEN" ]] || fail 'the token file does not hold the token'
for f in "$DROPIN" "$CD/ca.crt" "$CD/ca.key" "$CD/token" "$CD/api-ca.crt"; do grep -qx "egress credential $f" "$EM" || fail "manifest lacks egress credential $f"; done
grep -qx 'systemctl daemon-reload' "$MOCK_LOG" && grep -qx 'systemctl restart moca-egress.service' "$MOCK_LOG" || fail '--egress did not daemon-reload and restart moca-egress'
pass '--egress: CA 0644/0600, token 0600, drop-in with the four LoadCredential lines and the URL, no token leak, recorded'

bash "$INSTALL" --egress "$(ebundle)" >"$TMP/out" 2>&1 || fail '--egress re-run'
[[ "$(fp_of "$CD/ca.crt")" == "$FP1" ]] || fail 'a re-run regenerated the CA'
! grep -q 'egress-api-ca.crt' "$DROPIN" && [[ ! -e "$CD/api-ca.crt" ]] || fail 'a re-run without an api CA kept the old one'
[[ "$(bash "$INSTALL" --egress-ca-out)" == "$CD/ca.crt" ]] || fail '--egress-ca-out does not print the CA path'
[[ "$(fp_of "$CD/ca.crt")" == "$FP1" ]] || fail '--egress-ca-out regenerated the CA'
pass 'the CA is generated once: the fingerprint survives a re-run; --egress-ca-out prints its path'

# A re-run with a new token (setup.sh rotated it, or the host was re-listed) replaces the old one:
# the file holds the new token alone, keeps its mode, and moca-egress is restarted to read it.
TOKEN_FIRST="$TOKEN" TOKEN="$(printf 'cd%.0s' $(seq 32))"
: >"$MOCK_LOG"
bash "$INSTALL" --egress "$(ebundle)" >"$TMP/out" 2>&1 || fail '--egress re-run with a new token'
[[ "$(cat "$CD/token")" == "$TOKEN" ]] || fail 'a re-run with a new token did not replace the token file'
[[ "$(mode "$CD/token")" == 600 ]] || fail "the replaced token file is not 0600 ($(mode "$CD/token"))"
[[ "$(grep -c "egress credential $CD/token" "$EM")" == 1 ]] || fail 'a re-run recorded the token file twice'
grep -qx 'systemctl restart moca-egress.service' "$MOCK_LOG" || fail 'a re-run with a new token did not restart moca-egress'
! grep -rq "$TOKEN" "$SBX_UNIT_DIR" "$TMP/out" "$MOCK_LOG" || fail 'the new token appears in a unit file, the output or a command line'
[[ "$(fp_of "$CD/ca.crt")" == "$FP1" ]] || fail 'a re-run with a new token regenerated the CA'
TOKEN="$TOKEN_FIRST"
pass 'a re-run with a new token replaces the token file (0600, recorded once), restarts moca-egress, keeps the CA'

# The fingerprint check: before any systemctl call, naming the rebuild command.
for case in missing mismatch; do
  snap_with fpbad "$([[ $case == mismatch ]] && printf '%064d' 1)"
  : >"$MOCK_LOG"
  ! bash "$INSTALL" "$(bundle sbx_cr)" --snapshot fpbad >"$TMP/out" 2>&1 || fail "installed a worker on a $case fingerprint"
  grep -q "deploy/microvm/build-snapshot.sh --egress-ca $CD/ca.crt --out $SBX_SRV/snapshots/<new image>" "$TMP/out" || fail "the $case refusal does not name the rebuild command"
  ! grep -q systemctl "$MOCK_LOG" || fail "touched systemd before refusing a $case fingerprint"
done
snap_with fpok "$FP1"
bash "$INSTALL" "$(bundle sbx_cr)" --snapshot fpok >"$TMP/out" 2>&1 || fail 'refused a matching fingerprint'
pass 'a worker install refuses a missing or mismatched egress_ca_sha256 before systemctl, and accepts a match'

# --no-egress skips the CA check: the guest has no network, so it never meets the CA, and a snapshot
# built for no egress cannot carry it. A missing or mismatched egress_ca_sha256 installs, with no
# egress socket; the same snapshot without --no-egress is still refused.
for case in missing mismatch; do
  snap_with fpnone "$([[ $case == mismatch ]] && printf '%064d' 1)"
  bash "$INSTALL" "$(bundle sbx_ne)" --snapshot fpnone --no-egress >"$TMP/out" 2>&1 ||
    fail "refused a --no-egress worker on a $case fingerprint: $(cat "$TMP/out")"
  ! grep -q '^MOCA_EGRESS_CONTROL_SOCK=' "$SBX_ENV_DIR/workers/sbx_ne.env" || fail 'a --no-egress worker got the egress control socket'
  : >"$MOCK_LOG"
  ! bash "$INSTALL" "$(bundle sbx_ne)" --snapshot fpnone >"$TMP/out" 2>&1 || fail "installed an egress worker on a $case fingerprint"
  grep -q "snapshot fpnone does not trust this host's egress CA" "$TMP/out" || fail "the $case refusal without --no-egress does not say why"
  ! grep -q systemctl "$MOCK_LOG" || fail "touched systemd before refusing a $case fingerprint without --no-egress"
  bash "$INSTALL" --uninstall sbx_ne >"$TMP/out" 2>&1 || fail 'uninstall the --no-egress worker'
done
pass 'with credentials on, --no-egress installs on a snapshot without the CA; without it the same snapshot is refused'

# --egress warns (never refuses: the fresh-host order installs the worker first) for each installed
# worker whose snapshot does not trust this host's CA. sbx_cr now runs fpok, which does.
bash "$INSTALL" --egress "$(ebundle)" >"$TMP/out" 2>&1 || fail '--egress with a trusting worker snapshot'
! grep -q 'WARNING' "$TMP/out" || fail "warned although the worker's snapshot trusts the CA"
for case in missing mismatch; do
  snap_with fpwarn "$([[ $case == mismatch ]] && printf '%064d' 1)"
  sed -i.bak 's/^SH_SNAPSHOT_IMAGE=.*/SH_SNAPSHOT_IMAGE=fpwarn/' "$SBX_ENV_DIR/workers/sbx_cr.env" && rm -f "$SBX_ENV_DIR/workers/sbx_cr.env.bak"
  bash "$INSTALL" --egress "$(ebundle)" >"$TMP/out" 2>&1 || fail "--egress refused a $case fingerprint (it must only warn)"
  grep -qF "WARNING: worker sbx_cr runs snapshot fpwarn, which does not trust this host's CA; guests will see TLS failures on intercepted hosts until it is reinstalled on a snapshot built with --egress-ca" "$TMP/out" ||
    fail "no warning for a $case fingerprint"
done
# A --no-egress worker's guest has no network: no warning for it, whatever its snapshot.
cp "$SBX_ENV_DIR/workers/sbx_cr.env" "$SBX_ENV_DIR/workers/sbx_off.env"
sed -i.bak -e '/^MOCA_EGRESS_CONTROL_SOCK=/d' "$SBX_ENV_DIR/workers/sbx_off.env" && rm -f "$SBX_ENV_DIR/workers/sbx_off.env.bak"
bash "$INSTALL" --egress "$(ebundle)" >"$TMP/out" 2>&1 || fail '--egress beside a --no-egress worker'
grep -q 'WARNING: worker sbx_cr runs snapshot fpwarn' "$TMP/out" || fail 'the egress worker on an untrusting snapshot is no longer warned about'
! grep -q 'WARNING: worker sbx_off' "$TMP/out" || fail 'a --no-egress worker was warned about'
rm -f "$SBX_ENV_DIR/workers/sbx_off.env"
sed -i.bak 's/^SH_SNAPSHOT_IMAGE=.*/SH_SNAPSHOT_IMAGE=fpok/' "$SBX_ENV_DIR/workers/sbx_cr.env" && rm -f "$SBX_ENV_DIR/workers/sbx_cr.env.bak"
pass '--egress warns for a worker whose snapshot lacks or mismatches the CA fingerprint, and stays quiet for a match or a --no-egress worker'

# Uninstall: the drop-in, token and api CA go; the CA stays.
bash "$INSTALL" --egress "$(ebundle api)" >"$TMP/out" 2>&1 || fail '--egress for the uninstall case'
: >"$MOCK_LOG"
bash "$INSTALL" --uninstall-egress >"$TMP/out" 2>&1 || fail '--uninstall-egress'
[[ ! -e "$DROPIN" && ! -e "$CD/token" && ! -e "$CD/api-ca.crt" ]] || fail '--uninstall-egress left the drop-in, token or api CA'
[[ -f "$CD/ca.crt" && -f "$CD/ca.key" && "$(fp_of "$CD/ca.crt")" == "$FP1" ]] || fail '--uninstall-egress removed the CA'
grep -q 'kept for the snapshot' "$TMP/out" || fail 'did not log that the CA is kept for the snapshot'
grep -qx 'systemctl restart moca-egress.service' "$MOCK_LOG" || fail '--uninstall-egress did not restart moca-egress'
grep -q '^egress credential' "$EM" && ! grep -q "egress credential $DROPIN" "$EM" || fail "manifest after --uninstall-egress: $(cat "$EM")"
bash "$INSTALL" "$(bundle sbx_cr)" --snapshot default >"$TMP/out" 2>&1 || fail 'no check once the drop-in is gone'
pass '--uninstall-egress removes the drop-in, token and api CA, keeps the CA, restarts moca-egress'

# The manifest is a file under SBX_ENV_DIR, not proof that a path is ours: an `egress credential` line
# naming a file outside the credential directory (an edited or corrupted manifest) never deletes it.
# The check is on the path itself, so it holds for every way out (a sibling, a deeper path, a `..`).
mkdir -p "$CD/sub" "$TMP/cred-outside"
for f in "$TMP/cred-outside/precious" "$CD/sub/precious" "$CD/../precious"; do
  echo keep >"$f"
  echo "egress credential $f" >>"$EM"
done
bash "$INSTALL" --uninstall-egress >"$TMP/out" 2>&1 || fail '--uninstall-egress with foreign credential lines'
for f in "$TMP/cred-outside/precious" "$CD/sub/precious" "$CD/../precious"; do
  [[ "$(cat "$f" 2>/dev/null)" == keep ]] || fail "--uninstall-egress deleted $f, which is not a file of $CD"
  grep -qF "kept $f (not a credential file of this script)" "$TMP/out" || fail "--uninstall-egress did not say it kept $f"
  sed -i.bak "\\#^egress credential $f\$#d" "$EM"; rm -f "$EM.bak" "$f"
done
rmdir "$CD/sub" "$TMP/cred-outside"
# An empty name (the directory itself, `egress credential <dir>/`) names no credential file: kept and named,
# not logged as removed (review nit).
echo "egress credential $CD/" >>"$EM"
bash "$INSTALL" --uninstall-egress >"$TMP/out" 2>&1 || fail '--uninstall-egress with an empty credential name'
grep -qF "kept $CD/ (not a credential file of this script)" "$TMP/out" || fail "--uninstall-egress did not keep and name $CD/"
grep -qF "removed $CD/" "$TMP/out" && fail "--uninstall-egress logged $CD/ as removed"
[[ -d "$CD" ]] || fail "--uninstall-egress removed the credential directory itself"
sed -i.bak "\\#^egress credential $CD/\$#d" "$EM"; rm -f "$EM.bak"
pass '--uninstall-egress deletes only files of the credential directory and the drop-in, whatever the manifest says'

# The last worker's uninstall removes the credential files the same way.
bash "$INSTALL" --egress "$(ebundle api)" >"$TMP/out" 2>&1 || fail '--egress before the last uninstall'
# --keep-shared (the host agent's removal): the last worker's own files go, nothing shared does; a
# plain --uninstall of the same id then removes the rest.
! bash "$INSTALL" --keep-shared >"$TMP/out" 2>&1 || fail '--keep-shared accepted without --uninstall'
grep -q -- '--keep-shared goes with --uninstall' "$TMP/out" || fail '--keep-shared alone does not say why it is refused'
bash "$INSTALL" --uninstall sbx_cr --keep-shared >"$TMP/out" 2>&1 || fail 'last uninstall with --keep-shared'
[[ ! -e "$SBX_ENV_DIR/workers/sbx_cr.env" ]] || fail '--keep-shared kept the worker env'
! grep -q '^worker sbx-worker@sbx_cr ' "$M" || fail '--keep-shared kept the worker in the manifest'
[[ -e "$DROPIN" && -e "$CD/token" && -e "$U" && -f "$SBX_UNIT_DIR/sbx-worker@.service" && -f "$SBX_UNIT_DIR/sbx.slice" ]] ||
  fail '--keep-shared removed the shared units, moca-egress or its credential injection'
grep -qF 'kept the shared units, moca-egress and its credential injection (--keep-shared)' "$TMP/out" ||
  fail '--keep-shared does not say what it kept'
! grep -q 'credential injection removed' "$TMP/out" || fail '--keep-shared says it removed credential injection'
pass '--uninstall --keep-shared removes the last worker alone and keeps the shared units and egress setup'
bash "$INSTALL" --uninstall sbx_cr >"$TMP/out" 2>&1 || fail 'last uninstall with credentials'
[[ ! -e "$DROPIN" && ! -e "$CD/token" && ! -e "$CD/api-ca.crt" && ! -e "$U" ]] || fail 'the last uninstall left credential files or the unit'
[[ -f "$CD/ca.crt" ]] || fail 'the last uninstall removed the CA'
grep -qF 'credential injection removed with the last worker; re-run install-host.sh --egress after installing a worker' "$TMP/out" ||
  fail 'the last uninstall did not say it removed credential injection'
SBX_ENV_DIR='/tmp/a b' bash "$INSTALL" --egress-ca-out >"$TMP/out" 2>&1 && fail '--egress-ca-out accepted a non-plain SBX_ENV_DIR'
grep -q 'must be a plain absolute path' "$TMP/out" || fail '--egress-ca-out did not name the path rule'
pass 'the last-worker uninstall removes the credential files, keeps the CA and says to re-run --egress; --egress-ca-out checks SBX_ENV_DIR'

# A foreign moca-egress.service is never configured from here.
echo '# P6-owned' >"$U"; : >"$MOCK_LOG"
! bash "$INSTALL" --egress "$(ebundle)" >"$TMP/out" 2>&1 || fail '--egress accepted a foreign moca-egress.service'
grep -q "P6" "$TMP/out" && grep -q 'own installer' "$TMP/out" || fail 'the foreign refusal does not name the P6 unit and its installer'
[[ ! -e "$DROPIN" && ! -s "$MOCK_LOG" ]] || fail 'wrote or touched systemd before refusing a foreign unit'
rm -f "$U"
pass '--egress refuses a moca-egress.service this script did not install'

# Clean up the kept CA: the host is empty again.
rm -rf "$CD"; sed -i.bak '/^egress credential /d' "$EM"; rm -f "$EM.bak"
[[ ! -s "$EM" ]] || fail "manifest not empty at the end of the credentials block: $(cat "$EM")"

# --egress on a host with no worker yet (#1130): it installs moca-egress itself, then the CA and the
# drop-in, so the CA exists before the first build that needs it.
: >"$MOCK_LOG"
bash "$INSTALL" --egress "$(ebundle)" >"$TMP/out" 2>&1 || fail "--egress on an empty host: $(cat "$TMP/out")"
[[ -f "$SBX_UNIT_DIR/moca-egress.service" ]] || fail 'no moca-egress.service installed'
grep -q "^egress unit $SBX_UNIT_DIR/moca-egress.service " "$SBX_ENV_DIR/manifest" || fail 'the unit is not recorded as ours'
[[ -f "$SBX_ENV_DIR/egress/ca.crt" && -f "$DROPIN" ]] || fail 'no CA or drop-in'
! grep -q '^worker ' "$SBX_ENV_DIR/manifest" || fail 'a worker line appeared'
grep -q 'systemctl enable moca-egress.service' "$MOCK_LOG" || fail 'moca-egress not enabled'
grep -q 'no moca-egress.service yet: installing it (no worker needed)' "$TMP/out" || fail 'the install of moca-egress is not said'
pass '--egress on a host with no worker installs moca-egress, the CA and the drop-in'

# The first worker after it reuses the unit this script installed, as its own: credentials stay on.
snap_with fpfirst "$(fp_of "$SBX_ENV_DIR/egress/ca.crt")"
bash "$INSTALL" "$(bundle sbx_first)" --snapshot fpfirst >"$TMP/out" 2>&1 || fail "the first worker after --egress: $(cat "$TMP/out")"
! grep -q 'reusing the existing' "$TMP/out" || fail 'the worker install took the moca-egress --egress installed as foreign'
[[ -f "$DROPIN" && -f "$SBX_UNIT_DIR/sbx-worker@sbx_first.service.d/egress.conf" ]] || fail 'the credential drop-in or the worker egress drop-in is missing'
grep -qx 'MOCA_EGRESS_CONTROL_SOCK=/run/moca-egress/control.sock' "$SBX_ENV_DIR/workers/sbx_first.env" || fail 'the worker is not wired to moca-egress'
bash "$INSTALL" --uninstall sbx_first >"$TMP/out" 2>&1 || fail 'uninstall sbx_first'
pass 'a worker installed after --egress on an empty host keeps credentials on'

# A missing moca-egress binary is refused before anything is written.
rm -rf "$CD"; sed -i.bak '/^egress credential /d' "$EM"; rm -f "$EM.bak"
[[ ! -s "$EM" && ! -e "$U" ]] || fail "the host is not empty again: $(cat "$EM")"
rm -f "$SBX_BIN_DIR/moca-egress"; : >"$MOCK_LOG"
rc=0; bash "$INSTALL" --egress "$(ebundle)" >"$TMP/out" 2>&1 || rc=$?
((rc == 1)) && grep -q "no $SBX_BIN_DIR/moca-egress" "$TMP/out" || fail "a missing binary was not refused: rc $rc"
[[ ! -e "$U" && ! -e "$CD/ca.crt" && ! -e "$DROPIN" && ! -s "$EM" ]] || fail 'wrote the unit, the CA or the drop-in before refusing a missing binary'
! grep -q systemctl "$MOCK_LOG" || fail 'touched systemd before refusing a missing binary'
fake_egress
pass '--egress on an empty host refuses a missing moca-egress binary before writing'

# The guest RAM comes from the snapshot's manifest, never the unit's 256: a 4096 MiB snapshot sized as
# 256 would be admitted at a sixteenth of its cost and run in a cgroup too small for its memfile.
snap big 4096
bash "$INSTALL" "$(bundle sbx_big)" --snapshot big --budget-mb 16384 >"$TMP/out" 2>&1 || fail 'install a 4096 MiB snapshot'
grep -qx 'SH_GUEST_RAM_MB=4096' "$SBX_ENV_DIR/workers/sbx_big.env" || fail 'SH_GUEST_RAM_MB is not the manifest guest_ram_mb'
bash "$INSTALL" "$(bundle sbx_small)" --snapshot default >"$TMP/out" 2>&1 || fail 'install a 256 MiB snapshot'
grep -qx 'SH_GUEST_RAM_MB=256' "$SBX_ENV_DIR/workers/sbx_small.env" || fail "sbx_small: SH_GUEST_RAM_MB is not its snapshot's 256"
for w in sbx_big sbx_small; do bash "$INSTALL" --uninstall "$w" >"$TMP/out" 2>&1 || fail "uninstall $w"; done
# A budget that cannot hold one session ((4096 + 32) x 3 + 1024 = 13408) is refused, naming the need.
: >"$MOCK_LOG"
! bash "$INSTALL" "$(bundle sbx_big)" --snapshot big --budget-mb 8192 >"$TMP/out" 2>&1 || fail 'accepted a budget below one session'
grep -q 'needs at least 13408 MiB' "$TMP/out" || fail 'the budget refusal does not name the 13408 MiB need'
! grep -q systemctl "$MOCK_LOG" || fail 'touched systemd before refusing a small budget'
# A manifest without guest_ram_mb, or no manifest at all, is refused before systemd is touched.
for case in field file; do
  mkdir -p "$SBX_SRV/snapshots/noram"
  if [[ $case == field ]]; then printf '{"hash": "x"}\n' >"$SBX_SRV/snapshots/noram/manifest.json"; else rm -f "$SBX_SRV/snapshots/noram/manifest.json"; fi
  : >"$MOCK_LOG"
  ! bash "$INSTALL" "$(bundle sbx_noram)" --snapshot noram >"$TMP/out" 2>&1 || fail "installed a snapshot with no guest_ram_mb ($case)"
  grep -q 'has no guest_ram_mb' "$TMP/out" || fail "the no-guest_ram_mb refusal ($case) does not say why"
  ! grep -q systemctl "$MOCK_LOG" || fail "touched systemd before refusing no guest_ram_mb ($case)"
done
pass "the worker's SH_GUEST_RAM_MB is its snapshot's guest_ram_mb; a manifest without it, or a budget below one session, is refused"

# Without --budget-mb the budget is the larger of the 8192 default and one session's minimum, and the
# install says which: a 3072 MiB guest gets (3072 + 32) x 3 + 1024 = 10336, a 2048 MiB guest 8192 as
# before. An explicit --budget-mb is never raised: one below the minimum is refused as above.
snap mid 3072
bash "$INSTALL" "$(bundle sbx_mid)" --snapshot mid >"$TMP/out" 2>&1 || fail 'a 3072 MiB snapshot without --budget-mb was refused'
grep -qx 'SH_MAX_COMMITTED_MB=10336' "$SBX_ENV_DIR/workers/sbx_mid.env" || fail 'the 3072 MiB worker budget is not the 10336 MiB minimum'
grep -qxF -- '==> --budget-mb not given: using 10336 MiB, the minimum for one session of guest 3072 MiB (default 8192)' "$TMP/out" ||
  fail 'the install does not say which budget it chose'
snap two 2048
bash "$INSTALL" "$(bundle sbx_two)" --snapshot two >"$TMP/out" 2>&1 || fail 'install a 2048 MiB snapshot without --budget-mb'
grep -qx 'SH_MAX_COMMITTED_MB=8192' "$SBX_ENV_DIR/workers/sbx_two.env" || fail 'the 2048 MiB worker budget is not the 8192 default'
! grep -q 'budget-mb not given' "$TMP/out" || fail 'the default 8192 budget was reported as chosen'
for w in sbx_mid sbx_two; do bash "$INSTALL" --uninstall "$w" >"$TMP/out" 2>&1 || fail "uninstall $w"; done
: >"$MOCK_LOG"
! bash "$INSTALL" "$(bundle sbx_mid)" --snapshot mid --budget-mb 8192 >"$TMP/out" 2>&1 || fail 'raised an explicit --budget-mb 8192 for a 3072 MiB guest'
grep -qF -- '--budget-mb 8192 cannot hold one session of snapshot mid (guest 3072 MiB): it needs at least 10336 MiB' "$TMP/out" ||
  fail 'the explicit budget refusal does not name the 10336 MiB need'
! grep -q systemctl "$MOCK_LOG" || fail 'touched systemd before refusing an explicit small budget'
pass 'without --budget-mb the budget is max(8192, one session) and the install says so; an explicit one too small is refused, never raised'

# SBX_WORKER_BIN: the unit runs that binary (never deploy/microvm's /usr/local/bin/microvm-worker),
# and a missing one is refused before systemd is touched.
bash "$INSTALL" "$(bundle sbx_bin)" --snapshot default >"$TMP/out" 2>&1 || fail 'install with SBX_WORKER_BIN'
grep -qx "ExecStart=$SBX_WORKER_BIN" "$SBX_UNIT_DIR/sbx-worker@.service" || fail 'the unit does not run SBX_WORKER_BIN'
bash "$INSTALL" --uninstall sbx_bin >"$TMP/out" 2>&1 || fail 'uninstall sbx_bin'
: >"$MOCK_LOG"
! SBX_WORKER_BIN="$TMP/nowhere/microvm-worker" bash "$INSTALL" "$(bundle sbx_bin)" --snapshot default >"$TMP/out" 2>&1 ||
  fail 'installed with a missing SBX_WORKER_BIN'
grep -q "no worker binary $TMP/nowhere/microvm-worker" "$TMP/out" || fail 'the missing-binary refusal does not name the path'
! grep -q systemctl "$MOCK_LOG" || fail 'touched systemd before refusing a missing worker binary'
# Unset, it is SBX0's own build under libexec, never the /usr/local/bin one another install runs.
: >"$MOCK_LOG"
! env -u SBX_WORKER_BIN bash "$INSTALL" "$(bundle sbx_bin)" --snapshot default >"$TMP/out" 2>&1 ||
  fail 'installed with the default SBX_WORKER_BIN on a host without it'
grep -q 'no worker binary /usr/local/libexec/sbx/microvm-worker' "$TMP/out" || fail 'the default SBX_WORKER_BIN is not /usr/local/libexec/sbx/microvm-worker'
! grep -q systemctl "$MOCK_LOG" || fail 'touched systemd before refusing the missing default worker binary'
# A path ExecStart's sed rewrite could not carry (# or &) is refused, even if it exists and runs.
odd="$TMP/odd#dir/microvm-worker"; mkdir -p "${odd%/*}"; : >"$odd"; chmod +x "$odd"
: >"$MOCK_LOG"
! SBX_WORKER_BIN="$odd" bash "$INSTALL" "$(bundle sbx_bin)" --snapshot default >"$TMP/out" 2>&1 ||
  fail 'installed with a SBX_WORKER_BIN holding #'
! grep -q systemctl "$MOCK_LOG" || fail 'touched systemd before refusing an unusable SBX_WORKER_BIN'
# With SH_LEASE_HINTS=on, a binary from before on (it never names SH_LEASE_TIMING) is refused.
prev_bin="$TMP/prev/microvm-worker"; mkdir -p "${prev_bin%/*}"; echo SH_LEASE_HINTS >"$prev_bin"; chmod +x "$prev_bin"
: >"$MOCK_LOG"
! SBX_WORKER_BIN="$prev_bin" bash "$INSTALL" "$(bundle sbx_bin $'SH_WORKSPACE_IDLE=216h\nSH_WORKSPACE_IMAGE_MB=2048\nSH_LEASE_IDLE_CEILING_S=1800\nSH_LEASE_HINTS=on\n')" \
  --snapshot default >"$TMP/out" 2>&1 || fail 'installed hints on with a worker binary from before on'
grep -q "SH_LEASE_HINTS=on in .*, but $prev_bin is from before on .*rebuild the binary first" "$TMP/out" ||
  fail "the old-binary refusal does not say to rebuild: $(cat "$TMP/out")"
! grep -q systemctl "$MOCK_LOG" || fail 'touched systemd before refusing a worker binary from before on'
pass 'the unit runs SBX_WORKER_BIN (default /usr/local/libexec/sbx/microvm-worker); a missing one, or one from before SH_LEASE_HINTS=on with on, is refused before systemd'

# The budget check's copies of the unit's standby depth and reserve match the unit, so they cannot drift.
for k in STANDBY_DEPTH MEMORY_RESERVE_MB; do
  unit="$(sed -n "s/^Environment=SH_${k}=//p" "$SRC/deploy/sbx/sbx-worker@.service")"
  script="$(grep -oE "(^| )${k}=[0-9]+" "$INSTALL" | head -n1 | cut -d= -f2)"
  [[ -n "$unit" && "$unit" == "$script" ]] || fail "install-host.sh's $k ($script) is not the unit's ($unit)"
done
pass "install-host.sh's standby depth and memory reserve are the unit's"
# Snapshot read-ahead: a fake sysfs with a partitioned disk (nvme1n1p1, 259:1), a dm device
# (dm-0, 253:0) and a device without a queue (7:9). The install finds the device by MAJ:MIN at
# every run, records the value before the first install, and the last uninstall writes it back.
SYS="$SBX_SYSFS" RAU="$SBX_UNIT_DIR/sbx-read-ahead.service" RAO="$SBX_ENV_DIR/read-ahead.orig" RAH="$SBX_LIBEXEC_DIR/sbx-read-ahead.sh"
DISK="$SYS/devices/pci0/nvme/nvme1/nvme1n1" DM="$SYS/devices/virtual/block/dm-0"
mkdir -p "$DISK/queue" "$DISK/nvme1n1p1" "$DM/queue" "$SYS/devices/virtual/noqueue" "$SYS/dev/block"
: >"$DISK/nvme1n1p1/partition"
ln -s ../../devices/pci0/nvme/nvme1/nvme1n1/nvme1n1p1 "$SYS/dev/block/259:1"
ln -s ../../devices/virtual/block/dm-0 "$SYS/dev/block/253:0"
ln -s ../../devices/virtual/noqueue "$SYS/dev/block/7:9"
echo 128 >"$DISK/queue/read_ahead_kb"; echo 256 >"$DM/queue/read_ahead_kb"
[[ ! -s "$EM" ]] || fail 'the read-ahead block does not start from a clean host'
export MOCK_FINDMNT_MAJMIN=259:1

# A bad value is refused before anything is written or systemd is touched.
for bad in abc -1 08 1.5 16385 99999 ' 512'; do
  : >"$MOCK_LOG"
  ! SBX_READ_AHEAD_KB="$bad" bash "$INSTALL" "$(bundle sbx_ra)" --snapshot default >"$TMP/out" 2>&1 || fail "accepted SBX_READ_AHEAD_KB='$bad'"
  grep -q 'SBX_READ_AHEAD_KB=' "$TMP/out" || fail "the '$bad' refusal does not name SBX_READ_AHEAD_KB"
  ! grep -q systemctl "$MOCK_LOG" || fail "touched systemd before refusing SBX_READ_AHEAD_KB='$bad'"
  [[ ! -e "$RAU" && ! -e "$SBX_ENV_DIR/workers/sbx_ra.env" ]] || fail "wrote files before refusing SBX_READ_AHEAD_KB='$bad'"
done
[[ "$(cat "$DISK/queue/read_ahead_kb")" == 128 ]] || fail 'a refused value changed the device'
pass 'refuses an SBX_READ_AHEAD_KB that is not 0..16384 in decimal before touching anything'

# The default, on a partition: the parent disk's queue is set, the unit carries 512.
: >"$MOCK_LOG"
bash "$INSTALL" "$(bundle sbx_ra)" --snapshot default >"$TMP/out" 2>&1 || fail 'install with the default read-ahead'
[[ "$(cat "$DISK/queue/read_ahead_kb")" == 512 ]] || fail "the disk under the partition was not set to 512: $(cat "$DISK/queue/read_ahead_kb")"
grep -q 'nvme1n1 read_ahead_kb 128 -> 512' "$TMP/out" || fail 'the install does not say what it changed'
grep -qx "ExecStart=$RAH set $SBX_SRV 512" "$RAU" || fail "the unit does not carry 512: $(cat "$RAU")"
for l in Type=oneshot RemainAfterExit=yes WantedBy=multi-user.target "RequiresMountsFor=$SBX_SRV" Before=sbx.slice; do
  grep -qx "$l" "$RAU" || fail "the unit lacks $l: $(cat "$RAU")"
done
grep '^After=' "$SBX_UNIT_DIR/sbx-worker@.service" | grep -q 'sbx-read-ahead.service' || fail 'the worker is not ordered after sbx-read-ahead'
! grep -q nvme1n1 "$RAU" || fail 'the unit names the device (it must find it by path at boot)'
cmp -s "$RAH" "$SRC/deploy/sbx/sbx-read-ahead.sh" && [[ "$(mode "$RAH")" == 755 ]] || fail 'the helper is not installed 0755'
[[ "$(cat "$RAO")" == 128 && "$(mode "$RAO")" == 600 ]] || fail "the original value was not recorded 0600: $(cat "$RAO")"
for f in "$RAU" "$RAO" "$RAH"; do grep -qx "readahead $f" "$EM" || fail "the manifest lacks readahead $f"; done
e="$(grep -nx 'systemctl enable sbx-read-ahead.service' "$MOCK_LOG" | cut -d: -f1)"
w="$(grep -nx 'systemctl restart sbx-worker@sbx_ra.service' "$MOCK_LOG" | cut -d: -f1)"
[[ -n "$e" && -n "$w" && "$e" -lt "$w" ]] || fail "sbx-read-ahead not enabled before the worker restart ('$e', '$w')"
pass 'the default 512 goes into the unit and onto the partition'"'"'s disk; the old value is recorded; enabled before the worker starts'

# A re-run with another value rewrites the unit and keeps the first recorded value; the boot run works.
SBX_READ_AHEAD_KB=1024 bash "$INSTALL" "$(bundle sbx_ra)" --snapshot default >"$TMP/out" 2>&1 || fail 're-run with 1024'
[[ "$(cat "$DISK/queue/read_ahead_kb")" == 1024 && "$(cat "$RAO")" == 128 ]] || fail 'a re-run did not set 1024 or lost the first recorded value'
grep -qx "ExecStart=$RAH set $SBX_SRV 1024" "$RAU" || fail 'the unit does not carry 1024'
[[ "$(grep -c '^readahead ' "$EM")" == 3 ]] || fail "a re-run recorded readahead lines twice: $(cat "$EM")"
echo 128 >"$DISK/queue/read_ahead_kb" # a reboot
"$RAH" set "$SBX_SRV" 1024 >"$TMP/out" 2>&1 || fail 'the boot run failed'
[[ "$(cat "$DISK/queue/read_ahead_kb")" == 1024 ]] || fail 'the boot run did not set the value'
pass 'a re-run rewrites the unit, keeps the first recorded value; the unit'"'"'s command sets it again after a reboot'

# The last uninstall writes the recorded value back and removes the unit, helper and record.
: >"$MOCK_LOG"
bash "$INSTALL" --uninstall sbx_ra >"$TMP/out" 2>&1 || fail 'the last uninstall with read-ahead'
[[ "$(cat "$DISK/queue/read_ahead_kb")" == 128 ]] || fail "the last uninstall did not restore 128: $(cat "$DISK/queue/read_ahead_kb")"
grep -qx 'systemctl disable --now sbx-read-ahead.service' "$MOCK_LOG" || fail 'sbx-read-ahead was not disabled and stopped'
[[ ! -e "$RAU" && ! -e "$RAO" && ! -e "$RAH" ]] || fail 'the last uninstall left a read-ahead file'
[[ ! -s "$EM" ]] || fail "the manifest is not empty after the last uninstall: $(cat "$EM")"
pass 'the last uninstall restores the recorded value, disables and removes the unit, helper and record'

# One of two workers going leaves it; a dm device has its own queue.
export MOCK_FINDMNT_MAJMIN=253:0
bash "$INSTALL" "$(bundle sbx_ra)" --snapshot default >"$TMP/out" 2>&1 || fail 'install on dm'
# The second worker is not started at boot (SBX_WORKER_AT_BOOT=0, a host agent's): the read-ahead still is.
: >"$MOCK_LOG"
SBX_WORKER_AT_BOOT=0 bash "$INSTALL" "$(bundle sbx_ra2)" --snapshot default >"$TMP/out" 2>&1 || fail 'install a second worker on dm'
[[ "$(cat "$DM/queue/read_ahead_kb")" == 512 && "$(cat "$DISK/queue/read_ahead_kb")" == 128 ]] || fail 'dm-0 was not set alone'
grep -qx 'systemctl enable sbx-read-ahead.service' "$MOCK_LOG" || fail 'SBX_WORKER_AT_BOOT=0 left sbx-read-ahead not enabled for boot'
! grep -q 'systemctl enable sbx-worker@sbx_ra2' "$MOCK_LOG" || fail 'SBX_WORKER_AT_BOOT=0 enabled the worker'
bash "$INSTALL" --uninstall sbx_ra2 >"$TMP/out" 2>&1 || fail 'uninstall one of two'
[[ -f "$RAU" && "$(cat "$DM/queue/read_ahead_kb")" == 512 ]] || fail 'uninstalling one of two workers removed the read-ahead'
pass 'a dm device is set through its own queue; SBX_WORKER_AT_BOOT=0 keeps the read-ahead enabled for boot; one of two uninstalls keeps it'

# SBX_READ_AHEAD_KB=0 on a host that has the unit: the value goes back and the unit goes.
: >"$MOCK_LOG"
SBX_READ_AHEAD_KB=0 bash "$INSTALL" "$(bundle sbx_ra)" --snapshot default >"$TMP/out" 2>&1 || fail 're-run with 0'
[[ "$(cat "$DM/queue/read_ahead_kb")" == 256 && ! -e "$RAU" && ! -e "$RAO" ]] || fail '0 did not restore and remove the read-ahead'
! grep -q '^readahead ' "$EM" || fail "0 left readahead lines: $(cat "$EM")"
# ... and on a host without it, 0 installs nothing and never looks at the device.
: >"$MOCK_LOG"
SBX_READ_AHEAD_KB=0 bash "$INSTALL" "$(bundle sbx_ra2)" --snapshot default >"$TMP/out" 2>&1 || fail 'install with 0'
[[ ! -e "$RAU" && "$(cat "$DM/queue/read_ahead_kb")" == 256 ]] || fail '0 installed a unit or changed the device'
! grep -q 'findmnt\|sbx-read-ahead' "$MOCK_LOG" || fail '0 still looked at the device or the unit'
for id in sbx_ra sbx_ra2; do bash "$INSTALL" --uninstall "$id" >"$TMP/out" 2>&1 || fail "uninstall $id"; done
pass 'SBX_READ_AHEAD_KB=0 restores and removes an installed read-ahead, and on a clean host installs none'

# Not resolvable (nothing mounted, tmpfs's anonymous device, a device without a queue): a warning,
# never a failure, and no unit.
for mm in '' 0:42 7:9; do
  : >"$MOCK_LOG"
  MOCK_FINDMNT_MAJMIN="$mm" bash "$INSTALL" "$(bundle sbx_ra)" --snapshot default >"$TMP/out" 2>&1 || fail "failed the install on an unresolvable device ('$mm')"
  grep -q "WARNING: no block device found under $SBX_SRV: read-ahead not set" "$TMP/out" || fail "no warning for an unresolvable device ('$mm')"
  [[ ! -e "$RAU" && ! -e "$RAH" && ! -e "$RAO" ]] || fail "installed the read-ahead on an unresolvable device ('$mm')"
  ! grep -q sbx-read-ahead "$MOCK_LOG" || fail "touched sbx-read-ahead on an unresolvable device ('$mm')"
  grep -qx 'systemctl restart sbx-worker@sbx_ra.service' "$MOCK_LOG" || fail "the worker was not started ('$mm')"
done
MOCK_FINDMNT_MAJMIN='' "$SRC/deploy/sbx/sbx-read-ahead.sh" set "$SBX_SRV" 512 >"$TMP/out" 2>&1 || fail 'the boot run fails on an unresolvable device'
grep -q 'read-ahead not set' "$TMP/out" || fail 'the boot run does not warn on an unresolvable device'
bash "$INSTALL" --uninstall sbx_ra >"$TMP/out" 2>&1 || fail 'uninstall after the unresolvable cases'
pass 'an unresolvable device (no mount, tmpfs, no queue) is a warning: the worker installs, no unit, and the boot run exits 0'

# A value the device does not take: a warning, the old value kept, the install goes on. A read-only
# file stands in for the device's refusal, which root would write through: skipped as root.
if [[ "$(id -u)" != 0 ]]; then
  chmod 0444 "$DM/queue/read_ahead_kb"
  bash "$INSTALL" "$(bundle sbx_ra)" --snapshot default >"$TMP/out" 2>&1 || fail 'failed the install on a value the device refused'
  grep -q 'WARNING: sbx-read-ahead: dm-0 did not take read_ahead_kb 512; it is 256' "$TMP/out" || fail 'no warning for a refused value'
  [[ "$(cat "$DM/queue/read_ahead_kb")" == 256 ]] || fail 'a refused value changed the device'
  bash "$INSTALL" --uninstall sbx_ra >"$TMP/out" 2>&1 || fail 'uninstall after a refused value'
  chmod 0644 "$DM/queue/read_ahead_kb"
  pass 'a value the device does not take is a warning; the old value stays'
else
  echo 'skip - a value the device does not take (running as root)'
fi
[[ ! -s "$EM" ]] || fail "manifest not empty at the end of the read-ahead block: $(cat "$EM")"

# Agent installs (#1139): --agent DIR --token-file PATH installs a worker from the host bundle
# (worker-defaults.env, relay-ca.crt) and the build's own template record, with a token file the agent
# wrote; --no-wait skips the attach wait. Every refusal comes before anything is written.
unset MOCK_FINDMNT_MAJMIN
[[ ! -s "$EM" ]] || fail "the agent block does not start from a clean host: $(cat "$EM")"
sha256() { { sha256sum "$1" 2>/dev/null || shasum -a 256 "$1"; } | cut -d' ' -f1; }
abundle() { # abundle [EXTRA_LINES]: a host bundle as setup.sh writes it for the host agent, plus EXTRA_LINES
  local d="$TMP/hostagent"
  rm -rf "$d"; mkdir -p "$d"
  printf 'RELAY_ADDR=sbx-attach.apps.example.invalid:443\nRELAY_TLS=true\nSH_WORKSPACE_IDLE=216h\nSH_WORKSPACE_IMAGE_MB=2048\nSH_LEASE_IDLE_CEILING_S=1800\nSH_LEASE_CACHE_DROP_S=30\nSH_LEASE_CACHE_DROP_CEILING_S=1800\n%s' \
    "${1-}" >"$d/worker-defaults.env"
  printf -- '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n' >"$d/relay-ca.crt"
  echo "$d"
}
arecord() { # arecord NAME WORKER [EGRESS]: template-build.sh's record for snapshot NAME (snap NAME first)
  mkdir -p "$SBX_SRV/templates"
  printf '{"schema":"moca-sbx-template/1","id":"%s","worker":"%s","snapshot":"%s","egress":%s}\n' \
    "${1%-*}" "$2" "$1" "${3:-true}" >"$SBX_SRV/templates/$1.json"
}
atoken() { # atoken ID [CONTENT]: the token file the agent writes, 0600
  mkdir -p "$SBX_ENV_DIR/workers"
  (umask 077 && printf '%s\n' "${2:-aaa.bbb.ccc}" >"$SBX_ENV_DIR/workers/$1.token")
  chmod 0600 "$SBX_ENV_DIR/workers/$1.token"
}
W=sbx_ag_0123456789ab; snap ag-0123456789ab; arecord ag-0123456789ab $W; atoken $W
: >"$MOCK_LOG"
bash "$INSTALL" --agent "$(abundle)" --token-file "$SBX_ENV_DIR/workers/$W.token" --snapshot ag-0123456789ab --no-wait >"$TMP/out" 2>&1 ||
  fail "--agent install: $(cat "$TMP/out")"
E="$SBX_ENV_DIR/workers/$W.env"
grep -qx "SANDBOX_TOKEN_FILE=$SBX_ENV_DIR/workers/$W.token" "$E" && ! grep -q '^SANDBOX_TOKEN=' "$E" || fail 'the env file does not name the token file alone'
grep -qx "SANDBOX_ID=$W" "$E" && grep -qx 'RELAY_ADDR=sbx-attach.apps.example.invalid:443' "$E" || fail 'SANDBOX_ID or RELAY_ADDR not from the record and the defaults'
grep -qx 'SH_LEASE_FPR_ORDER=4' "$E" || fail 'an --agent bundle without the page order did not get the worker default 4'
grep -qx 'SH_LEASE_HINTS=off' "$E" || fail 'an --agent bundle without lease hints did not get the worker default off'
grep -qx "SH_TEMPLATE_RECORD=$SBX_SRV/templates/ag-0123456789ab.json" "$E" || fail 'the record is not wired'
grep -qx "SH_CONTROL_SOCKET=/run/sbx/workers/$W/control.sock" "$E" || fail 'the agent install has no SH_CONTROL_SOCKET of its own'
grep -qx "RELAY_CA_FILE=$SBX_ENV_DIR/workers/$W-relay-ca.crt" "$E" && cmp -s "$TMP/hostagent/relay-ca.crt" "$SBX_ENV_DIR/workers/$W-relay-ca.crt" ||
  fail "the relay CA is not the host bundle's"
grep -qx "agent-installing $W" "$SBX_ENV_DIR/manifest" || fail 'no agent-installing line'
grep -qx "agent-installed $W $(sha256 "$TMP/hostagent/worker-defaults.env")" "$SBX_ENV_DIR/manifest" || fail 'no agent-installed line with the defaults digest'
[[ ! -e "$MOCK_ENABLED_DIR/sbx-worker@$W.service" ]] || fail 'an agent install enabled the unit for boot'
grep -qx "systemctl disable sbx-worker@$W.service" "$MOCK_LOG" || fail 'an agent install did not disable the unit for boot'
grep -qx "systemctl restart sbx-worker@$W.service" "$MOCK_LOG" || fail 'an agent install did not start the worker'
! grep -q journalctl "$MOCK_LOG" || fail '--no-wait waited for the attach'
grep -qF "sbx-worker@$W started; not waiting for it to attach (--no-wait)" "$TMP/out" || fail '--no-wait does not say it did not wait'
[[ "$(cat "$SBX_ENV_DIR/workers/$W.token")" == aaa.bbb.ccc ]] || fail 'the install changed the token file'
# A re-install with --force (decision 7) keeps both lines, once each, and takes the bundle's page order.
bash "$INSTALL" --agent "$(abundle $'SH_LEASE_FPR_ORDER=kernel\nSH_LEASE_HINTS=shadow\nSH_LEASE_TIMING=after_turn:off\n')" --token-file "$SBX_ENV_DIR/workers/$W.token" --snapshot ag-0123456789ab --no-wait --force >"$TMP/out" 2>&1 ||
  fail "--agent re-install with --force: $(cat "$TMP/out")"
[[ "$(grep -c "^agent-installing $W\$" "$SBX_ENV_DIR/manifest")" == 1 && "$(grep -c "^agent-installed $W " "$SBX_ENV_DIR/manifest")" == 1 ]] ||
  fail "a re-install recorded an agent line twice: $(cat "$SBX_ENV_DIR/manifest")"
grep -qx 'SH_LEASE_FPR_ORDER=kernel' "$E" || fail "an --agent bundle's SH_LEASE_FPR_ORDER did not reach the worker env"
grep -qx 'SH_LEASE_HINTS=shadow' "$E" || fail "an --agent bundle's SH_LEASE_HINTS did not reach the worker env"
grep -qx 'SH_LEASE_TIMING=after_turn:off' "$E" || fail "an --agent bundle's SH_LEASE_TIMING did not reach the worker env"
! grep -q '^SH_WORKER_SELF_FENCE_SECONDS=\|^SH_EXEC_FSYNC_SECONDS=\|^SH_RELAY_LIVENESS=' "$E" || fail 'an --agent bundle without fence terms wrote one into the worker env'
# The fence terms in worker-defaults.env are worker defaults (#1453 review): accepted, and in the
# worker env the unit reads, where the host agent's fence report reads them too.
bash "$INSTALL" --agent "$(abundle $'SH_WORKER_SELF_FENCE_SECONDS=90\nSH_EXEC_FSYNC_SECONDS=20\nSH_RELAY_LIVENESS=0\n')" --token-file "$SBX_ENV_DIR/workers/$W.token" --snapshot ag-0123456789ab --no-wait --force >"$TMP/out" 2>&1 ||
  fail "--agent re-install with the fence terms in the defaults: $(cat "$TMP/out")"
grep -qx 'SH_WORKER_SELF_FENCE_SECONDS=90' "$E" || fail "an --agent bundle's SH_WORKER_SELF_FENCE_SECONDS did not reach the worker env"
grep -qx 'SH_EXEC_FSYNC_SECONDS=20' "$E" || fail "an --agent bundle's SH_EXEC_FSYNC_SECONDS did not reach the worker env"
grep -qx 'SH_RELAY_LIVENESS=0' "$E" || fail "an --agent bundle's SH_RELAY_LIVENESS did not reach the worker env"
grep -qx "agent-installed $W $(sha256 "$TMP/hostagent/worker-defaults.env")" "$SBX_ENV_DIR/manifest" || fail 'the agent-installed line is not the digest of the defaults with the fence terms'
pass '--agent --token-file --no-wait: the token file, the record'"'"'s worker, the defaults (page order and fence terms included), both manifest lines, not enabled for boot, no wait'

# arefuse WHAT WANT ARGS...: exit 1, saying WANT, with no systemctl call and no file under $SBX_ENV_DIR
# or $SBX_UNIT_DIR added, removed or changed (the manifest included).
tree_state() { (cd "$TMP" && find etc units -print | sort && find etc units -type f -exec cksum {} + | sort); }
arefuse() {
  local what="$1" want="$2" rc=0 before after
  shift 2
  before="$(tree_state)"
  : >"$MOCK_LOG"
  bash "$INSTALL" "$@" >"$TMP/out" 2>&1 || rc=$?
  ((rc == 1)) || fail "$what: exited $rc, not 1"
  grep -qF -- "$want" "$TMP/out" || fail "$what: does not say '$want'"
  [[ "$(tail -n 1 "$TMP/out")" == "deploy/sbx/install-host.sh: "* ]] || fail "$what: the last line is not the script's error"
  ! grep -q systemctl "$MOCK_LOG" || fail "$what: touched systemd before refusing"
  after="$(tree_state)"
  [[ "$before" == "$after" ]] || fail "$what: wrote under $SBX_ENV_DIR or $SBX_UNIT_DIR before refusing: $(diff <(echo "$before") <(echo "$after"))"
}
R=sbx_rf_0123456789ab RT="$SBX_ENV_DIR/workers/sbx_rf_0123456789ab.token"
snap rf-0123456789ab; arecord rf-0123456789ab $R
abundle >/dev/null
# The wrong path (a token the agent did not write), a symlink, group-readable, not a JWS, four parts.
atoken sbx_rf_other; mv "$SBX_ENV_DIR/workers/sbx_rf_other.token" "$TMP/elsewhere.token"
arefuse 'a token file on another path' "--token-file must be $RT" \
  --agent "$TMP/hostagent" --token-file "$TMP/elsewhere.token" --snapshot rf-0123456789ab --no-wait
! grep -q aaa.bbb.ccc "$TMP/out" || fail 'the wrong-path refusal printed the token'
ln -s "$TMP/elsewhere.token" "$RT"
args=(--agent "$TMP/hostagent" --token-file "$RT" --snapshot rf-0123456789ab --no-wait)
arefuse 'a symlinked token file' 'not a symlink' "${args[@]}"
rm -f "$RT" "$TMP/elsewhere.token"
atoken $R; chmod 0640 "$RT"
arefuse 'a group-readable token file' 'mode 600' "${args[@]}"
for bad in notajws aaa.bbb.ccc.ddd 'aaa.bbb.c=c' 'aaa..ccc'; do
  atoken $R "$bad"
  arefuse "a token file holding '$bad'" 'three-part JWS' "${args[@]}"
  ! grep -qF -- "$bad" "$TMP/out" || fail "the refusal printed the token '$bad'"
done
atoken $R; printf '\n' >>"$RT"
arefuse 'a token file with two trailing newlines' 'three-part JWS' "${args[@]}"
atoken $R "$(printf 'a%.0s' $(seq 8190)).b.c"
arefuse 'a token file over 8192 bytes' 'at most 8192 bytes' "${args[@]}"
atoken $R
# A token file another user owns (spec §4.1: root's). A test cannot chown, so a stat shim reports
# another owner's uid; every other stat call goes to the real one.
REAL_STAT="$(command -v stat)"
mkdir -p "$TMP/statshim"
printf '#!/usr/bin/env bash\nfor a in "$@"; do [[ "$a" != %%u ]] || { echo 4242424; exit 0; }; done\nexec %q "$@"\n' "$REAL_STAT" >"$TMP/statshim/stat"
chmod +x "$TMP/statshim/stat"
PATH="$TMP/statshim:$PATH" arefuse 'a token file another user owns' "$RT must be owned by $(id -un)" "${args[@]}"
! grep -q aaa.bbb.ccc "$TMP/out" || fail 'the owner refusal printed the token'
pass 'it refuses a token file that is not the agent'"'"'s (another path, a symlink, another owner, mode 0640) or not a three-part JWS of at most 8192 bytes, without printing it'

for extra in "SANDBOX_TOKEN=$(printf '%064d' 9)" 'SANDBOX_ID=sbx_other_0123456789ab' 'OTHER=othervalue'; do
  abundle "$extra"$'\n' >/dev/null
  arefuse "defaults with $extra" "${extra%%=*}" "${args[@]}"
  ! grep -qF -- "${extra#*=}" "$TMP/out" || fail "the refusal of ${extra%%=*} printed its value"
done
for extra in NOEQUALS '# a comment' '#SECRET=x'; do
  abundle "$extra"$'\n' >/dev/null
  arefuse "defaults with the line '$extra'" 'not KEY=VALUE' "${args[@]}"
  ! grep -qF -- "$extra" "$TMP/out" || fail "the refusal printed the line '$extra'"
done
abundle 'SH_WORKSPACE_IDLE=9d'$'\n' >/dev/null
arefuse 'defaults with SH_WORKSPACE_IDLE=9d' "SH_WORKSPACE_IDLE in $TMP/hostagent/worker-defaults.env" "${args[@]}"
abundle 'SH_LEASE_IDLE_CEILING_S=299'$'\n' >/dev/null
arefuse 'defaults with SH_LEASE_IDLE_CEILING_S=299' "SH_LEASE_IDLE_CEILING_S in $TMP/hostagent/worker-defaults.env" "${args[@]}"
for extra in 'SH_WORKER_SELF_FENCE_SECONDS=0' 'SH_EXEC_FSYNC_SECONDS=30s' 'SH_EXEC_FSYNC_SECONDS=' 'SH_RELAY_LIVENESS=2'; do
  abundle "$extra"$'\n' >/dev/null
  arefuse "defaults with $extra" "${extra%%=*} in $TMP/hostagent/worker-defaults.env" "${args[@]}"
done
abundle >/dev/null; rm "$TMP/hostagent/worker-defaults.env"
arefuse 'a host bundle with no worker-defaults.env' "no $TMP/hostagent/worker-defaults.env" "${args[@]}"
abundle >/dev/null; printf 'not a cert\n' >"$TMP/hostagent/relay-ca.crt"
arefuse 'a host bundle with a bad relay CA' 'holds no PEM certificate' "${args[@]}"
abundle >/dev/null
pass 'refuses defaults with another key (SANDBOX_TOKEN, SANDBOX_ID, OTHER, a comment, a line that is not KEY=VALUE) or a bad value, naming the key and not its value'

snap bad-0123456789ab; arecord bad-0123456789ab sbx_default
arefuse 'a record whose worker is sbx_default' 'not a template worker' --agent "$TMP/hostagent" --token-file "$SBX_ENV_DIR/workers/sbx_default.token" --snapshot bad-0123456789ab
arefuse 'a snapshot with no record' "no template record $SBX_SRV/templates/default.json" --agent "$TMP/hostagent" --token-file "$RT" --snapshot default
arefuse 'no --snapshot' '--snapshot IMAGE is required' --agent "$TMP/hostagent" --token-file "$RT"
pass 'refuses a record whose worker is not template-worker shaped, a snapshot with no record, and no --snapshot'

O=sbx_op_0123456789ab; snap op-0123456789ab; arecord op-0123456789ab $O
bash "$INSTALL" "$(bundle $O)" --snapshot op-0123456789ab >"$TMP/out" 2>&1 || fail "the operator install: $(cat "$TMP/out")"
atoken $O
oenv="$(cat "$SBX_ENV_DIR/workers/$O.env")" oca="$(cat "$SBX_ENV_DIR/workers/$O-relay-ca.crt")" olines="$(grep -- "$O" "$SBX_ENV_DIR/manifest")"
arefuse "--agent for an operator's worker" "worker $O was installed by an operator" \
  --agent "$(abundle)" --token-file "$SBX_ENV_DIR/workers/$O.token" --snapshot op-0123456789ab --no-wait --force
[[ "$(cat "$SBX_ENV_DIR/workers/$O.env")" == "$oenv" && "$(cat "$SBX_ENV_DIR/workers/$O-relay-ca.crt")" == "$oca" ]] ||
  fail "the agent's refusal changed the operator's env or CA"
[[ "$(grep -- "$O" "$SBX_ENV_DIR/manifest")" == "$olines" ]] || fail "the agent's refusal changed the operator's manifest lines"
rm -f "$SBX_ENV_DIR/workers/$O.token"
bash "$INSTALL" --uninstall $O >"$TMP/out" 2>&1 || fail 'uninstall the operator worker'
pass "refuses an operator's worker before any write: its env, CA and manifest lines unchanged"

arefuse '--token-file without --agent' '--token-file goes with --agent' --token-file "$RT" --snapshot rf-0123456789ab
arefuse '--agent without --token-file' '--agent needs --token-file' --agent "$TMP/hostagent" --snapshot rf-0123456789ab
arefuse '--agent with a BUNDLE_DIR' 'one of BUNDLE_DIR, --agent,' "$(bundle $R)" --agent "$TMP/hostagent" --token-file "$RT" --snapshot rf-0123456789ab
arefuse '--no-wait with --uninstall' '--no-wait goes with BUNDLE_DIR or --agent' --uninstall $W --no-wait
arefuse '--force with --uninstall' '--force goes with BUNDLE_DIR' --uninstall $W --force
rm -f "$RT"
pass 'mode errors: --token-file without --agent, --agent without --token-file, --agent with a BUNDLE_DIR, --no-wait with --uninstall'

# --no-wait works for an operator's bundle too: the same run fails without it, as today.
: >"$MOCK_LOG"
MOCK_NO_ATTACH=1 bash "$INSTALL" "$(bundle sbx_nw)" --snapshot default --no-wait >"$TMP/out" 2>&1 || fail "--no-wait with an operator bundle: $(cat "$TMP/out")"
! grep -q journalctl "$MOCK_LOG" || fail '--no-wait with an operator bundle waited for the attach'
grep -qx 'systemctl enable sbx-worker@sbx_nw.service' "$MOCK_LOG" && grep -q '^SANDBOX_TOKEN=' "$SBX_ENV_DIR/workers/sbx_nw.env" ||
  fail 'an operator install with --no-wait is not enabled or lost its static token'
! MOCK_NO_ATTACH=1 bash "$INSTALL" "$(bundle sbx_nw)" --snapshot default >"$TMP/out" 2>&1 || fail 'without --no-wait the no-attach run succeeded'
bash "$INSTALL" --uninstall sbx_nw >"$TMP/out" 2>&1 || fail 'uninstall sbx_nw'
pass '--no-wait with an operator bundle: no attach wait; without it the same run fails, as today'

# --uninstall of an agent worker removes its token file and both agent lines, and keeps another's.
U2=sbx_un_0123456789ab; snap un-0123456789ab; arecord un-0123456789ab $U2; atoken $U2
bash "$INSTALL" --agent "$(abundle)" --token-file "$SBX_ENV_DIR/workers/$U2.token" --snapshot un-0123456789ab --no-wait >"$TMP/out" 2>&1 ||
  fail "--agent install of $U2: $(cat "$TMP/out")"
wlines="$(grep -- "$W" "$SBX_ENV_DIR/manifest")"
# The agent's renewal keeps <id>.token.times beside the token (host-agent.sh): it goes with it.
printf '1 2\n' >"$SBX_ENV_DIR/workers/$U2.token.times"
bash "$INSTALL" --uninstall $U2 --keep-shared >"$TMP/out" 2>&1 || fail "uninstall $U2"
[[ ! -e "$SBX_ENV_DIR/workers/$U2.token" && ! -e "$SBX_ENV_DIR/workers/$U2.token.times" && ! -e "$SBX_ENV_DIR/workers/$U2.env" ]] ||
  fail 'the uninstall left the token, its times or the env file'
! grep -q -- "$U2" "$SBX_ENV_DIR/manifest" || fail "the uninstall left manifest lines: $(grep -- "$U2" "$SBX_ENV_DIR/manifest")"
[[ "$(grep -- "$W" "$SBX_ENV_DIR/manifest")" == "$wlines" && -f "$SBX_ENV_DIR/workers/$W.token" ]] || fail "the uninstall of $U2 touched $W"
pass '--uninstall removes the token file, its times and both agent lines'

# A failed restart under --agent rolls back everything of this worker, and keeps the shared moca-egress.
RB=sbx_rb_0123456789ab; snap rb-0123456789ab; arecord rb-0123456789ab $RB; atoken $RB
rc=0; MOCK_SYSTEMCTL_FAIL="restart sbx-worker@$RB.service" bash "$INSTALL" --agent "$(abundle)" \
  --token-file "$SBX_ENV_DIR/workers/$RB.token" --snapshot rb-0123456789ab --no-wait >"$TMP/out" 2>&1 || rc=$?
((rc == 1)) || fail "a failed restart exited $rc"
agent_left() { # agent_left ID: fail if anything of ID's install is left (files, enabled unit, manifest lines)
  local f
  for f in "$SBX_ENV_DIR/workers/$1.env" "$SBX_ENV_DIR/workers/$1.token" "$SBX_ENV_DIR/workers/$1-relay-ca.crt" \
    "$SBX_UNIT_DIR/sbx-$1.slice" "$SBX_UNIT_DIR/sbx-worker@$1.service.d/egress.conf" "$MOCK_ENABLED_DIR/sbx-worker@$1.service"; do
    [[ ! -e "$f" ]] || fail "left $f"
  done
  ! grep -q -- "$1" "$SBX_ENV_DIR/manifest" || fail "left manifest lines: $(grep -- "$1" "$SBX_ENV_DIR/manifest")"
}
agent_left $RB
[[ -f "$SBX_UNIT_DIR/moca-egress.service" ]] && grep -q '^egress unit ' "$SBX_ENV_DIR/manifest" || fail 'the rollback took the shared moca-egress'
[[ -f "$SBX_UNIT_DIR/sbx-worker@.service" && -f "$SBX_UNIT_DIR/sbx.slice" ]] && grep -q '^unit ' "$SBX_ENV_DIR/manifest" || fail 'the rollback took the shared units'
[[ -d "$SBX_SRV/workspaces/$RB" ]] || fail 'the rollback removed the workspace root'
grep -qx "deploy/sbx/install-host.sh: the install of $RB failed; everything it wrote for $RB is removed (shared units kept)" <(tail -n 1 "$TMP/out") ||
  fail 'the rollback is not said on the last line'
grep '^deploy/sbx/install-host.sh: ' "$TMP/out" | tail -n 2 | head -n 1 | grep -q "sbx-worker@$RB failed to start" ||
  fail "the reason is not the script's error line before the rollback's"
! grep -q 'install failed (exit' "$TMP/out" || fail 'a failure with its own reason also got the generic one'
grep -q "systemctl daemon-reload" <(tail -n 3 "$MOCK_LOG") || fail 'no daemon-reload after the rollback'
grep -qx "systemctl stop sbx-worker@$RB.service" "$MOCK_LOG" || fail 'the rollback did not stop the half-started unit'
pass 'a failed systemctl restart under --agent leaves no env, token, CA copy, slice, drop-in, enabled unit or manifest line, and keeps moca-egress'

# A failed daemon-reload (the first systemctl call, on a fresh host with no egress, read-ahead or
# sampler) rolls back too, though the rollback's own daemon-reload fails as well.
DR=sbx_dr_0123456789ab; snap dr-0123456789ab; arecord dr-0123456789ab $DR false
SBX_ENV_DIR="$TMP/etc-dr" atoken $DR
: >"$MOCK_LOG"; rc=0
SBX_ENV_DIR="$TMP/etc-dr" SBX_UNIT_DIR="$TMP/units-dr" SBX_READ_AHEAD_KB=0 SBX_SAMPLER_INTERVAL_S=0 MOCK_SYSTEMCTL_FAIL=daemon-reload \
  bash "$INSTALL" --agent "$(abundle)" --token-file "$TMP/etc-dr/workers/$DR.token" --snapshot dr-0123456789ab --no-wait --no-egress >"$TMP/out" 2>&1 || rc=$?
((rc == 1)) || fail "a failed daemon-reload exited $rc"
[[ "$(grep -c '^systemctl daemon-reload$' "$MOCK_LOG")" == 2 ]] && grep -q 'systemctl daemon-reload' <(tail -n 1 "$MOCK_LOG") ||
  fail "the install's daemon-reload was not the first, or the rollback did not end with one: $(cat "$MOCK_LOG")"
SBX_ENV_DIR="$TMP/etc-dr" SBX_UNIT_DIR="$TMP/units-dr" agent_left $DR
grep -q "everything it wrote for $DR is removed" "$TMP/out" || fail 'the rollback after a failed daemon-reload is not said'
rm -rf "$TMP/etc-dr" "$TMP/units-dr"
pass 'a failed daemon-reload rolls back too, its own failed daemon-reload notwithstanding'

# A step that fails bare under set -e (no die of its own; here systemctl disable exiting 4) still ends
# in exit 1, a reason line, then the rollback line.
SE=sbx_se_0123456789ab; snap se-0123456789ab; arecord se-0123456789ab $SE; atoken $SE
rc=0; MOCK_SYSTEMCTL_FAIL="disable sbx-worker@$SE.service" MOCK_SYSTEMCTL_FAIL_RC=4 bash "$INSTALL" --agent "$(abundle)" \
  --token-file "$SBX_ENV_DIR/workers/$SE.token" --snapshot se-0123456789ab --no-wait >"$TMP/out" 2>&1 || rc=$?
((rc == 1)) || fail "a bare set -e failure exited $rc, not 1"
[[ "$(tail -n 2 "$TMP/out" | head -n 1)" == 'deploy/sbx/install-host.sh: install failed (exit 4)' ]] ||
  fail "no reason line before the rollback line: $(tail -n 2 "$TMP/out" | head -n 1)"
[[ "$(tail -n 1 "$TMP/out")" == "deploy/sbx/install-host.sh: the install of $SE failed; everything it wrote for $SE is removed (shared units kept)" ]] ||
  fail 'the rollback line is not the last line'
agent_left $SE
pass 'a bare set -e failure under --agent exits 1 with "install failed (exit N)" before the rollback line'

# Without --no-wait, a worker that starts but never attaches is a failed install too: the rollback
# covers the attach wait, and agent-installed is never recorded. With an attach, it is.
AT=sbx_at_0123456789ab; snap at-0123456789ab; arecord at-0123456789ab $AT; atoken $AT
rc=0; MOCK_NO_ATTACH=1 SBX_ATTACH_TIMEOUT=1 bash "$INSTALL" --agent "$(abundle)" \
  --token-file "$SBX_ENV_DIR/workers/$AT.token" --snapshot at-0123456789ab >"$TMP/out" 2>&1 || rc=$?
((rc == 1)) || fail "an attach timeout under --agent exited $rc"
tail -n 2 "$TMP/out" | head -n 1 | grep -q "^deploy/sbx/install-host.sh: sbx-worker@$AT did not stay attached within 1s" ||
  fail "the attach timeout is not the reason line: $(tail -n 2 "$TMP/out" | head -n 1)"
[[ "$(tail -n 1 "$TMP/out")" == "deploy/sbx/install-host.sh: the install of $AT failed; everything it wrote for $AT is removed (shared units kept)" ]] ||
  fail 'an attach timeout is not rolled back on the last line'
agent_left $AT
atoken $AT
bash "$INSTALL" --agent "$(abundle)" --token-file "$SBX_ENV_DIR/workers/$AT.token" --snapshot at-0123456789ab >"$TMP/out" 2>&1 ||
  fail "--agent install of $AT with an attach: $(cat "$TMP/out")"
grep -q "^agent-installed $AT " "$SBX_ENV_DIR/manifest" && grep -qF "sbx-worker@$AT attached to the relay" "$TMP/out" ||
  fail 'an attached --agent install is not recorded as installed'
bash "$INSTALL" --uninstall $AT --keep-shared >"$TMP/out" 2>&1 || fail "uninstall $AT"
pass 'an --agent install that never attaches (no --no-wait) exits 1 with the reason and the rollback line, leaving nothing and no agent-installed line'

# An operator's install over an agent's worker that fails to restart takes nothing over: the agent
# lines and token file stay, so the agent can still repair the worker.
OF=sbx_of_0123456789ab; snap of-0123456789ab; arecord of-0123456789ab $OF; atoken $OF
bash "$INSTALL" --agent "$(abundle)" --token-file "$SBX_ENV_DIR/workers/$OF.token" --snapshot of-0123456789ab --no-wait >"$TMP/out" 2>&1 ||
  fail "--agent install of $OF: $(cat "$TMP/out")"
oflines="$(grep -e "^agent-installing $OF\$" -e "^agent-installed $OF " "$SBX_ENV_DIR/manifest")"
rc=0; MOCK_SYSTEMCTL_FAIL="restart sbx-worker@$OF.service" bash "$INSTALL" "$(bundle $OF)" --snapshot of-0123456789ab --force >"$TMP/out" 2>&1 || rc=$?
((rc != 0)) || fail 'a failed operator restart over an agent worker succeeded'
grep -qx "agent-installing $OF" "$SBX_ENV_DIR/manifest" && grep -q "^agent-installed $OF " "$SBX_ENV_DIR/manifest" ||
  fail "a failed operator install dropped the agent lines: $(grep -- "$OF" "$SBX_ENV_DIR/manifest")"
[[ "$(grep -e "^agent-installing $OF\$" -e "^agent-installed $OF " "$SBX_ENV_DIR/manifest")" == "$oflines" ]] || fail 'a failed operator install changed the agent lines'
[[ "$(cat "$SBX_ENV_DIR/workers/$OF.token")" == aaa.bbb.ccc ]] || fail "a failed operator install removed the agent's token file"
! grep -q 'it is now an operator' "$TMP/out" || fail 'a failed operator install says it took the worker over'
bash "$INSTALL" --agent "$(abundle)" --token-file "$SBX_ENV_DIR/workers/$OF.token" --snapshot of-0123456789ab --no-wait --force >"$TMP/out" 2>&1 ||
  fail "the agent cannot repair $OF after a failed operator install: $(cat "$TMP/out")"
bash "$INSTALL" --uninstall $OF --keep-shared >"$TMP/out" 2>&1 || fail "uninstall $OF"
pass "an operator's install over an agent worker that fails to restart keeps the agent lines and token file; the agent repairs it"

# An operator's install over an id the agent installed makes it the operator's: the agent lines and
# token file go, so a later --agent run refuses it as an operator's worker.
OA=sbx_oa_0123456789ab; snap oa-0123456789ab; arecord oa-0123456789ab $OA; atoken $OA
bash "$INSTALL" --agent "$(abundle)" --token-file "$SBX_ENV_DIR/workers/$OA.token" --snapshot oa-0123456789ab --no-wait >"$TMP/out" 2>&1 ||
  fail "--agent install of $OA: $(cat "$TMP/out")"
bash "$INSTALL" "$(bundle $OA)" --snapshot oa-0123456789ab --force >"$TMP/out" 2>&1 || fail "the operator install over $OA: $(cat "$TMP/out")"
! grep -q "^agent-installing $OA\$\|^agent-installed $OA " "$SBX_ENV_DIR/manifest" || fail 'the operator install left an agent line'
[[ ! -e "$SBX_ENV_DIR/workers/$OA.token" ]] || fail "the operator install left the agent's token file"
grep -q '^SANDBOX_TOKEN=' "$SBX_ENV_DIR/workers/$OA.env" && ! grep -q '^SANDBOX_TOKEN_FILE=' "$SBX_ENV_DIR/workers/$OA.env" ||
  fail 'the operator install does not carry its own static token'
grep -qF "sbx-worker@$OA was installed by the host agent; it is now an operator's install" "$TMP/out" || fail 'the take-over is not said'
atoken $OA
arefuse "--agent after the operator took $OA over" "worker $OA was installed by an operator" \
  --agent "$TMP/hostagent" --token-file "$SBX_ENV_DIR/workers/$OA.token" --snapshot oa-0123456789ab --no-wait --force
bash "$INSTALL" --uninstall $OA >"$TMP/out" 2>&1 || fail "uninstall $OA"
[[ ! -e "$SBX_ENV_DIR/workers/$OA.token" ]] || fail 'the uninstall left the token file'
pass "an operator's install over an agent-installed id drops its agent lines and token file; the agent then refuses it"

# A failed re-install of a worker that was running: rolled back to nothing, so the agent reads it as
# not installed and retries. The other agent worker's lines are untouched.
RI=sbx_ri_0123456789ab; snap ri-0123456789ab; arecord ri-0123456789ab $RI; atoken $RI
bash "$INSTALL" --agent "$(abundle)" --token-file "$SBX_ENV_DIR/workers/$RI.token" --snapshot ri-0123456789ab --no-wait >"$TMP/out" 2>&1 ||
  fail "--agent install of $RI: $(cat "$TMP/out")"
grep -q "^agent-installed $RI " "$SBX_ENV_DIR/manifest" || fail 'the first install was not recorded'
wlines="$(grep -- "$W" "$SBX_ENV_DIR/manifest")"
rc=0; MOCK_SYSTEMCTL_FAIL="restart sbx-worker@$RI.service" bash "$INSTALL" --agent "$(abundle)" \
  --token-file "$SBX_ENV_DIR/workers/$RI.token" --snapshot ri-0123456789ab --no-wait >"$TMP/out" 2>&1 || rc=$?
((rc == 1)) || fail "a failed re-install exited $rc"
! grep -q "^agent-installing $RI\$\|^agent-installed $RI " "$SBX_ENV_DIR/manifest" || fail 'a failed re-install left an agent line'
agent_left $RI
[[ "$(grep -- "$W" "$SBX_ENV_DIR/manifest")" == "$wlines" && -f "$SBX_ENV_DIR/workers/$W.env" ]] || fail "the rollback of $RI touched $W"
pass 'a failed re-install leaves neither agent line, nor anything else of the worker; another agent worker is untouched'

# An operator's install that fails is not rolled back: today's behaviour.
rc=0; MOCK_SYSTEMCTL_FAIL='restart sbx-worker@sbx_opf.service' bash "$INSTALL" "$(bundle sbx_opf)" --snapshot default >"$TMP/out" 2>&1 || rc=$?
((rc != 0)) || fail 'a failed operator restart succeeded'
[[ -f "$SBX_ENV_DIR/workers/sbx_opf.env" ]] && grep -q '^worker sbx-worker@sbx_opf ' "$SBX_ENV_DIR/manifest" || fail 'an operator install was rolled back'
! grep -q 'everything it wrote' "$TMP/out" || fail 'an operator install says it rolled back'
bash "$INSTALL" --uninstall sbx_opf >"$TMP/out" 2>&1 || fail 'uninstall sbx_opf'
pass 'an operator install that fails is not rolled back'

# The host is empty again for the blocks below.
bash "$INSTALL" --uninstall $W >"$TMP/out" 2>&1 || fail "uninstall $W"
[[ ! -s "$EM" ]] || fail "manifest not empty at the end of the agent block: $(cat "$EM")"

# The host sampler (#857, R2): every worker install installs it and enables its timer, as shared
# files (`sampler <path>`): one of two uninstalls and --keep-shared keep it, the last plain
# --uninstall removes it. SBX_SAMPLER_INTERVAL_S is the timer's interval; 0 removes it.
unset MOCK_FINDMNT_MAJMIN
SS="$SBX_LIBEXEC_DIR/sbx-sampler.sh" SU="$SBX_UNIT_DIR/sbx-sampler.service" ST="$SBX_UNIT_DIR/sbx-sampler.timer"
for bad in abc 4 3601 015 -1 1.5 ' 15'; do
  : >"$MOCK_LOG"
  ! SBX_SAMPLER_INTERVAL_S="$bad" bash "$INSTALL" "$(bundle sbx_sm)" --snapshot default >"$TMP/out" 2>&1 || fail "accepted SBX_SAMPLER_INTERVAL_S='$bad'"
  grep -q 'SBX_SAMPLER_INTERVAL_S=' "$TMP/out" || fail "the '$bad' refusal does not name SBX_SAMPLER_INTERVAL_S"
  ! grep -q systemctl "$MOCK_LOG" || fail "touched systemd before refusing SBX_SAMPLER_INTERVAL_S='$bad'"
  [[ ! -e "$SS" && ! -e "$SBX_ENV_DIR/workers/sbx_sm.env" ]] || fail "wrote files before refusing SBX_SAMPLER_INTERVAL_S='$bad'"
done
pass 'refuses an SBX_SAMPLER_INTERVAL_S that is not 0 or 5..3600 in decimal before touching anything'

: >"$MOCK_LOG"
bash "$INSTALL" "$(bundle sbx_sm)" --snapshot default >"$TMP/out" 2>&1 || fail 'install with the default sampler'
cmp -s "$SS" "$SRC/deploy/sbx/sampler.sh" && [[ "$(mode "$SS")" == 755 ]] || fail 'the sampler is not installed 0755'
grep -qx "ExecStart=$SS" "$SU" || fail 'the service does not run the installed sampler'
grep -qx "Environment=SBX_ENV_DIR=$SBX_ENV_DIR" "$SU" && grep -qx "Environment=SBX_SRV=$SBX_SRV" "$SU" || fail 'the service does not name the env dir and srv'
for l in Type=oneshot RuntimeDirectory=sbx-sampler LogLevelMax=notice; do grep -qx "$l" "$SU" || fail "the service lacks $l"; done
! grep -q '/etc/sbx\|/srv/sbx\|/usr/local/libexec' "$SU" || fail "the service keeps a default path: $(grep -n '/etc/sbx\|/srv/sbx\|/usr/local/libexec' "$SU")"
[[ "$(grep -c '^#' "$SU")" == 1 && "$(grep -c '^#' "$ST")" == 1 ]] || fail 'the installed units kept the source comments'
grep -qx 'OnUnitActiveSec=15s' "$ST" && grep -qx 'AccuracySec=1s' "$ST" || fail "the timer: $(cat "$ST")"
for f in "$SS" "$SU" "$ST"; do grep -qx "sampler $f" "$EM" || fail "the manifest lacks sampler $f: $(cat "$EM")"; done
! grep -q '^unit .*sampler' "$EM" || fail 'the sampler is recorded as a unit line'
grep -A1 -x 'systemctl daemon-reload' "$MOCK_LOG" | grep -qx 'systemctl enable sbx-sampler.timer' || fail "the timer is not enabled after a daemon-reload: $(cat "$MOCK_LOG")"
t="$(grep -nx 'systemctl restart sbx-sampler.timer' "$MOCK_LOG" | cut -d: -f1)"
w="$(grep -nx 'systemctl restart sbx-worker@sbx_sm.service' "$MOCK_LOG" | cut -d: -f1)"
[[ -n "$t" && -n "$w" && "$t" -lt "$w" ]] || fail "the sampler timer not (re)started before the worker ('$t', '$w')"
grep -qF 'sbx-sampler.timer enabled (every 15 s)' "$TMP/out" || fail 'the install does not say the sampler is on'
# The installed sampler runs from its unit's environment and prints its sample, whatever this
# machine's /proc is.
SBX_ENV_DIR="$SBX_ENV_DIR" SBX_SRV="$SBX_SRV" SBX_SYS_ROOT="$TMP/nosys" "$SS" >"$TMP/sample" 2>&1 || fail 'the installed sampler failed'
grep -q '^{"sampler":"sample",.*"workers":\[{"wrk":"sbx_sm","vms":0,"memory_current":null,"budget_mb":8192,' "$TMP/sample" ||
  fail "the installed sampler's sample: $(cat "$TMP/sample")"
pass 'a worker install installs the 0755 sampler and both units with this host'"'"'s paths, records them as sampler, enables and restarts the timer'

# A re-run with another interval rewrites the timer and re-arms it; nothing is recorded twice.
: >"$MOCK_LOG"
SBX_SAMPLER_INTERVAL_S=60 bash "$INSTALL" "$(bundle sbx_sm)" --snapshot default >"$TMP/out" 2>&1 || fail 're-run with 60'
grep -qx 'OnUnitActiveSec=60s' "$ST" && [[ "$(grep -c '^OnUnitActiveSec=' "$ST")" == 1 ]] || fail "the timer is not every 60 s: $(cat "$ST")"
grep -qx 'Description=Sample the SBX0 host every 60 seconds' "$ST" || fail 'the timer description keeps 15 s'
grep -qx 'systemctl restart sbx-sampler.timer' "$MOCK_LOG" || fail 'a re-run with another interval does not re-arm the timer'
[[ "$(grep -c '^sampler ' "$EM")" == 3 ]] || fail "a re-run recorded sampler lines twice: $(cat "$EM")"
pass 'a re-run with SBX_SAMPLER_INTERVAL_S=60 rewrites and re-arms the timer, records nothing twice'

# One of two workers going, and the last with --keep-shared, keep it; the plain --uninstall removes it.
bash "$INSTALL" "$(bundle sbx_sm2)" --snapshot default >"$TMP/out" 2>&1 || fail 'install a second worker'
bash "$INSTALL" --uninstall sbx_sm2 >"$TMP/out" 2>&1 || fail 'uninstall one of two'
[[ -f "$SS" && -f "$SU" && -f "$ST" ]] || fail 'uninstalling one of two workers removed the sampler'
: >"$MOCK_LOG"
bash "$INSTALL" --uninstall sbx_sm --keep-shared >"$TMP/out" 2>&1 || fail 'the last uninstall with --keep-shared'
[[ -f "$SS" && -f "$SU" && -f "$ST" && "$(grep -c '^sampler ' "$EM")" == 3 ]] || fail '--keep-shared removed the sampler'
! grep -q 'sbx-sampler' "$MOCK_LOG" || fail '--keep-shared touched the sampler units'
: >"$MOCK_LOG"
bash "$INSTALL" --uninstall sbx_sm >"$TMP/out" 2>&1 || fail 'the plain uninstall after --keep-shared'
[[ ! -e "$SS" && ! -e "$SU" && ! -e "$ST" ]] || fail 'the last plain uninstall left a sampler file'
grep -qx 'systemctl disable --now sbx-sampler.timer' "$MOCK_LOG" || fail 'the sampler timer was not disabled and stopped'
grep -qx 'systemctl clean --what=runtime sbx-sampler.service' "$MOCK_LOG" || fail "the sampler's runtime directory was not cleaned"
c="$(grep -nx 'systemctl clean --what=runtime sbx-sampler.service' "$MOCK_LOG" | cut -d: -f1)"
r="$(grep -nx 'systemctl daemon-reload' "$MOCK_LOG" | head -1 | cut -d: -f1)"
[[ "$c" -lt "$r" ]] || fail 'the runtime directory is cleaned after the unit is unloaded'
[[ ! -s "$EM" ]] || fail "the manifest is not empty after the last uninstall: $(cat "$EM")"
pass 'one of two uninstalls and --keep-shared keep the sampler; the last plain uninstall disables, cleans and removes it'

# SBX_SAMPLER_INTERVAL_S=0: an installed sampler goes; on a host without one, none is installed.
bash "$INSTALL" "$(bundle sbx_sm)" --snapshot default >"$TMP/out" 2>&1 || fail 'install with the sampler'
: >"$MOCK_LOG"
SBX_SAMPLER_INTERVAL_S=0 bash "$INSTALL" "$(bundle sbx_sm)" --snapshot default >"$TMP/out" 2>&1 || fail 're-run with 0'
[[ ! -e "$SS" && ! -e "$SU" && ! -e "$ST" ]] && ! grep -q '^sampler ' "$EM" || fail '0 did not remove the sampler'
grep -qx 'systemctl disable --now sbx-sampler.timer' "$MOCK_LOG" || fail '0 did not stop the timer'
bash "$INSTALL" --uninstall sbx_sm >"$TMP/out" 2>&1 || fail 'uninstall after 0'
: >"$MOCK_LOG"
SBX_SAMPLER_INTERVAL_S=0 bash "$INSTALL" "$(bundle sbx_sm)" --snapshot default >"$TMP/out" 2>&1 || fail 'install with 0'
[[ ! -e "$SS" ]] && ! grep -q 'sbx-sampler' "$MOCK_LOG" || fail '0 installed a sampler or touched its units'
bash "$INSTALL" --uninstall sbx_sm >"$TMP/out" 2>&1 || fail 'the last uninstall'
[[ ! -s "$EM" ]] || fail "manifest not empty at the end of the sampler block: $(cat "$EM")"
pass 'SBX_SAMPLER_INTERVAL_S=0 removes an installed sampler, and on a clean host installs none'

# A sampler step that fails (a systemctl call, a unit file it cannot write) is a WARNING naming the
# step; the worker install goes on, its worker started and attached.
for case in 'enable sbx-sampler.timer' 'restart sbx-sampler.timer' write; do
  : >"$MOCK_LOG"
  if [[ "$case" == write ]]; then mkdir -p "$ST"; else export MOCK_SYSTEMCTL_FAIL="$case"; fi
  bash "$INSTALL" "$(bundle sbx_sm)" --snapshot default >"$TMP/out" 2>&1 || fail "a failed sampler step ($case) failed the worker install"
  unset MOCK_SYSTEMCTL_FAIL
  want="systemctl $case"
  [[ "$case" != write ]] || want="write $ST"
  grep -qF "WARNING: the host sampler's install failed at: $want; the worker installs without it" "$TMP/out" ||
    fail "no warning naming the failed step ($case): $(cat "$TMP/out")"
  grep -qx 'systemctl restart sbx-worker@sbx_sm.service' "$MOCK_LOG" && grep -q 'sbx-worker@sbx_sm attached to the relay' "$TMP/out" ||
    fail "the worker was not started after a failed sampler step ($case)"
  ! grep -qF 'sbx-sampler.timer enabled' "$TMP/out" || fail "said the sampler is on after a failed step ($case)"
  [[ "$case" != write ]] || rmdir "$ST"
  bash "$INSTALL" --uninstall sbx_sm >"$TMP/out" 2>&1 || fail "uninstall after a failed sampler step ($case)"
  [[ ! -e "$SS" && ! -e "$SU" && ! -e "$ST" && ! -s "$EM" ]] || fail "the uninstall left sampler files or lines after a failed step ($case): $(cat "$EM")"
done
pass 'a failed sampler step (enable, restart, a unit file write) warns with the step and never fails the worker install; the uninstall cleans up'

# The workspace image is the snapshot's own drive, workspace_mb in its manifest.json
# (build-snapshot.sh --workspace-mb), never the bundle's SH_WORKSPACE_IMAGE_MB: 2048 MiB only for a
# snapshot built before the field was recorded, whose drive was 2 GiB (#907).
snap ws4g 256 4096
snap wsbad 256 '"big"'
snap wsbig 256 99999999
snap wssmall 256 255
ws_bundle() { bundle "$1" "SH_WORKSPACE_IDLE=216h"$'\n'"${2:+SH_WORKSPACE_IMAGE_MB=$2$'\n'}"; }
for case_ in 'ws4g - 4096' 'ws4g 4096 4096' 'ws4g 8192 4096' 'ws4g 2048 4096' 'default - 2048' 'default 4096 2048' 'default 2g 2048'; do
  read -r s mb want <<<"$case_"
  [[ "$mb" != - ]] || mb=''
  bash "$INSTALL" "$(ws_bundle sbx_ws "$mb")" --snapshot "$s" >"$TMP/out" 2>&1 || fail "refused bundle SH_WORKSPACE_IMAGE_MB='$mb' on snapshot $s: $(cat "$TMP/out")"
  grep -qx "SH_WORKSPACE_IMAGE_MB=$want" "$SBX_ENV_DIR/workers/sbx_ws.env" ||
    fail "bundle '$mb' on snapshot $s: SH_WORKSPACE_IMAGE_MB is not the snapshot's $want: $(grep SH_WORKSPACE_IMAGE_MB "$SBX_ENV_DIR/workers/sbx_ws.env")"
  n="$(grep -c 'SH_WORKSPACE_IMAGE_MB in .* is not used' "$TMP/out" || true)"
  if [[ -z "$mb" || "$mb" == "$want" ]]; then
    [[ "$n" == 0 ]] || fail "bundle '$mb' on snapshot $s: logged a difference where there is none"
  else
    [[ "$n" == 1 ]] || fail "bundle '$mb' on snapshot $s: the difference is not logged exactly once ($n): $(cat "$TMP/out")"
    grep -q "snapshot $s's $want MiB workspace drive" "$TMP/out" || fail "the log line does not name snapshot $s's $want MiB drive"
  fi
  bash "$INSTALL" --uninstall sbx_ws >"$TMP/out" 2>&1 || fail 'uninstall sbx_ws'
done
bash "$INSTALL" "$(ws_bundle sbx_ws 4096)" --snapshot default >"$TMP/out" 2>&1 || fail 'install sbx_ws on snapshot default'
grep -q 'built before' "$TMP/out" ||
  fail "the old snapshot's line does not say its 2048 MiB is the drive of a snapshot without the field"
bash "$INSTALL" --uninstall sbx_ws >"$TMP/out" 2>&1 || fail 'uninstall sbx_ws'
: >"$MOCK_LOG"
! bash "$INSTALL" "$(ws_bundle sbx_ws 1024)" --snapshot wsbad >"$TMP/out" 2>&1 || fail 'accepted a snapshot whose workspace_mb is not a number'
grep -q 'workspace_mb' "$TMP/out" || fail "the malformed workspace_mb refusal does not name the field: $(cat "$TMP/out")"
! grep -q systemctl "$MOCK_LOG" || fail 'touched systemd before refusing a malformed workspace_mb'
[[ ! -e "$SBX_ENV_DIR/workers/sbx_ws.env" ]] || fail 'wrote the worker env before refusing a malformed workspace_mb'
for s in wsbig wssmall; do
  : >"$MOCK_LOG"
  ! bash "$INSTALL" "$(ws_bundle sbx_ws)" --snapshot "$s" >"$TMP/out" 2>&1 || fail "accepted snapshot $s, whose workspace_mb is outside 256-65536"
  grep -q 'outside build-snapshot.sh' "$TMP/out" || fail "the $s refusal does not name build-snapshot.sh's range: $(cat "$TMP/out")"
  ! grep -q systemctl "$MOCK_LOG" || fail "touched systemd before refusing snapshot $s"
  [[ ! -e "$SBX_ENV_DIR/workers/sbx_ws.env" ]] || fail "wrote the worker env before refusing snapshot $s"
done
pass "SH_WORKSPACE_IMAGE_MB is the snapshot's recorded drive: 4096 on a 4096 MiB snapshot whatever the bundle says, 2048 on one built before the field, a differing bundle value logged once, a malformed field or one outside build-snapshot.sh's 256-65536 refused before systemd"
