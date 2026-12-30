#!/usr/bin/env bash
# Tests for deploy/sbx/shared-root.sh (host failover §6.7, plan 4b Task 3): the shared root's
# recovery after a fence (`recover`), the wanted run's look at it (`check`) and its report (`status`),
# with umount, mount, mountpoint, systemctl, flock, dd, sleep and date mocked on PATH, a fake
# mountinfo and a fake cgroup tree (SBX_SYS_ROOT). What must hold:
#   - recovery cuts (umount -f) before it stops anything, treats a busy cut (32) as the abort sent,
#     waits a bounded time for the shared workers' slices to empty, lazily detaches the old mount,
#     mounts with noshare (or runs the provisioner's own mount script), and accepts the mount only
#     by a bounded write+fsync probe: never by its device number, which the kernel reuses;
#   - `stale` (a reboot is the way out) only when a process outlives the bound or the fresh mount
#     fails its probe; `unreachable` when there is nothing to mount with, or the mount fails;
#   - the gate (`ok`) is removed first and written last, and never written on a failure;
#   - a mount the provisioner made first is accepted when it passes the probe;
#   - the detach takes only the old superblock's mounts (its number, a network type and its source),
#     never a foreign mount that was given the reused number;
#   - a cut that neither unmounted (0) nor answered busy (32) never leads to ok;
#   - no child that can hang in D state (the cut, the mount, the probe) holds the state lock (fd 9);
#   - the key never reaches an argv or an output line; a bad setting is exit 2, before any cut, and
#     on recover closes the gate and drops the requests.
# Every bound here has fired by the first check (0) or never fires (the probe's 30, answered at once;
# the wait's, on a fake clock that only the fake sleep moves): no test waits on the clock. Plain bash
# 3.2: no associative arrays, no mapfile.
set -euo pipefail
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
TMP="$(mktemp -d /tmp/shr.XXXX)"
trap 'rm -rf "$TMP"' EXIT
fail() { echo "FAIL: $*" >&2; [[ -f "$TMP/out" ]] && sed 's/^/  | /' "$TMP/out" >&2; exit 1; }
pass() { echo "ok - $*"; }
SCRIPT="$SRC/deploy/sbx/shared-root.sh"
command -v jq >/dev/null || fail 'these tests need jq on PATH'

export MOCK_LOG="$TMP/mock.log" MOCK_STATE="$TMP/mockstate"
export SBX_SYS_ROOT="$TMP/sys" SBX_SHARED_STATE="$TMP/run-shared" SBX_ENV_DIR="$TMP/etc" SBX_SRV="$TMP/srv"
export SBX_HOST_ID=host-1 SBX_MOUNT_SCRIPT="$TMP/no-such-mount-script"
MP="$TMP/cx" # the CephFS mount point; the shared root is a directory on it
export SBX_SHARED="$MP/shared"
MI="$SBX_SYS_ROOT/proc/self/mountinfo"
CG="$SBX_SYS_ROOT/sys/fs/cgroup"
KEY=KEYMARKER0123456789
NOW=1000000 # the fake clock's start, in seconds
mkdir -p "$TMP/bin"

# Every mock logs its argv, one line, to MOCK_LOG; umount, mount and dd also log `fd 9 open in <it>`
# when they inherited the state lock's fd.
# umount: -f answers 32 (busy: files are open, the abort ran anyway) unless $MOCK_STATE/cut-rc says
# otherwise (with the fifo $MOCK_STATE/cut-hang, it writes its pid there, then blocks as in D state
# until the test, which reads the fifo, kills it); at 0 it really unmounts (the point's lines leave mountinfo). It notes whether the gate
# (ok) and recovering were there at the cut. -l detaches: the point's lines leave mountinfo; with
# $MOCK_STATE/provisioner, the provisioner then mounts the root afresh (the same 0:947: numbers are
# reused) before recovery can.
cat >"$TMP/bin/umount" <<'MOCK'
#!/usr/bin/env bash
printf 'umount %s\n' "$*" >>"$MOCK_LOG"
{ : >&9; } 2>/dev/null && echo 'fd 9 open in umount' >>"$MOCK_LOG"
drop() { awk -v p="$1" '$5 != p' "$MI" >"$MI.tmp"; mv "$MI.tmp" "$MI"; }
case "$1" in
-f)
  [[ -e "$SBX_SHARED_STATE/ok" ]] && echo 'gate open at cut' >>"$MOCK_LOG"
  [[ -e "$SBX_SHARED_STATE/recovering" ]] && echo 'recovering at cut' >>"$MOCK_LOG"
  if [[ -p "$MOCK_STATE/cut-hang" ]]; then
    echo $$ >"$MOCK_STATE/cut-hang"
    mkfifo "$MOCK_STATE/never.$$"
    exec 3<>"$MOCK_STATE/never.$$"
    read -r -u 3 _
  fi
  rc="$(cat "$MOCK_STATE/cut-rc" 2>/dev/null || echo 32)"
  [[ "$rc" != 0 ]] || drop "$2"
  exit "$rc" ;;
-l)
  drop "$2"
  [[ ! -e "$MOCK_STATE/provisioner" || "$2" != "$MOCK_MP" ]] ||
    echo "300 1 0:947 / $MOCK_MP rw,relatime - ceph mon:/vol rw,name=moca,secret=<hidden>" >>"$MI"
  exit 0 ;;
esac
exit 1
MOCK
# mount: `-i -T FSTAB -o noshare POINT` (the fstab path) or `-t ceph SRC POINT -o OPTS` (the
# provisioner's script). $MOCK_STATE/mount-fail: it fails (32). Otherwise the point is mounted:
# a mountinfo line, the same 0:947 the old superblock had. It notes whether the gate was there.
cat >"$TMP/bin/mount" <<'MOCK'
#!/usr/bin/env bash
printf 'mount %s\n' "$*" >>"$MOCK_LOG"
{ : >&9; } 2>/dev/null && echo 'fd 9 open in mount' >>"$MOCK_LOG"
[[ -e "$SBX_SHARED_STATE/ok" ]] && echo 'gate open at mount' >>"$MOCK_LOG"
[[ ! -e "$MOCK_STATE/mount-fail" ]] || { echo 'mount: mount error 110 = Connection timed out' >&2; exit 32; }
case "$1" in -t) p="$4" ;; *) p="${!#}" ;; esac
echo "400 1 0:947 / $p rw,relatime - ceph mon:/vol rw,name=moca,secret=<hidden>" >>"$MI"
MOCK
# mountpoint -q POINT: whether mountinfo lists POINT (the provisioner's script guards with it).
cat >"$TMP/bin/mountpoint" <<'MOCK'
#!/usr/bin/env bash
printf 'mountpoint %s\n' "$*" >>"$MOCK_LOG"
awk -v p="$2" '$5 == p { f = 1 } END { exit !f }' "$MI"
MOCK
# systemctl: `stop --no-block UNIT` empties a worker's slice (its cgroup.events says populated 0),
# unless $MOCK_STATE/stuck-<id> (a process in D state, which no signal ends); for
# sbx-host-agent.service, its own cgroup, unless $MOCK_STATE/stuck-agent. `is-active` answers activating for the recovery unit while
# $MOCK_STATE/recover-active exists.
cat >"$TMP/bin/systemctl" <<'MOCK'
#!/usr/bin/env bash
printf 'systemctl %s\n' "$*" >>"$MOCK_LOG"
case "$1" in
stop)
  u="${!#}"
  # $MOCK_STATE/provisioner-on-stop: the provisioner mounts the root afresh meanwhile (once), on the
  # number the file holds (0:948 when empty).
  if [[ -e "$MOCK_STATE/provisioner-on-stop" ]]; then
    mm="$(cat "$MOCK_STATE/provisioner-on-stop")"
    rm -f "$MOCK_STATE/provisioner-on-stop"
    echo "300 1 ${mm:-0:948} / $MOCK_MP rw,relatime - ceph mon:/vol rw,name=moca,secret=<hidden>" >>"$MI"
  fi
  case "$u" in
  sbx-worker@*.service) id="${u#sbx-worker@}"; id="${id%.service}"
    [[ -e "$MOCK_STATE/stuck-$id" ]] || echo 'populated 0' >"$CG/sbx.slice/sbx-$id.slice/cgroup.events" ;;
  sbx-host-agent.service)
    [[ -e "$MOCK_STATE/stuck-agent" ]] || echo 'populated 0' >"$CG/system.slice/sbx-host-agent.service/cgroup.events" ;;
  esac ;;
is-active)
  if [[ -e "$MOCK_STATE/recover-active" ]]; then echo activating; exit 0; fi
  echo inactive; exit 3 ;;
esac
exit 0
MOCK
# flock: `flock [-n] FD` fails while $MOCK_STATE/locked-FD exists (7: the agent's .dist.lock held).
cat >"$TMP/bin/flock" <<'MOCK'
#!/usr/bin/env bash
printf 'flock %s\n' "$*" >>"$MOCK_LOG"
[[ ! -e "$MOCK_STATE/locked-${!#}" ]]
MOCK
# dd: the probe's write+fsync (of=FILE conv=fsync). $MOCK_STATE/probe-fail: EIO. The fifo
# $MOCK_STATE/probe-hang: it writes its pid there, then blocks (a read nothing ever answers, as a call
# stuck in D state) until the test, which reads the fifo, kills it.
cat >"$TMP/bin/dd" <<'MOCK'
#!/usr/bin/env bash
printf 'dd %s\n' "$*" >>"$MOCK_LOG"
{ : >&9; } 2>/dev/null && echo 'fd 9 open in dd' >>"$MOCK_LOG"
of=''
for a in "$@"; do [[ "$a" != of=* ]] || of="${a#of=}"; done
# $MOCK_STATE/stale-during-probe: check's 900 s rule marks the recovery stuck while it probes.
[[ ! -e "$MOCK_STATE/stale-during-probe" ]] ||
  echo '{"since":1,"reason":"recovery_stuck: test"}' >"$SBX_SHARED_STATE/stale"
# $MOCK_STATE/request-during-probe: a worker's fence files its request while the probe runs (it
# unlinked ok just before; the probe's fsync spans its cut and returns 0, as Task 8 saw).
[[ ! -e "$MOCK_STATE/request-during-probe" ]] ||
  printf '{"worker":"w9","reason":"storage lost","at":1}' >"$SBX_SHARED_STATE/recover-w9"
[[ ! -e "$MOCK_STATE/probe-fail" ]] || { echo "dd: fsync failed for '$of': Input/output error" >&2; exit 1; }
if [[ -p "$MOCK_STATE/probe-hang" ]]; then
  echo $$ >"$MOCK_STATE/probe-hang"
  mkfifo "$MOCK_STATE/never.$$"
  exec 3<>"$MOCK_STATE/never.$$"
  read -r -u 3 _
fi
# The sparse read probe's steps: a copy from if= to of= (count=1: its first 8 KiB), the page-cache
# drop (if= alone, count=0) and the extension (if=/dev/null) do what dd does; with
# $MOCK_STATE/sparse-bad, a read of a .sparse-probe- file returns zeros (the 6.8 short-read bug).
in=''
for a in "$@"; do [[ "$a" != if=* ]] || in="${a#if=}"; done
if [[ -n "$in" ]]; then
  [[ ! -e "$MOCK_STATE/sparse-step-fail" || "$in" != */.sparse-probe-* ]] || exit 1
  [[ -n "$of" && "$in" != /dev/null ]] || exit 0
  if [[ -e "$MOCK_STATE/sparse-bad" && "$in" == */.sparse-probe-* ]]; then head -c 8192 /dev/zero >"$of"; exit 0; fi
  # $MOCK_STATE/request-during-sparse: a worker's fence files its request while the sparse probe runs.
  if [[ -e "$MOCK_STATE/request-during-sparse" && "$in" == */.sparse-probe-* ]]; then
    printf '{"worker":"w9","reason":"storage lost","at":1}' >"$SBX_SHARED_STATE/recover-w9"
  fi
  if [[ " $* " == *" count=1 "* ]]; then head -c 8192 "$in" >"$of"; else cat "$in" >"$of"; fi
  exit 0
fi
cat >"$of"
MOCK
# sleep: the recovery's poll between two looks at the cgroups. Returns at once, after moving the fake
# clock (date +%s, $MOCK_STATE/now-ds in tenths of a second) on by its argument (by 10 s with
# $MOCK_STATE/slow-sleep: a loaded host, where a poll takes far longer than asked); with
# $MOCK_STATE/exit-on-sleep-<id>, that worker's slice empties first (its process ended in the wait);
# with $MOCK_STATE/kill-on-sleep, the process it names is ended (once); each file in
# $MOCK_STATE/request-on-sleep/ is filed (renamed) into the state directory first, as a request the
# watch or a worker files meanwhile.
cat >"$TMP/bin/sleep" <<'MOCK'
#!/usr/bin/env bash
printf 'sleep %s\n' "$*" >>"$MOCK_LOG"
d="$1"
[[ ! -e "$MOCK_STATE/slow-sleep" ]] || d=10
awk -v n="$(cat "$MOCK_STATE/now-ds")" -v d="$d" 'BEGIN { printf "%d\n", n + int(d * 10 + 0.5) }' >"$MOCK_STATE/now-ds.tmp"
mv "$MOCK_STATE/now-ds.tmp" "$MOCK_STATE/now-ds"
for f in "$MOCK_STATE"/exit-on-sleep-*; do
  [[ -e "$f" ]] || continue
  echo 'populated 0' >"$CG/sbx.slice/sbx-${f##*exit-on-sleep-}.slice/cgroup.events"
done
for f in "$MOCK_STATE"/request-on-sleep/*; do [[ ! -e "$f" ]] || /bin/mv -f "$f" "$SBX_SHARED_STATE/${f##*/}"; done
if [[ -f "$MOCK_STATE/kill-on-sleep" ]]; then kill "$(cat "$MOCK_STATE/kill-on-sleep")" 2>/dev/null; rm -f "$MOCK_STATE/kill-on-sleep"; fi
MOCK
# mv: the real one; a move onto the gate (ok) first logs how many requests are still there (the
# outcome is written before the requests it handled are removed).
cat >"$TMP/bin/mv" <<'MOCK'
#!/usr/bin/env bash
if [[ "${!#}" == "$SBX_SHARED_STATE/ok" ]]; then
  n=0
  for f in "$SBX_SHARED_STATE"/recover-*; do [[ ! -e "$f" ]] || n=$((n + 1)); done
  echo "ok written with $n requests left" >>"$MOCK_LOG"
  # $MOCK_STATE/stale-at-gate: check's lock-free recovery_stuck lands just as the gate is written.
  [[ ! -e "$MOCK_STATE/stale-at-gate" ]] ||
    echo '{"since":1,"reason":"recovery_stuck: at the gate"}' >"$SBX_SHARED_STATE/stale"
fi
exec /bin/mv "$@"
MOCK
# date +%s: the fake clock. Anything else: the real date.
cat >"$TMP/bin/date" <<'MOCK'
#!/usr/bin/env bash
if [[ "$*" == +%s ]]; then echo $(($(cat "$MOCK_STATE/now-ds") / 10)); exit 0; fi
exec /bin/date "$@"
MOCK
chmod +x "$TMP/bin"/*
# MOCK_MP, not MP: the script has a variable MP of its own, which its children inherit.
export PATH="$TMP/bin:$PATH" MI CG MOCK_MP="$MP"

# The provisioner's mount script, in the shape of the one it installs: a guard, then the key from
# its own file into mount's options.
stub_mount_script() {
  printf '%s\n' '#!/bin/sh' "mountpoint -q $MP && exit 0" "key=\"\$(cat $TMP/ceph.secret)\"" \
    "echo mount-script-ran >>\"\$MOCK_LOG.script\"" \
    "mount -t ceph mon:/vol $MP -o \"name=moca,secret=\$key,ms_mode=crc\"" >"$TMP/sbx-mount-ceph.sh"
  printf '%s\n' "$KEY" >"$TMP/ceph.secret"
  chmod 0755 "$TMP/sbx-mount-ceph.sh"
  chmod 0600 "$TMP/ceph.secret"
}

# setup: a host with the shared root mounted (0:947) and bind-mounted into w1's jail; three workers,
# w1 and w2 shared, w3 not, each running (its slice populated); the operator's fstab at 0600 with the
# key in it; no state yet. A test changes what it needs after this.
setup() {
  rm -rf "$SBX_SYS_ROOT" "$SBX_SHARED_STATE" "$SBX_ENV_DIR" "$SBX_SRV" "$MOCK_STATE" "$MP" "$TMP/out" "$MOCK_LOG.script"
  mkdir -p "$(dirname "$MI")" "$SBX_ENV_DIR/workers" "$SBX_SRV" "$MOCK_STATE" "$SBX_SHARED" "$SBX_SHARED_STATE"
  {
    echo '1 0 253:0 / / rw,relatime shared:1 - xfs /dev/mapper/root rw'
    echo "100 1 0:947 / $MP rw,relatime shared:2 - ceph mon:/vol rw,name=moca,secret=<hidden>"
    echo "101 1 253:0 /srv/sbx $TMP/srv rw - xfs /dev/mapper/root rw"
    echo "102 100 0:947 /shared/workspaces/w1 $TMP/jail/w1/root rw - ceph mon:/vol rw,name=moca,secret=<hidden>"
  } >"$MI"
  local id
  for id in w1 w2 w3; do
    mkdir -p "$CG/sbx.slice/sbx-$id.slice"
    echo 'populated 1' >"$CG/sbx.slice/sbx-$id.slice/cgroup.events"
  done
  mkdir -p "$CG/system.slice/sbx-host-agent.service"
  echo 'populated 1' >"$CG/system.slice/sbx-host-agent.service/cgroup.events"
  printf 'SH_WORKSPACE_SHARED=1\nSH_WORKSPACE_ROOT=%s/workspaces/w1\n' "$SBX_SHARED" >"$SBX_ENV_DIR/workers/w1.env"
  printf 'SH_WORKSPACE_SHARED=1\nSH_WORKSPACE_ROOT=%s/workspaces/w2\n' "$SBX_SHARED" >"$SBX_ENV_DIR/workers/w2.env"
  printf 'SH_WORKSPACE_ROOT=%s/workspaces/w3\n' "$SBX_SRV" >"$SBX_ENV_DIR/workers/w3.env"
  : >"$SBX_ENV_DIR/workers/w1-relay-ca.crt"
  printf '# the operator writes this from the Ceph secret\nmon:/vol %s ceph name=moca,secret=%s,ms_mode=crc,noauto 0 0\n' "$MP" "$KEY" >"$TMP/fstab"
  chmod 0600 "$TMP/fstab"
  export SBX_SHARED_FSTAB="$TMP/fstab" SBX_SHARED_STALE_S=45 SBX_SHARED_PROBE_S=30
  unset SBX_SHARED_CUT_S SBX_SHARED_MOUNT_S
  echo "$((NOW * 10))" >"$MOCK_STATE/now-ds"
  export SBX_MOUNT_SCRIPT="$TMP/no-such-mount-script"
  unset SBX_SHARED_RETRY_S
  : >"$MOCK_LOG"
  printf '{"worker":"w1","reason":"storage lost: probe EIO","at":1}' >"$SBX_SHARED_STATE/recover-w1"
}
sr() { "$BASH" "$SCRIPT" "$@" >"$TMP/out" 2>&1; }
state() { # the one state file there is; an ok is never there without the recovery marker
  local s found=''
  [[ ! -e "$SBX_SHARED_STATE/ok" || -f "$SBX_SHARED_STATE/armed" ]] || fail 'ok exists without the recovery marker (armed)'
  for s in ok recovering stale unreachable; do [[ ! -e "$SBX_SHARED_STATE/$s" ]] || found="$found$s "; done
  printf '%s' "${found% }"
}
reason() { jq -r '.reason' "$SBX_SHARED_STATE/$1"; }
line_of() { { grep -n -F -- "$1" "$MOCK_LOG" || true; } | head -1 | cut -d: -f1; }
no_fd9() { ! grep -q '^fd 9 open' "$MOCK_LOG" || fail "a child that can hang held the state lock: $(grep '^fd 9' "$MOCK_LOG")"; }
requests_left() { local f n=0; for f in "$SBX_SHARED_STATE"/recover-*; do [[ ! -e "$f" ]] || n=$((n + 1)); done; echo "$n"; }

# --- a full recovery ------------------------------------------------------------------------------
setup
echo '{"since":5,"reason":""}' >"$SBX_SHARED_STATE/ok"
printf '{"worker":"w2","reason":"fsync bound","at":2}' >"$SBX_SHARED_STATE/recover-w2"
# Shared is the agent's rule: SH_WORKSPACE_SHARED neither empty nor 0. w4's yes is stopped, w5's 0 not.
printf 'SH_WORKSPACE_SHARED=yes\n' >"$SBX_ENV_DIR/workers/w4.env"
printf 'SH_WORKSPACE_SHARED=0\n' >"$SBX_ENV_DIR/workers/w5.env"
sr recover || fail "recover exited $?"
[[ "$(state)" == ok ]] || fail "a full recovery did not reach ok: $(state)"
grep -qxF 'systemctl stop --no-block sbx-worker@w4.service' "$MOCK_LOG" || fail "SH_WORKSPACE_SHARED=yes was not stopped as shared: $(cat "$MOCK_LOG")"
! grep -q 'sbx-worker@w5' "$MOCK_LOG" || fail 'SH_WORKSPACE_SHARED=0 was stopped'
rm -f "$SBX_ENV_DIR/workers/w4.env" "$SBX_ENV_DIR/workers/w5.env"
cut="$(line_of "umount -f $MP")"
[[ -n "$cut" ]] || fail "no umount -f of the mount point: $(cat "$MOCK_LOG")"
stop1="$(line_of 'systemctl stop')"
[[ -n "$stop1" && "$cut" -lt "$stop1" ]] || fail "the cut is not before every stop: $(cat "$MOCK_LOG")"
grep -qxF 'systemctl stop --no-block sbx-worker@w1.service' "$MOCK_LOG" &&
  grep -qxF 'systemctl stop --no-block sbx-worker@w2.service' "$MOCK_LOG" || fail "the shared workers were not stopped: $(cat "$MOCK_LOG")"
! grep -q 'sbx-worker@w3' "$MOCK_LOG" || fail 'the unshared worker was stopped'
! grep -q 'sbx-host-agent.service' "$MOCK_LOG" || fail 'the agent was stopped while it held no dist lock'
detach_jail="$(line_of "umount -l $TMP/jail/w1/root")" detach_mp="$(line_of "umount -l $MP")"
mnt="$(line_of "mount -i -T $TMP/fstab -o noshare $MP")"
[[ -n "$detach_jail" && -n "$detach_mp" && -n "$mnt" ]] || fail "no lazy detach of each old mount, or no noshare mount: $(cat "$MOCK_LOG")"
last_stop="$(grep -n 'systemctl stop' "$MOCK_LOG" | tail -1 | cut -d: -f1)"
[[ "$last_stop" -lt "$detach_jail" && "$detach_jail" -lt "$detach_mp" && "$detach_mp" -lt "$mnt" ]] ||
  fail "not stop, detach (jail first), then mount: $(cat "$MOCK_LOG")"
! grep -q "umount -l $TMP/srv" "$MOCK_LOG" || fail 'a mount of another device was detached'
! grep -q 'gate open at' "$MOCK_LOG" || fail "the gate was still open at the cut or the mount: $(cat "$MOCK_LOG")"
grep -qxF 'recovering at cut' "$MOCK_LOG" || fail 'recovering was not written before the cut'
[[ "$(requests_left)" == 0 ]] || fail "the handled requests are left: $(ls "$SBX_SHARED_STATE")"
grep -qxF 'ok written with 2 requests left' "$MOCK_LOG" || fail "the requests were removed before the outcome was written: $(grep '^ok written' "$MOCK_LOG")"
grep -q '^dd .*of='"$SBX_SHARED"'/.probe-host-1-agent .*conv=fsync' "$MOCK_LOG" || fail "no write+fsync probe under the shared root: $(cat "$MOCK_LOG")"
[[ ! -e "$SBX_SHARED/.probe-host-1-agent" ]] || fail 'the probe file was left'
grep -q '"sharedRoot":"cut".*"rc":"32"' "$TMP/out" || fail "a busy cut (32) is not logged as the abort sent: $(cat "$TMP/out")"
grep -q '"sharedRoot":"ok"' "$TMP/out" || fail "no ok line: $(cat "$TMP/out")"
! grep -q '"sharedRoot":"error"' "$TMP/out" || fail "a busy cut was logged as an error: $(cat "$TMP/out")"
while IFS= read -r l; do jq -e . >/dev/null 2>&1 <<<"$l" || fail "an output line is not JSON: $l"; done <"$TMP/out"
no_fd9
pass 'a recovery cuts first (a busy 32 is the abort sent), stops the shared workers, detaches the old mounts, mounts noshare, probes and opens the gate last'

# The key: in the fstab only, never in an argv or an output line.
! grep -q "$KEY" "$MOCK_LOG" "$TMP/out" || fail 'the key reached an argv or the output'
pass 'the key never reaches an argv or the output'

# --- the wait -------------------------------------------------------------------------------------
# A worker still running after its stop, which ends within the bound.
setup
export SBX_SHARED_STALE_S=600 # never reached: the process ends at the first poll
touch "$MOCK_STATE/stuck-w1" "$MOCK_STATE/exit-on-sleep-w1"
sr recover || fail "recover exited $?"
[[ "$(state)" == ok ]] || fail "a process that ended within the bound did not reach ok: $(state) $(cat "$TMP/out")"
grep -q '^sleep ' "$MOCK_LOG" || fail 'the recovery did not wait for the process'
pass 'a worker process that ends within the bound: recovery waits for it, then reaches ok'

# One that outlives it: the wait ends when the (fake) clock passes the bound, however few polls.
setup
touch "$MOCK_STATE/stuck-w2"
sr recover || fail "recover exited $?"
[[ "$(grep -c '^sleep ' "$MOCK_LOG")" -le 230 ]] || fail "the wait was not bounded by the clock: $(grep -c '^sleep ' "$MOCK_LOG") polls for 45 s"
[[ "$(state)" == stale ]] || fail "a process left at the bound is not stale: $(state)"
[[ "$(reason stale)" == *processes_left* && "$(reason stale)" == *sbx-worker@w2.service* ]] ||
  fail "the stale reason does not name the unit: $(reason stale)"
[[ "$(reason stale)" != *w1* ]] || fail "the stale reason names a unit that ended: $(reason stale)"
! grep -q '^mount ' "$MOCK_LOG" && ! grep -q '^umount -l' "$MOCK_LOG" || fail 'a stale recovery detached or mounted'
[[ ! -e "$SBX_SHARED_STATE/ok" ]] || fail 'ok was written on stale'
[[ "$(requests_left)" == 0 ]] || fail 'a stale recovery left its requests (the path unit would fire again)'
# On a loaded host a poll takes far longer than asked: the bound is the clock's, not a poll count.
setup
export SBX_SHARED_STALE_S=50
touch "$MOCK_STATE/stuck-w2" "$MOCK_STATE/slow-sleep"
sr recover || fail "recover exited $?"
[[ "$(state)" == stale && "$(grep -c '^sleep ' "$MOCK_LOG")" -le 5 ]] || fail "the wait counted polls, not time: $(state), $(grep -c '^sleep ' "$MOCK_LOG") polls of 10 s for a 50 s bound"
pass 'a process left at the bound: stale, naming the unit; nothing detached or mounted, no ok; the bound is measured by the clock'

# The agent's --once run holding the dist lock is a writer too.
setup
touch "$MOCK_STATE/locked-7"
sr recover || fail "recover exited $?"
grep -qxF 'systemctl stop --no-block sbx-host-agent.service' "$MOCK_LOG" || fail "the agent holding the dist lock was not stopped: $(cat "$MOCK_LOG")"
[[ "$(state)" == ok ]] || fail "$(state)"
setup
touch "$MOCK_STATE/locked-7" "$MOCK_STATE/stuck-agent"
sr recover || fail "recover exited $?"
[[ "$(state)" == stale && "$(reason stale)" == *sbx-host-agent.service* ]] || fail "an agent run left at the bound is not stale, named: $(state)"
pass 'the dist lock held: sbx-host-agent.service is stopped and waited for; not held, left alone'

# --- the cut answered 0: nothing was open, the point is already gone ------------------------------
setup
echo 0 >"$MOCK_STATE/cut-rc"
sr recover || fail "recover exited $?"
[[ "$(state)" == ok ]] || fail "$(state) $(cat "$TMP/out")"
grep -qxF "umount -l $TMP/jail/w1/root" "$MOCK_LOG" || fail 'the jail bind of the old superblock was not detached'
grep -qxF "mount -i -T $TMP/fstab -o noshare $MP" "$MOCK_LOG" || fail "no mount at the fstab's point: $(cat "$MOCK_LOG")"
pass 'a cut that really unmounted: the old binds are detached and the root mounted at the configured point'

# A cut that unmounted (0) frees the old number, and the kernel can hand it out at once: the
# provisioner remounts during the wait on that same 0:947 and source. That fresh mount holds
# SBX_SHARED and is not detached; the old jail bind, which does not, still is (#1455 review).
setup
echo 0 >"$MOCK_STATE/cut-rc"
echo 0:947 >"$MOCK_STATE/provisioner-on-stop"
sr recover || fail "recover exited $?"
grep -qxF "umount -l $TMP/jail/w1/root" "$MOCK_LOG" || fail 'the jail bind of the old superblock was not detached'
! grep -qxF "umount -l $MP" "$MOCK_LOG" || fail "after a cut that unmounted, the provisioner's fresh mount on the reused number was detached: $(cat "$MOCK_LOG")"
! grep -q '^mount ' "$MOCK_LOG" && [[ "$(state)" == ok ]] || fail "the provisioner's fresh mount was not the one accepted: $(state)"
pass "after a cut that unmounted, a fresh mount that holds SBX_SHARED on the reused number (the provisioner's) is never detached"

# --- what the detach takes: the old superblock's mounts only -------------------------------------
# A pod's token tmpfs and another cluster's ceph mount that were given the same number (freed numbers
# are reused at once), and a jail bind whose point has a space (mountinfo writes \040).
setup
mkdir -p "$TMP/pods/a b"
{
  echo "103 1 0:947 / $TMP/pods/token rw - tmpfs tmpfs rw,size=1024k"
  echo "104 1 0:947 / $TMP/other rw - ceph other:/vol rw,name=x,secret=<hidden>"
  echo "105 100 0:947 /shared/workspaces/w2 $TMP/jail/w2\\040x/root rw - ceph mon:/vol rw,name=moca,secret=<hidden>"
} >>"$MI"
sr recover || fail "recover exited $?"
[[ "$(state)" == ok ]] || fail "$(state) $(cat "$TMP/out")"
! grep -q "umount -l $TMP/pods/token" "$MOCK_LOG" || fail 'a foreign tmpfs on the reused number was detached'
! grep -q "umount -l $TMP/other" "$MOCK_LOG" || fail "another source's mount on the same number was detached"
grep -qxF "umount -l $TMP/jail/w2 x/root" "$MOCK_LOG" || fail "the escaped jail point was not detached, decoded: $(grep '^umount -l' "$MOCK_LOG")"
pass "the detach takes the old superblock's mounts only (its number, a network type, its source), decoding mountinfo's escapes; a foreign mount on the reused number is left alone"

# The worker's own cut really unmounted: the root is gone before recovery starts, its jail binds are
# left. They are found by the source (the fstab's), and the foreign tmpfs is still left alone.
setup
awk -v p="$MP" '$5 != p' "$MI" >"$MI.tmp" && mv "$MI.tmp" "$MI"
echo "103 1 0:947 / $TMP/pods/token rw - tmpfs tmpfs rw,size=1024k" >>"$MI"
sr recover || fail "recover exited $?"
[[ "$(state)" == ok ]] || fail "$(state) $(cat "$TMP/out")"
! grep -q '^umount -f' "$MOCK_LOG" || fail 'a cut with nothing mounted'
grep -qxF "umount -l $TMP/jail/w1/root" "$MOCK_LOG" || fail "the old jail bind was left when the root was already gone: $(cat "$MOCK_LOG")"
! grep -q "umount -l $TMP/pods/token" "$MOCK_LOG" || fail 'a foreign tmpfs was detached'
pass "with the root already unmounted (the worker's cut), the old superblock's jail binds are still detached, by their source"

# The same, with the fstab's source in a form the kernel rewrites (mon hostnames that mount.ceph
# resolves to ip:port): the source last seen mounted ($STATE/.source, mountinfo's own string) is
# tried first, so the jail bind still matches (#1455 review).
setup
awk -v p="$MP" '$5 != p { sub(/ mon:\/vol /, " 10.0.0.1:6789:/vol ") } $5 != p' "$MI" >"$MI.tmp" && mv "$MI.tmp" "$MI"
grep -q "10.0.0.1:6789:/vol" "$MI" || fail 'the test did not rewrite the jail bind source'
printf '10.0.0.1:6789:/vol\n' >"$SBX_SHARED_STATE/.source"
sr recover || fail "recover exited $?"
grep -qxF "umount -l $TMP/jail/w1/root" "$MOCK_LOG" || fail "the old jail bind was left when the fstab's source differs in form from mountinfo's: $(cat "$MOCK_LOG")"
[[ "$(state)" == ok ]] || fail "$(state) $(cat "$TMP/out")"
pass "with the root already gone, the source last seen mounted is tried before the fstab's: an fstab source in another form still finds the old jail binds"

# A filesystem that is not a network one holds SBX_SHARED: nothing is cut or detached there.
setup
awk -v p="$MP" '$5 != p && $5 !~ /jail/' "$MI" >"$MI.tmp" && mv "$MI.tmp" "$MI"
echo "100 1 253:5 / $MP rw - xfs /dev/sdb1 rw" >>"$MI"
sr recover || fail "recover exited $?"
! grep -q "^umount" "$MOCK_LOG" || fail "a local filesystem holding SBX_SHARED was cut or detached: $(grep '^umount' "$MOCK_LOG")"
pass 'a local filesystem holding SBX_SHARED is never cut or detached'

# The root already gone at the start, and the provisioner mounts it afresh during the stop (same
# source): that fresh mount holds SBX_SHARED, so it is not the old superblock's and is not detached.
setup
awk -v p="$MP" '$5 != p' "$MI" >"$MI.tmp" && mv "$MI.tmp" "$MI"
touch "$MOCK_STATE/provisioner-on-stop"
sr recover || fail "recover exited $?"
grep -qxF "umount -l $TMP/jail/w1/root" "$MOCK_LOG" || fail 'the old jail bind was not detached'
! grep -qxF "umount -l $MP" "$MOCK_LOG" || fail "the provisioner's fresh mount was detached as the old superblock's"
! grep -q '^mount ' "$MOCK_LOG" && [[ "$(state)" == ok ]] || fail "the provisioner's fresh mount was not the one accepted: $(state)"
pass "with the root already gone, a fresh mount that holds SBX_SHARED (the provisioner's) is never detached"

# --- a cut that did not answer 0 or 32 --------------------------------------------------------------
setup
echo 1 >"$MOCK_STATE/cut-rc"
sr recover || fail "recover exited $?"
[[ "$(state)" == stale && "$(reason stale)" == cut_failed* ]] || fail "a cut that failed (1): $(state)"
grep -q '^systemctl stop --no-block sbx-worker@w1' "$MOCK_LOG" || fail 'the writers were not stopped after a failed cut'
! grep -q '^mount \|^umount -l' "$MOCK_LOG" || fail 'a failed cut was followed by a detach or a mount'
# The writers are waited for (the bound of step 4) before stale is written: while they stop, the
# state stays recovering, and stale names whoever outlived the wait (final review I2, M4).
setup
echo 1 >"$MOCK_STATE/cut-rc"
touch "$MOCK_STATE/stuck-w1" "$MOCK_STATE/exit-on-sleep-w1"
sr recover || fail "recover exited $?"
grep -q '^sleep ' "$MOCK_LOG" || fail "a failed cut wrote stale without waiting for the writers: $(cat "$MOCK_LOG")"
[[ "$(state)" == stale && "$(reason stale)" == cut_failed* && "$(reason stale)" != *processes_left* ]] ||
  fail "a failed cut whose writers ended in the wait: $(state) $(reason stale 2>/dev/null)"
grep -q '"sharedRoot":"wait"' "$TMP/out" || fail "a failed cut did not log the end of the wait: $(cat "$TMP/out")"
setup
echo 1 >"$MOCK_STATE/cut-rc"
touch "$MOCK_STATE/stuck-w2"
sr recover || fail "recover exited $?"
[[ "$(state)" == stale && "$(reason stale)" == cut_failed* && "$(reason stale)" == *'processes_left: sbx-worker@w2.service'* ]] ||
  fail "a failed cut whose writer outlived the wait: $(state) $(reason stale 2>/dev/null)"
[[ "$(requests_left)" == 0 ]] || fail 'a failed cut left its requests'
setup
export SBX_SHARED_CUT_S=0
mkfifo "$MOCK_STATE/cut-hang"
sr recover || fail "recover exited $?"
read -r pid <"$MOCK_STATE/cut-hang" && kill "$pid"
[[ "$(state)" == stale && "$(reason stale)" == cut_failed* ]] || fail "a cut that hung: $(state)"
no_fd9
pass 'a cut that fails (not 0 or 32) or hangs past its bound is stale, cut_failed, never ok, once the writers were waited for (naming any left); the hung cut holds no lock'

# --- the lock -------------------------------------------------------------------------------------
setup
touch "$MOCK_STATE/locked-9"
sr recover || fail "recover exited $?"
[[ -z "$(state)" && "$(requests_left)" == 1 ]] || fail "a recovery that could not take the lock acted: $(state)"
! grep -q '^umount' "$MOCK_LOG" || fail 'cut without the lock'
grep -q '^flock -w ' "$MOCK_LOG" || fail "recover's lock wait is not bounded: $(grep '^flock' "$MOCK_LOG")"
pass "recover waits a bounded time for the lock, and without it acts on nothing and keeps the requests (the path unit fires again)"

# --- the fresh mount ------------------------------------------------------------------------------
setup
touch "$MOCK_STATE/mount-fail"
sr recover || fail "recover exited $?"
[[ "$(state)" == unreachable && "$(reason unreachable)" == mount_failed* ]] || fail "a failing mount: $(state) $(cat "$TMP/out")"
[[ "$(requests_left)" == 0 ]] || fail 'requests left'
pass 'a failing mount: unreachable, mount_failed'

setup
touch "$MOCK_STATE/probe-fail"
sr recover || fail "recover exited $?"
[[ "$(state)" == stale && "$(reason stale)" == probe_failed* ]] || fail "a fresh mount failing its probe: $(state)"
[[ ! -e "$SBX_SHARED_STATE/ok" ]] || fail 'ok written'
pass 'a fresh mount failing its write+fsync probe: stale, probe_failed (same 0:947 or not, only the probe decides)'

# A probe that never returns: the bound (0 here: fired by the first look) abandons it, the run ends.
setup
export SBX_SHARED_PROBE_S=0
mkfifo "$MOCK_STATE/probe-hang"
sr recover || fail "recover exited $?"
read -r pid <"$MOCK_STATE/probe-hang" && kill "$pid"
[[ "$(state)" == stale && "$(reason stale)" == probe_failed* ]] || fail "a hanging probe: $(state)"
no_fd9
pass 'a hanging probe is abandoned at its bound and the run still ends: stale, probe_failed'

# The provisioner mounted first (its 300 s loop, guarded by mountpoint -q): accepted only by the probe.
setup
touch "$MOCK_STATE/provisioner"
sr recover || fail "recover exited $?"
[[ "$(state)" == ok ]] || fail "the provisioner's good mount was not accepted: $(state) $(cat "$TMP/out")"
! grep -q '^mount ' "$MOCK_LOG" || fail 'recovery mounted over the provisioner'
grep -q '^dd ' "$MOCK_LOG" || fail "the provisioner's mount was not probed"
setup
touch "$MOCK_STATE/provisioner" "$MOCK_STATE/probe-fail"
sr recover || fail "recover exited $?"
[[ "$(state)" == stale && "$(reason stale)" == probe_failed* ]] || fail "the provisioner's mount failing its probe: $(state)"
pass "a mount the provisioner made first is accepted if it passes the probe, stale if not"

# --- what recovery mounts with ----------------------------------------------------------------------
# The provisioner's script, when there is one: before the fstab.
setup
stub_mount_script
export SBX_MOUNT_SCRIPT="$TMP/sbx-mount-ceph.sh"
sr recover || fail "recover exited $?"
[[ "$(state)" == ok ]] || fail "the script path did not reach ok: $(state) $(cat "$TMP/out")"
grep -qx 'mount-script-ran' "$MOCK_LOG.script" || fail 'the provisioner script did not run'
! grep -q '^mount -i' "$MOCK_LOG" || fail 'the fstab was used beside the script'
! grep -q "$KEY" "$TMP/out" || fail 'the key reached the output'
grep -q '"sharedRoot":"mount".*"how":"script' "$TMP/out" || fail "the mount line does not say it used the script: $(cat "$TMP/out")"
pass "the provisioner's mount script, when present, mounts (before SBX_SHARED_FSTAB)"
setup
stub_mount_script
export SBX_MOUNT_SCRIPT="$TMP/sbx-mount-ceph.sh"
chmod 0775 "$TMP/sbx-mount-ceph.sh"
sr recover || fail "recover exited $?"
[[ "$(state)" == unreachable && "$(reason unreachable)" == mount_refused* ]] || fail "a group-writable script ran: $(state)"
[[ ! -e "$MOCK_LOG.script" ]] || fail 'the group-writable script ran'
pass 'a mount script others can write is not run: unreachable, mount_refused'

setup
unset SBX_SHARED_FSTAB
sr recover || fail "recover exited $?"
[[ "$(state)" == unreachable && "$(reason unreachable)" == no_mount_config* ]] || fail "no mount config: $(state)"
grep -q "^umount -f $MP" "$MOCK_LOG" && grep -q '^systemctl stop' "$MOCK_LOG" || fail 'without a mount config it did not still cut, stop and wait'
! grep -q '^mount ' "$MOCK_LOG" || fail 'mounted with no config'
pass 'no SBX_SHARED_FSTAB and no script: cut, stop and wait, then unreachable, no_mount_config'

# --- refusals: exit 2, nothing cut; recover closes the gate and drops the requests ----------------
setup
echo '{"since":5,"reason":""}' >"$SBX_SHARED_STATE/ok"
chmod 0644 "$TMP/fstab"
rc=0; sr recover || rc=$?
[[ "$rc" == 2 ]] || fail "an fstab of mode 0644 was not exit 2 ($rc)"
! grep -q '^umount\|^systemctl\|^mount' "$MOCK_LOG" || fail "a refused fstab still cut: $(cat "$MOCK_LOG")"
! grep -q "$KEY" "$TMP/out" || fail 'the refusal printed the key'
[[ "$(state)" == unreachable && "$(reason unreachable)" == bad_setting* ]] || fail "a bad setting on recover left the gate: $(state)"
[[ "$(requests_left)" == 0 ]] || fail 'a bad setting on recover left the requests (the path unit would fire until its start limit)'
setup
echo '{"since":5,"reason":""}' >"$SBX_SHARED_STATE/ok"
chmod 0644 "$TMP/fstab"
rc=0; sr check || rc=$?
[[ "$rc" == 2 && "$(state)" == ok ]] || fail "a bad setting on check: exit $rc, state $(state) (want 2, untouched)"
# An fstab whose point holds SBX_SHARED but is not the mount that does (a ceph mount deeper down).
setup
printf 'mon:/vol %s ceph name=moca,secret=%s,noauto 0 0\n' "$TMP" "$KEY" >"$TMP/fstab"
rc=0; sr recover || rc=$?
[[ "$rc" == 2 ]] || fail "an fstab whose point is not the mount holding SBX_SHARED was not exit 2 ($rc)"
! grep -q '^umount' "$MOCK_LOG" || fail 'cut'
setup
printf 'srv:/export %s nfs4 rw,noauto 0 0\n' "$MP" >"$TMP/fstab"
rc=0; sr recover || rc=$?
[[ "$rc" == 2 ]] || fail "an nfs fstab entry (noshare is ceph's) was not exit 2 ($rc)"
setup
printf 'mon:/vol %s/elsewhere ceph name=moca,secret=%s,noauto 0 0\n' "$TMP" "$KEY" >"$TMP/fstab"
rc=0; sr recover || rc=$?
[[ "$rc" == 2 ]] || fail "an fstab whose point does not hold SBX_SHARED was not exit 2 ($rc)"
! grep -q '^umount' "$MOCK_LOG" || fail 'cut'
setup
printf 'a %s ceph x 0 0\nb %s ceph y 0 0\n' "$MP" "$MP" >"$TMP/fstab"
rc=0; sr recover || rc=$?
[[ "$rc" == 2 ]] || fail "an fstab of two lines was not exit 2 ($rc)"
setup
for v in SBX_SHARED_STALE_S=601 SBX_SHARED_STALE_S=0 SBX_SHARED_STALE_S=44 SBX_SHARED_PROBE_S=31 SBX_SHARED_CUT_S=31 SBX_SHARED_MOUNT_S=121 SBX_HOST_ID=Bad_Host; do
  rc=0; env "$v" "$BASH" "$SCRIPT" recover >"$TMP/out" 2>&1 || rc=$?
  [[ "$rc" == 2 ]] || fail "$v was not exit 2 ($rc)"
done
rc=0; SBX_SHARED='rel/path' sr recover || rc=$?
[[ "$rc" == 2 ]] || fail "a relative SBX_SHARED was not exit 2 ($rc)"
rc=0; sr nonsense || rc=$?
[[ "$rc" == 2 ]] || fail "an unknown mode was not exit 2 ($rc)"
! grep -q '^umount' "$MOCK_LOG" || fail 'a refusal cut'
pass 'an fstab not 0600 or own, of more than one line, not ceph, or whose point is not the mount holding SBX_SHARED, and bad settings: exit 2, nothing cut; on recover the gate closed (unreachable, bad_setting) and the requests dropped; on check the state untouched'

# --- stale is for a reboot ------------------------------------------------------------------------
setup
echo '{"since":7,"reason":"processes_left: sbx-worker@w1.service"}' >"$SBX_SHARED_STATE/stale"
sr recover || fail "recover exited $?"
[[ "$(state)" == stale ]] || fail "$(state)"
! grep -q '^umount\|^mount\|^systemctl stop' "$MOCK_LOG" || fail 'a recovery on a stale root acted'
[[ "$(requests_left)" == 0 ]] || fail 'the requests on a stale root are left'
# A bad setting on a stale root: stale stays (only a reboot ends it); the requests go.
setup
echo '{"since":7,"reason":"processes_left: sbx-worker@w1.service"}' >"$SBX_SHARED_STATE/stale"
chmod 0644 "$TMP/fstab"
rc=0; sr recover || rc=$?
[[ "$rc" == 2 && "$(state)" == stale && "$(reason stale)" == processes_left* ]] || fail "a bad setting on a stale root: exit $rc, $(state) $(reason "$(state)")"
[[ "$(requests_left)" == 0 ]] || fail 'a bad setting on a stale root kept the requests'
# check's 900 s rule marks the recovery stuck (stale) while it probes, without the lock: the
# recovery's passing probe does not open the gate over it.
setup
touch "$MOCK_STATE/stale-during-probe"
sr recover || fail "recover exited $?"
[[ "$(state)" == stale && "$(reason stale)" == recovery_stuck* ]] || fail "a recovery overwrote a stale recovery_stuck: $(state)"
[[ "$(requests_left)" == 0 ]] || fail 'requests left'
setup
touch "$MOCK_STATE/stale-at-gate"
sr recover || fail "recover exited $?"
[[ "$(state)" == stale && "$(reason stale)" == "recovery_stuck: at the gate" ]] || fail "a stale written as the gate opened left the gate open: $(state)"
pass 'a recovery on a stale root changes nothing but its requests: a reboot is the way out; nor does a bad setting, nor a recovery that check marked stuck meanwhile'

# --- check ----------------------------------------------------------------------------------------
setup
rm -f "$SBX_SHARED_STATE"/recover-*
sr check || fail "check exited $?"
[[ "$(state)" == ok ]] || fail "no state and a healthy probe did not give ok: $(state)"
! grep -q '^umount\|^mount\|^systemctl stop' "$MOCK_LOG" || fail "check acted on a healthy root: $(cat "$MOCK_LOG")"
since0="$(jq -r .since "$SBX_SHARED_STATE/ok")"; : >"$MOCK_LOG"
sr check || fail "check exited $?"
[[ "$(state)" == ok && "$(jq -r .since "$SBX_SHARED_STATE/ok")" == "$since0" ]] && grep -q '^dd ' "$MOCK_LOG" || fail 'check on ok did not probe, or changed it'
pass 'check: no state and a healthy probe gives ok; ok is probed again and, healthy, left as it is'

# An ok root whose probe fails (release gate 2026-12-28: storage lost with no worker's fence closing
# the gate): the first failed check is said and left; one at least SBX_SHARED_PROBE_FAIL_S later
# closes the gate (unreachable, probe_failed) and asks for a recovery, though a shared worker is still
# populated (one stuck in D state on the dead mount stays so); a healthy probe between clears the count.
setup
rm -f "$SBX_SHARED_STATE"/recover-*
sr check || fail "check exited $?"
[[ "$(state)" == ok ]] || fail "setup: $(state)"
touch "$MOCK_STATE/probe-fail"
sr check || fail "check exited $?"
[[ "$(state)" == ok && -f "$SBX_SHARED_STATE/.probe-failed" && ! -e "$SBX_SHARED_STATE/recover-agent-check" ]] || fail "one failed probe on ok closed the gate: $(state)"
grep -q 'once; checked again before the gate closes' "$TMP/out" || fail 'the first failure on ok is not said'
sr check || fail "check exited $?"
[[ "$(state)" == ok ]] || fail "a second failure inside SBX_SHARED_PROBE_FAIL_S (20) closed the gate: $(state)"
rm -f "$MOCK_STATE/probe-fail"
sr check || fail "check exited $?"
[[ "$(state)" == ok && ! -e "$SBX_SHARED_STATE/.probe-failed" ]] || fail 'a healthy probe did not clear the failure count'
touch "$MOCK_STATE/probe-fail"
SBX_SHARED_PROBE_FAIL_S=0 sr check || fail "check exited $?"
[[ "$(state)" == ok ]] || fail "the first failure after a healthy probe closed the gate: $(state)"
SBX_SHARED_PROBE_FAIL_S=0 sr check || fail "check exited $?"
[[ "$(state)" == unreachable && "$(reason unreachable)" == probe_failed* && ! -e "$SBX_SHARED_STATE/ok" ]] || fail "a lasting failure on ok with a shared worker populated: $(state)"
[[ -f "$SBX_SHARED_STATE/recover-agent-check" && ! -e "$SBX_SHARED_STATE/.probe-failed" ]] || fail 'no recovery asked for a lasting failure on ok'
# A stamp from long ago (the checks stopped after one failure) is no previous check: a first failure again.
rm -f "$MOCK_STATE/probe-fail" "$SBX_SHARED_STATE/recover-"*; sr check || fail "check exited $?"
[[ "$(state)" == ok ]] || fail "the recovery did not reopen the gate for the stale-stamp case: $(state)"
touch "$MOCK_STATE/probe-fail"; echo '1000 1000' >"$SBX_SHARED_STATE/.probe-failed"
sr check || fail "check exited $?"
[[ "$(state)" == ok && "$(cut -d' ' -f1 "$SBX_SHARED_STATE/.probe-failed")" != 1000 ]] || fail "a stamp from long ago closed the gate on one failure: $(state)"
grep -q 'once; checked again before the gate closes' "$TMP/out" || fail 'a stale stamp was not read as a first failure'
# A lasting failure whose checks run slower than any short slack (PR #1461 review): checks 45 s
# apart with SBX_SHARED_PROBE_FAIL_S=0, and at the defaults a first failure 200 s ago whose last
# check was 85 s ago (an inventory POST hanging 60 s), both close the gate.
n="$(date +%s)"; echo "$((n - 45)) $((n - 45))" >"$SBX_SHARED_STATE/.probe-failed"
SBX_SHARED_PROBE_FAIL_S=0 sr check || fail "check exited $?"
[[ "$(state)" == unreachable && -f "$SBX_SHARED_STATE/recover-agent-check" ]] || fail "checks 45 s apart with SBX_SHARED_PROBE_FAIL_S=0 did not close the gate: $(state)"
rm -f "$MOCK_STATE/probe-fail" "$SBX_SHARED_STATE/recover-"*; sr check || fail "check exited $?"
[[ "$(state)" == ok ]] || fail "the gate did not reopen: $(state)"
touch "$MOCK_STATE/probe-fail"; n="$(date +%s)"; echo "$((n - 200)) $((n - 85))" >"$SBX_SHARED_STATE/.probe-failed"
sr check || fail "check exited $?"
[[ "$(state)" == unreachable ]] || fail "a failure since 200 s, last checked 85 s ago, did not close the gate at the defaults: $(state)"
rm -f "$MOCK_STATE/probe-fail" "$SBX_SHARED_STATE/recover-"*; sr check || fail "check exited $?"
# A failure inside the window records its check: <first> stays, <last> moves (PR #1461 review: the
# stamp seeded 10 s back, so a check that did not write <last> would leave it there). And a first
# failure, with no stamp yet, says nothing on stderr (the missing file is not an error).
touch "$MOCK_STATE/probe-fail"; n="$(date +%s)"; echo "$((n - 10)) $((n - 10))" >"$SBX_SHARED_STATE/.probe-failed"
sr check || fail "check exited $?"
read -r f1 l1 <"$SBX_SHARED_STATE/.probe-failed"; [[ "$f1" == "$((n - 10))" && "$l1" =~ ^[0-9]+$ ]] && ((l1 >= n)) || fail "the stamp did not keep <first> and move <last>: $(cat "$SBX_SHARED_STATE/.probe-failed") (seeded $((n - 10)))"
rm -f "$SBX_SHARED_STATE/.probe-failed"; sr check || fail "check exited $?"
! grep -q 'No such file' "$TMP/out" || fail "a first failure printed the missing stamp's error: $(grep 'No such file' "$TMP/out")"
rm -f "$MOCK_STATE/probe-fail" "$SBX_SHARED_STATE/.probe-failed"
pass 'check: an ok root whose probe fails is said once and left; a failure that holds SBX_SHARED_PROBE_FAIL_S closes the gate and asks for a recovery, whatever shared worker is left; a healthy probe clears the count; a stamp whose last check is long past is a first failure again, and a lasting failure on slow checks still closes the gate'

# The recovery marker (armed): workers arm their gate from it. Every check and recover with
# SBX_SHARED writes it, whole (a temporary name, then a rename), before anything else, so before any
# ok (status only reads); and set_state never writes ok without it: a marker that cannot be written
# leaves the gate shut.
for mode in check recover; do
  setup
  rm -f "$SBX_SHARED_STATE"/recover-*
  sr "$mode" || fail "$mode exited $?"
  jq -e '.since | numbers' "$SBX_SHARED_STATE/armed" >/dev/null 2>&1 || fail "$mode wrote no recovery marker: $(ls -a "$SBX_SHARED_STATE")"
  [[ -z "$(find "$SBX_SHARED_STATE" -name '.armed*')" ]] || fail "$mode left the marker's temporary file"
done
setup
rm -f "$SBX_SHARED_STATE"/recover-*
ln -s "$TMP/armed-sentinel" "$SBX_SHARED_STATE/armed"
sr check || fail "check exited $?"
[[ ! -e "$TMP/armed-sentinel" && -f "$SBX_SHARED_STATE/armed" && ! -L "$SBX_SHARED_STATE/armed" ]] ||
  fail 'the recovery marker was written through its final name, not renamed into place'
setup
rm -f "$SBX_SHARED_STATE"/recover-*
mkdir "$SBX_SHARED_STATE/armed" # cannot become the marker
sr check || fail "check exited $?"
[[ ! -e "$SBX_SHARED_STATE/ok" ]] || fail 'ok was written without the recovery marker'
grep -q 'recovery marker' "$TMP/out" || fail "no line says why the gate stays shut: $(cat "$TMP/out")"
[[ "$(state)" == unreachable && "$(reason unreachable)" == marker_failed* ]] ||
  fail "check with a marker it cannot write did not persist unreachable, marker_failed: $(state)"
# The next check retries, and opens the gate once the marker can be written.
rm -rf "$SBX_SHARED_STATE/armed"
sr check || fail "check exited $?"
[[ "$(state)" == ok ]] || fail "check did not retry after marker_failed: $(state) $(cat "$TMP/out")"
# A recovery whose gate cannot open is no success: unreachable, marker_failed, and its requests stay,
# so the path unit runs it again (final review: never a stale recovery_stuck on a healthy root).
setup
mkdir "$SBX_SHARED_STATE/armed"
sr recover || fail "recover exited $?"
[[ "$(state)" == unreachable && "$(reason unreachable)" == marker_failed* ]] ||
  fail "a recovery that could not write the marker: $(state) $(cat "$TMP/out")"
[[ "$(requests_left)" == 1 ]] || fail 'a recovery that did not write ok dropped its requests'
rm -rf "$SBX_SHARED_STATE/armed"
sr recover || fail "recover exited $?"
[[ "$(state)" == ok && "$(requests_left)" == 0 ]] || fail "the retried recovery: $(state), $(requests_left) requests"
pass 'the recovery marker: written whole by every run before any ok, kept once there, and ok is never written without it; a marker that cannot be written is unreachable, marker_failed, and a recovery keeps its requests'

# The sparse read probe (#1470; release gate, spec §9.7): once per boot, before the gate opens and
# on a gate already open. A pass is recorded ($STATE/.sparse-ok) and not run again; a kernel whose
# CephFS client returns other bytes for a sparse file's data (the 6.8 netfs short-read bug) makes
# the root stale, sparse_read, from a check (no state, or ok) and from a recovery; a probe that does
# not finish changes nothing, records nothing, and is tried again.
sparse_runs() { grep -c 'dd if=.*/\.sparse-probe-.* iflag=nocache count=0' "$MOCK_LOG" || true; }
setup; rm -f "$SBX_SHARED_STATE"/recover-*
sr check || fail "check exited $?"
[[ "$(state)" == ok && -f "$SBX_SHARED_STATE/.sparse-ok" && "$(sparse_runs)" == 1 ]] || fail "a passing sparse probe: $(state), runs $(sparse_runs)"
: >"$MOCK_LOG"; sr check || fail "check exited $?"
[[ "$(state)" == ok && "$(sparse_runs)" == 0 ]] || fail "the sparse probe ran again after a pass this boot: $(sparse_runs)"
leftover="$(find "$SBX_SHARED" -maxdepth 1 -name '*sparse*' -print -quit)"
[[ -z "$leftover" ]] || fail "the sparse probe left a file under SBX_SHARED: $leftover"
# Each run's scratch names are its own (PR #1474 review): an abandoned probe that finishes later
# never touches the next run's files.
rm -f "$SBX_SHARED_STATE/.sparse-ok"; sr check; rm -f "$SBX_SHARED_STATE/.sparse-ok"; sr check
names="$(sed -n 's|^dd if=\([^ ]*/\.sparse-probe-[^ ]*\) iflag=nocache count=0.*|\1|p' "$MOCK_LOG" | sort -u | wc -l | tr -d ' ')"
[[ "$names" == 2 ]] || fail "two sparse probe runs did not use their own scratch names ($names distinct): $(grep 'sparse-probe' "$MOCK_LOG")"
# A bad kernel, no state yet and no shared worker running: stale, sparse_read, never ok.
setup; rm -f "$SBX_SHARED_STATE"/recover-*; touch "$MOCK_STATE/sparse-bad"
for id in w1 w2 w3; do echo 'populated 0' >"$CG/sbx.slice/sbx-$id.slice/cgroup.events"; done
sr check || fail "check exited $?"
[[ "$(state)" == stale && "$(reason stale)" == sparse_read:* && ! -e "$SBX_SHARED_STATE/.sparse-ok" ]] || fail "a bad kernel opened the gate: $(state)"
[[ ! -e "$SBX_SHARED_STATE/recover-agent-check" ]] || fail 'a bad kernel with nothing running asked for a recovery'
grep -q 'Upgrade the kernel and reboot' "$SBX_SHARED_STATE/stale" || fail 'the stale reason does not say what to do'
# No state yet, but a shared worker running (an agent upgraded with its workers up): the mount is
# live, so the gate stays shut, unreachable, and a recovery is asked for (PR #1474 review).
setup; rm -f "$SBX_SHARED_STATE"/recover-*; touch "$MOCK_STATE/sparse-bad"
sr check || fail "check exited $?"
[[ "$(state)" == unreachable && "$(reason unreachable)" == sparse_read:* && -f "$SBX_SHARED_STATE/recover-agent-check" ]] || fail "a bad kernel with a shared worker running: $(state)"
# A bad kernel under a gate already open: the gate closes, unreachable, a recovery is asked for; the
# recovery cuts the mount and stops the writers, and its own sparse probe ends it stale, sparse_read.
setup; rm -f "$SBX_SHARED_STATE"/recover-*; sr check; [[ "$(state)" == ok ]] || fail "setup: $(state)"
rm -f "$SBX_SHARED_STATE/.sparse-ok"; touch "$MOCK_STATE/sparse-bad"
sr check || fail "check exited $?"
[[ "$(state)" == unreachable && "$(reason unreachable)" == sparse_read:* && ! -e "$SBX_SHARED_STATE/ok" && -f "$SBX_SHARED_STATE/recover-agent-check" ]] ||
  fail "a bad kernel under an open gate: $(state), request $(ls "$SBX_SHARED_STATE" | tr '\n' ' ')"
: >"$MOCK_LOG"; sr recover || fail "recover exited $?"
[[ -n "$(line_of "umount -f $MP")" ]] && grep -q 'systemctl stop --no-block sbx-worker@w1.service' "$MOCK_LOG" || fail "the recovery did not cut and stop the writers: $(cat "$MOCK_LOG")"
[[ "$(state)" == stale && "$(reason stale)" == sparse_read:* ]] || fail "the recovery after a sparse failure did not end stale: $(state)"
# A bad kernel found by a recovery: stale, not ok.
setup; echo '{"since":5,"reason":""}' >"$SBX_SHARED_STATE/ok"; touch "$MOCK_STATE/sparse-bad"
sr recover || fail "recover exited $?"
[[ "$(state)" == stale && "$(reason stale)" == sparse_read:* ]] || fail "a recovery on a bad kernel: $(state)"
# A probe that does not finish: the gate opens on the regular probe, nothing is recorded, and the next
# check runs it again.
setup; rm -f "$SBX_SHARED_STATE"/recover-*; touch "$MOCK_STATE/sparse-step-fail"
sr check || fail "check exited $?"
[[ "$(state)" == ok && ! -e "$SBX_SHARED_STATE/.sparse-ok" ]] && grep -q 'the sparse read probe did not finish' "$TMP/out" || fail "an inconclusive sparse probe: $(state)"
rm -f "$MOCK_STATE/sparse-step-fail"; : >"$MOCK_LOG"; sr check || fail "check exited $?"
[[ "$(state)" == ok && -f "$SBX_SHARED_STATE/.sparse-ok" && "$(sparse_runs)" == 1 ]] || fail "the sparse probe was not tried again after an inconclusive run: $(sparse_runs)"
# A request filed while the sparse probe runs (a worker's fence): the gate stays shut (PR #1474 review).
rm -f "$MOCK_STATE/sparse-bad"; setup; rm -f "$SBX_SHARED_STATE"/recover-*; touch "$MOCK_STATE/request-during-sparse"
sr check || fail "check exited $?"
[[ "$(state)" != ok && -f "$SBX_SHARED_STATE/recover-w9" ]] && grep -q 'changed while it probed' "$TMP/out" || fail "a request filed during the sparse probe was missed: $(state), $(ls "$SBX_SHARED_STATE" | tr '\n' ' ')"
rm -f "$MOCK_STATE/request-during-sparse"
pass 'check and recover: the sparse read probe runs once per boot (a pass recorded); a kernel that returns other bytes for sparse data makes the root stale, sparse_read: at once from a check with nothing running, through a recovery (its cut first) when the gate is open or a shared worker runs; an inconclusive run opens nothing new, records nothing and is retried; a request filed during the probe keeps the gate shut'

# A worker's fence unlinked ok and filed its request (exit 76): check, finding no state or
# unreachable, never reopens the gate while any request waits, however healthy the mount probes.
# The recovery the request fires decides.
for st in none unreachable; do
  setup
  rm -f "$SBX_SHARED_STATE"/recover-*
  [[ "$st" == none ]] || echo '{"since":7,"reason":"not_mounted"}' >"$SBX_SHARED_STATE/unreachable"
  printf '{"worker":"w1","reason":"storage lost","at":2}' >"$SBX_SHARED_STATE/recover-w1"
  for id in w1 w2; do echo 'populated 0' >"$CG/sbx.slice/sbx-$id.slice/cgroup.events"; done
  sr check || fail "check exited $?"
  [[ ! -e "$SBX_SHARED_STATE/ok" ]] || fail "check reopened the gate with a request waiting ($st)"
  [[ "$st" == none && -z "$(state)" || "$st" == unreachable && "$(state)" == unreachable ]] || fail "check changed the state with a request waiting ($st): $(state)"
  [[ -f "$SBX_SHARED_STATE/recover-w1" ]] || fail "check dropped the waiting request ($st)"
  ! grep -q '^dd ' "$MOCK_LOG" || fail "check probed with a request waiting ($st)"
  grep -q 'a recovery request waits' "$TMP/out" || fail "check did not say why it left the gate shut ($st): $(cat "$TMP/out")"
done
pass 'check: with a recovery request waiting (a fence closed the gate), no state or unreachable is left as it is: the gate is not reopened'

setup
rm -f "$SBX_SHARED_STATE"/recover-*
echo '{"since":7,"reason":"probe_failed"}' >"$SBX_SHARED_STATE/stale"
sr check || fail "check exited $?"
[[ "$(state)" == stale ]] && ! grep -q '^dd ' "$MOCK_LOG" || fail 'stale did not stay stale'
pass 'check: stale stays stale'

# A check that finds the lock held (another check, the agent's other unit, or a recovery) does nothing
# and says so as what it is.
setup
rm -f "$SBX_SHARED_STATE"/recover-*
echo '{"since":7,"reason":"not_mounted"}' >"$SBX_SHARED_STATE/unreachable"
touch "$MOCK_STATE/locked-9"
sr check || fail "check exited $?"
rm -f "$MOCK_STATE/locked-9"
[[ "$(state)" == unreachable ]] && ! grep -q '^dd ' "$MOCK_LOG" || fail 'a check without the lock changed or probed something'
grep -q '"why":"another check or a recovery holds the lock"' "$TMP/out" || fail "a check without the lock is not said as such: $(cat "$TMP/out")"
pass 'check: with the lock held elsewhere, nothing is done, and it says another check or a recovery holds it'

setup
rm -f "$SBX_SHARED_STATE"/recover-*
echo '{"since":7,"reason":"mount_failed"}' >"$SBX_SHARED_STATE/unreachable"
sr check || fail "check exited $?"
[[ "$(state)" == ok ]] || fail "unreachable with a working mount did not give ok: $(state)"
pass 'check: unreachable with a mount that now works gives ok'

setup
rm -f "$SBX_SHARED_STATE"/recover-*
echo "{\"since\":$NOW,\"reason\":\"fence: w1\"}" >"$SBX_SHARED_STATE/recovering"
touch "$MOCK_STATE/recover-active"
sr check || fail "check exited $?"
[[ "$(state)" == recovering ]] || fail "recovering with its unit active was recomputed: $(state)"
rm -f "$MOCK_STATE/recover-active"
printf '{"worker":"w2","reason":"x","at":1}' >"$SBX_SHARED_STATE/recover-w2"
sr check || fail "check exited $?"
[[ "$(state)" == recovering ]] || fail "recovering with a request left was recomputed: $(state)"
rm -f "$SBX_SHARED_STATE/recover-w2"
sr check || fail "check exited $?"
[[ "$(state)" == ok ]] || fail "recovering with no request and no unit active was not recomputed: $(state)"
pass 'check: recovering is left while its unit runs or a request waits; with neither (a recovery died), recomputed'

# A recovery whose state is older than its bound (its unit stuck, deactivating on a child in D state):
# stale, whether or not the lock is free.
for lock in free held; do
  setup
  rm -f "$SBX_SHARED_STATE"/recover-*
  echo '{"since":1,"reason":"fence: w1"}' >"$SBX_SHARED_STATE/recovering"
  touch "$MOCK_STATE/recover-active"
  [[ "$lock" == free ]] || touch "$MOCK_STATE/locked-9"
  sr check || fail "check exited $?"
  [[ "$(state)" == stale && "$(reason stale)" == recovery_stuck* ]] || fail "an old recovering ($lock lock): $(state)"
done
pass 'check: a recovering state older than the recovery bound is stale, recovery_stuck'

# Gone (the mount is absent), no shared process left: unreachable, and a request for the host
# namespace's unit to mount it (check runs in the agent's private mount namespace), once per retry.
setup
rm -f "$SBX_SHARED_STATE"/recover-*
awk -v p="$MP" '$5 != p' "$MI" >"$MI.tmp" && mv "$MI.tmp" "$MI"
for id in w1 w2; do echo 'populated 0' >"$CG/sbx.slice/sbx-$id.slice/cgroup.events"; done
# A dangling symlink at the request's final name: a direct write would follow it (creating the
# sentinel), a rename replaces it.
ln -s "$TMP/agent-check-sentinel" "$SBX_SHARED_STATE/recover-agent-check"
printf 'X' >"$SBX_SHARED_STATE/armed" # a marker already there is kept as it is
sr check || fail "check exited $?"
[[ "$(cat "$SBX_SHARED_STATE/armed")" == X ]] || fail 'the recovery marker was rewritten or removed'
[[ "$(state)" == unreachable && "$(reason unreachable)" == not_mounted* ]] || fail "an absent mount: $(state) $(cat "$TMP/out")"
[[ -f "$SBX_SHARED_STATE/recover-agent-check" ]] || fail 'check filed no recovery request for an absent mount'
[[ ! -e "$TMP/agent-check-sentinel" && ! -L "$SBX_SHARED_STATE/recover-agent-check" ]] ||
  fail "the agent's request was written through its final name, not renamed into place"
jq -e '.worker == "" and (.reason | startswith("check: not_mounted")) and (.at | numbers)' "$SBX_SHARED_STATE/recover-agent-check" >/dev/null ||
  fail "the agent's request does not parse: $(cat "$SBX_SHARED_STATE/recover-agent-check")"
[[ -z "$(find "$SBX_SHARED_STATE" -name '.recover-*')" ]] || fail "the request's temporary file was left: $(ls -a "$SBX_SHARED_STATE")"
! grep -q '^mount \|^umount ' "$MOCK_LOG" || fail 'check mounted in its own namespace'
rm -f "$SBX_SHARED_STATE/recover-agent-check"
sr check || fail "check exited $?"
[[ ! -e "$SBX_SHARED_STATE/recover-agent-check" ]] || fail 'check filed a second request within the retry interval'
SBX_SHARED_RETRY_S=0 sr check || fail "check exited $?"
[[ -f "$SBX_SHARED_STATE/recover-agent-check" ]] || fail 'check filed no request once the retry was due'
rm -f "$SBX_SHARED_STATE/recover-agent-check"
unset SBX_SHARED_FSTAB
SBX_SHARED_RETRY_S=0 sr check || fail "check exited $?"
[[ "$(reason unreachable)" == no_mount_config* && ! -e "$SBX_SHARED_STATE/recover-agent-check" ]] || fail "no mount config: $(reason unreachable)"
pass 'check: an absent mount with no shared process left is unreachable, and asks the recovery unit to mount it, at most once per retry interval'

# A broken mount (the probe fails) with no shared process left: unreachable, probe_failed; with one
# still running, left to that worker's own fence.
setup
rm -f "$SBX_SHARED_STATE"/recover-*
touch "$MOCK_STATE/probe-fail"
sr check || fail "check exited $?"
[[ -z "$(state)" ]] || fail "check changed the state with a shared worker still running: $(state)"
for id in w1 w2; do echo 'populated 0' >"$CG/sbx.slice/sbx-$id.slice/cgroup.events"; done
sr check || fail "check exited $?"
[[ "$(state)" == unreachable && "$(reason unreachable)" == probe_failed* ]] || fail "a broken mount, no shared process: $(state)"
[[ -f "$SBX_SHARED_STATE/recover-agent-check" ]] || fail 'no request for a broken mount'
pass 'check: a mount failing its probe is unreachable once no shared worker runs (then a recovery is asked for); before that it is left to the workers'

# The same with no mount config (neither the script nor SBX_SHARED_FSTAB), and within the retry
# interval: the request is filed all the same (final review I2). The host now reads lost, so the cut
# that recovery makes first is what stops the old superblock writing back; that it cannot remount
# afterwards changes nothing of that.
setup
rm -f "$SBX_SHARED_STATE"/recover-*
unset SBX_SHARED_FSTAB
touch "$MOCK_STATE/probe-fail"
for id in w1 w2; do echo 'populated 0' >"$CG/sbx.slice/sbx-$id.slice/cgroup.events"; done
echo "$NOW" >"$SBX_SHARED_STATE/.retry" # a retry just made: not due
sr check || fail "check exited $?"
[[ "$(state)" == unreachable && "$(reason unreachable)" == 'no_mount_config: probe_failed'* ]] || fail "a broken mount, no mount config: $(state) $(reason unreachable 2>/dev/null)"
[[ -f "$SBX_SHARED_STATE/recover-agent-check" ]] || fail 'no request for a broken mount without a mount config (or within the retry interval)'
jq -e '.reason | startswith("check: no_mount_config: probe_failed")' "$SBX_SHARED_STATE/recover-agent-check" >/dev/null ||
  fail "the request's reason: $(cat "$SBX_SHARED_STATE/recover-agent-check")"
# The recovery it fires cuts, stops and waits for the writers (w2's process ends at the first poll),
# detaches, and only then finds nothing to mount with.
echo 'populated 1' >"$CG/sbx.slice/sbx-w2.slice/cgroup.events"
touch "$MOCK_STATE/stuck-w2" "$MOCK_STATE/exit-on-sleep-w2"
: >"$MOCK_LOG"
sr recover || fail "recover exited $?"
cut="$(line_of "umount -f $MP")" waited="$(line_of 'sleep ')" detached="$(line_of "umount -l $MP")"
[[ -n "$cut" && -n "$waited" && -n "$detached" && "$cut" -lt "$waited" && "$waited" -lt "$detached" ]] ||
  fail "recovery with no mount config did not cut, wait, then detach: $(cat "$MOCK_LOG")"
[[ "$(state)" == unreachable && "$(reason unreachable)" == no_mount_config* && "$(requests_left)" == 0 ]] ||
  fail "recovery with no mount config: $(state) $(reason unreachable 2>/dev/null), $(requests_left) requests"
! grep -q '^mount ' "$MOCK_LOG" || fail 'mounted with no config'
# Once detached the root is not mounted: check says not_mounted, and with no config asks no more.
rm -f "$MOCK_STATE/probe-fail"
SBX_SHARED_RETRY_S=0 sr check || fail "check exited $?"
[[ "$(reason unreachable)" == 'no_mount_config: not_mounted'* && ! -e "$SBX_SHARED_STATE/recover-agent-check" ]] ||
  fail "after the cut, with no mount config: $(reason unreachable) $(ls "$SBX_SHARED_STATE")"
pass 'check: a mounted root failing its probe always gets a recovery request, with no mount config and within the retry interval; that recovery cuts, waits and detaches before it reports no_mount_config'

# A worker's fence that files its request while check probes (it unlinked ok just before, and the
# probe's fsync spans its cut): check reads the requests and the state again after the probe and does
# not open the gate (final review M1).
setup
rm -f "$SBX_SHARED_STATE"/recover-*
touch "$MOCK_STATE/request-during-probe"
sr check || fail "check exited $?"
grep -q '^dd ' "$MOCK_LOG" || fail 'check did not probe'
[[ -z "$(state)" ]] || fail "check opened the gate over a request filed during its probe: $(state)"
[[ -f "$SBX_SHARED_STATE/recover-w9" ]] || fail "check dropped the worker's request"
grep -q 'changed while it probed' "$TMP/out" || fail "check did not say why: $(cat "$TMP/out")"
pass 'check: a request filed while it probes keeps the gate shut'

# --- status ---------------------------------------------------------------------------------------
setup
for s in ok recovering stale unreachable; do
  rm -f "$SBX_SHARED_STATE"/{ok,recovering,stale,unreachable}
  echo "{\"since\":42,\"reason\":\"r-$s\"}" >"$SBX_SHARED_STATE/$s"
  sr status || fail "status exited $?"
  [[ "$(jq -c . "$TMP/out")" == "{\"state\":\"$s\",\"since\":42,\"reason\":\"r-$s\"}" ]] || fail "status for $s: $(cat "$TMP/out")"
done
rm -f "$SBX_SHARED_STATE"/{ok,recovering,stale,unreachable}
echo '{"since":42,"reason":""}' >"$SBX_SHARED_STATE/ok"
sr status && [[ "$(cat "$TMP/out")" == '{"state":"ok","since":42}' ]] || fail "status for ok with no reason: $(cat "$TMP/out")"
rm -f "$SBX_SHARED_STATE/ok"
sr status && [[ "$(cat "$TMP/out")" == '{"state":"unknown"}' ]] || fail "status with no state: $(cat "$TMP/out")"
(unset SBX_SHARED; "$BASH" "$SCRIPT" status) >"$TMP/out" 2>&1 && [[ "$(cat "$TMP/out")" == '{"state":"unknown"}' ]] ||
  fail "status without SBX_SHARED: $(cat "$TMP/out")"
pass 'status prints each state, and {"state":"unknown"} with no state or without SBX_SHARED'

# Without SBX_SHARED, recover acts on nothing and drops the requests (none should exist).
setup
(unset SBX_SHARED; "$BASH" "$SCRIPT" recover) >"$TMP/out" 2>&1 || fail 'recover without SBX_SHARED failed'
! grep -q '^umount\|^mount\|^systemctl' "$MOCK_LOG" && [[ "$(requests_left)" == 0 ]] || fail 'recover without SBX_SHARED acted or kept the requests'
pass 'without SBX_SHARED, recover acts on nothing'

# --- watch: the stopped-worker watch (host failover §6.4, plan 4c D11) -----------------------------
# A shared worker whose unit cgroup holds a process in state T or t (/proc/<pid>/stat), or whose unit
# cgroup or slice says `frozen 1`, at every tick for SBX_SHARED_STOPPED_S seconds (the fake clock,
# moved only by the fake sleep: one tick a second): on an armed host, ok unlinked, every pool-N and
# the unit cgroup killed (cgroup.kill), the mount cut in the background (umount -f) and
# recover-watch-<id> filed, in that order, once per stop. Every acting test holds the cut in the
# umount mock (cut-hang) and ends it, so no cut outlives its test. wbin wraps rm, umount and sleep:
# rm notes whether the gate went before any kill (and with $MOCK_STATE/die-at-unlink, kills the watch
# right after its gate step: a watch that died mid-fence); umount, which kills were written at the cut (the
# cut runs in the background, so the request may already be there: the order of the start of the cut
# and the request is the order of the watch's lines, and a request filed while the cut is held); sleep runs $MOCK_STATE/on-sleep-<n> at its n-th call (a stop that
# changes between ticks), and moves the fake /proc/uptime (the watch's clock) as the fake date.
mkdir -p "$TMP/wbin"
cat >"$TMP/wbin/rm" <<'MOCK'
#!/usr/bin/env bash
for a in "$@"; do
  [[ "$a" != "$SBX_SHARED_STATE/ok" ]] && continue
  n=0
  for k in "$CG"/sbx.slice/*/*/cgroup.kill; do [[ "$(cat "$k" 2>/dev/null)" != 1 ]] || n=$((n + 1)); done
  echo "gate unlinked after $n kills" >>"$MOCK_LOG"
  if [[ -f "$MOCK_STATE/die-at-unlink" ]]; then
    /bin/rm -f "$MOCK_STATE/die-at-unlink" "$@"
    kill -KILL "$PPID"
    exit 0
  fi
done
exec /bin/rm "$@"
MOCK
cat >"$TMP/wbin/umount" <<'MOCK'
#!/usr/bin/env bash
if [[ "$1" == -f ]]; then
  k=''
  for f in "$CG"/sbx.slice/*/*/cgroup.kill; do [[ "$(cat "$f" 2>/dev/null)" != 1 ]] || k="$k ${f#"$CG"/sbx.slice/}"; done
  echo "killed at cut:$k" >>"$MOCK_LOG"
fi
exec "$MOCK_BIN/umount" "$@"
MOCK
cat >"$TMP/wbin/sleep" <<'MOCK'
#!/usr/bin/env bash
n=$(($(cat "$MOCK_STATE/sleeps" 2>/dev/null || echo 0) + 1))
echo "$n" >"$MOCK_STATE/sleeps"
"$MOCK_BIN/sleep" "$@"
read -r up idle <"$SBX_SYS_ROOT/proc/uptime"
echo "$((${up%.*} + ${1%.*})).${up#*.} $idle" >"$SBX_SYS_ROOT/proc/uptime"
[[ ! -f "$MOCK_STATE/on-sleep-$n" ]] || bash "$MOCK_STATE/on-sleep-$n"
MOCK
chmod +x "$TMP/wbin"/*
export MOCK_BIN="$TMP/bin"

# wsetup: setup, then the watch's host: no SBX_SHARED directory at all (the watch reads no mount),
# no request, the gate open and armed; each of w1, w2 (shared) and w3 (not) has a unit cgroup with
# one process (pid 41, 42, 43) in state S, and two pool-N VM cgroups beside it, each with a
# cgroup.kill. The mock's own mount point stays in mountinfo.
wsetup() {
  setup
  rm -rf "$MP"
  rm -f "$SBX_SHARED_STATE"/recover-* "$MOCK_STATE/sleeps"
  echo '{"since":5,"reason":""}' >"$SBX_SHARED_STATE/ok"
  echo '{"since":5}' >"$SBX_SHARED_STATE/armed"
  local id n=40 d
  for id in w1 w2 w3; do
    n=$((n + 1))
    for d in "sbx-worker@$id.service" pool-1 pool-2; do
      mkdir -p "$CG/sbx.slice/sbx-$id.slice/$d"
      : >"$CG/sbx.slice/sbx-$id.slice/$d/cgroup.kill"
      echo 'populated 1' >"$CG/sbx.slice/sbx-$id.slice/$d/cgroup.events"
    done
    echo "$n" >"$CG/sbx.slice/sbx-$id.slice/sbx-worker@$id.service/cgroup.procs"
    pstate "$n" S
  done
  unset SBX_SHARED_STOPPED_S
  mkfifo "$MOCK_STATE/cut-hang"
  mkdir -p "$SBX_SYS_ROOT/proc"
  echo '5000.50 9000.25' >"$SBX_SYS_ROOT/proc/uptime" # the watch's clock: monotonic, sub-second
}
pstate() { # pstate PID STATE: the process's /proc/<pid>/stat, its command name with a space and a paren
  mkdir -p "$SBX_SYS_ROOT/proc/$1"
  echo "$1 (microvm-worker (x) y) $2 1 $1 $1 0 -1 4194560 100 0 0 0 5 3 0 0 20 0 12 0 300 1000000 500" >"$SBX_SYS_ROOT/proc/$1/stat"
}
UNIT1="$CG/sbx.slice/sbx-w1.slice/sbx-worker@w1.service"
# watch N: N ticks of the watch, its output in $TMP/out.
watch() { (PATH="$TMP/wbin:$PATH" SBX_SHARED_WATCH_TICKS="$1" "$BASH" "$SCRIPT" watch) >"$TMP/out" 2>&1; }
# cut_ended: the cut the watch started is held in the umount mock: end it (blocks until it is there,
# so each caller first checks the request, which is filed only after the cut started).
cut_ended() { local pid; read -r pid <"$MOCK_STATE/cut-hang" && kill "$pid"; }
wlines() { jq -r 'select(.sharedWatch != null) | .sharedWatch' "$TMP/out" | tr '\n' ' '; }
kills() { local f k=''; for f in "$CG"/sbx.slice/*/*/cgroup.kill; do [[ "$(cat "$f")" != 1 ]] || k="$k ${f#"$CG"/sbx.slice/}"; done; printf '%s' "${k# }"; }
W1_KILLS='sbx-w1.slice/pool-1/cgroup.kill sbx-w1.slice/pool-2/cgroup.kill sbx-w1.slice/sbx-worker@w1.service/cgroup.kill'
acted_w1() { # the full fence for w1, by its reason
  [[ ! -e "$SBX_SHARED_STATE/ok" ]] || fail "the gate is still open: $(cat "$TMP/out")"
  [[ "$(kills)" == "$W1_KILLS" ]] || fail "not every pool-N and the unit cgroup of w1 (and nothing else) was killed: $(kills)"
  [[ -f "$SBX_SHARED_STATE/recover-watch-w1" ]] || fail "no request: $(ls "$SBX_SHARED_STATE")"
  jq -e --arg r "$1" '.worker == "w1" and .reason == $r and (.at | numbers)' "$SBX_SHARED_STATE/recover-watch-w1" >/dev/null ||
    fail "the request is not {worker, reason: $1, at}: $(cat "$SBX_SHARED_STATE/recover-watch-w1")"
}
quiet() { # nothing done: the gate open, nothing killed, no request, no cut
  [[ -e "$SBX_SHARED_STATE/ok" && -z "$(kills)" && "$(requests_left)" == 0 ]] && ! grep -q '^umount' "$MOCK_LOG" ||
    fail "$1: the watch acted (ok $([[ -e "$SBX_SHARED_STATE/ok" ]] && echo there || echo gone), kills '$(kills)', $(requests_left) requests): $(cat "$TMP/out")"
}

# A stopped worker (T) at the default bound: the 11th tick (10 s stopped) acts, in the fence's order.
wsetup
pstate 41 T
watch 11 || fail "watch exited $?"
[[ -f "$SBX_SHARED_STATE/recover-watch-w1" ]] || fail "no request while the cut is still held: $(cat "$TMP/out")"
acted_w1 'worker_stopped: w1 (T) for 10 s'
cut_ended
grep -qxF 'gate unlinked after 0 kills' "$MOCK_LOG" || fail "the gate was not unlinked before the kills: $(cat "$MOCK_LOG")"
grep -qxF "killed at cut: $W1_KILLS" "$MOCK_LOG" || fail "the cut came before the kills: $(cat "$MOCK_LOG")"
jq -e 'select(.sharedWatch == "killed") | .cgroups == "pool-1 pool-2 sbx-worker@w1.service"' "$TMP/out" >/dev/null ||
  fail "the VMs were not killed before the worker: $(grep killed "$TMP/out")"
jq -e '.cutPid | numbers | . > 1' "$SBX_SHARED_STATE/recover-watch-w1" >/dev/null || fail "the request does not name the cut's pid: $(cat "$SBX_SHARED_STATE/recover-watch-w1")"
grep -qxF "umount -f $MP" "$MOCK_LOG" || fail "no umount -f of the mount that holds SBX_SHARED: $(cat "$MOCK_LOG")"
[[ "$(wlines)" == 'start stopped gate_closed killed cut request ' ]] || fail "the watch's lines are not one per step, in order: $(wlines)"
jq -e 'select(.sharedWatch == "stopped") | .worker == "w1" and .how == "T" and .forS == "10"' "$TMP/out" >/dev/null || fail "the stopped line: $(cat "$TMP/out")"
while IFS= read -r l; do jq -e . >/dev/null 2>&1 <<<"$l" || fail "an output line is not JSON: $l"; done <"$TMP/out"
[[ -z "$(find "$SBX_SHARED_STATE" -name '.recover-*')" ]] || fail "the request's temporary file was left: $(ls -a "$SBX_SHARED_STATE")"
! grep -q '^mount \|^umount -l\|^systemctl\|^dd ' "$MOCK_LOG" || fail "the watch did more than its four steps: $(cat "$MOCK_LOG")"
[[ ! -e "$MP" ]] || fail 'the watch created the mount point'
[[ "$(cat "$SBX_SHARED_STATE/watch.beat")" == "{\"at\":$((NOW + 10)),\"stopWatchS\":20}" ]] || fail "the heartbeat is not the last pass's: $(cat "$SBX_SHARED_STATE/watch.beat" 2>&1)"
[[ -z "$(find "$SBX_SHARED_STATE" -name '.watch.beat*')" ]] || fail "the heartbeat's temporary file was left: $(ls -a "$SBX_SHARED_STATE")"
pass 'watch: a shared worker stopped (T) for SBX_SHARED_STOPPED_S: the gate unlinked, its VMs and the worker killed, the mount cut in the background and a recovery requested, in that order; no mount read; the heartbeat is the last pass'"'"'s'

# One tick short of the bound: nothing.
wsetup
pstate 41 T
watch 10 || fail "watch exited $?"
quiet 'stopped one tick short of the bound'
[[ "$(cat "$SBX_SHARED_STATE/watch.beat")" == "{\"at\":$((NOW + 9)),\"stopWatchS\":20}" ]] || fail "the heartbeat is not written on every pass: $(cat "$SBX_SHARED_STATE/watch.beat" 2>&1)"
rm -f "$SBX_SHARED_STATE/watch.beat"
ln -s "$TMP/beat-sentinel" "$SBX_SHARED_STATE/watch.beat"
at=$(($(cat "$MOCK_STATE/now-ds") / 10))
watch 1 || fail "watch exited $?"
[[ ! -e "$TMP/beat-sentinel" && ! -L "$SBX_SHARED_STATE/watch.beat" && "$(cat "$SBX_SHARED_STATE/watch.beat")" == "{\"at\":$at,\"stopWatchS\":20}" ]] ||
  fail "the heartbeat was written through its final name, not renamed into place"
pass 'watch: a stop one tick short of the bound is left alone; the heartbeat (watch.beat, with the bound it enforces) is written whole at the end of every pass'

# A stop that ends before the bound: the count starts again at the next stop. SBX_SHARED_STOPPED_S=3:
# T at ticks 1-3 (2 s), S at tick 4, T again from tick 5: by tick 7 it has been stopped 2 s.
wsetup
export SBX_SHARED_STOPPED_S=3
pstate 41 T
printf 'echo "41 (w) S 1" >%q\n' "$SBX_SYS_ROOT/proc/41/stat" >"$MOCK_STATE/on-sleep-3"
printf 'echo "41 (w) T 1" >%q\n' "$SBX_SYS_ROOT/proc/41/stat" >"$MOCK_STATE/on-sleep-4"
watch 7 || fail "watch exited $?"
quiet 'a stop that ended and began again'
rm -f "$MOCK_STATE/sleeps" "$MOCK_STATE"/on-sleep-*
watch 4 || fail "watch exited $?"
acted_w1 'worker_stopped: w1 (T) for 3 s'
cut_ended
pass 'watch: a stop that ends before the bound starts the count again; SBX_SHARED_STOPPED_S sets the bound'

# A debugger (t), a frozen unit cgroup, a frozen slice: each acts. The frozen worker's process is S.
for c in t unit slice; do
  wsetup
  case "$c" in
  t) pstate 41 t; want='worker_stopped: w1 (t) for 10 s' ;;
  unit) printf 'populated 1\nfrozen 1\n' >"$UNIT1/cgroup.events"; want='worker_stopped: w1 (frozen) for 10 s' ;;
  slice) printf 'populated 1\nfrozen 1\n' >"$CG/sbx.slice/sbx-w1.slice/cgroup.events"; want='worker_stopped: w1 (frozen) for 10 s' ;;
  esac
  watch 11 || fail "watch ($c) exited $?"
  acted_w1 "$want"
  cut_ended
done
pass 'watch: a traced worker (t), a frozen unit cgroup and a frozen slice each act'

# An unshared worker stopped, and a shared one whose unit cgroup is empty in a frozen slice: never.
wsetup
pstate 43 T
printf 'populated 1\nfrozen 1\n' >"$CG/sbx.slice/sbx-w2.slice/cgroup.events"
: >"$CG/sbx.slice/sbx-w2.slice/sbx-worker@w2.service/cgroup.procs"
watch 25 || fail "watch exited $?"
quiet 'an unshared worker stopped, a shared one with no process'
pass 'watch: an unshared worker, and a shared one with an empty unit cgroup, are never acted on'

# A worker stopping (systemd's stop is SIGTERM: its process runs on, may wait in D, and ends a
# zombie) or draining (no signal at all): never acted on.
wsetup
pstate 41 Z
pstate 42 D
watch 25 || fail "watch exited $?"
quiet 'a worker stopping'
pass 'watch: a worker stopping (D, a zombie) is never acted on'

# An unarmed host (no recovery marker): one line, nothing written or killed, the gate left. Armed
# later with the worker still stopped, it acts.
wsetup
rm -f "$SBX_SHARED_STATE/armed"
pstate 41 T
watch 25 || fail "watch exited $?"
quiet 'an unarmed host'
[[ "$(wlines)" == 'start unarmed ' ]] || fail "an unarmed host is not one unarmed line: $(wlines)"
[[ ! -e "$SBX_SHARED_STATE/armed" ]] || fail 'the watch wrote the recovery marker'
echo '{"since":5}' >"$SBX_SHARED_STATE/armed"
rm -f "$MOCK_STATE/sleeps"
watch 11 || fail "watch exited $?"
acted_w1 'worker_stopped: w1 (T) for 10 s'
cut_ended
pass 'watch: on an unarmed host a stop is logged once and nothing is touched; armed, it acts'

# Once per stop: a second bound's worth of ticks files no second request and cuts no second time
# while the slice holds a process; once it is empty, the marker goes, and a new stop acts again.
wsetup
pstate 41 T
watch 31 || fail "watch exited $?"
acted_w1 'worker_stopped: w1 (T) for 10 s'
cut_ended
[[ "$(grep -c '^umount -f' "$MOCK_LOG")" == 1 && "$(jq -r 'select(.sharedWatch == "request") | .worker' "$TMP/out" | wc -l | tr -d ' ')" == 1 ]] ||
  fail "a stop was acted on more than once: $(cat "$TMP/out")"
rm -f "$SBX_SHARED_STATE/recover-watch-w1"
echo '{"since":5,"reason":""}' >"$SBX_SHARED_STATE/ok"
for f in "$CG"/sbx.slice/*/*/cgroup.kill; do : >"$f"; done
: >"$MOCK_LOG"
watch 11 || fail "watch exited $?"
quiet 'a restarted watch, the slice still populated'
echo 'populated 0' >"$CG/sbx.slice/sbx-w1.slice/cgroup.events"
watch 1 || fail "watch exited $?"
[[ -z "$(find "$SBX_SHARED_STATE" -name '.watch-*')" ]] || fail "the once-per-stop marker outlived the empty slice: $(ls -a "$SBX_SHARED_STATE")"
echo 'populated 1' >"$CG/sbx.slice/sbx-w1.slice/cgroup.events"
rm -f "$MOCK_STATE/sleeps"
watch 11 || fail "watch exited $?"
acted_w1 'worker_stopped: w1 (T) for 10 s'
cut_ended
pass 'watch: one action per stop, also across a restart of the watch, until the slice is empty; a new stop acts again'

# A kill that cannot be written (no cgroup.kill): said, and the cut and the request follow. No
# network mount holds SBX_SHARED: no cut, the request all the same.
wsetup
rm -f "$CG/sbx.slice/sbx-w1.slice/pool-2/cgroup.kill" "$MOCK_STATE/cut-hang"
awk -v p="$MP" '$5 != p' "$MI" >"$MI.tmp" && mv "$MI.tmp" "$MI"
pstate 41 T
watch 11 || fail "watch exited $?"
jq -e 'select(.sharedWatch == "killed") | .failed == "pool-2"' "$TMP/out" >/dev/null || fail "a failed kill is not said: $(cat "$TMP/out")"
jq -e 'select(.sharedWatch == "cut") | .why | startswith("no network mount")' "$TMP/out" >/dev/null || fail "no mount is not said: $(cat "$TMP/out")"
! grep -q '^umount' "$MOCK_LOG" || fail 'cut with nothing mounted'
[[ -f "$SBX_SHARED_STATE/recover-watch-w1" && ! -e "$SBX_SHARED_STATE/ok" ]] || fail "no request or gate left open: $(ls "$SBX_SHARED_STATE")"
jq -e 'has("cutPid") | not' "$SBX_SHARED_STATE/recover-watch-w1" >/dev/null || fail "a request with no cut names a cut pid: $(cat "$SBX_SHARED_STATE/recover-watch-w1")"
pass 'watch: a kill that fails is said and the fence goes on; with nothing mounted no cut, a request all the same'

# The bound is counted on /proc/uptime, not the wall clock: a wall clock stepped back 1000 s during a
# stop still acts at 10 s; one stepped forward 1000 s does not act early. No /proc/uptime: exit 2.
wsetup
pstate 41 T
printf 'echo $(($(cat %q) - 10000)) >%q\n' "$MOCK_STATE/now-ds" "$MOCK_STATE/now-ds" >"$MOCK_STATE/on-sleep-3"
watch 11 || fail "watch exited $?"
acted_w1 'worker_stopped: w1 (T) for 10 s'
cut_ended
wsetup
pstate 41 T
printf 'echo $(($(cat %q) + 10000)) >%q\n' "$MOCK_STATE/now-ds" "$MOCK_STATE/now-ds" >"$MOCK_STATE/on-sleep-2"
watch 10 || fail "watch exited $?"
quiet 'a wall clock stepped forward during a stop'
wsetup
rm -f "$SBX_SYS_ROOT/proc/uptime"
rc=0; watch 1 || rc=$?
[[ "$rc" == 2 ]] && grep -q 'uptime' "$TMP/out" || fail "a watch with no /proc/uptime ran (rc $rc): $(cat "$TMP/out")"
pass 'watch: the stop is timed on /proc/uptime: a wall clock stepped back or forward neither delays nor hastens it; no /proc/uptime is exit 2'

# Every process of the unit cgroup is looked at: the second of two in T acts.
wsetup
printf '41\n44\n' >"$UNIT1/cgroup.procs"
pstate 44 T
watch 11 || fail "watch exited $?"
acted_w1 'worker_stopped: w1 (T) for 10 s'
cut_ended
pass 'watch: a stopped process anywhere in the unit cgroup counts, not only the first'

# A symlinked recovery marker is not one: unarmed.
wsetup
rm -f "$SBX_SHARED_STATE/armed"
echo '{"since":5}' >"$TMP/armed-elsewhere"
ln -s "$TMP/armed-elsewhere" "$SBX_SHARED_STATE/armed"
pstate 41 T
watch 11 || fail "watch exited $?"
quiet 'a symlinked recovery marker'
[[ "$(wlines)" == 'start unarmed ' ]] || fail "a symlinked marker is not unarmed: $(wlines)"
pass 'watch: a symlinked recovery marker reads unarmed'

# A worker that leaves the shared list (its env file says SH_WORKSPACE_SHARED=0 for a tick) starts
# its count again when it comes back: stopped ticks 1-5, unshared at 6, back from 7: 4 s by tick 11.
wsetup
pstate 41 T
printf 'printf "SH_WORKSPACE_SHARED=0\\n" >%q\n' "$SBX_ENV_DIR/workers/w1.env" >"$MOCK_STATE/on-sleep-5"
printf 'printf "SH_WORKSPACE_SHARED=1\\n" >%q\n' "$SBX_ENV_DIR/workers/w1.env" >"$MOCK_STATE/on-sleep-6"
watch 11 || fail "watch exited $?"
quiet 'a worker that left the shared list and came back'
pass 'watch: a worker that leaves the shared list starts its count again when it comes back'

# A watch that dies mid-fence (killed right after it unlinked the gate) acts again once restarted:
# the once-per-stop marker is written last.
wsetup
pstate 41 T
touch "$MOCK_STATE/die-at-unlink"
watch 11 || true
[[ ! -e "$SBX_SHARED_STATE/ok" && "$(requests_left)" == 0 ]] || fail "the watch did not die after its gate step: $(cat "$TMP/out")"
rm -f "$MOCK_STATE/sleeps"
watch 11 || fail "watch exited $?"
acted_w1 'worker_stopped: w1 (T) for 10 s'
cut_ended
pass 'watch: a watch that died mid-fence acts again once restarted (its once-per-stop marker is written last)'

# --- recover waits for the watch's cut ---------------------------------------------------------------
# A request from the watch names its background umount -f (cutPid). Before it detaches and mounts,
# recover waits up to SBX_SHARED_CUT_S for each such pid to end: a cut still running could land on
# the fresh mount. One alive at the bound: stale, cut_failed, nothing detached or mounted. The
# processes here are real (kill -0), reparented so that no zombie of the test's own is left.
held_cut() { # a process standing in for a watch's held cut: its pid
  rm -f "$MOCK_STATE/held-cut" "$MOCK_STATE/held-cut.pid"
  mkfifo "$MOCK_STATE/held-cut"
  (bash -c 'read -r _ <"$1"' _ "$MOCK_STATE/held-cut" </dev/null >/dev/null 2>&1 & echo $! >"$MOCK_STATE/held-cut.pid")
  cat "$MOCK_STATE/held-cut.pid"
}
watch_request() { printf '{"worker":"w1","reason":"worker_stopped: w1 (T) for 10 s","at":1,"cutPid":%s}' "$1" >"$SBX_SHARED_STATE/recover-watch-w1"; }
setup
pid="$(held_cut)"
watch_request "$pid"
touch "$MOCK_STATE/slow-sleep" # each poll moves the fake clock 10 s: the 30 s bound passes at the third
sr recover || fail "recover exited $?"
kill "$pid" 2>/dev/null || true
[[ "$(state)" == stale && "$(reason stale)" == "cut_failed: "*"watch's cut"*"pid $pid"* ]] || fail "a watch's cut alive at the bound: $(state) $(reason stale 2>/dev/null)"
! grep -q '^umount -l\|^mount ' "$MOCK_LOG" || fail "detached or mounted with the watch's cut still running: $(cat "$MOCK_LOG")"
[[ "$(grep -c '^sleep ' "$MOCK_LOG")" == 3 ]] || fail "the wait for the watch's cut is not bounded by the clock at SBX_SHARED_CUT_S: $(grep -c '^sleep ' "$MOCK_LOG") polls"
setup
pid="$(held_cut)"
watch_request "$pid"
echo "$pid" >"$MOCK_STATE/kill-on-sleep"
sr recover || fail "recover exited $?"
[[ "$(state)" == ok ]] || fail "a watch's cut that ended within the bound: $(state) $(reason "$(state)" 2>/dev/null)"
[[ ! -e "$MOCK_STATE/kill-on-sleep" ]] || fail 'recover did not wait for the cut'
grep -q '"sharedRoot":"cut_wait"' "$TMP/out" || fail "the wait for the watch's cut is not said: $(cat "$TMP/out")"
setup
watch_request 999999
sr recover || fail "recover exited $?"
[[ "$(state)" == ok ]] || fail "a watch's cut long ended: $(state)"
pass "recover waits up to SBX_SHARED_CUT_S for a watch's background cut (cutPid) before it detaches and mounts; one still running at the bound is stale, cut_failed"

# A request that lands after step 4's break, while recover waits for another watch's cut, is read
# again before step 5 and its cut waited for too (review 5060982367): the watch kills a slice before
# it files its request. Here the first cut ends at the first poll as w2's request (its cut held)
# lands; the second is alive at the bound, so the run is stale naming it, and nothing is mounted.
setup
pid="$(held_cut)"
watch_request "$pid"
mv "$MOCK_STATE/held-cut" "$MOCK_STATE/held-cut-1"
pid2="$(held_cut)"
mkdir -p "$MOCK_STATE/request-on-sleep"
printf '{"worker":"w2","reason":"worker_stopped: w2 (T) for 10 s","at":2,"cutPid":%s}' "$pid2" >"$MOCK_STATE/request-on-sleep/recover-watch-w2"
echo "$pid" >"$MOCK_STATE/kill-on-sleep"
touch "$MOCK_STATE/slow-sleep"
sr recover || fail "recover exited $?"
kill "$pid" "$pid2" 2>/dev/null || true
[[ "$(state)" == stale && "$(reason stale)" == *"pid $pid2"* ]] || fail "a cut whose request landed mid-wait was not waited for: $(state) $(reason "$(state)" 2>/dev/null)"
! grep -q '^umount -l\|^mount ' "$MOCK_LOG" || fail "detached or mounted with the second cut running: $(cat "$MOCK_LOG")"
[[ -f "$SBX_SHARED_STATE/recover-watch-w2" && ! -e "$SBX_SHARED_STATE/recover-w1" ]] || fail "finish dropped the request filed mid-run, or kept one seen at the start: $(ls "$SBX_SHARED_STATE")"
pass 'recover reads the requests again before it detaches: a watch cut whose request lands after step 4 is waited for'

# A request filed while the run is past its last read (here, during the probe) survives the run, and
# the path unit fires again on it; so does one filed again under a name seen at the start (a new file:
# the watch's mv). The requests seen at the start are removed.
setup
touch "$MOCK_STATE/request-during-probe"
sr recover || fail "recover exited $?"
[[ "$(state)" == ok ]] || fail "recover: $(state) $(reason "$(state)" 2>/dev/null)"
[[ -f "$SBX_SHARED_STATE/recover-w9" && ! -e "$SBX_SHARED_STATE/recover-w1" ]] || fail "a request filed mid-run was dropped, or one seen at the start kept: $(ls "$SBX_SHARED_STATE")"
grep -q '"sharedRoot":"requests_kept".*recover-w9' "$TMP/out" || fail "the kept request is not said: $(cat "$TMP/out")"
setup
watch_request 999999
echo 'populated 1' >"$CG/sbx.slice/sbx-w1.slice/cgroup.events"
touch "$MOCK_STATE/stuck-w1" "$MOCK_STATE/exit-on-sleep-w1"
mkdir -p "$MOCK_STATE/request-on-sleep"
printf '{"worker":"w1","reason":"worker_stopped: w1 (T) for 10 s","at":3,"cutPid":999998}' >"$MOCK_STATE/request-on-sleep/recover-watch-w1"
sr recover || fail "recover exited $?"
[[ "$(state)" == ok ]] || fail "recover: $(state) $(reason "$(state)" 2>/dev/null)"
[[ "$(requests_left)" == 1 ]] && jq -e '.at == 3' "$SBX_SHARED_STATE/recover-watch-w1" >/dev/null || fail "a request filed again under a seen name was dropped: $(ls "$SBX_SHARED_STATE")"
pass 'recover keeps a request filed during the run, even under a name it saw at the start: the path unit fires again'

# watch --times: SBX_SHARED_STOPPED_S + 2 x 5, the agent's heartbeat freshness window charged twice
# (20 at the default); a bad setting is exit 2.
for c in ':20' '2:12' '30:40'; do
  v="${c%%:*}"
  (if [[ -n "$v" ]]; then export SBX_SHARED_STOPPED_S="$v"; else unset SBX_SHARED_STOPPED_S; fi; "$BASH" "$SCRIPT" watch --times) >"$TMP/out" 2>&1 ||
    fail "watch --times (SBX_SHARED_STOPPED_S=$v) exited $?"
  [[ "$(cat "$TMP/out")" == "{\"stopWatchS\":${c#*:}}" ]] || fail "watch --times at SBX_SHARED_STOPPED_S=$v: $(cat "$TMP/out")"
done
for v in 1 31 0 010 x ''; do
  rc=0; SBX_SHARED_STOPPED_S="$v" "$BASH" "$SCRIPT" watch --times >"$TMP/out" 2>&1 || rc=$?
  if [[ -z "$v" ]]; then [[ "$rc" == 0 ]] || fail "an empty SBX_SHARED_STOPPED_S is not the default"; continue; fi
  [[ "$rc" == 2 ]] && grep -q 'SBX_SHARED_STOPPED_S must be whole seconds, 2 to 30' "$TMP/out" || fail "watch --times took SBX_SHARED_STOPPED_S=$v (rc $rc)"
  rc=0; SBX_SHARED_STOPPED_S="$v" SBX_SHARED_WATCH_TICKS=1 "$BASH" "$SCRIPT" watch >"$TMP/out" 2>&1 || rc=$?
  [[ "$rc" == 2 ]] || fail "watch took SBX_SHARED_STOPPED_S=$v (rc $rc)"
done
rc=0; "$BASH" "$SCRIPT" watch --now >"$TMP/out" 2>&1 || rc=$?
[[ "$rc" == 2 ]] || fail "watch --now was taken (rc $rc)"
(unset SBX_SHARED; SBX_SHARED_WATCH_TICKS=1 "$BASH" "$SCRIPT" watch) >"$TMP/out" 2>&1 || fail 'watch without SBX_SHARED failed'
jq -e 'select(.sharedRoot == "off")' "$TMP/out" >/dev/null || fail "watch without SBX_SHARED does not say off: $(cat "$TMP/out")"
pass 'watch --times prints SBX_SHARED_STOPPED_S + 10 (20 at the default), a pass up to the beat window charged twice; 1, 31 and malformed values are exit 2; without SBX_SHARED the watch is off'
