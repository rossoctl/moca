#!/usr/bin/env bash
# deploy/sbx/shared-root.sh -- sbx-shared-root, the recovery of a KVM host's shared root after a
# fence (docs/specs/2026-12-22-sbx-host-failover-design.md §6.7; plan 4b D9-D11 and its Task 8
# rulings). Installed by deploy/sbx/install-host.sh --host-agent as $SBX_LIBEXEC_DIR/sbx-shared-root.sh.
#
#   sbx-shared-root.sh recover   run by sbx-shared-recover.service, which sbx-shared-recover.path starts
#                                when a worker files /run/sbx/shared/recover-<worker id> (its fence with
#                                storage in doubt, exit 76); in the host's mount namespace (see the unit)
#   sbx-shared-root.sh check     run by the agent's wanted runs: open the gate on a healthy root
#   sbx-shared-root.sh status    {"state":...,"since":N,"reason":"..."}, for the agent's inventory
#   sbx-shared-root.sh watch     run by sbx-shared-watch.service (Restart=always), in the host's mount
#                                namespace: the stopped-worker watch (plan 4c D11, below)
#   sbx-shared-root.sh watch --times   {"stopWatchS":N}, the watch's bound, for the agent's fence
#
# The state is one file in SBX_SHARED_STATE (default /run/sbx/shared, tmpfs: a reboot clears it):
# ok (the gate: the shared workers' units start only while it exists), recovering, stale (a reboot
# is the way out) or unreachable, each holding {"since":<epoch s>,"reason":"..."}. No file is
# `unknown`, as is a host without SBX_SHARED. Beside it, the recovery marker `armed` ({"since":N}),
# written by every check and recover before any ok and never removed: a shared worker requires ok
# once it exists (ensure_marker).
#
# recover, in this order (each step one JSON line, {"sharedRoot":<step>,...}):
#   0. take the state lock (fd 9), waiting at most SBX_SHARED_PROBE_S + 10 s (a check holds it for
#      a probe); without it, nothing is done and the requests stay (the path unit fires again);
#   1. close the gate: remove ok, then write recovering (its reason from the requests);
#   2. cut: `umount -f` of the network mount (ceph, nfs, nfs4) that holds SBX_SHARED, found in
#      mountinfo with its maj:min and source. Its MNT_FORCE abort runs whatever umount answers: 32
#      (busy, files still open) is the abort sent (Task 8: the stuck calls returned within 2 s), 0 an
#      unmount. Anything else, or no answer within 30 s, is `stale`, cut_failed (nothing stopped
#      the writers writing), written after steps 3 and 4: the writers are stopped and waited for
#      first, and the reason names any left at the bound. Nothing mounted (the worker's own cut
#      unmounted it, or a local filesystem holds SBX_SHARED): no cut;
#   3. stop the writers, without blocking: every shared worker (its env file in
#      $SBX_ENV_DIR/workers has SH_WORKSPACE_SHARED neither empty nor 0, the agent's rule), and sbx-host-agent.service when a --once run
#      holds $SBX_SRV/.dist.lock (its publish writes the shared root);
#   4. wait up to SBX_SHARED_STALE_S (default 60, 45-600: above the worker unit's TimeoutStopSec=30
#      and a margin, so a shared worker's ordinary stop is never read as stale) by the clock for their cgroups (the
#      worker's slice sbx.slice/sbx-<id>.slice, which holds its VMs too) to say `populated 0`. The wait
#      reads only cgroup files: a stat of a dead mount could hang this script too. A process left at
#      the bound is `stale`, `processes_left: <units>`, and recovery stops;
#   then wait up to SBX_SHARED_CUT_S, by the clock, for each background cut the stopped-worker watch
#   started (a request's cutPid; see watch), the requests read again on each poll and once more
#   just before step 5: one still running could cut the fresh mount, so one alive at the bound is
#   `stale`, cut_failed;
#   5. detach: `umount -l` every mount of the old superblock, the latest first (jail binds, then the
#      root): a network type, the old source and, when the root was still mounted at the cut, the old
#      maj:min. All three, since the kernel reuses a freed anonymous number at once (Task 8: a good
#      fresh mount came back as the same 0:947; a pod's token tmpfs can land on it too). A mount that
#      holds SBX_SHARED is the old root only after a busy cut (32); after an unmount (0), or with the
#      root gone at the cut, it is a fresh one (the provisioner's) and is left. With the root
#      already gone, the source is the one last seen mounted ($STATE/.source, mountinfo's own
#      string), or else the fstab's (a form the kernel may rewrite: mon hostnames resolved to
#      ip:port). The number is never used to judge the new mount;
#   6. mount, unless one already holds SBX_SHARED (the provisioner's loop may win the race: it is
#      accepted only by the probe below):
#      - the provisioner's own boot script, SBX_MOUNT_SCRIPT (default
#        /usr/local/libexec/sbx-mount-ceph.sh), when it exists: root-owned (the running user) and
#        writable by no one else, or it is not run (`unreachable`, mount_refused). It takes no
#        arguments, reads its key from /etc/sbx/ceph.secret and guards with `mountpoint -q`, so it
#        cannot be given noshare: a mount that rejoined a superblock still pinned somewhere fails the
#        probe and is `stale`. It also passes its key in mount's argv: that is the provisioner's;
#      - otherwise SBX_SHARED_FSTAB, `mount -i -T <file> -o noshare <its mount point>`: mount reads
#        the options (the key) from the file itself, so the key is never in an argv, an environment or
#        a log; noshare makes a new client instance whatever still holds the old one;
#      - neither: `unreachable`, no_mount_config (the operator mounts, and the next check opens the
#        gate). A failed mount, or none within 120 s: `unreachable`, mount_failed;
#   7. probe: write, fsync and read back $SBX_SHARED/.probe-<SBX_HOST_ID>-agent, abandoned after
#      SBX_SHARED_PROBE_S (default 10, 0-30). A failure is `stale`, probe_failed: the fresh mount does
#      not write. A late fsync result is never trusted (§6.7);
#   8. write ok, last; then remove the requests seen at step 0 (all concern the old mount: no shared
#      worker runs between the gate's close and its open).
# Every way out writes its state first and then removes the requests there at step 0 (each only
# while it is the same file: inode and checksum), so the path unit does not fire again on them. One
# filed since (a watch's request that landed after step 4b's last read, a fence during the probe)
# is kept, and the path unit runs the recovery again; but an ok that could not be written (its recovery marker, below) is
# `unreachable`, marker_failed, and keeps them, so the recovery runs again. On a root already `stale`, recover changes nothing but that.
#
# Each child that can block in D state on a dead mount (umount, mount, the provisioner's script, the
# probe) runs in the background with the state lock's fd closed, and is abandoned at its bound: it
# never holds the lock, and this script never waits on it past the bound (GNU timeout would: it
# waits for a child that does not die). A child so abandoned stays in the unit's cgroup until it
# ends; check turns a recovering state older than RECOVER_BOUND_S (the unit's TimeoutStartSec) into
# `stale`, recovery_stuck.
#
# check (in the agent's private mount namespace: it never mounts or unmounts, it asks the recovery
# unit to):
#   - ok, stale: nothing. recovering: stale when older than the bound; nothing while the recovery
#     unit runs or a request waits; otherwise a recovery died, and the state is recomputed;
#   - no state, unreachable (or a dead recovery), with a request waiting (a worker's fence unlinked ok
#     before its cut and filed one): nothing; the gate stays shut until the recovery runs;
#   - no state, unreachable (or a dead recovery): the probe passes on a mounted root: ok. Otherwise,
#     while a shared worker's slice is still populated, nothing (its own fence ends it). With none:
#     `unreachable` (not_mounted or probe_failed; prefixed no_mount_config with neither the script
#     nor SBX_SHARED_FSTAB) and a request, recover-agent-check: for a mounted root that failed its
#     probe always (recover cuts it first, then mounts and probes, or with no mount config reports
#     no_mount_config: the cut is what matters once the host reads lost); for one not mounted only
#     with a mount config, at most once per SBX_SHARED_RETRY_S (default 60, 0-3600). A probe that
#     passes opens the gate only if no request appeared and the state did not change meanwhile (a
#     worker's fence can unlink ok and file its request while the probe runs).
#
# watch (host failover §6.4's known limit, closed; plan 4c D11): a loop, one tick a second, that never
# touches the mount but for its backgrounded cut, never takes the state lock (a recovery holds it for
# minutes) and never writes the recovery marker. A shared worker (as recover's list) is stopped at a
# tick when its unit cgroup, sbx.slice/sbx-<id>.slice/sbx-worker@<id>.service, holds a process and
# one of them reads state T (SIGSTOP) or t (a debugger) in /proc/<pid>/stat, or that cgroup or its
# slice says `frozen 1` in cgroup.events. systemd's stop is SIGTERM, a drain no signal at all: neither
# reads T, t or frozen. Stopped at every tick for SBX_SHARED_STOPPED_S seconds by /proc/uptime (2-30,
# default 10; a stop that ends first is the worker's own business: its freeze watch fences when it
# continues), on a host with the recovery marker (armed), in the order of the worker's own fence:
#   1. unlink ok (a peer's fsync spanning the cut fails rather than reports done; systemd's restart of
#      the killed worker is skipped by its start gate);
#   2. cgroup.kill every pool-N VM cgroup of its slice, then the unit cgroup (a kill reaches a stopped
#      or traced task: it must not resume into a cut mount);
#   3. the cut: `umount -f` of the network mount that holds SBX_SHARED (mountinfo, as recover's step
#      2), started in the background and never waited for here: recovery cuts again and says how it
#      went, and waits for this one (by its pid) before it detaches and mounts;
#   4. file recover-watch-<id> ({worker, reason: "worker_stopped: <id> (T|t|frozen) for <n> s", at,
#      cutPid}, written whole and renamed), so recovery stops the writers, waits, remounts, probes and
#      reopens.
# One JSON line a step ({"sharedWatch":<step>,...}: stopped, gate_closed, killed, cut, request), and
# once per stop: the marker .watch-acted-<id> in the state directory, written last (a watch that died
# mid-way acts again), stands until the worker's slice is empty. On a host without the marker it only
# logs (unarmed, once per stop), as the worker's fence cuts only an armed host: there no recovery runs,
# and no gated shared worker can be running (the gate is written after the marker). It acts whatever
# the state (a recovery under way gains the kill), and its bound is SBX_SHARED_STOPPED_S + 2 x
# WATCH_BEAT_FRESH_S (BOUND_S): a stop is first seen up to a pass late and acted on at the first pass a
# full SBX_SHARED_STOPPED_S later, and the agent reports the bound while the heartbeat is at most
# WATCH_BEAT_FRESH_S old, so a pass may take that long: `watch --times`, which the agent reports as
# fence.stopWatchS while sbx-shared-watch.service is active and the watch's heartbeat is fresh. The
# heartbeat: at the end of every pass, $STATE/watch.beat ({"at":<epoch s>,"stopWatchS":<the bound>},
# written whole and renamed; the agent reports the bound from it),
# so a watch wedged inside its loop stops proving it enforces the bound. Test seams: SBX_SHARED_WATCH_TICKS=N ends
# it after N ticks; sleep and date on PATH; SBX_SYS_ROOT (/proc, /sys/fs/cgroup).
#
# SBX_SHARED_FSTAB (optional) names the operator's fstab file: mode 0600, owned by the running user
# (root, in the unit), exactly one entry, of type ceph (noshare is a ceph option), whose mount point
# is the mount that holds SBX_SHARED. Anything else is a bad setting.
#
# Exit 0 whatever recover or check found (it is in the state file and the log); 2 for a bad setting
# or mode. A bad setting on recover first closes the gate (`unreachable`, bad_setting) and drops the
# requests, so the path unit does not fire until its start limit; on check it changes nothing.
# Never prints the key: the fstab's fields read here are its source, mount point and type.
# Test seams: SBX_SHARED_STATE, SBX_SYS_ROOT (default /: /proc/self/mountinfo, /sys/fs/cgroup),
# SBX_MOUNT_SCRIPT, SBX_SHARED_CUT_S (0-30, default 30) and SBX_SHARED_MOUNT_S (0-120, default 120),
# and umount, mount, systemctl, flock, dd, sleep and date on PATH. Bash 3.2-clean.
set -euo pipefail
export LC_ALL=C

PLAIN_PATH_RE='^/[A-Za-z0-9._/-]*[A-Za-z0-9._-]$'
HOST_ID_RE='^[a-z0-9][a-z0-9-]{0,30}$'
NET_RE='^(ceph|nfs|nfs4)$'
DETACH_S=30 # every lazy detach together; each returns at once unless the system is wedged
# The unit's TimeoutStartSec (15 min): above the lock wait (40) + cut (30) + wait (600) + detach (30)
# + mount (120) + probe (30) = 850 s at the settings' maxima.
RECOVER_BOUND_S=900

say() { printf '%s\n' "$*"; }
GATE_ON_REFUSE=''
# refuse WHY: exit 2. On recover, once the state directory is known, the gate is closed and the
# requests dropped first (see the header).
refuse() {
  echo "sbx-shared-root: $*" >&2
  if [[ -n "$GATE_ON_REFUSE" ]]; then
    local seen
    seen="$(seen_requests)"
    set_state unreachable "bad_setting: $*" || true
    drop_seen "$seen"
  fi
  exit 2
}
# log STEP [KEY VALUE]...: one JSON line, {"sharedRoot":STEP,KEY:VALUE,...}.
log() {
  local a=(--arg sharedRoot "$1")
  shift
  while (($# >= 2)); do a+=(--arg "$1" "$2"); shift 2; done
  jq -nc "${a[@]}" '$ARGS.named'
}
mode_owner() { stat -c '%a %u' "$1" 2>/dev/null || stat -f '%Lp %u' "$1"; }
env_value() { (grep -E "^$1=" "$2" 2>/dev/null || true) | tail -1 | cut -d= -f2-; }
secs() { # secs NAME VALUE MAX MIN: VALUE, whole seconds in [MIN, MAX], or refuse
  [[ "$2" =~ ^(0|[1-9][0-9]{0,3})$ ]] && (($2 >= $4 && $2 <= $3)) ||
    refuse "$1 must be whole seconds, $4 to $3, without a leading zero (it is '$2')"
}

MODE="${1:-}" TIMES=''
USAGE='usage: sbx-shared-root.sh recover|check|status|watch [--times]'
if [[ "$MODE" == watch && $# -eq 2 && "$2" == --times ]]; then TIMES=1; else [[ $# -le 1 ]] || refuse "$USAGE"; fi
case "$MODE" in recover | check | status | watch) ;; *) refuse "$USAGE" ;; esac
command -v jq >/dev/null || refuse 'needs jq on PATH'

STATE="${SBX_SHARED_STATE:-/run/sbx/shared}"
[[ "$STATE" =~ $PLAIN_PATH_RE ]] || refuse "SBX_SHARED_STATE='$STATE' must be a plain absolute path"
SYS="${SBX_SYS_ROOT:-/}"
SYS="${SYS%/}"
CG="$SYS/sys/fs/cgroup"
STATES='ok recovering stale unreachable'

# The state now: the one file there is (stale, recovering, unreachable, ok, in that precedence, were
# there two), or none.
current_state() {
  local s
  for s in stale recovering unreachable ok; do [[ ! -e "$STATE/$s" ]] || { printf '%s' "$s"; return 0; }; done
}
since_of() { # since_of STATE: its since, or empty
  local o
  o="$(jq -r '.since | numbers' "$STATE/$1" 2>/dev/null || true)"
  [[ "$o" =~ ^[0-9]+$ ]] && printf '%s' "$o"
  return 0
}

status() {
  local s
  s="$(current_state)"
  if [[ -z "${SBX_SHARED:-}" || -z "$s" ]]; then say '{"state":"unknown"}'; return 0; fi
  jq -c --arg s "$s" '{state: $s, since: ((.since | numbers) // 0)} + (if (.reason // "") != "" then {reason: .reason} else {} end)' \
    "$STATE/$s" 2>/dev/null ||
    jq -nc --arg s "$s" '{state: $s, since: 0, reason: "the state file does not parse"}'
}

if [[ "$MODE" == status ]]; then
  status
  exit 0
fi
# The watch's bound, and watch --times (the agent's fence.stopWatchS), before anything else is read.
# WATCH_BEAT_FRESH_S is the agent's (host-agent.sh watch_beat): the oldest heartbeat it reports the
# bound from, so the longest pass the bound must allow for, charged twice (seen a pass late, acted on a
# pass late): 20 s at the default, 40 at 30, under T_flush (60 s).
STOPPED_S="${SBX_SHARED_STOPPED_S:-10}"
WATCH_BEAT_FRESH_S=5
if [[ "$MODE" == watch ]]; then
  secs SBX_SHARED_STOPPED_S "$STOPPED_S" 30 2
  BOUND_S=$((STOPPED_S + 2 * WATCH_BEAT_FRESH_S))
  if [[ -n "$TIMES" ]]; then
    jq -nc --argjson s "$BOUND_S" '{stopWatchS: $s}'
    exit 0
  fi
fi

# set_state STATE REASON: STATE's file, then the others removed. Every state but ok closes the gate
# first; ok is written before recovering goes, so the gate is the last thing written. The since of a
# state that already holds is kept. `stale` is never replaced: only a reboot (tmpfs) ends it. That
# holds against check's lock-free recovery_stuck too: a recovery whose ok lands as check writes
# stale finds stale after its write and takes the gate down again. An ok whose recovery marker cannot
# be written is not one: `unreachable`, marker_failed, and status 1, so finish keeps its requests and
# the next check or recovery retries.
set_state() {
  local s="$1" since tmp o
  if [[ "$s" == ok ]] && ! ensure_marker; then
    log error why "the recovery marker ($STATE/armed) cannot be written: the gate stays shut ($2)"
    set_state unreachable "marker_failed: the recovery marker ($STATE/armed) cannot be written"
    return 1
  fi
  if [[ "$s" != stale && -e "$STATE/stale" ]]; then
    rm -f "$STATE/ok" "$STATE/recovering" "$STATE/unreachable"
    log stale why "kept: $s ($2) does not replace stale; a reboot is the way out"
    return 0
  fi
  since="$(since_of "$s")"
  [[ -n "$since" ]] || since="$(date +%s)"
  [[ "$s" == ok ]] || rm -f "$STATE/ok"
  # A gate opened again starts with no failed probe counted against it (check's .probe-failed).
  [[ "$s" != ok ]] || rm -f "$STATE/.probe-failed"
  tmp="$(mktemp "$STATE/.state.XXXXXX")"
  jq -nc --argjson since "$since" --arg reason "$2" '{since: $since, reason: $reason}' >"$tmp"
  chmod 0644 "$tmp"
  mv -f "$tmp" "$STATE/$s"
  if [[ "$s" == ok && -e "$STATE/stale" ]]; then
    rm -f "$STATE/ok" "$STATE/recovering" "$STATE/unreachable"
    log stale why 'kept: stale was written as the gate opened; a reboot is the way out'
    return 0
  fi
  for o in $STATES; do [[ "$o" == "$s" || "$o" == stale ]] || rm -f "$STATE/$o"; done
  log "$s" reason "$2"
}
# ensure_marker: the recovery marker, $STATE/armed: this host runs shared-root recovery. A shared
# worker arms its gate from it (it requires ok once the marker exists, read at each check), so it is
# written on every recover and check with SBX_SHARED (status only reads), before anything else and
# so before any ok; whole (a
# temporary name, then a rename); and never removed (a reboot clears /run). Fails if it cannot be.
ensure_marker() {
  local tmp
  [[ -f "$STATE/armed" && ! -L "$STATE/armed" ]] && return 0
  tmp="$(mktemp "$STATE/.armed.XXXXXX")" || return 1
  if ! { jq -nc --argjson since "$(date +%s)" '{since: $since}' >"$tmp" && chmod 0644 "$tmp" && mv -f "$tmp" "$STATE/armed"; }; then
    rm -f "$tmp"
    return 1
  fi
  [[ -f "$STATE/armed" && ! -L "$STATE/armed" ]]
}
requests() { local f; for f in "$STATE"/recover-*; do [[ ! -e "$f" ]] || printf '%s\n' "$f"; done; }
# request_id FILE: FILE's inode and checksum, `<inode>:<cksum>`. A request filed again under the
# same name (the watch's mv, a worker's second fence) is a new file, so its id differs.
request_id() {
  local i c
  read -r i _ <<<"$(ls -di "$1" 2>/dev/null)" || return 1
  read -r c _ <<<"$(cksum <"$1" 2>/dev/null)" || return 1
  [[ -n "$i" && -n "$c" ]] || return 1
  printf '%s:%s' "$i" "$c"
}
# seen_requests: every request there is, `<id> <path>` a line, for drop_seen.
seen_requests() {
  local f id
  while IFS= read -r f; do id="$(request_id "$f")" && printf '%s %s\n' "$id" "$f"; done < <(requests)
}
# drop_seen LIST: remove the requests LIST names (seen_requests' lines), each only while it is still
# the file seen: one filed since is kept, and the path unit fires again on it.
drop_seen() {
  local id f
  while read -r id f; do
    [[ -n "$f" && "$(request_id "$f" || true)" == "$id" ]] && rm -f "$f"
  done <<<"$1"
  return 0
}
# finish STATE REASON: the outcome, then the requests this recovery saw at its start are removed. A
# request filed since (a watch's whose cut this run may have missed, a fence during the probe) is
# kept, and the path unit runs the recovery again. All are kept when the outcome was ok and could not
# be written (marker_failed), so the recovery runs again.
finish() {
  local f kept=''
  set_state "$1" "$2" || return 0
  drop_seen "$RUN_SEEN"
  while IFS= read -r f; do kept="$kept ${f##*/}"; done < <(requests)
  [[ -z "$kept" ]] || log requests_kept requests "${kept# }" why 'filed during this recovery: the path unit runs it again'
}
RUN_SEEN=''

mkdir -p "$STATE"

# --- settings (recover, check) ----------------------------------------------------------------------
if [[ -z "${SBX_SHARED:-}" ]]; then
  # The feature is off: nothing to recover. A request (none should exist) is dropped, so the path
  # unit does not fire again.
  [[ "$MODE" != recover ]] || rm -f "$STATE"/recover-*
  log off why 'SBX_SHARED is unset'
  exit 0
fi
# Not by the watch: it acts only on a host that recover or check armed.
[[ "$MODE" == watch ]] || ensure_marker || log error why "the recovery marker ($STATE/armed) cannot be written: the gate stays shut"
[[ "$MODE" != recover ]] || GATE_ON_REFUSE=1
[[ "$SBX_SHARED" =~ $PLAIN_PATH_RE ]] || refuse "SBX_SHARED='$SBX_SHARED' must be a plain absolute path"
[[ "${SBX_HOST_ID:-}" =~ $HOST_ID_RE ]] || refuse "SBX_HOST_ID must match $HOST_ID_RE"
STALE_S="${SBX_SHARED_STALE_S:-60}" PROBE_S="${SBX_SHARED_PROBE_S:-10}" RETRY_S="${SBX_SHARED_RETRY_S:-60}"
CUT_S="${SBX_SHARED_CUT_S:-30}" MOUNT_S="${SBX_SHARED_MOUNT_S:-120}" PROBE_FAIL_S="${SBX_SHARED_PROBE_FAIL_S:-20}"
# 45 at least: a shared worker's own stop takes up to its unit's TimeoutStopSec (30 s), and one read
# as left at the bound is stale, a reboot.
secs SBX_SHARED_STALE_S "$STALE_S" 600 45
secs SBX_SHARED_PROBE_S "$PROBE_S" 30 0
secs SBX_SHARED_RETRY_S "$RETRY_S" 3600 0
secs SBX_SHARED_CUT_S "$CUT_S" 30 0
secs SBX_SHARED_MOUNT_S "$MOUNT_S" 120 0
secs SBX_SHARED_PROBE_FAIL_S "$PROBE_FAIL_S" 600 0
ENV_DIR="${SBX_ENV_DIR:-/etc/sbx}" SRV="${SBX_SRV:-/srv/sbx}"
MOUNT_SCRIPT="${SBX_MOUNT_SCRIPT:-/usr/local/libexec/sbx-mount-ceph.sh}"

# holds POINT: POINT is SBX_SHARED or a directory above it.
holds() { [[ "$1" == / || "$SBX_SHARED" == "$1" || "$SBX_SHARED" == "$1"/* ]]; }

# mounts: mountinfo, one mount a line: `MAJ:MIN<TAB>FSTYPE<TAB>SOURCE<TAB>POINT`, escapes decoded
# (a point with a tab or a newline in it is skipped). Reads /proc only, never a mount.
mounts() {
  local line mm pt rest t src
  [[ -r "$SYS/proc/self/mountinfo" ]] || return 0
  while IFS= read -r line; do
    read -r _ _ mm _ pt _ <<<"$line"
    rest="${line#* - }"
    read -r t src _ <<<"$rest"
    # Decoded only when escaped (no fork either way: mountinfo is read on every check).
    [[ "$pt" != *\\* ]] || printf -v pt '%b' "${pt//\\/\\0}"
    [[ "$src" != *\\* ]] || printf -v src '%b' "${src//\\/\\0}"
    [[ "$pt" != *$'\t'* && "$pt" != *$'\n'* ]] || continue
    printf '%s\t%s\t%s\t%s\n' "$mm" "$t" "$src" "$pt"
  done <"$SYS/proc/self/mountinfo"
}

# read_mount: MP, MAJMIN, SRC and FSTYPE of the mount that holds SBX_SHARED (the longest point that
# holds it; of two at one point, the later, which is on top). MP, MAJMIN and SRC are empty unless that
# mount is a network filesystem other than /: the shared root is then not mounted.
MP='' MAJMIN='' SRC='' FSTYPE=''
read_mount() {
  local mm t src pt best=-1 bp='' bmm='' bt='' bs=''
  MP='' MAJMIN='' SRC='' FSTYPE=''
  while IFS=$'\t' read -r mm t src pt; do
    holds "$pt" || continue
    ((${#pt} >= best)) || continue
    best=${#pt} bp="$pt" bmm="$mm" bt="$t" bs="$src"
  done < <(mounts)
  FSTYPE="$bt"
  [[ "$bt" =~ $NET_RE && "$bp" != / ]] || return 0
  MP="$bp" MAJMIN="$bmm" SRC="$bs"
}

# The operator's fstab (D10): checked before anything is cut. FSTAB_MP is its mount point and
# FSTAB_SRC its source (the old superblock's, for the detach when the root is already gone and no
# source was seen mounted).
FSTAB="${SBX_SHARED_FSTAB:-}" FSTAB_MP='' FSTAB_SRC=''
if [[ -n "$FSTAB" ]]; then
  [[ "$FSTAB" =~ $PLAIN_PATH_RE && -f "$FSTAB" ]] || refuse "SBX_SHARED_FSTAB='$FSTAB' must name a file by a plain absolute path"
  [[ "$(mode_owner "$FSTAB")" == "600 $(id -u)" ]] || refuse "SBX_SHARED_FSTAB ($FSTAB) must be mode 0600 and owned by the running user"
  read -r n FSTAB_SRC FSTAB_MP t < <(awk '!/^[[:space:]]*(#|$)/ { n++; s = $1; mp = $2; t = $3 } END { print n + 0, s, mp, t }' "$FSTAB")
  [[ "$n" == 1 ]] || refuse "SBX_SHARED_FSTAB ($FSTAB) must hold exactly one entry (it holds $n)"
  [[ "$t" == ceph ]] || refuse "SBX_SHARED_FSTAB ($FSTAB): the entry's type must be ceph (it is mounted with noshare)"
  [[ "$FSTAB_MP" =~ $PLAIN_PATH_RE && "$FSTAB_MP" != / ]] && holds "$FSTAB_MP" ||
    refuse "SBX_SHARED_FSTAB ($FSTAB): the entry's mount point must hold SBX_SHARED ($SBX_SHARED)"
  read_mount
  [[ -z "$MP" || "$MP" == "$FSTAB_MP" ]] ||
    refuse "SBX_SHARED_FSTAB ($FSTAB): the entry's mount point ($FSTAB_MP) is not the mount that holds SBX_SHARED ($MP)"
fi
GATE_ON_REFUSE=''

# The shared workers: one id a line.
shared_workers() {
  local f id v
  for f in "$ENV_DIR"/workers/*.env; do
    [[ -f "$f" ]] || continue
    id="${f##*/}"
    id="${id%.env}"
    [[ "$id" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || continue
    v="$(env_value SH_WORKSPACE_SHARED "$f")"
    [[ -n "$v" && "$v" != 0 ]] && printf '%s\n' "$id"
  done
  return 0
}

# populated DIR: the cgroup still holds a process (reap-vms.sh's rule). No directory: none.
populated() {
  local line
  [[ -d "$1" ]] || return 1
  if [[ -f "$1/cgroup.events" ]]; then
    while IFS= read -r line; do
      [[ "$line" == 'populated 0' ]] && return 1
      [[ "$line" == 'populated 1' ]] && return 0
    done <"$1/cgroup.events"
  fi
  [[ -s "$1/cgroup.procs" ]] || return 1
  grep -q '[0-9]' "$1/cgroup.procs"
}

# shared_left: the shared workers whose slice holds a process, as unit names, space-separated.
shared_left() {
  local id left=''
  while IFS= read -r id; do
    populated "$CG/sbx.slice/sbx-$id.slice" && left="$left sbx-worker@$id.service"
  done < <(shared_workers)
  printf '%s' "${left# }"
}

# run_bounded SECS OUT CMD...: CMD's exit status, or 124 when it has not ended within SECS. CMD runs
# in the background with no stdin, its output in OUT, and neither the state lock (fd 9) nor this
# script's output: one stuck in D state on a dead mount holds nothing of this run's, and is abandoned.
run_bounded() {
  local s="$1" out="$2" fifo ans=''
  shift 2
  fifo="$STATE/.run.$$.$RANDOM"
  rm -f "$fifo"
  mkfifo -m 0600 "$fifo"
  exec 8<>"$fifo"
  rm -f "$fifo"
  (
    exec 9>&- </dev/null >"$out" 2>&1
    rc=0
    "$@" 8>&- || rc=$?
    echo "done $rc" >&8
  ) &
  read -r -t "$s" -u 8 ans || true
  exec 8>&-
  [[ "$ans" =~ ^done\ [0-9]+$ ]] || return 124
  return "${ans#done }"
}

probe_body() { # probe_body FILE WANT: write and fsync FILE, read it back
  printf '%s\n' "$2" | dd of="$1" conv=fsync status=none && [[ "$(cat "$1")" == "$2" ]] && rm -f "$1"
}
# probe: write, fsync and read back the probe file under SBX_SHARED, abandoned at PROBE_S.
probe() {
  run_bounded "$PROBE_S" /dev/null probe_body "$SBX_SHARED/.probe-$SBX_HOST_ID-agent" "probe $SBX_HOST_ID $(date +%s) $$"
}

# sparse_body FILE WANT GOT: a sparse file's data, read back from storage, is what was written (#1470;
# the failover release gate, spec §9.7). 8 KiB at the start of a 4 MiB object with a hole after it,
# fsynced, its pages dropped from the page cache (POSIX_FADV_DONTNEED, dd iflag=nocache) and read
# back buffered. A CephFS client with the 6.8 netfs short-read bug (Ubuntu 24.04's GA kernel) returns
# other bytes there, though the stored data is right (an O_DIRECT read sees it), so a guest reading
# its workspace image sees a broken filesystem and can write the damage back. WANT and GOT are
# host-local scratch files. Exit 0 equal, 1 different, 2 a step failed.
sparse_body() {
  local f="$1" w="$2" g="$3" rc=0
  head -c 8192 /dev/urandom >"$w" &&
    dd if="$w" of="$f" bs=8192 conv=fsync status=none &&
    truncate -s 8M "$f" && dd if=/dev/null of="$f" bs=1 seek=8388608 conv=notrunc,fsync status=none &&
    dd if="$f" iflag=nocache count=0 status=none &&
    dd if="$f" of="$g" bs=8192 count=1 status=none || rc=2
  ((rc == 2)) || cmp -s "$w" "$g" || rc=1
  rm -f -- "$f" "$w" "$g"
  return "$rc"
}
SPARSE_WHY="sparse_read: a buffered read of a sparse file under SBX_SHARED returned other data than was written: this kernel's CephFS client has the netfs short-read bug (Ubuntu 24.04's GA 6.8 kernel; its 7.0 HWE kernel does not). Upgrade the kernel and reboot"
# sparse_ok: the sparse read probe, once per boot ($STATE/.sparse-ok, on tmpfs, records a pass; a
# reboot, the only way to another kernel, clears it). 0 passed (now or before), 1 failed (the caller
# makes the root stale, SPARSE_WHY), 2 inconclusive (a step failed or it did not answer within
# SBX_SHARED_PROBE_S: nothing recorded, the next check tries again).
sparse_ok() {
  # Each run's scratch names are its own (PR #1474 review): run_bounded abandons a probe past its
  # bound, which may still finish later, and with shared names it would read or remove the files of
  # the retry and make it report a mismatch on healthy storage.
  local rc=0 tag="$$.$RANDOM"
  [[ ! -e "$STATE/.sparse-ok" ]] || return 0
  run_bounded "$PROBE_S" /dev/null sparse_body "$SBX_SHARED/.sparse-probe-$SBX_HOST_ID.$tag" \
    "$STATE/.sparse-want.$tag" "$STATE/.sparse-got.$tag" || rc=$?
  case "$rc" in
  0) date +%s >"$STATE/.sparse-ok"; return 0 ;;
  1) return 1 ;;
  *) log "$MODE" why "the sparse read probe did not finish (exit $rc): tried again at the next check"; return 2 ;;
  esac
}

# mount_root: mount the shared root by the provisioner's script, or the fstab (step 6). Sets WHY on a
# failure: mount_refused, mount_failed or no_mount_config.
WHY=''
mount_root() {
  local rc=0 how mo
  if [[ -e "$MOUNT_SCRIPT" ]]; then
    how="script $MOUNT_SCRIPT"
    mo="$(mode_owner "$MOUNT_SCRIPT" 2>/dev/null || true)"
    if [[ ! -f "$MOUNT_SCRIPT" || ! -x "$MOUNT_SCRIPT" || "${mo#* }" != "$(id -u)" || ! "${mo%% *}" =~ ^[0-7]*[0145][0145]$ ]]; then
      WHY="mount_refused: $MOUNT_SCRIPT must be an executable file owned by the running user and writable by no one else ($mo)"
      return 1
    fi
    run_bounded "$MOUNT_S" "$STATE/.mount.out" "$MOUNT_SCRIPT" || rc=$?
  elif [[ -n "$FSTAB" ]]; then
    how="fstab $FSTAB"
    run_bounded "$MOUNT_S" "$STATE/.mount.out" mount -i -T "$FSTAB" -o noshare "$FSTAB_MP" || rc=$?
  else
    WHY='no_mount_config: no mount script and no SBX_SHARED_FSTAB'
    return 1
  fi
  log mount how "$how" rc "$rc" said "$(tr '\n' ' ' <"$STATE/.mount.out" 2>/dev/null | cut -c1-300)"
  rm -f "$STATE/.mount.out"
  if ((rc != 0)); then
    WHY="mount_failed: exit $rc ($how)"
    ((rc != 124)) || WHY="mount_failed: no answer within ${MOUNT_S}s ($how)"
    return 1
  fi
  read_mount
  [[ -n "$MP" ]] || { WHY="mount_failed: $how returned 0 and SBX_SHARED is still on no network mount"; return 1; }
}

# --- recover ----------------------------------------------------------------------------------------
recover() {
  local s reasons='' f r units=() cgs=() id rc cut_rc='' left i start detach=() pt mm t src known

  exec 9>"$STATE/.lock"
  if ! flock -w "$((PROBE_S + 10))" 9; then
    log skipped why 'the state lock is held (a check probing, or another recovery): the requests stay'
    return 0
  fi
  # The requests this run handles: those there now. finish removes only these (see it).
  RUN_SEEN="$(seen_requests)"
  s="$(current_state)"
  if [[ "$s" == stale ]]; then
    finish stale "$(jq -r '.reason // ""' "$STATE/stale" 2>/dev/null || true)"
    log stale why 'the shared root is stale: a reboot is the way out; the requests are dropped'
    return 0
  fi
  while IFS= read -r f; do
    r="$(jq -r '"\(.worker // "?"): \(.reason // "?")"' "$f" 2>/dev/null || echo "${f##*/}: unreadable")"
    reasons="${reasons:+$reasons; }$r"
  done < <(requests)

  # 1. The gate closes.
  set_state recovering "fence: ${reasons:-no request}"

  # 2. The cut.
  read_mount
  local old_mp="$MP" old_mm="$MAJMIN" old_src="$SRC"
  if [[ -n "$old_mp" ]]; then
    printf '%s\n' "$old_src" >"$STATE/.source"
    cut_rc=0
    run_bounded "$CUT_S" /dev/null umount -f "$old_mp" || cut_rc=$?
    # 0: nothing was open, it is unmounted. 32 (busy): the abort was sent and the mount stays until
    # its holders end (step 5). Anything else: the abort may not have run (below).
    log cut point "$old_mp" dev "$old_mm" rc "$cut_rc"
  else
    log cut why "no network mount holds $SBX_SHARED: nothing to cut" fstype "$FSTYPE"
  fi

  # 3. The writers stop.
  while IFS= read -r id; do
    units+=("sbx-worker@$id.service")
    cgs+=("$CG/sbx.slice/sbx-$id.slice")
  done < <(shared_workers)
  if ! (exec 7>"$SRV/.dist.lock" && flock -n 7); then
    units+=(sbx-host-agent.service)
    cgs+=("$CG/system.slice/sbx-host-agent.service")
  fi
  for f in ${units[@]+"${units[@]}"}; do
    systemctl stop --no-block "$f" >/dev/null 2>&1 || log error why "systemctl stop $f failed"
  done
  log stop units "${units[*]:-}"

  # 4. The wait, by the clock: a poll every 0.2 s until STALE_S has passed. After a failed cut too,
  # so a stale report (the control plane counts the host lost) comes once the writers are stopped,
  # or the bound has passed, and names whoever is left.
  start="$(date +%s)"
  while :; do
    left=''
    for ((i = 0; i < ${#cgs[@]}; i++)); do
      populated "${cgs[$i]}" && left="$left ${units[$i]}"
    done
    left="${left# }"
    if [[ -z "$left" ]]; then
      log wait why 'every writer has ended'
      break
    fi
    (($(date +%s) - start < STALE_S)) || break
    sleep 0.2
  done
  if [[ -n "$cut_rc" && "$cut_rc" != 0 && "$cut_rc" != 32 ]]; then
    finish stale "cut_failed: umount -f $old_mp answered $cut_rc$([[ "$cut_rc" != 124 ]] || echo " (no answer within ${CUT_S}s)"): the abort may not have run${left:+; processes_left: $left}"
    return 0
  fi
  if [[ -n "$left" ]]; then
    finish stale "processes_left: $left"
    return 0
  fi

  # 4b. The watch's cuts (plan 4c D11): a request from sbx-shared-root.sh watch names its background
  # umount -f (cutPid). One still running could land on the fresh mount, so each is waited for, by
  # the clock, up to CUT_S; one alive at the bound is stale, cut_failed, as this run's own hung cut.
  # The requests are read again on every pass, the last just before step 5: the watch kills a
  # worker's slice before it starts its cut and files the request, so step 4 can see the slice empty
  # before the request lands. One that lands after the last read is kept by finish.
  local cpids='' p alive
  start="$(date +%s)"
  while :; do
    while IFS= read -r f; do
      p="$(jq -r '.cutPid | numbers' "$f" 2>/dev/null || true)"
      [[ "$p" =~ ^[1-9][0-9]{0,9}$ && " $cpids " != *" $p "* ]] && cpids="$cpids $p"
    done < <(requests)
    alive=''
    for p in $cpids; do ! kill -0 "$p" 2>/dev/null || alive="$alive $p"; done
    [[ -n "$alive" ]] || break
    (($(date +%s) - start < CUT_S)) || break
    sleep 0.2
  done
  if [[ -n "$cpids" ]]; then
    log cut_wait pids "${cpids# }" left "${alive# }"
    if [[ -n "$alive" ]]; then
      finish stale "cut_failed: the watch's cut (umount -f, pid${alive}) did not end within ${CUT_S}s: it could cut the fresh mount"
      return 0
    fi
  fi

  # 5. Detach what is left of the old superblock, the latest mount first.
  known="$old_src"
  [[ -n "$known" ]] || known="$(cat "$STATE/.source" 2>/dev/null || true)"
  [[ -n "$known" ]] || known="$FSTAB_SRC"
  if [[ -n "$known" ]]; then
    while IFS=$'\t' read -r mm t src pt; do
      [[ "$t" =~ $NET_RE && "$src" == "$known" ]] || continue
      if [[ -n "$old_mm" ]]; then
        [[ "$mm" == "$old_mm" ]] || continue
        # The cut unmounted (0): the old number is free and the provisioner's remount can be given
        # it, so a mount that holds SBX_SHARED now is a fresh one. After 32 the old root is still at
        # the point and is detached.
        [[ "$cut_rc" != 0 ]] || ! holds "$pt" || continue
      else
        # The root was gone at the cut: a mount that holds SBX_SHARED now is a fresh one.
        ! holds "$pt" || continue
      fi
      detach=("$pt" ${detach[@]+"${detach[@]}"})
    done < <(mounts)
  fi
  start="$(date +%s)"
  for pt in ${detach[@]+"${detach[@]}"}; do
    rc=0
    run_bounded "$((DETACH_S - ($(date +%s) - start)))" /dev/null umount -l "$pt" || rc=$?
    log detach point "$pt" dev "${old_mm:-?}" rc "$rc"
    if ((rc == 124)); then
      finish stale "detach_failed: umount -l $pt did not answer within the detach's ${DETACH_S}s"
      return 0
    fi
  done

  # 6. Mount, unless the provisioner did first.
  read_mount
  if [[ -n "$MP" ]]; then
    log mount how 'already mounted (the provisioner?): accepted only by the probe' point "$MP"
  elif ! mount_root; then
    finish unreachable "$WHY"
    date +%s >"$STATE/.retry"
    return 0
  fi

  # 7. The probe decides; the sparse read probe too (a kernel that returns the wrong bytes: stale,
  # a reboot onto another kernel is the way out). Inconclusive, the gate opens and a check retries it.
  if ! probe; then
    finish stale "probe_failed: the fresh mount at $MP did not write, fsync and read back within ${PROBE_S}s"
    return 0
  fi
  local src=0
  sparse_ok || src=$?
  if ((src == 1)); then
    finish stale "$SPARSE_WHY"
    return 0
  fi

  # 8. The gate opens, last.
  printf '%s\n' "$SRC" >"$STATE/.source"
  finish ok ''
}

# --- check ------------------------------------------------------------------------------------------
check() {
  local s why last now since
  s="$(current_state)"
  if [[ "$s" == recovering ]]; then
    # A recovery past the unit's own bound is stuck (its unit deactivating on a child in D state),
    # whether or not it still holds the lock.
    since="$(since_of recovering)"
    if [[ -n "$since" ]] && (($(date +%s) - since > RECOVER_BOUND_S)); then
      set_state stale "recovery_stuck: recovering since $since, past the recovery's ${RECOVER_BOUND_S}s"
      return 0
    fi
  fi
  exec 9>"$STATE/.lock"
  # Held by another check (the agent's two units overlap) or a recovery: either decides.
  flock -n 9 || { log check why 'another check or a recovery holds the lock'; return 0; }
  s="$(current_state)"
  case "$s" in
  stale) log check state "$s"; return 0 ;;
  # ok is probed as any other state (release gate 2026-12-28): with storage lost and no worker's
  # fence closing the gate (none running, or one stuck in D state on the dead mount, or stopped
  # mid-fence), nothing else would ever read the root lost, and its builds would never move.
  ok) ;;
  recovering)
    if [[ -n "$(requests)" ]] || [[ "$(systemctl is-active sbx-shared-recover.service 2>/dev/null || true)" =~ ^(active|activating|reloading|deactivating)$ ]]; then
      log check state recovering
      return 0
    fi
    log check why 'recovering with no request and no recovery running: a recovery died; recomputed'
    ;;
  esac
  # A request waits: a worker's fence unlinked ok before its cut and asked for a recovery (or an
  # earlier check did). Reopening the gate here would let a start through before the recovery has
  # stopped the writers and remounted; the recovery the request fires decides.
  if [[ -n "$(requests)" ]]; then
    log check state "${s:-none}" why 'a recovery request waits: the gate stays shut until the recovery runs'
    return 0
  fi
  read_mount
  if [[ -n "$MP" ]] && probe; then
    # Read again after the probe: a worker's fence that unlinked ok and filed its request while the
    # probe ran has cut the mount the probe wrote to, and an fsync that spans that cut can return 0
    # (Task 8). The request it filed decides.
    if [[ -n "$(requests)" || "$(current_state)" != "$s" ]]; then
      log check why 'the requests or the state changed while it probed: the gate stays shut until the recovery runs'
      return 0
    fi
    rm -f "$STATE/.probe-failed"
    printf '%s\n' "$SRC" >"$STATE/.source"
    # The sparse read probe, once per boot, before the gate opens and on a gate already open (a host
    # whose agent was upgraded with its gate open): a failure makes the root stale (#1470). With the
    # gate open or a shared worker left, the mount is live and its workers may run on it: the gate
    # closes and a recovery is asked for (PR #1474 review), so its cut stops the writers before the
    # builds move, as for a failed probe; the recovery's own sparse probe then ends it stale.
    local src=0
    sparse_ok || src=$?
    if ((src == 1)); then
      if [[ "$s" == ok || -n "$(shared_left)" ]]; then
        set_state unreachable "$SPARSE_WHY" || true
        ask_recovery "$SPARSE_WHY" "$(date +%s)"
      else
        set_state stale "$SPARSE_WHY" || true
        log check state stale why "$SPARSE_WHY"
      fi
      return 0
    fi
    # Read again after the sparse probe, as after the probe above: the first check of a boot holds
    # here up to SBX_SHARED_PROBE_S, and a worker's fence that unlinked ok and filed its request
    # meanwhile decides (PR #1474 review).
    if [[ -n "$(requests)" || "$(current_state)" != "$s" ]]; then
      log check why 'the requests or the state changed while it probed: the gate stays shut until the recovery runs'
      return 0
    fi
    if [[ "$s" == ok ]]; then log check state ok; return 0; fi
    set_state ok '' || true
    return 0
  fi
  if [[ -n "$MP" ]]; then why="probe_failed: the mount at $MP did not write, fsync and read back within ${PROBE_S}s"; else why="not_mounted: no network mount holds $SBX_SHARED"; fi
  # An open gate closes on a failure that holds: the first failed check is said and left (a slow
  # fsync on a loaded host is not a lost root), and one at least SBX_SHARED_PROBE_FAIL_S later
  # closes it and asks for a recovery, whatever shared worker is left: one stuck in D state on the
  # dead mount stays populated for good, and only the recovery's cut frees it (plan 4b Task 8).
  if [[ "$s" == ok ]]; then
    now="$(date +%s)"
    # .probe-failed holds `<first> <last>`: the first failed check of this run of failures, and the
    # latest. The count is reset only when the checks themselves stopped after a failure (the
    # agent's timer stopped, the host suspended): `last` older than RECOVER_BOUND_S. Never by the
    # first failure's age, which a lasting failure only grows, nor by a bound under the checks' own
    # cadence (a wanted run every 15 s after the last ended, each with a probe of up to
    # SBX_SHARED_PROBE_S and an inventory POST of up to 60 s): PR #1461 review.
    since='' last=''
    [[ ! -f "$STATE/.probe-failed" ]] || read -r since last _ 2>/dev/null <"$STATE/.probe-failed" || true
    [[ "$last" =~ ^[0-9]+$ ]] || last="$since"
    if [[ "$since" =~ ^[0-9]+$ ]] && ((now - last > RECOVER_BOUND_S)); then since=''; fi
    if ! [[ "$since" =~ ^[0-9]+$ ]]; then
      echo "$now $now" >"$STATE/.probe-failed"
      log check state ok why "$why: once; checked again before the gate closes"
      return 0
    fi
    if ((now - since < PROBE_FAIL_S)); then
      echo "$since $now" >"$STATE/.probe-failed"
      log check state ok why "$why: failing since $since; the gate closes at $((since + PROBE_FAIL_S))"
      return 0
    fi
    rm -f "$STATE/.probe-failed"
  elif [[ -n "$(shared_left)" ]]; then
    log check why "$why; a shared worker still runs ($(shared_left)): left to its own fence"
    return 0
  fi
  [[ -e "$MOUNT_SCRIPT" || -n "$FSTAB" ]] || why="no_mount_config: $why"
  set_state unreachable "$why"
  # A root still mounted that fails its probe is always handed to a recovery, config or not and
  # whatever the retry interval: the host now reads lost, and the recovery's cut is what stops the
  # old superblock writing back before its builds move. Not mounted, a recovery only mounts: with
  # no mount config there is nothing to ask for, and otherwise at most once per SBX_SHARED_RETRY_S.
  [[ -n "$MP" || "$why" != no_mount_config:* ]] || return 0
  now="$(date +%s)"
  last="$(cat "$STATE/.retry" 2>/dev/null || true)"
  [[ "$last" =~ ^[0-9]+$ ]] || last=0
  if [[ -n "$MP" ]] || ((now - last >= RETRY_S)); then
    echo "$now" >"$STATE/.retry"
    ask_recovery "$why" "$now"
  fi
}

# ask_recovery WHY NOW: file the check's recovery request, recover-agent-check. Written whole under a
# name recover-* does not match, then renamed, so the path unit and the recovery never read a
# partial request.
ask_recovery() {
  jq -nc --arg r "check: $1" --argjson at "$2" '{worker: "", reason: $r, at: $at}' >"$STATE/.recover-agent-check.tmp"
  mv -f "$STATE/.recover-agent-check.tmp" "$STATE/recover-agent-check"
  log check why 'a recovery is asked for' request "$STATE/recover-agent-check"
}

# --- watch ------------------------------------------------------------------------------------------
# wlog STEP [KEY VALUE]...: one JSON line, {"sharedWatch":STEP,KEY:VALUE,...}.
wlog() {
  local a=(--arg sharedWatch "$1")
  shift
  while (($# >= 2)); do a+=(--arg "$1" "$2"); shift 2; done
  jq -nc "${a[@]}" '$ARGS.named'
}
# frozen DIR: the cgroup says `frozen 1`.
frozen() {
  local line
  [[ -r "$1/cgroup.events" ]] || return 1
  while IFS= read -r line; do [[ "$line" != 'frozen 1' ]] || return 0; done <"$1/cgroup.events"
  return 1
}
# stopped_how ID: frozen, T or t when worker ID is stopped at this look (see the header); nothing when
# it is not, or its unit cgroup holds no process. /proc and cgroup files only, bash builtins only.
stopped_how() {
  local slice="$CG/sbx.slice/sbx-$1.slice" unit pid line rest st any='' how=''
  unit="$slice/sbx-worker@$1.service"
  [[ -r "$unit/cgroup.procs" ]] || return 0
  while IFS= read -r pid; do
    [[ "$pid" =~ ^[0-9]+$ ]] || continue
    any=1
    [[ -z "$how" ]] || continue
    line=''
    IFS= read -r line 2>/dev/null <"$SYS/proc/$pid/stat" || true
    # The state follows the command name, which may hold spaces and parentheses: after the last ") ".
    [[ "$line" == *') '* ]] || continue
    rest="${line##*) }"
    st="${rest%% *}"
    [[ "$st" != T && "$st" != t ]] || how="$st"
  done <"$unit/cgroup.procs"
  [[ -n "$any" ]] || return 0
  if frozen "$unit" || frozen "$slice"; then how=frozen; fi
  printf '%s' "$how"
}
# kill_cg DIR: 1 into its cgroup.kill; DIR's name added to KILLED, or to KILL_FAILED.
kill_cg() {
  if [[ -e "$1/cgroup.kill" ]] && { echo 1 >"$1/cgroup.kill"; } 2>/dev/null; then KILLED="$KILLED ${1##*/}"; else KILL_FAILED="$KILL_FAILED ${1##*/}"; fi
}
# fence_stopped ID HOW FOR: steps 1-4 of the header, for worker ID.
fence_stopped() {
  local id="$1" slice="$CG/sbx.slice/sbx-$1.slice" d reason
  wlog stopped worker "$id" how "$2" forS "$3"
  # 1. The gate.
  rm -f "$STATE/ok"
  wlog gate_closed worker "$id"
  # 2. The VMs, then the worker.
  KILLED='' KILL_FAILED=''
  for d in "$slice"/pool-*; do
    [[ -d "$d" && "${d##*/}" =~ ^pool-[0-9]+$ ]] || continue
    kill_cg "$d"
  done
  kill_cg "$slice/sbx-worker@$id.service"
  if [[ -n "$KILL_FAILED" ]]; then
    wlog killed worker "$id" cgroups "${KILLED# }" failed "${KILL_FAILED# }" why 'no cgroup.kill, or the write failed: the recovery stops the unit'
  else
    wlog killed worker "$id" cgroups "${KILLED# }"
  fi
  # 3. The cut, in the background: a umount -f stuck on a dead mount holds nothing of this loop's.
  local cut_pid=''
  read_mount
  if [[ -n "$MP" ]]; then
    (exec </dev/null >/dev/null 2>&1; umount -f "$MP") &
    cut_pid=$!
    wlog cut worker "$id" point "$MP" dev "$MAJMIN" pid "$cut_pid" how 'umount -f, started in the background: the recovery waits for it, cuts again and reports'
  else
    wlog cut worker "$id" why "no network mount holds $SBX_SHARED: nothing to cut" fstype "$FSTYPE"
  fi
  # 4. The request, whole under a name recover-* does not match, then renamed.
  reason="worker_stopped: $id ($2) for $3 s"
  jq -nc --arg w "$id" --arg r "$reason" --argjson at "$(date +%s)" --arg p "$cut_pid" \
    '{worker: $w, reason: $r, at: $at} + (if $p == "" then {} else {cutPid: ($p | tonumber)} end)' >"$STATE/.recover-watch-$id.$$.tmp"
  mv -f "$STATE/.recover-watch-$id.$$.tmp" "$STATE/recover-watch-$id"
  wlog request worker "$id" request "$STATE/recover-watch-$id" reason "$reason"
  : >"$STATE/.watch-acted-$id"
}
# uptime_cs: /proc/uptime in hundredths of a second (monotonic: a wall clock stepped back or forward
# moves no stop's count), into UP; false when it does not read.
uptime_cs() {
  local up='' i f
  read -r up _ 2>/dev/null <"$SYS/proc/uptime" || true
  [[ "$up" =~ ^[0-9]{1,12}(\.[0-9]+)?$ ]] || return 1
  i="${up%%.*}" f="${up#"$i"}"
  f="${f#.}00"
  UP=$((10#$i * 100 + 10#${f:0:2}))
}
# watch_worker ID NOW: one look at worker ID, NOW the pass's uptime_cs. Its stop's first sight is
# WS_<id>, the unarmed line said for it WU_<id> (ids are shell names: shared_workers).
watch_worker() {
  local id="$1" sv="WS_$1" uv="WU_$1" how since n
  if [[ -e "$STATE/.watch-acted-$id" ]]; then
    populated "$CG/sbx.slice/sbx-$id.slice" || { rm -f "$STATE/.watch-acted-$id"; unset "$sv" "$uv"; }
    return 0
  fi
  how="$(stopped_how "$id")"
  if [[ -z "$how" ]]; then
    unset "$sv" "$uv"
    return 0
  fi
  since="${!sv:-}"
  if [[ -z "$since" ]]; then
    printf -v "$sv" '%s' "$2"
    return 0
  fi
  # A full SBX_SHARED_STOPPED_S since the first sight, never less; n is in whole seconds.
  (($2 - since >= STOPPED_S * 100)) || return 0
  n=$((($2 - since) / 100))
  if [[ ! -f "$STATE/armed" || -L "$STATE/armed" ]]; then
    [[ -n "${!uv:-}" ]] ||
      wlog unarmed worker "$id" how "$how" forS "$n" why 'no recovery marker: no recovery runs on this host, so nothing is cut or killed'
    printf -v "$uv" 1
    return 0
  fi
  fence_stopped "$id" "$how" "$n"
}
watch() {
  local ticks=0 max="${SBX_SHARED_WATCH_TICKS:-}" id seen tracked='' UP=''
  [[ -z "$max" || "$max" =~ ^[1-9][0-9]{0,8}$ ]] || refuse "SBX_SHARED_WATCH_TICKS='$max' must be a whole number, at least 1"
  uptime_cs || refuse "$SYS/proc/uptime does not read: the watch times a stop on it"
  wlog start stoppedS "$STOPPED_S" boundS "$BOUND_S"
  while :; do
    uptime_cs || refuse "$SYS/proc/uptime does not read: the watch times a stop on it"
    seen=' '
    while IFS= read -r id; do
      seen="$seen$id "
      watch_worker "$id" "$UP"
    done < <(shared_workers)
    # A worker no longer shared (or gone) starts afresh if it comes back.
    for id in $tracked; do [[ "$seen" == *" $id "* ]] || unset "WS_$id" "WU_$id"; done
    tracked="$seen"
    # The heartbeat, once the pass is done (the agent reads it: see the header).
    printf '{"at":%s,"stopWatchS":%s}\n' "$(date +%s)" "$BOUND_S" >"$STATE/.watch.beat.$$.tmp"
    mv -f "$STATE/.watch.beat.$$.tmp" "$STATE/watch.beat"
    ticks=$((ticks + 1))
    [[ -z "$max" ]] || ((ticks < max)) || break
    sleep 1
  done
}

"$MODE"
exit 0
