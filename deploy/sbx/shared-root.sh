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
#
# The state is one file in SBX_SHARED_STATE (default /run/sbx/shared, tmpfs: a reboot clears it):
# ok (the gate: the shared workers' units start only while it exists), recovering, stale (a reboot
# is the way out) or unreachable, each holding {"since":<epoch s>,"reason":"..."}. No file is
# `unknown`, as is a host without SBX_SHARED.
#
# recover, in this order (each step one JSON line, {"sharedRoot":<step>,...}):
#   1. close the gate: remove ok, then write recovering (its reason from the requests);
#   2. cut: `umount -f` of the mount that holds SBX_SHARED (found in mountinfo; its maj:min noted).
#      Its MNT_FORCE abort runs whatever umount answers: 32 (busy, files are still open) is the abort
#      sent, not a failure (Task 8: the stuck calls returned within 2 s). Nothing mounted: no cut;
#   3. stop the writers, without blocking: every shared worker (its env file in
#      $SBX_ENV_DIR/workers says SH_WORKSPACE_SHARED=1), and sbx-host-agent.service when a --once run
#      holds $SBX_SRV/.dist.lock (its publish writes the shared root);
#   4. wait up to SBX_SHARED_STALE_S (default 60, 0-600) for their cgroups (the worker's slice
#      sbx.slice/sbx-<id>.slice, which holds its VMs too) to say `populated 0`. The wait reads only
#      cgroup files: a stat of a dead mount could hang this script too. A process left at the bound
#      is `stale`, `processes_left: <units>`, and recovery stops;
#   5. detach: `umount -l` every mount of the old maj:min (jail binds first, the root last). The
#      number is used only here, before anything new is mounted: the kernel reuses a freed anonymous
#      device number, so a good fresh mount can have the same one (Task 8: 0:947, twice);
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
#        gate). A failed mount: `unreachable`, mount_failed;
#   7. probe: write, fsync and read back $SBX_SHARED/.probe-<SBX_HOST_ID>-agent, in the background,
#      abandoned after SBX_SHARED_PROBE_S (default 10, 0-3600) and never waited on past that (a probe
#      stuck on a dead mount is never killable). A failure is `stale`, probe_failed: the fresh mount
#      does not write. A late fsync result is never trusted (§6.7);
#   8. remove every request (all concern the old mount: no shared worker runs between the gate's
#      close and its open), then write ok, last.
# Every way out removes the requests, so the path unit does not fire again on the same ones. On a
# root already `stale`, recover changes nothing but that.
#
# check (in the agent's private mount namespace: it never mounts or unmounts, it asks the recovery
# unit to):
#   - ok, stale: nothing. recovering: nothing while the recovery unit runs or a request waits;
#     otherwise a recovery died, and the state is recomputed as for no state;
#   - no state, unreachable (or a dead recovery): the probe passes on a mounted root: ok. Otherwise,
#     while a shared worker's slice is still populated, nothing (its own fence ends it). With none:
#     `unreachable` (not_mounted or probe_failed; no_mount_config with neither the script nor
#     SBX_SHARED_FSTAB), and with a mount config a request, recover-agent-check, at most once per
#     SBX_SHARED_RETRY_S (default 60, 0-3600): recover then cuts what is left, mounts and probes.
#
# SBX_SHARED_FSTAB (optional) names the operator's fstab file: mode 0600, owned by the running user
# (root, in the unit), exactly one entry, of type ceph, nfs or nfs4, whose mount point holds
# SBX_SHARED (and is the mount that holds it, when one does). Anything else is a bad setting.
#
# Exit 0 whatever recover or check found (it is in the state file and the log); 2 for a bad setting
# or mode. Never prints the key: the fstab's fields read here are its mount point and type.
# Test seams: SBX_SHARED_STATE, SBX_SYS_ROOT (default /: /proc/self/mountinfo, /sys/fs/cgroup),
# SBX_MOUNT_SCRIPT, and umount, mount, systemctl, flock, dd and sleep on PATH. Bash 3.2-clean.
set -euo pipefail
export LC_ALL=C

PLAIN_PATH_RE='^/[A-Za-z0-9._/-]*[A-Za-z0-9._-]$'
HOST_ID_RE='^[a-z0-9][a-z0-9-]{0,30}$'
SECS_RE='^(0|[1-9][0-9]{0,2})$'
CUT_BOUND_S=30   # umount -f; Task 8: 3-11 ms
MOUNT_BOUND_S=120 # a mount of an unreachable cluster fails at the client's mount_timeout (60 s)

say() { printf '%s\n' "$*"; }
refuse() { echo "sbx-shared-root: $*" >&2; exit 2; }
# log STEP [KEY VALUE]...: one JSON line, {"sharedRoot":STEP,KEY:VALUE,...}.
log() {
  local a=(--arg sharedRoot "$1")
  shift
  while (($# >= 2)); do a+=(--arg "$1" "$2"); shift 2; done
  jq -nc "${a[@]}" '$ARGS.named'
}

# bounded SECS CMD...: CMD under timeout when this host has it (GNU coreutils), else as it is.
bounded() {
  local s="$1"
  shift
  if command -v timeout >/dev/null; then timeout -k 5 "$s" "$@"; else "$@"; fi
}

mode_owner() { stat -c '%a %u' "$1" 2>/dev/null || stat -f '%Lp %u' "$1"; }
env_value() { (grep -E "^$1=" "$2" 2>/dev/null || true) | tail -1 | cut -d= -f2-; }

MODE="${1:-}"
[[ $# -le 1 ]] || refuse "usage: sbx-shared-root.sh recover|check|status"
case "$MODE" in recover | check | status) ;; *) refuse "usage: sbx-shared-root.sh recover|check|status" ;; esac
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

# --- settings (recover, check) ----------------------------------------------------------------------
if [[ -z "${SBX_SHARED:-}" ]]; then
  # The feature is off: nothing to recover. A request (none should exist) is dropped, so the path
  # unit does not fire again.
  [[ "$MODE" != recover ]] || rm -f "$STATE"/recover-*
  log off why 'SBX_SHARED is unset'
  exit 0
fi
[[ "$SBX_SHARED" =~ $PLAIN_PATH_RE ]] || refuse "SBX_SHARED='$SBX_SHARED' must be a plain absolute path"
[[ "${SBX_HOST_ID:-}" =~ $HOST_ID_RE ]] || refuse "SBX_HOST_ID must match $HOST_ID_RE"
STALE_S="${SBX_SHARED_STALE_S:-60}" PROBE_S="${SBX_SHARED_PROBE_S:-10}" RETRY_S="${SBX_SHARED_RETRY_S:-60}"
[[ "$STALE_S" =~ $SECS_RE ]] && ((STALE_S <= 600)) || refuse 'SBX_SHARED_STALE_S must be whole seconds, 0 to 600, without a leading zero'
for v in PROBE_S RETRY_S; do
  [[ "${!v}" =~ ^(0|[1-9][0-9]{0,3})$ ]] && ((${!v} <= 3600)) || refuse "SBX_SHARED_$v must be whole seconds, 0 to 3600, without a leading zero"
done
ENV_DIR="${SBX_ENV_DIR:-/etc/sbx}" SRV="${SBX_SRV:-/srv/sbx}"
MOUNT_SCRIPT="${SBX_MOUNT_SCRIPT:-/usr/local/libexec/sbx-mount-ceph.sh}"
NET_RE='^(ceph|nfs|nfs4)$'

# holds POINT: POINT is SBX_SHARED or a directory above it.
holds() { [[ "$1" == / || "$SBX_SHARED" == "$1" || "$SBX_SHARED" == "$1"/* ]]; }

# read_mount: MP, MAJMIN and FSTYPE of the mount that holds SBX_SHARED (the longest point that holds
# it; of two at one point, the later, which is on top), from mountinfo. MP and MAJMIN are empty
# unless that mount is a network filesystem other than /: the shared root is then not mounted. Reads
# /proc only, never the mount itself.
MP='' MAJMIN='' FSTYPE=''
read_mount() {
  local line mm pt rest best=-1 bp='' bmm='' bt=''
  MP='' MAJMIN='' FSTYPE=''
  [[ -r "$SYS/proc/self/mountinfo" ]] || return 0
  while IFS= read -r line; do
    read -r _ _ mm _ pt _ <<<"$line"
    holds "$pt" || continue
    rest="${line#* - }"
    ((${#pt} >= best)) || continue
    best=${#pt} bp="$pt" bmm="$mm" bt="${rest%% *}"
  done <"$SYS/proc/self/mountinfo"
  FSTYPE="$bt"
  [[ "$bt" =~ $NET_RE && "$bp" != / ]] || return 0
  MP="$bp" MAJMIN="$bmm"
}

# The operator's fstab (D10): checked before anything is cut. FSTAB_MP is its mount point.
FSTAB="${SBX_SHARED_FSTAB:-}" FSTAB_MP=''
if [[ -n "$FSTAB" ]]; then
  [[ "$FSTAB" =~ $PLAIN_PATH_RE && -f "$FSTAB" ]] || refuse "SBX_SHARED_FSTAB='$FSTAB' must name a file by a plain absolute path"
  [[ "$(mode_owner "$FSTAB")" == "600 $(id -u)" ]] || refuse "SBX_SHARED_FSTAB ($FSTAB) must be mode 0600 and owned by the running user"
  read -r n FSTAB_MP t < <(awk '!/^[[:space:]]*(#|$)/ { n++; mp = $2; t = $3 } END { print n + 0, mp, t }' "$FSTAB")
  [[ "$n" == 1 ]] || refuse "SBX_SHARED_FSTAB ($FSTAB) must hold exactly one entry (it holds $n)"
  [[ "$t" =~ $NET_RE ]] || refuse "SBX_SHARED_FSTAB ($FSTAB): the entry's type must be ceph, nfs or nfs4"
  [[ "$FSTAB_MP" =~ $PLAIN_PATH_RE && "$FSTAB_MP" != / ]] && holds "$FSTAB_MP" ||
    refuse "SBX_SHARED_FSTAB ($FSTAB): the entry's mount point must hold SBX_SHARED ($SBX_SHARED)"
  read_mount
  [[ -z "$MP" || "$MP" == "$FSTAB_MP" ]] ||
    refuse "SBX_SHARED_FSTAB ($FSTAB): the entry's mount point ($FSTAB_MP) is not the mount that holds SBX_SHARED ($MP)"
fi

mkdir -p "$STATE"

# set_state STATE REASON: STATE's file, then the others removed. Every state but ok closes the gate
# first; ok is written before recovering goes, so the gate is the last thing written. The since of a
# state that already holds is kept.
set_state() {
  local s="$1" since tmp o
  since="$(date +%s)"
  if [[ -f "$STATE/$s" ]]; then
    o="$(jq -r '.since | numbers' "$STATE/$s" 2>/dev/null || true)"
    [[ ! "$o" =~ ^[0-9]+$ ]] || since="$o"
  fi
  [[ "$s" == ok ]] || rm -f "$STATE/ok"
  tmp="$(mktemp "$STATE/.state.XXXXXX")"
  jq -nc --argjson since "$since" --arg reason "$2" '{since: $since, reason: $reason}' >"$tmp"
  chmod 0644 "$tmp"
  mv -f "$tmp" "$STATE/$s"
  for o in $STATES; do [[ "$o" == "$s" ]] || rm -f "$STATE/$o"; done
  log "$s" reason "$2"
}

requests() { local f; for f in "$STATE"/recover-*; do [[ ! -e "$f" ]] || printf '%s\n' "$f"; done; }
drop_requests() { rm -f "$STATE"/recover-*; }

# The shared workers: one id a line.
shared_workers() {
  local f id
  for f in "$ENV_DIR"/workers/*.env; do
    [[ -f "$f" ]] || continue
    id="${f##*/}"
    id="${id%.env}"
    [[ "$id" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || continue
    [[ "$(env_value SH_WORKSPACE_SHARED "$f")" == 1 ]] && printf '%s\n' "$id"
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

# probe: write, fsync and read back the probe file under SBX_SHARED, abandoned at PROBE_S. The probe
# runs in the background with no fd of this script's but its answer pipe, so a probe stuck on a dead
# mount holds neither this run's output nor its locks; nothing waits on it past the bound.
probe() {
  local f="$SBX_SHARED/.probe-$SBX_HOST_ID-agent" want fifo ans=''
  want="probe $SBX_HOST_ID $(date +%s) $$"
  fifo="$STATE/.probe.$$"
  rm -f "$fifo"
  mkfifo -m 0600 "$fifo"
  exec 8<>"$fifo"
  rm -f "$fifo"
  (
    exec 9>&- </dev/null >/dev/null 2>&1
    rc=0
    { printf '%s\n' "$want" | dd of="$f" conv=fsync status=none && [[ "$(cat "$f")" == "$want" ]] && rm -f "$f"; } || rc=1
    echo "done $rc" >&8
  ) &
  read -r -t "$PROBE_S" -u 8 ans || true
  exec 8>&-
  [[ "$ans" == 'done 0' ]]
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
    bounded "$MOUNT_BOUND_S" "$MOUNT_SCRIPT" </dev/null >"$STATE/.mount.out" 2>&1 || rc=$?
  elif [[ -n "$FSTAB" ]]; then
    how="fstab $FSTAB"
    bounded "$MOUNT_BOUND_S" mount -i -T "$FSTAB" -o noshare "$FSTAB_MP" </dev/null >"$STATE/.mount.out" 2>&1 || rc=$?
  else
    WHY='no_mount_config: no mount script and no SBX_SHARED_FSTAB'
    return 1
  fi
  log mount how "$how" rc "$rc" said "$(tr '\n' ' ' <"$STATE/.mount.out" | cut -c1-300)"
  rm -f "$STATE/.mount.out"
  if ((rc != 0)); then
    WHY="mount_failed: exit $rc ($how)"
    return 1
  fi
  read_mount
  [[ -n "$MP" ]] || { WHY="mount_failed: $how returned 0 and SBX_SHARED is still on no network mount"; return 1; }
}

# --- recover ----------------------------------------------------------------------------------------
recover() {
  local s reasons='' f r units=() cgs=() id rc left i polls detach=() pt mm line

  exec 9>"$STATE/.lock"
  flock 9
  s="$(current_state)"
  if [[ "$s" == stale ]]; then
    drop_requests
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
  local old_mp="$MP" old_mm="$MAJMIN"
  if [[ -n "$old_mp" ]]; then
    rc=0
    bounded "$CUT_BOUND_S" umount -f "$old_mp" </dev/null >/dev/null 2>&1 || rc=$?
    # 0: nothing was open, it is unmounted. 32 (busy): the abort was sent and the mount stays until
    # its holders end (step 5). Anything else: logged; the steps below are the same.
    log cut point "$old_mp" dev "$old_mm" rc "$rc"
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

  # 4. The wait, polling every 0.1 s, bounded by STALE_S.
  polls=$((STALE_S * 10))
  while :; do
    left=''
    for ((i = 0; i < ${#cgs[@]}; i++)); do
      populated "${cgs[$i]}" && left="$left ${units[$i]}"
    done
    left="${left# }"
    [[ -n "$left" ]] || break
    if ((polls <= 0)); then
      drop_requests
      set_state stale "processes_left: $left"
      return 0
    fi
    polls=$((polls - 1))
    sleep 0.1
  done
  log wait why 'every writer has ended'

  # 5. Detach what is left of the old superblock: its every mount, the latest (deepest) first.
  if [[ -n "$old_mm" && -r "$SYS/proc/self/mountinfo" ]]; then
    while IFS= read -r line; do
      read -r _ _ mm _ pt _ <<<"$line"
      [[ "$mm" == "$old_mm" ]] && detach=("$pt" ${detach[@]+"${detach[@]}"})
    done <"$SYS/proc/self/mountinfo"
    for pt in ${detach[@]+"${detach[@]}"}; do
      rc=0
      umount -l "$pt" </dev/null >/dev/null 2>&1 || rc=$?
      log detach point "$pt" dev "$old_mm" rc "$rc"
    done
  fi

  # 6. Mount, unless the provisioner did first.
  read_mount
  if [[ -n "$MP" ]]; then
    log mount how 'already mounted (the provisioner?): accepted only by the probe' point "$MP"
  elif ! mount_root; then
    drop_requests
    set_state unreachable "$WHY"
    date +%s >"$STATE/.retry"
    return 0
  fi

  # 7. The probe decides.
  if ! probe; then
    drop_requests
    set_state stale "probe_failed: the fresh mount at $MP did not write, fsync and read back within ${PROBE_S}s"
    return 0
  fi

  # 8. The gate opens, last.
  drop_requests
  set_state ok ''
}

# --- check ------------------------------------------------------------------------------------------
check() {
  local s why last now
  exec 9>"$STATE/.lock"
  flock -n 9 || { log check why 'a recovery runs'; return 0; }
  s="$(current_state)"
  case "$s" in
  ok | stale) log check state "$s"; return 0 ;;
  recovering)
    if [[ -n "$(requests)" ]] || [[ "$(systemctl is-active sbx-shared-recover.service 2>/dev/null || true)" =~ ^(active|activating|reloading|deactivating)$ ]]; then
      log check state recovering
      return 0
    fi
    log check why 'recovering with no request and no recovery running: a recovery died; recomputed'
    ;;
  esac
  read_mount
  if [[ -n "$MP" ]] && probe; then
    set_state ok ''
    return 0
  fi
  if [[ -n "$MP" ]]; then why="probe_failed: the mount at $MP did not write, fsync and read back within ${PROBE_S}s"; else why="not_mounted: no network mount holds $SBX_SHARED"; fi
  if [[ -n "$(shared_left)" ]]; then
    log check why "$why; a shared worker still runs ($(shared_left)): left to its own fence"
    return 0
  fi
  if [[ ! -e "$MOUNT_SCRIPT" && -z "$FSTAB" ]]; then
    set_state unreachable "no_mount_config: $why"
    return 0
  fi
  set_state unreachable "$why"
  now="$(date +%s)"
  last="$(cat "$STATE/.retry" 2>/dev/null || true)"
  [[ "$last" =~ ^[0-9]+$ ]] || last=0
  if ((now - last >= RETRY_S)); then
    echo "$now" >"$STATE/.retry"
    jq -nc --arg r "check: $why" --argjson at "$now" '{worker: "", reason: $r, at: $at}' >"$STATE/recover-agent-check"
    log check why 'a recovery is asked for' request "$STATE/recover-agent-check"
  fi
}

"$MODE"
exit 0
