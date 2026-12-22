#!/usr/bin/env bash
# deploy/microvm/tests/build-snapshot.test.sh
#
# Cluster-free, KVM-free tests for build-snapshot.sh. The script itself needs /dev/kvm
# and cannot run on every PR -- but its CONTRACT can rot silently, and a rotted
# contract produces a snapshot the worker then refuses at start (or worse, accepts):
#
#   - the manifest must carry the five fields vmpool.LoadManifest requires, or every
#     worker on the fleet fails its startup verification at once.
#   - the snapshot must be built on the target instance type (spec §2.4: restore
#     requires identical hardware), so the script must RECORD the type rather than
#     leaving it blank.
#   - the artifact must be root-owned and read-only (spec §5.5): only a 64-bit CRC
#     guards the state file and the VMM trusts these files.
#   - the agent must be static (CGO_ENABLED=0): the rootfs is minimal and a dynamic
#     agent would need a libc the image may not carry.
#
# Run: bash deploy/microvm/tests/build-snapshot.test.sh
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCRIPT="$DIR/build-snapshot.sh"
# Every run of the script here is kept off the host's systemd (#1124): a Linux test host has a real
# systemd-run and systemctl, systemd as PID 1, and may run as root, so the build's scope re-exec
# would reach them. The tests that exercise the scope name their own fakes.
export BUILD_VM_SYSTEMD_RUN="$DIR/tests/.no-such-systemd-run" BUILD_VM_SYSTEMCTL="$DIR/tests/.no-such-systemctl"
export BUILD_VM_SYSTEMD_DIR="$DIR/tests/.no-such-systemd-dir"
# Nor the host's mount table or umount (#1124): a run's removal of its stage reads the mount table
# for leftover jail mounts and unmounts them. The tests that exercise that name their own fakes.
export BUILD_VM_MOUNTINFO="$DIR/tests/.no-such-mountinfo" BUILD_VM_UMOUNT="$DIR/tests/.no-such-umount"
unset SBX_BUILD_IN_SCOPE
fails=0
# check also records a failure in $FAILED_LOG: a check run inside a `( ... )` or `$( ... )` subshell
# increments only the subshell's copy of fails, so the counter alone would lose it (on every bash).
# The verdict at the end takes the record when it holds more failures than the counter.
FAILED_LOG="$(mktemp)"
check() { if [ "$2" = "$3" ]; then echo "  ok: $1"; else
  echo "  FAIL: $1 (want '$3', got '$2')"
  fails=$((fails + 1))
  echo "$1" >>"$FAILED_LOG"
fi; }

echo "== the script exists and is shellcheck-clean"
check "build-snapshot.sh present" "$([ -f "$SCRIPT" ] && echo yes || echo no)" "yes"
if command -v shellcheck >/dev/null; then
  shellcheck "$SCRIPT" && check "shellcheck" "$?" "0"
fi

echo "== the golden rootfs is attached READ-ONLY, and the kernel is told to mount it ro"
# Defect 11: the launcher HARDLINKS this snapshot's rootfs into every VM's jail (one shared
# inode), so a writable root device means the guest mutates the golden snapshot itself.
# Measured on the rig: an Exec whose command was literally `true` changed the rootfs hash,
# because mounting ext4 rw rewrites the superblock's mount count and last-mount time. The
# snapshot then failed its own Manifest.Verify and microvm-worker refused to start.
#
# Both halves are asserted, because either alone is insufficient: is_read_only without `ro`
# makes the kernel attempt a rw mount of a read-only device (an early boot failure), and
# `ro` without is_read_only leaves the device writable to anything that remounts.
check "the rootfs drive is is_read_only:true" \
  "$(grep -c '\\"drive_id\\":\\"rootfs\\".*\\"is_read_only\\":true' "$SCRIPT")" "1"
check "the rootfs drive is NOT is_read_only:false anywhere" \
  "$(grep -c '\\"drive_id\\":\\"rootfs\\".*\\"is_read_only\\":false' "$SCRIPT")" "0"
check "boot_args tell the kernel to mount root ro" \
  "$([ "$(grep -c 'boot_args.*[^a-z]ro[^a-z]' "$SCRIPT")" -ge 1 ] && echo yes || echo no)" "yes"
# The workspace drive must stay WRITABLE -- it is the one place a run is supposed to write,
# and making it read-only too would be a plausible over-correction of the above.
check "the workspace drive stays writable" \
  "$(grep -c '\\"drive_id\\":\\"workspace\\".*\\"is_read_only\\":false' "$SCRIPT")" "1"

echo "== it refuses to run without the inputs it cannot invent"
for missing in --kernel --rootfs --agent --image; do
  out=$(bash "$SCRIPT" 2>&1)
  case "$out" in *"$missing"*) ok=yes ;; *) ok=no ;; esac
  check "usage names $missing" "$ok" "yes"
done

echo "== it records the instance type rather than leaving it blank"
# Matches the exact manifest field, not the bare substring "instance_type" --
# fix-round-2 item C added detect_host_instance_type/ec2_instance_type, which
# contain that substring too and would otherwise inflate a plain occurrence count.
check "instance-type reaches the manifest" \
  "$([ "$(grep -cF '"instance_type": "$INSTANCE_TYPE"' "$SCRIPT")" -ge 1 ] && echo yes || echo no)" "yes"

echo "== fix-round-2 item C: --instance-type is an auto-detected override, not a required input"
check "--instance-type is optional in usage (bracketed)" \
  "$([ "$(grep -c '\[--instance-type TYPE\]' "$SCRIPT")" -ge 1 ] && echo yes || echo no)" "yes"
check "detect_host_instance_type helper exists" \
  "$([ "$(grep -c 'detect_host_instance_type()' "$SCRIPT")" -ge 1 ] && echo yes || echo no)" "yes"
check "required-args check no longer ORs in INSTANCE_TYPE" \
  "$(grep -cF -- 'IMAGE" ] || [ -z "$INSTANCE_TYPE" ]' "$SCRIPT")" "0"
out=$(bash "$SCRIPT" --kernel /nonexistent --rootfs /nonexistent --agent /nonexistent --image test 2>&1)
case "$out" in
  *"restore requires identical hardware and software"*) ok=no ;;
  *) ok=yes ;;
esac
check "running with only kernel/rootfs/agent/image (no --instance-type) does not hit usage" "$ok" "yes"
# main() calls require_root before preflight, so non-root CI stops there instead
# of reaching the /dev/kvm check -- either message proves arg validation was
# passed (usage() exits 2 with the text above; both of these exit 1).
case "$out" in
  *"must run as root"* | *"/dev/kvm is not present"*) ok=yes ;;
  *) ok=no ;;
esac
check "it proceeds past arg validation (into require_root/preflight) instead" "$ok" "yes"

echo "== the artifact is made read-only and root-owned"
check "chmod 0444 on the snapshot files" \
  "$([ "$(grep -c 'chmod .*444' "$SCRIPT")" -ge 1 ] && echo yes || echo no)" "yes"
check "chown root on the snapshot dir" \
  "$([ "$(grep -c 'chown .*root' "$SCRIPT")" -ge 1 ] && echo yes || echo no)" "yes"

echo "== the guest agent is built static"
check "CGO_ENABLED=0" "$([ "$(grep -c 'CGO_ENABLED=0' "$SCRIPT")" -ge 1 ] && echo yes || echo no)" "yes"

echo "== nothing secret can enter the snapshot (spec §5.2's invariant)"
check "no SANDBOX_TOKEN in the build" \
  "$(grep -c 'SANDBOX_TOKEN' "$SCRIPT")" "0"
check "swap/cgroup preflight is present" \
  "$([ "$(grep -c 'cgroup' "$SCRIPT")" -ge 1 ] && echo yes || echo no)" "yes"

echo "== fix-round: rootfs/vmstate/memfile paths are jail-relative, not the ephemeral \$STAGE (items 1, 9)"
check "no path_on_host under \$STAGE (item 1)" \
  "$(grep -cF 'path_on_host\":\"$STAGE' "$SCRIPT")" "0"
check "firecracker rootfs drive path is jail-relative /rootfs" \
  "$([ "$(grep -cF 'path_on_host\":\"/rootfs\"' "$SCRIPT")" -ge 1 ] && echo yes || echo no)" "yes"
check "cloud-hypervisor --disk path is jail-relative /rootfs (item 9)" \
  "$([ "$(grep -cF -- '--disk "path=/rootfs' "$SCRIPT")" -ge 1 ] && echo yes || echo no)" "yes"
check "no snapshot_path/mem_file_path under \$OUT at restore time (item 9 corollary)" \
  "$(grep -cE 'snapshot_path\\":\\"\$OUT|mem_file_path\\":\\"\$OUT' "$SCRIPT")" "0"

echo "== fix-round: a workspace drive is provisioned for restored VMs (item 2)"
check "a workspace drive is configured" \
  "$([ "$(grep -c 'drive_id.*workspace\|/drives/workspace' "$SCRIPT")" -ge 1 ] && echo yes || echo no)" "yes"
check "ensure_workspace_image helper exists" \
  "$([ "$(grep -c 'ensure_workspace_image()' "$SCRIPT")" -ge 1 ] && echo yes || echo no)" "yes"

echo "== fix-round: every backgrounded VMM has stdin redirected (items 3, 10)"
check "count of backgrounded VMM launches equals count of </dev/null redirects" \
  "$(grep -c '&$' "$SCRIPT")" "$(grep -c '</dev/null' "$SCRIPT")"
check "at least four </dev/null redirects (build x2, verify x2)" \
  "$([ "$(grep -c '</dev/null' "$SCRIPT")" -ge 4 ] && echo yes || echo no)" "yes"

echo "== fix-round: every VMM API call is checked for failure (item 4)"
check "require_root helper exists" \
  "$([ "$(grep -c 'require_root()' "$SCRIPT")" -ge 1 ] && echo yes || echo no)" "yes"
check "require_root is called from main" \
  "$([ "$(grep -c '^  require_root$' "$SCRIPT")" -ge 1 ] && echo yes || echo no)" "yes"
check "api_put helper (curl -s -S, status checked) exists" \
  "$([ "$(grep -c 'api_put()' "$SCRIPT")" -ge 1 ] && echo yes || echo no)" "yes"
check "no bare unchecked curl PUT calls remain" \
  "$(grep -c "curl -s --unix-socket" "$SCRIPT")" "0"

echo "== fix-round: cloud-hypervisor boots with a cmdline and a read-only rootfs (items 7, 8)"
check "--cmdline is passed to cloud-hypervisor" \
  "$([ "$(grep -c -- '--cmdline "console=ttyS0 root=/dev/vda rw reboot=k panic=1"' "$SCRIPT")" -ge 1 ] && echo yes || echo no)" "yes"
check "cloud-hypervisor rootfs disk is readonly=on" \
  "$([ "$(grep -c -- 'readonly=on' "$SCRIPT")" -ge 1 ] && echo yes || echo no)" "yes"

# Fix-round-2 item B: the old form of this check, `grep -c -- '--cmdline.*pci=off'
# "$SCRIPT"` == "0", was non-discriminating -- pre-fix there was no --cmdline flag
# at ALL, so the grep matched zero times before the fix too, and the check could
# never fail regardless of whether pci=off was actually kept out of the cmdline.
# Rewritten as one coupled assertion about the ACTUAL flag value: the cmdline must
# be present, must contain root=/dev/vda, and must NOT contain pci=off, all three
# together -- this genuinely fails against the pre-fix text (no --cmdline at all).
ch_cmdline="$(grep -oE -- '--cmdline "[^"]*"' "$SCRIPT" | head -n1)"
ok=no
if [ -n "$ch_cmdline" ]; then
  case "$ch_cmdline" in
    *'root=/dev/vda'*)
      case "$ch_cmdline" in
        *'pci=off'*) ok=no ;;
        *) ok=yes ;;
      esac
      ;;
  esac
fi
check "cloud-hypervisor cmdline is present, has root=/dev/vda, and omits pci=off" "$ok" "yes"

echo "== fix-round: cloud-hypervisor restore uses the vm.restore API, not a --restore flag (11th finding)"
check "no --restore CLI flag" \
  "$(grep -cF -- '--restore "' "$SCRIPT")" "0"
check "vm.restore API call is present" \
  "$([ "$(grep -c 'vm.restore' "$SCRIPT")" -ge 1 ] && echo yes || echo no)" "yes"
check "config.json is preserved for cloud-hypervisor restores (item 9 corollary)" \
  "$([ "$(grep -c 'ch-config.json' "$SCRIPT")" -ge 1 ] && echo yes || echo no)" "yes"

echo "== fix-round-2 item A: CLEANUP_JAIL is armed before jail_mount_dev runs"
# A failure between the mount and the arm upgrade (a failing mkfs.ext4, a
# cross-device ln, anything) used to leave only the original `rm -rf "$STAGE"`
# trap active, leaking the /dev/kvm and /dev/urandom bind mounts onto the host.
# Fix-round-7 item 2 replaced the four per-function dynamic `trap '...' EXIT`
# strings with one script-scope CLEANUP_JAIL variable read by a single
# cleanup_on_exit (see that function's own comment for why: an EXIT trap fires
# at PROCESS exit, not function return, and bash pops function locals before a
# mid-function failure's already-armed trap runs, so a trap that named a local
# by reference was never actually safe). The property this test guards --
# "the thing that lets cleanup unmount /dev is set up before the mount, not
# after" -- still has to hold; only the mechanism changed, so the assertion is
# rewritten around CLEANUP_JAIL="$jail" instead of a `trap` line.
#
# Fix-round-9: this arming sequence (CLEANUP_JAIL="$jail" then jail_mount_dev)
# no longer lives in each of the four functions -- it was retyped four times,
# which is exactly the shape of drift that produced fix-rounds 8 and 9's rig
# failures, so it was extracted into the single shared prepare_jail helper (see
# that function's own definition, next to jail_mount_dev). The property now
# needs to hold just once, of prepare_jail's own body, rather than once per
# VMM function; each function's OWN obligation is reduced to "call prepare_jail
# at all", asserted separately below (fix-round-9 section).
start=$(grep -n "^prepare_jail() {" "$SCRIPT" | head -n1 | cut -d: -f1)
ok=no
if [ -n "$start" ]; then
  end=$(awk -v s="$start" 'NR>s && /^}$/{print NR; exit}' "$SCRIPT")
  if [ -n "$end" ]; then
    arm_line=$(awk -v s="$start" -v e="$end" \
      'NR>=s && NR<=e && /CLEANUP_JAIL="\$jail"/{print NR; exit}' "$SCRIPT")
    mount_line=$(awk -v s="$start" -v e="$end" \
      'NR>=s && NR<=e && /jail_mount_dev "\$jail"/{print NR; exit}' "$SCRIPT")
    if [ -n "$arm_line" ] && [ -n "$mount_line" ] && [ "$arm_line" -lt "$mount_line" ]; then
      ok=yes
    fi
  fi
fi
check "prepare_jail sets CLEANUP_JAIL before jail_mount_dev (source order)" "$ok" "yes"

echo "== fix-round-3: guest_client.go is generated inside \$AGENT_SRC's module, not \$STAGE"
# Go's internal-package rule keys off the IMPORTING FILE's own directory, not the
# working directory: `cd "$AGENT_SRC" && go build .../$STAGE/guest_client.go` was
# illegal regardless of the cd, because $STAGE sits outside the module tree and
# guest_client.go imports remote-worker/internal/guestagent. A source-level
# assertion is legitimate and sufficient here (no live `go build` needed): the
# generated file's path must be under $AGENT_SRC, and never under $STAGE.
check "guest_client.go is written to a tmp_pkg variable, not directly under \$STAGE" \
  "$([ "$(grep -cF 'cat >"$tmp_pkg/guest_client.go"' "$SCRIPT")" -ge 1 ] && echo yes || echo no)" "yes"
check "tmp_pkg is rooted under \$AGENT_SRC (module root), not under \$STAGE" \
  "$([ "$(grep -cE 'tmp_pkg="\$AGENT_SRC/' "$SCRIPT")" -ge 1 ] && echo yes || echo no)" "yes"
check "guest_client.go is no longer written under \$STAGE" \
  "$(grep -cF 'cat >"$STAGE/guest_client.go"' "$SCRIPT")" "0"
check "go build no longer reads guest_client.go out of \$STAGE" \
  "$(grep -cF '"$STAGE/guest_client.go"' "$SCRIPT")" "0"

# The temp package directory must be dot-prefixed, or `go build ./...`, `go vet
# ./...` and `gofmt -l .` (which this repo's own checks run against remote-worker)
# would pick up a lingering one and fail in a way that looks unrelated to this
# script.
check "the temp package dir under \$AGENT_SRC is dot-prefixed" \
  "$([ "$(grep -cE 'AGENT_SRC/\.[A-Za-z]' "$SCRIPT")" -ge 1 ] && echo yes || echo no)" "yes"

# Same discipline as fix-round-2 item A for the /dev bind mounts: cleanup must
# be armed BEFORE the directory is created, not after, so a failure between
# mkdir and go build (or inside the heredoc) still removes it. Fix-round-7 item
# 2 replaced this function's own one-off `trap '...' EXIT` (which embedded its
# local $tmp_pkg literally at arm time -- safe on its own, but one more trap
# idiom alongside the genuinely unsafe pid-referencing ones elsewhere in the
# file) with the same script-scope CLEANUP_EXTRA_DIR read by cleanup_on_exit.
# Source-order check within write_guest_client's own body, the same technique
# used for item A, rewritten around CLEANUP_EXTRA_DIR="$tmp_pkg" instead of a
# `trap` line.
start=$(grep -n "^write_guest_client() {" "$SCRIPT" | head -n1 | cut -d: -f1)
ok=no
if [ -n "$start" ]; then
  end=$(awk -v s="$start" 'NR>s && /^}$/{print NR; exit}' "$SCRIPT")
  if [ -n "$end" ]; then
    arm_line=$(awk -v s="$start" -v e="$end" \
      'NR>=s && NR<=e && /CLEANUP_EXTRA_DIR="\$tmp_pkg"/{print NR; exit}' "$SCRIPT")
    mkdir_line=$(awk -v s="$start" -v e="$end" \
      'NR>=s && NR<=e && /mkdir -p "\$tmp_pkg"/{print NR; exit}' "$SCRIPT")
    if [ -n "$arm_line" ] && [ -n "$mkdir_line" ] && [ "$arm_line" -lt "$mkdir_line" ]; then
      ok=yes
    fi
  fi
fi
check "write_guest_client sets CLEANUP_EXTRA_DIR before mkdir (source order)" "$ok" "yes"

echo "== fix-round-4 item 1: init exports a PATH before execing the agent"
# The kernel hands init an essentially empty environment (no PATH at all). init
# itself never needed one (every command it runs is absolute), but the agent it
# execs resolves the commands IT runs (bash, python3, curl, ...) by name via
# exec.LookPath, and an unset PATH makes every one of those fail even though the
# binary is present in the image -- this is exactly the bug that panicked the
# guest ("exec: \"bash\": executable file not found in \$PATH"). Scope every
# check to the init heredoc itself (between the `cat >.../sbin/init <<'INIT'`
# line and the closing bare `INIT` line), not the outer build script, so this
# can't accidentally pass by matching unrelated text elsewhere.
init_start=$(grep -nF 'cat >"$STAGE/rootfs-tree/sbin/init" <<'"'"'INIT'"'"'' "$SCRIPT" | head -n1 | cut -d: -f1)
init_end=""
if [ -n "$init_start" ]; then
  init_end=$(awk -v s="$init_start" 'NR>s && /^INIT$/{print NR; exit}' "$SCRIPT")
fi
ok=no
path_line=""
exec_line=""
if [ -n "$init_start" ] && [ -n "$init_end" ]; then
  path_line=$(awk -v s="$init_start" -v e="$init_end" \
    'NR>=s && NR<=e && /^export PATH=/{print NR; exit}' "$SCRIPT")
  exec_line=$(awk -v s="$init_start" -v e="$init_end" \
    'NR>=s && NR<=e && /^exec \/usr\/local\/bin\/agent/{print NR; exit}' "$SCRIPT")
  [ -n "$path_line" ] && ok=yes
fi
check "init exports a PATH" "$ok" "yes"

ok=no
if [ -n "$path_line" ]; then
  path_text=$(sed -n "${path_line}p" "$SCRIPT")
  case "$path_text" in
    *:/usr/bin:* | *:/usr/bin)
      case "$path_text" in
        *:/bin:* | *:/bin) ok=yes ;;
      esac
      ;;
  esac
fi
check "init's PATH covers both /usr/bin and /bin (merged-\$usr and split trees)" "$ok" "yes"

ok=no
if [ -n "$path_line" ] && [ -n "$exec_line" ] && [ "$path_line" -lt "$exec_line" ]; then
  ok=yes
fi
check "init's PATH export precedes the agent exec (source order)" "$ok" "yes"

ok=no
if [ -n "$init_start" ] && [ -n "$init_end" ]; then
  exec_check_line=$(awk -v s="$init_start" -v e="$init_end" \
    'NR>=s && NR<=e && /-x \/usr\/local\/bin\/agent/{print NR; exit}' "$SCRIPT")
  if [ -n "$exec_check_line" ] && [ -n "$exec_line" ] && [ "$exec_check_line" -lt "$exec_line" ]; then
    ok=yes
  fi
fi
check "init fails loudly if the agent binary is missing/non-executable, before exec" "$ok" "yes"

echo "== fix-round-4 item 2 (extracted in fix-round-11): a failed wait_for_agent preserves the guest console log"
# wait_for_agent's timeout path used to just print a generic timeout message and
# exit 1 -- and the EXIT trap then deletes \$STAGE, which is where the console
# log (the only artifact that explains a guest boot failure) lives. The failure
# most likely to occur on a new host was erasing its own diagnosis. A
# source-level assertion that the timeout path references and preserves
# \$console_log is legitimate and sufficient here (no live VMM needed).
#
# Fix-round-11: this save/tail logic moved out of wait_for_agent's own body
# and into a new shared helper, save_and_print_console_log, so that
# wait_for_socket's timeout path (below) could reuse it rather than
# reimplementing it a second time. These checks now look inside the helper's
# body, not wait_for_agent's.
sapcl_start=$(grep -n "^save_and_print_console_log() {" "$SCRIPT" | head -n1 | cut -d: -f1)
check "save_and_print_console_log helper exists" \
  "$([ -n "$sapcl_start" ] && echo yes || echo no)" "yes"

ok=no
if [ -n "$sapcl_start" ]; then
  sapcl_end=$(awk -v s="$sapcl_start" 'NR>s && /^}$/{print NR; exit}' "$SCRIPT")
  if [ -n "$sapcl_end" ]; then
    save_line=$(awk -v s="$sapcl_start" -v e="$sapcl_end" \
      'NR>=s && NR<=e && /cp "\$console_log"/{print NR; exit}' "$SCRIPT")
    excerpt_line=$(awk -v s="$sapcl_start" -v e="$sapcl_end" \
      'NR>=s && NR<=e && /tail -n [0-9]+ "\$console_log"/{print NR; exit}' "$SCRIPT")
    if [ -n "$save_line" ] && [ -n "$excerpt_line" ]; then
      ok=yes
    fi
  fi
fi
check "save_and_print_console_log saves the console log and prints an excerpt" "$ok" "yes"

ok=no
if [ -n "$sapcl_start" ]; then
  sapcl_end=$(awk -v s="$sapcl_start" 'NR>s && /^}$/{print NR; exit}' "$SCRIPT")
  if [ -n "$sapcl_end" ]; then
    saved_var_line=$(awk -v s="$sapcl_start" -v e="$sapcl_end" \
      'NR>=s && NR<=e && /saved_console=/{print NR; exit}' "$SCRIPT")
    if [ -n "$saved_var_line" ]; then
      saved_var_text=$(sed -n "${saved_var_line}p" "$SCRIPT")
      case "$saved_var_text" in
        *'$STAGE'*) ok=no ;;
        *) ok=yes ;;
      esac
    fi
  fi
fi
check "the saved console-log path is outside \$STAGE (survives the EXIT trap)" "$ok" "yes"

# wait_for_agent itself must not have regressed to inlining this logic again
# (that would silently reintroduce fix-round-11's exact "second copy" problem)
# -- it must instead call the shared helper, strictly before its own timeout
# message and exit.
wfa_start=$(grep -n "^wait_for_agent() {" "$SCRIPT" | head -n1 | cut -d: -f1)
ok=no
if [ -n "$wfa_start" ]; then
  wfa_end=$(awk -v s="$wfa_start" 'NR>s && /^}$/{print NR; exit}' "$SCRIPT")
  if [ -n "$wfa_end" ]; then
    call_line=$(awk -v s="$wfa_start" -v e="$wfa_end" \
      'NR>=s && NR<=e && /save_and_print_console_log "\$console_log"/{print NR; exit}' "$SCRIPT")
    timeout_line=$(awk -v s="$wfa_start" -v e="$wfa_end" \
      'NR>=s && NR<=e && /never became reachable/{print NR; exit}' "$SCRIPT")
    exit_line=$(awk -v s="$wfa_start" -v e="$wfa_end" \
      'NR>=s && NR<=e && /^  exit 1$/{print NR; exit}' "$SCRIPT")
    if [ -n "$call_line" ] && [ -n "$timeout_line" ] && [ -n "$exit_line" ] \
      && [ "$call_line" -lt "$timeout_line" ] && [ "$timeout_line" -lt "$exit_line" ]; then
      ok=yes
    fi
  fi
fi
check "wait_for_agent's timeout path calls save_and_print_console_log before exiting" "$ok" "yes"
own_body_check=$(awk -v s="$wfa_start" 'NR>s && /^}$/{exit} NR>s' "$SCRIPT" | grep -c 'saved_console=')
check "wait_for_agent no longer inlines its own copy of the save/tail logic" "$own_body_check" "0"

echo "== fix-round-5 item 1: /vm is paused with PATCH, not PUT (Firecracker has no PUT /vm)"
# Confirmed against the real firecracker v1.17.0 binary: PUT /vm returns HTTP 400
# "Invalid request method and/or path: PUT vm.", while PATCH /vm (even before
# the VM is started, so it still fails, but for an unrelated reason) returns "The
# requested operation is not supported before starting the microVM." -- a state
# complaint, not a method/path complaint, proving PATCH is the method the route
# actually accepts. Firecracker's own swagger spec confirms /vm defines no PUT
# method at all; every other api_put call site in the script (/boot-source,
# /drives/{id} pre-boot, /vsock, /machine-config pre-boot, /actions,
# /snapshot/create, /snapshot/load, and cloud-hypervisor's uniformly-PUT
# /api/v1/vm.restore) was individually checked against the spec/docs and is
# already correct, so only the /vm pause call needed to change.
check "api_patch helper exists" \
  "$([ "$(grep -c '^api_patch()' "$SCRIPT")" -ge 1 ] && echo yes || echo no)" "yes"
check "the pause call uses api_patch, not api_put" \
  "$([ "$(grep -cE 'api_patch "\$api_sock" /vm ' "$SCRIPT")" -ge 1 ] && echo yes || echo no)" "yes"
check "no PUT call against /vm remains anywhere in the script" \
  "$(grep -cE 'api_put "\$api_sock" /vm ' "$SCRIPT")" "0"

echo "== fix-round-5 item 1 (cont'd): api_put and api_patch share one copy of the status-checking logic"
# Generalising api_put to take a method is fine; two independent copies of the
# non-2xx-is-fatal check would let them drift, so both wrappers must funnel
# through a single api_request.
check "api_request is the single shared implementation" \
  "$([ "$(grep -c '^api_request()' "$SCRIPT")" -eq 1 ] && echo yes || echo no)" "yes"
check "the non-2xx-is-fatal status check exists exactly once (not duplicated per verb)" \
  "$([ "$(grep -cF 'returned HTTP $status' "$SCRIPT")" -eq 1 ] && echo yes || echo no)" "yes"
check "api_put is a thin wrapper around api_request" \
  "$([ "$(grep -cF 'api_request PUT "$1" "$2" "$3"' "$SCRIPT")" -eq 1 ] && echo yes || echo no)" "yes"
check "api_patch is a thin wrapper around api_request" \
  "$([ "$(grep -cF 'api_request PATCH "$1" "$2" "$3"' "$SCRIPT")" -eq 1 ] && echo yes || echo no)" "yes"

echo "== fix-round-5 item 2: the EXIT-trap cleanup kills, waits, unmounts, then removes -- in that order"
# A killed process does not release its held file descriptors (including the
# /dev/kvm bind mount) synchronously -- `kill` only requests exit, it does not
# wait for it -- so `wait` must run before jail_unmount_dev can succeed, which
# must in turn run before the jail directory is removed. Fix-round-5 item 2
# made this true of each function's own one-off abnormal-exit trap string;
# fix-round-7 item 2 collapsed all four of those (each unsafe -- see
# cleanup_on_exit's own comment) into ONE cleanup_on_exit function, so the
# property now needs to hold just once, of that one function's body, rather
# than once per VMM function. The round-2/round-3 source-order idiom (comparing
# line numbers within a function's own span) still applies; cleanup_on_exit's
# actions are one per line now rather than packed into a single trap string, so
# this compares LINE order instead of the old same-line COLUMN order.
check "rm_rf_jail helper exists (guarded rm -rf that refuses over a live mount)" \
  "$([ "$(grep -c '^rm_rf_jail()' "$SCRIPT")" -ge 1 ] && echo yes || echo no)" "yes"
check "cleanup_on_exit is defined exactly once" \
  "$([ "$(grep -c '^cleanup_on_exit()' "$SCRIPT")" -eq 1 ] && echo yes || echo no)" "yes"
coe_start=$(grep -n "^cleanup_on_exit() {" "$SCRIPT" | head -n1 | cut -d: -f1)
ok=no
if [ -n "$coe_start" ]; then
  coe_end=$(awk -v s="$coe_start" 'NR>s && /^}$/{print NR; exit}' "$SCRIPT")
  if [ -n "$coe_end" ]; then
    kill_line=$(awk -v s="$coe_start" -v e="$coe_end" \
      'NR>=s && NR<=e && /^  kill /{print NR; exit}' "$SCRIPT")
    wait_line=$(awk -v s="$coe_start" -v e="$coe_end" \
      'NR>=s && NR<=e && /^  wait /{print NR; exit}' "$SCRIPT")
    unmount_line=$(awk -v s="$coe_start" -v e="$coe_end" \
      'NR>=s && NR<=e && /jail_unmount_dev/{print NR; exit}' "$SCRIPT")
    rm_line=$(awk -v s="$coe_start" -v e="$coe_end" \
      'NR>=s && NR<=e && /^  rm_rf_jail/{print NR; exit}' "$SCRIPT")
    if [ -n "$kill_line" ] && [ -n "$wait_line" ] && [ -n "$unmount_line" ] && [ -n "$rm_line" ] \
      && [ "$kill_line" -lt "$wait_line" ] && [ "$wait_line" -lt "$unmount_line" ] \
      && [ "$unmount_line" -lt "$rm_line" ]; then
      ok=yes
    fi
  fi
fi
check "cleanup_on_exit kills, waits, unmounts, then removes (in that order)" "$ok" "yes"

echo "== fix-round-5 item 2 (cont'd) / fix-round-7 item 1: rm -rf on \$STAGE (and any extra dir) is routed through the mount-aware guard"
# rm -rf and rm_rf_jail together, over a live mountpoint, are a hazardous pair
# (see the rm_rf_jail comment): today the only bind mounts are device nodes, so
# a failed unmount just makes rm -rf fail loudly, but the shape is one small
# change away (a future directory bind mount) from rm -rf silently recursing
# through the mount and deleting whatever is on the other side of it. Every
# \$STAGE removal in the script should go through the guard. cleanup_on_exit
# builds an array (\$STAGE, plus CLEANUP_EXTRA_DIR -- the verify_root sibling
# of \$OUT introduced by fix-round-7 item 1 -- when one is live) and passes it
# to rm_rf_jail in one call, so the old literal 'rm_rf_jail "\$STAGE"' text no
# longer appears; assert the array-based form instead.
check "no bare 'rm -rf \"\$STAGE\"' remains anywhere in the script" \
  "$(grep -cF 'rm -rf "$STAGE"' "$SCRIPT")" "0"
check "cleanup_on_exit builds its rm targets from \$STAGE" \
  "$([ "$(grep -cF 'rm_targets=("$STAGE")' "$SCRIPT")" -ge 1 ] && echo yes || echo no)" "yes"
check "cleanup_on_exit's removal is routed through rm_rf_jail with that array" \
  "$([ "$(grep -cF 'rm_rf_jail "${rm_targets[@]}"' "$SCRIPT")" -ge 1 ] && echo yes || echo no)" "yes"

echo "== fix-round-6 item 1: /snapshot/create sends no resume_vm field"
# resume_vm belongs to /snapshot/load's SnapshotLoadParams, not /snapshot/create's
# SnapshotCreateParams -- confirmed against v1.17.0's firecracker.yaml, which lists
# only snapshot_path, mem_file_path, snapshot_type and sync_snapshot_files as valid
# fields on create, and against the real binary's own rejection of this exact
# request on the rig ("unknown field `resume_vm`, expected one of `snapshot_type`,
# `snapshot_path`, `mem_file_path`, `sync_snapshot_files`"). Pull out just the JSON
# body line following the /snapshot/create call so this assertion cannot be
# satisfied by resume_vm merely being absent from some unrelated line/comment.
snapshot_create_body=$(awk '/\/snapshot\/create \\$/{getline; print; exit}' "$SCRIPT")
check "a /snapshot/create call body was found" \
  "$([ -n "$snapshot_create_body" ] && echo yes || echo no)" "yes"
check "the /snapshot/create body contains no resume_vm field" \
  "$(printf '%s' "$snapshot_create_body" | grep -c 'resume_vm')" "0"
check "the /snapshot/create body still sets snapshot_type Full" \
  "$(printf '%s' "$snapshot_create_body" | grep -cF '\"snapshot_type\":\"Full\"')" "1"

echo "== fix-round-6 item 2: /snapshot/load's vsock_override is an object, not a bare string"
# vsock_override is the VsockOverride schema (a JSON object with one required
# property, uds_path), not a plain string -- confirmed against v1.17.0's
# firecracker.yaml and against Firecracker's own docs/vsock.md "Unix Domain Socket
# Renaming" section, whose worked example is
# `"vsock_override": {"uds_path": "./v.sock.2"}`. This call had never executed
# against the real binary before fix-round-6, so unlike item 1 this was caught by
# audit rather than by a rig failure. Pull out just the JSON body line following
# the /snapshot/load call for the same false-positive-avoidance reason as item 1.
snapshot_load_body=$(awk '/\/snapshot\/load \\$/{getline; print; exit}' "$SCRIPT")
check "a /snapshot/load call body was found" \
  "$([ -n "$snapshot_load_body" ] && echo yes || echo no)" "yes"
check "the /snapshot/load body's vsock_override is an object keyed by uds_path" \
  "$(printf '%s' "$snapshot_load_body" | grep -cF '\"vsock_override\":{\"uds_path\":')" "1"
check "the /snapshot/load body's vsock_override is not a bare string" \
  "$(printf '%s' "$snapshot_load_body" | grep -cF '\"vsock_override\":\"')" "0"
check "the /snapshot/load body still sets resume_vm true (valid here, unlike on create)" \
  "$(printf '%s' "$snapshot_load_body" | grep -cF '\"resume_vm\":true')" "1"

echo "== fix-round-7 item 2: an EXIT trap can never reference a function-local (structural fix)"
# Real rig failure: "line 1: fc_pid: unbound variable" -- an EXIT trap fires at
# WHOLE-PROCESS exit, not function return, and bash pops a function's locals
# off as soon as `set -e` unwinds out of its call frame, which for a
# mid-function failure happens BEFORE the trap body (already pointing at that
# now-gone local, by name) gets to run. This bit all four functions that armed
# their own `trap '...' EXIT` referencing a local pid/jail variable (both
# boot_quiesce_snapshot_* arms, both verify_restore_* arms) -- the fix is
# structural: a single trap, once, calling a function that only ever touches
# script-scope globals (never a popped local). These assertions try to catch
# the whole class, not just the one site that failed on the rig: no function
# anywhere in the file may still declare a `local` pid variable of this shape,
# and the three globals cleanup_on_exit depends on must never be shadowed
# `local` by anything (a shadow would silently revive the exact bug: a
# function-local of the same name, invisible to the trap's own copy of the
# global once that function returns -- no, worse, invisible to the *rest of
# the script* the moment such a shadow's frame is popped, same failure mode).
# Excludes comment-only lines throughout this block: the explanatory comments
# above (and the ones cleanup_on_exit itself carries) deliberately quote both
# the old buggy shape and the new fixed shape as prose, e.g. "the single
# `trap cleanup_on_exit EXIT` armed once at the top", which would otherwise
# double-count the real, live statement below.
# #1124 added the signal traps (TERM, INT, HUP, and on_signal's `trap - EXIT`), so this counts the
# statements that ARM an EXIT trap, not every trap statement.
check "exactly one 'trap ... EXIT' statement arms an EXIT trap in the whole script" \
  "$(grep -v '^[[:space:]]*#' "$SCRIPT" | grep -E '^[[:space:]]*trap .*EXIT' | grep -cvE '^[[:space:]]*trap - EXIT$')" "1"
check "the one remaining trap is 'trap cleanup_on_exit EXIT'" \
  "$([ "$(grep -v '^[[:space:]]*#' "$SCRIPT" | grep -cF 'trap cleanup_on_exit EXIT')" -eq 1 ] && echo yes || echo no)" "yes"
check "no LIVE 'local fc_pid' declaration remains anywhere in the script" \
  "$(grep -v '^[[:space:]]*#' "$SCRIPT" | grep -cE '\blocal fc_pid\b')" "0"
check "no LIVE 'local ch_pid' declaration remains anywhere in the script" \
  "$(grep -v '^[[:space:]]*#' "$SCRIPT" | grep -cE '\blocal ch_pid\b')" "0"
# Excludes comment-only lines: the explanatory comments above deliberately
# quote the old buggy code shape (e.g. "`trap 'kill "$fc_pid" ...' EXIT`") to
# document what this fixes, so a plain substring grep over the whole file
# would false-positive on the documentation, not the code.
check "no LIVE CODE line references \"\$fc_pid\" (only explanatory comments may)" \
  "$(grep -v '^[[:space:]]*#' "$SCRIPT" | grep -cF '$fc_pid')" "0"
check "no LIVE CODE line references \"\$ch_pid\" (only explanatory comments may)" \
  "$(grep -v '^[[:space:]]*#' "$SCRIPT" | grep -cF '$ch_pid')" "0"
for g in CLEANUP_PID CLEANUP_JAIL CLEANUP_EXTRA_DIR; do
  check "$g is never declared 'local' anywhere (stays script-scope)" \
    "$(grep -cE "local ${g}\b" "$SCRIPT")" "0"
done
check "CLEANUP_PID is assigned by every VMM-launching function" \
  "$([ "$(grep -cF 'CLEANUP_PID=$!' "$SCRIPT")" -eq 4 ] && echo yes || echo no)" "yes"

echo "== fix-round-7 item 1: verify_restore hard-links \$OUT's files via a same-device sibling, not \$STAGE"
# Real rig failure: 'ln: failed to create hard link ... Invalid cross-device
# link' -- \$STAGE lives on tmpfs (a genuine, deliberate speed win for
# assembling the rootfs tree and mkfs'ing the ext4 image, per the coordinator's
# explicit "do not move \$STAGE wholesale" instruction), but \$OUT is normally
# on persistent disk, and ln(1) across two filesystems is always EXDEV, not a
# permissions problem. new_verify_dir/link_snapshot_file move ONLY the
# verify-time jail onto a sibling directory of \$OUT (sharing \$OUT's device),
# leaving \$STAGE itself untouched and still tmpfs for everything else.
check "new_verify_dir helper exists" \
  "$([ "$(grep -c '^new_verify_dir()' "$SCRIPT")" -ge 1 ] && echo yes || echo no)" "yes"
check "new_verify_dir allocates its directory under dirname \"\$OUT\" (a sibling of \$OUT)" \
  "$([ "$(grep -cF 'mktemp -d "$base/.build-snapshot-verify.$$.XXXXXX"' "$SCRIPT")" -ge 1 ] && echo yes || echo no)" "yes"
check "link_snapshot_file helper exists" \
  "$([ "$(grep -c '^link_snapshot_file()' "$SCRIPT")" -ge 1 ] && echo yes || echo no)" "yes"
check "link_snapshot_file attempts a hard link first" \
  "$([ "$(grep -cF 'if ln "$src" "$dst" 2>/dev/null; then' "$SCRIPT")" -ge 1 ] && echo yes || echo no)" "yes"
check "link_snapshot_file's fallback is a LOUD warning, not a silent copy" \
  "$([ "$(grep -c 'WARNING: could not hard-link' "$SCRIPT")" -ge 1 ] && echo yes || echo no)" "yes"
check "link_snapshot_file's warning names memfile/guest-RAM as the risk, not just \"a file\"" \
  "$([ "$(grep -cF 'ENTIRE guest RAM image' "$SCRIPT")" -ge 1 ] && echo yes || echo no)" "yes"
check "link_snapshot_file's fallback copy is cp -p (preserves mode/mtime), after the warning" \
  "$([ "$(grep -cF 'cp -p "$src" "$dst"' "$SCRIPT")" -ge 1 ] && echo yes || echo no)" "yes"
check "no bare 'ln \"\$PENDING/...' call site remains anywhere in the script" \
  "$(grep -cE 'ln "\$(PENDING|OUT)/' "$SCRIPT")" "0"
# $PENDING, not $OUT: fix-round-14 moved verification ahead of publication, so the
# files being linked into the verify jail are the sealed-but-unpublished ones. Same
# seven call sites, same device (both are siblings) -- see the fix-round-14 section.
check "both verify functions route the sealed snapshot's vmstate/memfile/rootfs/ch-config.json through link_snapshot_file" \
  "$([ "$(grep -cF 'link_snapshot_file "$PENDING/' "$SCRIPT")" -eq 7 ] && echo yes || echo no)" "yes"
check "both verify jails are rooted under new_verify_dir, not \$STAGE" \
  "$([ "$(grep -cF 'jail="$verify_root/verify-jail"' "$SCRIPT")" -eq 2 ] && echo yes || echo no)" "yes"
check "no verify jail is still rooted at \$STAGE/verify-jail" \
  "$(grep -cF 'jail="$STAGE/verify-jail"' "$SCRIPT")" "0"
check "both verify functions register their verify_root with CLEANUP_EXTRA_DIR" \
  "$([ "$(grep -cF 'CLEANUP_EXTRA_DIR="$verify_root"' "$SCRIPT")" -eq 2 ] && echo yes || echo no)" "yes"
check "both verify functions remove verify_root on their own normal-path teardown too" \
  "$([ "$(grep -cF 'rm_rf_jail "$verify_root"' "$SCRIPT")" -eq 2 ] && echo yes || echo no)" "yes"

echo "== fix-round-8: verify_restore_firecracker makes no boot-resource configuration calls before /snapshot/load"
# Real rig failure: PUT /snapshot/load returned HTTP 400 "Loading a microVM
# snapshot not allowed after configuring boot-specific resources." A restoring
# instance gets exactly ONE configuration call -- /snapshot/load itself, with
# vsock_override standing in for the one restore-time path override
# Firecracker offers. Any PUT /boot-source, /drives/..., /machine-config or
# /vsock issued between starting the VMM and calling /snapshot/load
# reproduces that rejection, no matter that the values being configured
# already match what the snapshot carries.
#
# Comment-collision trap (bit fix-round-7's tests): this file's own comments,
# and build-snapshot.sh's, deliberately quote "/vsock", "vsock_override" and
# "/vsock.sock" while explaining why a bare device PUT is forbidden -- a grep
# across the whole function body would match those explanations, not just
# live code. Strip comment lines first, every time.
restore_fc_body="$(awk '/^verify_restore_firecracker\(\)/{flag=1} flag{print} flag && /^}/{exit}' "$SCRIPT" | grep -v '^[[:space:]]*#')"
check "verify_restore_firecracker starts exactly one VMM (one CLEANUP_PID=\$!)" \
  "$([ "$(printf '%s\n' "$restore_fc_body" | grep -cF 'CLEANUP_PID=$!')" -eq 1 ] && echo yes || echo no)" "yes"
check "verify_restore_firecracker calls /snapshot/load exactly once" \
  "$([ "$(printf '%s\n' "$restore_fc_body" | grep -cF '/snapshot/load')" -eq 1 ] && echo yes || echo no)" "yes"
# The segment strictly between starting the VMM and the /snapshot/load call
# (the sed '$d' drops the /snapshot/load line itself, which is the range's
# terminator, not something "between" the two events).
restore_segment="$(printf '%s\n' "$restore_fc_body" | sed -n '/CLEANUP_PID=\$!/,/\/snapshot\/load/p' | sed '$d')"
check "no PUT /boot-source between starting the VMM and /snapshot/load" \
  "$(printf '%s\n' "$restore_segment" | grep -cF '/boot-source')" "0"
check "no PUT /drives/... between starting the VMM and /snapshot/load" \
  "$(printf '%s\n' "$restore_segment" | grep -cF '/drives/')" "0"
check "no PUT /machine-config between starting the VMM and /snapshot/load" \
  "$(printf '%s\n' "$restore_segment" | grep -cF '/machine-config')" "0"
# Word-boundary, not a bare substring match: the /snapshot/load body itself
# legitimately carries "/vsock.sock" (inside vsock_override's uds_path) and
# that must NOT trip this check -- only a standalone /vsock path argument
# (Firecracker's device-configuration endpoint) should.
check "no PUT /vsock (device config) between starting the VMM and /snapshot/load" \
  "$(printf '%s\n' "$restore_segment" | grep -cE '/vsock([[:space:]]|"|$)')" "0"

echo "== fix-round-9: build-vs-verify jail setup/teardown is shared, not retyped (BUG: CH build never created \$jail/ch-snapshot)"
# Real rig failure: Cloud Hypervisor's own ch-remote refused to snapshot with
# "Destination is not a directory: \"/ch-snapshot\"" -- boot_quiesce_snapshot_
# cloud_hypervisor never created \$jail/ch-snapshot before calling `ch-remote
# ... snapshot "file:///ch-snapshot"`, while verify_restore_cloud_hypervisor
# (which needs the same directory to stage files into before restore) did, via
# its own `mkdir -p "$jail/run" "$jail/ch-snapshot"`. This is the THIRD round
# of build-vs-verify drift the coordinator caught by execution (round 7: EXIT
# traps; round 8: a stray boot-resource PUT copied into verify) -- so instead
# of a fourth point-fix, the jail-prep/teardown sequence common to all four
# functions was extracted into two shared helpers, prepare_jail and
# teardown_jail, so the two cloud-hypervisor functions share ONE call pattern
# for this directory rather than each retyping mkdir independently.
check "prepare_jail helper exists" \
  "$([ "$(grep -c '^prepare_jail()' "$SCRIPT")" -eq 1 ] && echo yes || echo no)" "yes"
check "teardown_jail helper exists" \
  "$([ "$(grep -c '^teardown_jail()' "$SCRIPT")" -eq 1 ] && echo yes || echo no)" "yes"

# prepare_jail's own body: mkdir (the fixed step) must run before the binary is
# staged, which must run before the device mount -- same source-order idiom
# used throughout this file.
pj_start=$(grep -n "^prepare_jail() {" "$SCRIPT" | head -n1 | cut -d: -f1)
ok=no
if [ -n "$pj_start" ]; then
  pj_end=$(awk -v s="$pj_start" 'NR>s && /^}$/{print NR; exit}' "$SCRIPT")
  if [ -n "$pj_end" ]; then
    mkdir_line=$(awk -v s="$pj_start" -v e="$pj_end" \
      'NR>=s && NR<=e && /mkdir -p "\$jail\/run" "\$@"/{print NR; exit}' "$SCRIPT")
    bin_line=$(awk -v s="$pj_start" -v e="$pj_end" \
      'NR>=s && NR<=e && /hardlink_or_copy_bin "\$bin"/{print NR; exit}' "$SCRIPT")
    mount_line=$(awk -v s="$pj_start" -v e="$pj_end" \
      'NR>=s && NR<=e && /jail_mount_dev "\$jail"/{print NR; exit}' "$SCRIPT")
    if [ -n "$mkdir_line" ] && [ -n "$bin_line" ] && [ -n "$mount_line" ] \
      && [ "$mkdir_line" -lt "$bin_line" ] && [ "$bin_line" -lt "$mount_line" ]; then
      ok=yes
    fi
  fi
fi
check "prepare_jail creates directories (incl. any extra dirs) before staging the binary, before mounting /dev" "$ok" "yes"

# The bug fix itself, as a direct regression test: both cloud-hypervisor
# functions' prepare_jail calls must pass "$jail/ch-snapshot" as an extra
# directory. Comment-collision trap: strip comment lines first -- this file's
# and build-snapshot.sh's own explanatory comments now discuss "ch-snapshot"
# and "prepare_jail" extensively in prose.
live_lines="$(grep -v '^[[:space:]]*#' "$SCRIPT")"
check "both cloud-hypervisor functions' prepare_jail calls create \$jail/ch-snapshot" \
  "$([ "$(printf '%s\n' "$live_lines" | grep -cF 'prepare_jail cloud-hypervisor "$jail" "$jail/ch-snapshot"')" -eq 2 ] && echo yes || echo no)" "yes"
check "both firecracker functions' prepare_jail calls take no extra directory" \
  "$([ "$(printf '%s\n' "$live_lines" | grep -cE 'prepare_jail firecracker "\$jail"[[:space:]]*$')" -eq 2 ] && echo yes || echo no)" "yes"
check "prepare_jail is called by exactly the four build/verify functions" \
  "$([ "$(printf '%s\n' "$live_lines" | grep -cE '^[[:space:]]*prepare_jail (firecracker|cloud-hypervisor) ')" -eq 4 ] && echo yes || echo no)" "yes"
check "teardown_jail is called by exactly the four build/verify functions" \
  "$([ "$(printf '%s\n' "$live_lines" | grep -cF 'teardown_jail "$jail"')" -eq 4 ] && echo yes || echo no)" "yes"

# No function should still retype the inline kill/wait/unmount teardown
# sequence -- if one did, it and teardown_jail could drift apart exactly like
# the two build/verify mkdir calls did. Exclude teardown_jail's own definition
# (the one legitimate site) by cutting it out of the search text first.
non_teardown_body="$(awk '/^teardown_jail\(\) \{/{skip=1} skip{if(/^}$/){skip=0}; next} {print}' "$SCRIPT")"
check "no function outside teardown_jail still kills/waits on \$CLEANUP_PID inline" \
  "$(printf '%s\n' "$non_teardown_body" | grep -v '^[[:space:]]*#' | grep -cF 'kill "$CLEANUP_PID"')" "0"
check "no function outside teardown_jail still calls jail_unmount_dev directly" \
  "$(printf '%s\n' "$non_teardown_body" | grep -v '^[[:space:]]*#' | grep -cF 'jail_unmount_dev "$jail"')" "0"

# Source-order regression guard for the fixed bug: within
# boot_quiesce_snapshot_cloud_hypervisor, the prepare_jail call (which now
# creates $jail/ch-snapshot) must precede the `ch-remote ... snapshot` call
# that requires the directory to already exist.
ch_start=$(grep -n "^boot_quiesce_snapshot_cloud_hypervisor() {" "$SCRIPT" | head -n1 | cut -d: -f1)
ok=no
if [ -n "$ch_start" ]; then
  ch_end=$(awk -v s="$ch_start" 'NR>s && /^}$/{print NR; exit}' "$SCRIPT")
  if [ -n "$ch_end" ]; then
    prep_line=$(awk -v s="$ch_start" -v e="$ch_end" \
      'NR>=s && NR<=e && /^  prepare_jail cloud-hypervisor/{print NR; exit}' "$SCRIPT")
    snap_line=$(awk -v s="$ch_start" -v e="$ch_end" \
      'NR>=s && NR<=e && /ch-remote --api-socket "\$api_sock" snapshot/{print NR; exit}' "$SCRIPT")
    if [ -n "$prep_line" ] && [ -n "$snap_line" ] && [ "$prep_line" -lt "$snap_line" ]; then
      ok=yes
    fi
  fi
fi
check "boot_quiesce_snapshot_cloud_hypervisor creates \$jail/ch-snapshot before ch-remote snapshot needs it" "$ok" "yes"

# Deliberate-difference comments the audit called for must actually be present
# at their sites, not just in the fix-round report.
check "a comment explains cloud-hypervisor's lack of ensure_workspace_image (virtio-fs)" \
  "$([ "$(grep -cF 'virtio-fs' "$SCRIPT")" -ge 1 ] && echo yes || echo no)" "yes"
check "a comment explains cloud-hypervisor's virtiofsd-served workspace by name" \
  "$([ "$(grep -cF 'virtiofsd' "$SCRIPT")" -ge 1 ] && echo yes || echo no)" "yes"
check "each build function's fresh-boot-only block and workspace-image asymmetry both carry a deliberate-difference comment (2 sites x 2 VMM arms)" \
  "$([ "$(grep -cF 'Deliberate build-vs-verify asymmetry' "$SCRIPT")" -eq 4 ] && echo yes || echo no)" "yes"

echo "== fix-round-10: wait_for_socket -- nothing calls a VMM's API before its socket actually accepts connections"
# Real rig failure: 'curl: (7) Failed to connect to localhost over
# .../verify-ch-api.sock after 0 ms: Could not connect to server' --
# verify_restore_cloud_hypervisor's api_put ran as the very next statement
# after cloud-hypervisor was backgrounded, with nothing between "started" and
# "first call". verify_restore_firecracker only happened to pass: several
# statements (three link_snapshot_file calls, ensure_workspace_image) sit
# between its own CLEANUP_PID assignment and its first api_put, and
# firecracker itself binds its socket unusually fast -- so it was racy too,
# just not losing yet. wait_for_socket is the one implementation for all four
# VMM-launching functions, the same shape as fix-round-9's prepare_jail/
# teardown_jail.

check "wait_for_socket helper exists" \
  "$(grep -cE '^wait_for_socket\(\) \{' "$SCRIPT")" "1"

# One implementation, four callers, no room to drift: every call site uses the
# exact same invocation, so a fifth VMM-start site added later without this
# call is the one thing this count cannot silently tolerate.
check "wait_for_socket is called by exactly the four VMM-launching functions" \
  "$(grep -cF 'wait_for_socket "$api_sock"' "$SCRIPT")" "4"

wait_body="$(awk '/^wait_for_socket\(\) \{/{f=1} f{print} f && /^}$/{exit}' "$SCRIPT")"

# The helper must not settle for file existence: both real VMMs create the
# socket file before they are actually accept()ing on it (cloud-hypervisor's
# own rig failure is the proof -- the file existed, srwx------ root root, and
# curl still could not connect). It must attempt a real connection instead.
check "wait_for_socket attempts a real connection via curl --unix-socket, not a bare existence check" \
  "$(printf '%s\n' "$wait_body" | grep -v '^[[:space:]]*#' | grep -c 'curl.*--unix-socket')" "1"
check "wait_for_socket's own code contains no bare '[ -e \"\$sock\" ]' existence-only check" \
  "$(printf '%s\n' "$wait_body" | grep -v '^[[:space:]]*#' | grep -cF '[ -e "$sock"')" "0"

# Bounded polling, not a fixed sleep: a fixed delay either wastes time on an
# idle host or is too short on a loaded one, and either way it hides the
# failure instead of reporting it -- the helper must loop, and must not just
# sleep once for the whole timeout.
check "wait_for_socket polls in a loop rather than sleeping once" \
  "$(printf '%s\n' "$wait_body" | grep -v '^[[:space:]]*#' | grep -cE '^[[:space:]]*while ')" "1"
check "wait_for_socket does not sleep for the full \$timeout_s in one shot" \
  "$(printf '%s\n' "$wait_body" | grep -v '^[[:space:]]*#' | grep -cE 'sleep[[:space:]]+"?\$timeout_s"?')" "0"
check "wait_for_socket's failure message names both the socket path and the elapsed timeout bound" \
  "$(printf '%s\n' "$wait_body" | grep -c 'timed out after.*waiting for.*sock')" "1"

# Source-order regression guard for the fixed bug, per function: wait_for_socket
# must run strictly between CLEANUP_PID being set and the first call that
# touches the API socket. That gap is exactly where the bug lived.
check_wait_before_first_call() {
  local fn="$1" first_call_substr="$2"
  local start end body wait_line call_line ok=no
  start=$(grep -n "^${fn}() {" "$SCRIPT" | head -n1 | cut -d: -f1)
  if [ -n "$start" ]; then
    end=$(awk -v s="$start" 'NR>s && /^}$/{print NR; exit}' "$SCRIPT")
    if [ -n "$end" ]; then
      body="$(sed -n "${start},${end}p" "$SCRIPT")"
      wait_line=$(printf '%s\n' "$body" | grep -nF 'wait_for_socket "$api_sock"' | head -n1 | cut -d: -f1)
      call_line=$(printf '%s\n' "$body" | grep -nF "$first_call_substr" | head -n1 | cut -d: -f1)
      if [ -n "$wait_line" ] && [ -n "$call_line" ] && [ "$wait_line" -lt "$call_line" ]; then
        ok=yes
      fi
    fi
  fi
  echo "$ok"
}

check "boot_quiesce_snapshot_firecracker waits for the socket before its first api_put" \
  "$(check_wait_before_first_call boot_quiesce_snapshot_firecracker 'api_put "$api_sock" /boot-source')" "yes"
check "boot_quiesce_snapshot_cloud_hypervisor waits for the socket before its first ch-remote call" \
  "$(check_wait_before_first_call boot_quiesce_snapshot_cloud_hypervisor 'ch-remote --api-socket "$api_sock" pause')" "yes"
check "verify_restore_firecracker waits for the socket before /snapshot/load (THE call site the rig lost -- FC arm)" \
  "$(check_wait_before_first_call verify_restore_firecracker 'api_put "$api_sock" /snapshot/load')" "yes"
check "verify_restore_cloud_hypervisor waits for the socket before /api/v1/vm.restore (THE call site the rig lost -- CH arm)" \
  "$(check_wait_before_first_call verify_restore_cloud_hypervisor 'api_put "$api_sock" /api/v1/vm.restore')" "yes"

# Cloud Hypervisor's <socket>.lock file (Firecracker creates none) must be
# cleaned up in the one shared teardown, not re-typed per VMM arm.
teardown_body="$(awk '/^teardown_jail\(\) \{/{f=1} f{print} f && /^}$/{exit}' "$SCRIPT")"
check "teardown_jail removes any stale *.sock.lock left in the jail's run dir" \
  "$(printf '%s\n' "$teardown_body" | grep -v '^[[:space:]]*#' | grep -cF '.sock.lock')" "1"

echo "== fix-round-11 item 2: wait_for_socket's timeout path preserves the console log too"
# Real rig failure: verify_restore_cloud_hypervisor's chroot could not execve
# a jail binary (see the hardlink_or_copy_bin section below) and the ONLY way
# to read why was to manually defeat this script's cleanup, because
# wait_for_socket's timeout path -- unlike wait_for_agent's, since fix-round-4
# -- threw the console log away. This is the third occurrence of the same
# "a bounded timeout with no output destroys the evidence that would explain
# it" pattern; the fix reuses save_and_print_console_log rather than writing
# a second, independent copy of the same save/tail logic.
wfs_start=$(grep -n "^wait_for_socket() {" "$SCRIPT" | head -n1 | cut -d: -f1)
check "wait_for_socket helper still exists (unmoved by the round-11 refactor)" \
  "$([ -n "$wfs_start" ] && echo yes || echo no)" "yes"

ok=no
if [ -n "$wfs_start" ]; then
  wfs_end=$(awk -v s="$wfs_start" 'NR>s && /^}$/{print NR; exit}' "$SCRIPT")
  if [ -n "$wfs_end" ]; then
    call_line=$(awk -v s="$wfs_start" -v e="$wfs_end" \
      'NR>=s && NR<=e && /save_and_print_console_log "\$console_log"/{print NR; exit}' "$SCRIPT")
    timeout_line=$(awk -v s="$wfs_start" -v e="$wfs_end" \
      'NR>=s && NR<=e && /timed out after/{print NR; exit}' "$SCRIPT")
    exit_line=$(awk -v s="$wfs_start" -v e="$wfs_end" \
      'NR>=s && NR<=e && /^  exit 1$/{print NR; exit}' "$SCRIPT")
    if [ -n "$call_line" ] && [ -n "$timeout_line" ] && [ -n "$exit_line" ] \
      && [ "$call_line" -lt "$timeout_line" ] && [ "$timeout_line" -lt "$exit_line" ]; then
      ok=yes
    fi
  fi
fi
check "wait_for_socket's timeout path calls save_and_print_console_log before exiting" "$ok" "yes"

# wait_for_socket's signature grew a console_log parameter to make this
# possible -- and every one of the four call sites must supply it, or the
# helper above receives an empty path and silently no-ops on the "no guest
# console log exists" branch instead of ever finding the real one.
check "wait_for_socket's signature takes a console_log parameter (2nd positional)" \
  "$(sed -n "$((wfs_start + 1))p" "$SCRIPT" | grep -cF 'console_log="$2"')" "1"
check "all four wait_for_socket call sites now pass a console_log argument" \
  "$(grep -cF 'wait_for_socket "$api_sock" "$console_log"' "$SCRIPT")" "4"

# The two verify_restore_* functions had no named console_log local before
# this round (only the literal string "$STAGE/verify-console.log" inlined in
# their chroot redirections) -- exactly the two sites where the coordinator's
# own bug manifested. A named variable must now exist in each, and the
# redirection must use it too (not keep the inline literal, which would let
# the two drift apart the moment either one is edited again).
for fn in verify_restore_firecracker verify_restore_cloud_hypervisor; do
  fn_start=$(grep -n "^${fn}() {" "$SCRIPT" | head -n1 | cut -d: -f1)
  ok=no
  if [ -n "$fn_start" ]; then
    fn_end=$(awk -v s="$fn_start" 'NR>s && /^}$/{print NR; exit}' "$SCRIPT")
    if [ -n "$fn_end" ]; then
      body="$(sed -n "${fn_start},${fn_end}p" "$SCRIPT")"
      has_local=$(printf '%s\n' "$body" | grep -cF 'console_log="$STAGE/verify-console.log"')
      has_literal_left=$(printf '%s\n' "$body" | grep -v '^[[:space:]]*#' | grep -cF '>"$STAGE/verify-console.log"')
      if [ "$has_local" -ge 1 ] && [ "$has_literal_left" -eq 0 ]; then
        ok=yes
      fi
    fi
  fi
  check "$fn declares a named console_log local and uses it (not the inline literal) in its redirection" "$ok" "yes"
done

echo "== fix-round-11 item 1: hardlink_or_copy_bin resolves symlinks before linking"
# Real rig failure: /usr/local/bin/cloud-hypervisor was a symlink to a path
# under the coordinator's home directory. GNU `ln SRC DST` hardlinks whatever
# inode SRC names -- since SRC was itself a symlink, the hardlink duplicated
# the SYMLINK, not its target, so the jail ended up containing a symlink
# pointing at a path that does not exist inside the chroot. `ls` inside the
# jail showed the entry right there; chroot's own exec still failed with a
# confusing "No such file or directory". This is an entirely ordinary
# deployment shape (Debian's alternatives system, versioned installs, and
# manual PATH housekeeping all make binaries under /usr/bin symlinks), not an
# exotic one.
hocb_start=$(grep -n "^hardlink_or_copy_bin() {" "$SCRIPT" | head -n1 | cut -d: -f1)
check "hardlink_or_copy_bin helper still exists" \
  "$([ -n "$hocb_start" ] && echo yes || echo no)" "yes"

hocb_body=""
if [ -n "$hocb_start" ]; then
  hocb_end=$(awk -v s="$hocb_start" 'NR>s && /^}$/{print NR; exit}' "$SCRIPT")
  if [ -n "$hocb_end" ]; then
    hocb_body="$(sed -n "${hocb_start},${hocb_end}p" "$SCRIPT")"
  fi
fi

ok=no
resolve_line=""
if [ -n "$hocb_body" ]; then
  resolve_line=$(printf '%s\n' "$hocb_body" | grep -nE 'realpath -e|readlink -f' | head -n1 | cut -d: -f1)
  ln_line=$(printf '%s\n' "$hocb_body" | grep -nF 'ln "$resolved" "$dst"' | head -n1 | cut -d: -f1)
  if [ -n "$resolve_line" ] && [ -n "$ln_line" ] && [ "$resolve_line" -lt "$ln_line" ]; then
    ok=yes
  fi
fi
check "hardlink_or_copy_bin resolves the symlink (realpath -e or readlink -f) before ln/cp" "$ok" "yes"

check "hardlink_or_copy_bin links the RESOLVED path, not the original possibly-symlinked \$src" \
  "$(printf '%s\n' "$hocb_body" | grep -cF 'ln "$src" "$dst"')" "0"

# Fail loudly rather than deferring to a confusing downstream chroot error:
# both a resolution failure (dangling symlink) and a non-executable resolved
# target must exit 1 with a message naming the tool, not silently proceed to
# stage a broken jail.
check "hardlink_or_copy_bin fails loudly if the resolved path does not exist (realpath -e's own contract)" \
  "$(printf '%s\n' "$hocb_body" | grep -cE 'resolved="\$\(realpath -e "\$src"\)" \|\|')" "1"
check "hardlink_or_copy_bin fails loudly if the resolved path is not executable" \
  "$(printf '%s\n' "$hocb_body" | grep -cF '[ ! -x "$resolved" ]')" "1"

# Behavioral assertion, not just source inspection: create a real symlink to a
# real file in a temp dir, actually RUN the helper against it, and assert the
# result is a regular file, not a symlink. A grep-only test cannot see this
# bug -- it can only see whether the source text CONTAINS a resolution call,
# not whether that call actually runs before the ln/cp it is meant to guard.
# The whole script cannot be sourced for this (it ends in an unconditional
# `main` call that would immediately demand real CLI flags and root), so the
# helper's own source is extracted into an isolated snippet and sourced by
# itself instead.
# GNU `realpath -e` is what the helper itself calls. BSD/macOS realpath has no -e at
# all ("illegal option -- e"), so on such a host the helper cannot resolve anything and
# this behavioral block would report a defect that does not exist in the code under
# test -- misattributing a property of the test RUNNER to the script. build-snapshot.sh
# only ever runs as root on the Linux rig, and CI runs this suite on ubuntu-latest, so
# the assertions below are exercised where they mean something. Probe for -e rather
# than for `uname`, because the capability is the thing that matters.
if realpath -e . >/dev/null 2>&1; then hocb_gnu_realpath=yes; else hocb_gnu_realpath=no; fi

hocb_ok=no
hocb_ok_resolved_content=no
if [ -n "$hocb_body" ] && [ "$hocb_gnu_realpath" = yes ]; then
  hocb_tmpdir="$(mktemp -d)"
  hocb_real_bin="$hocb_tmpdir/real-vmm-binary"
  printf '#!/bin/sh\necho hi\n' >"$hocb_real_bin"
  chmod +x "$hocb_real_bin"
  hocb_pathdir="$hocb_tmpdir/pathdir"
  mkdir -p "$hocb_pathdir"
  ln -s "$hocb_real_bin" "$hocb_pathdir/fake-vmm"
  hocb_dst="$hocb_tmpdir/jail-bin"
  hocb_snippet="$hocb_tmpdir/hocb.sh"
  printf '%s\n' "$hocb_body" >"$hocb_snippet"

  (
    PATH="$hocb_pathdir:$PATH"
    # shellcheck disable=SC1090
    . "$hocb_snippet"
    hardlink_or_copy_bin fake-vmm "$hocb_dst"
  ) >/dev/null 2>&1

  if [ -e "$hocb_dst" ] && [ ! -L "$hocb_dst" ]; then
    hocb_ok=yes
    if diff -q "$hocb_dst" "$hocb_real_bin" >/dev/null 2>&1; then
      hocb_ok_resolved_content=yes
    fi
  fi
  rm -rf "$hocb_tmpdir"
fi
if [ "$hocb_gnu_realpath" = yes ]; then
  check "hardlink_or_copy_bin, actually run against a symlinked PATH entry, produces a regular file (not a symlink)" \
    "$hocb_ok" "yes"
  check "...and that regular file's content matches the real binary the symlink pointed to" \
    "$hocb_ok_resolved_content" "yes"
else
  echo "  (skip: this host's realpath has no -e (BSD/macOS), which is the call the helper"
  echo "   itself makes, so the two behavioral symlink assertions cannot run here --"
  echo "   not run, not claimed verified. CI exercises them on ubuntu-latest.)"
fi

echo "== fix-round-12: cloud-hypervisor snapshot bakes a virtio-fs device (workspace shared, not empty)"
# Real gap: TestGateWriteDurability and TestGateNoCrossRunBleed both failed on
# the cloud-hypervisor arm because boot_quiesce_snapshot_cloud_hypervisor never
# passed --fs to cloud-hypervisor -- the restored guest's config.json had no
# virtio-fs device at all, so /workspace was empty on every restore. The tag is
# fixed by the coordinator (not a choice made here) to "workspace": it matches
# the in-guest mount point, the firecracker arm's own workspace.img naming, and
# what a reader of `mount -t virtiofs workspace /workspace` would expect.
live_lines="$(grep -v '^[[:space:]]*#' "$SCRIPT")"

check "cloud-hypervisor build invocation passes --fs with a tag and a socket" \
  "$([ "$(printf '%s\n' "$live_lines" | grep -cE -- '--fs "tag=[^,]+,socket=[^"]+"')" -ge 1 ] && echo yes || echo no)" "yes"

# The literal tag, pinned as its own assertion (the contract made executable):
# a rename on one side (this script's --fs vs. the guest-side mount the
# coordinator is dispatching separately) must fail THIS test, not reproduce
# the silent empty-workspace symptom the two §8 gates already caught once.
check "the virtio-fs tag is the literal 'workspace' (coordinator-fixed, not a free choice)" \
  "$([ "$(printf '%s\n' "$live_lines" | grep -cF -- '--fs "tag=workspace,socket=/fs.sock"')" -eq 1 ] && echo yes || echo no)" "yes"

# verify_restore_cloud_hypervisor must NOT set the tag itself -- it replays the
# golden config.json verbatim (already carrying "workspace"), so a second,
# independent --fs flag there would be drift waiting to happen, not a fix.
ch_verify_start=$(grep -n "^verify_restore_cloud_hypervisor() {" "$SCRIPT" | head -n1 | cut -d: -f1)
ch_verify_end=""
ch_verify_body=""
if [ -n "$ch_verify_start" ]; then
  ch_verify_end=$(awk -v s="$ch_verify_start" 'NR>s && /^}$/{print NR; exit}' "$SCRIPT")
  if [ -n "$ch_verify_end" ]; then
    ch_verify_body="$(sed -n "${ch_verify_start},${ch_verify_end}p" "$SCRIPT")"
  fi
fi
check "verify_restore_cloud_hypervisor never passes its own --fs flag (replays the golden config.json's tag verbatim)" \
  "$(printf '%s\n' "$ch_verify_body" | grep -v '^[[:space:]]*#' | grep -cF -- '--fs ')" "0"

echo "== fix-round-13: cloud-hypervisor's --memory carries shared=on (vhost-user's --fs device requires MAP_SHARED guest RAM)"
# Real gap: cloud-hypervisor refused to start at all -- "Fatal error:
# ParsingConfig(Validation(VhostUserRequiresSharedMemory))" -- a config-
# validation failure at 0.001s, before any boot, identical whether or not
# virtiofsd's socket exists. Causal chain pinned by this assertion: --fs
# (round 12) is a vhost-user device; vhost-user devices are driven by an
# external daemon (virtiofsd) that needs direct access to guest RAM; cloud-
# hypervisor only allows that when the guest's memory is MAP_SHARED, which its
# own --memory flag controls via shared=on (default off/MAP_PRIVATE, per
# cloud-hypervisor's own docs/memory.md -- example there is literally
# `--memory size=1G,shared=on`). None of "virtio-fs", "vhost-user" or "shared
# memory" appears near a bare `--memory "size=...M"`, which is exactly why
# round 12 shipped this defect: pin the spelling here so it cannot silently
# regress the same way.
check "cloud-hypervisor build invocation's --memory carries shared=on" \
  "$([ "$(printf '%s\n' "$live_lines" | grep -cE -- '--memory "size=[^"]*shared=on[^"]*"')" -ge 1 ] && echo yes || echo no)" "yes"

# verify_restore_cloud_hypervisor must NOT set --memory itself -- same reason
# as the --fs assertion above: it replays the golden config.json (memory
# settings included) verbatim via vm.restore, so an independent --memory flag
# here would be drift waiting to happen, not a fix.
check "verify_restore_cloud_hypervisor never passes its own --memory flag (replays the golden config.json's memory settings verbatim)" \
  "$(printf '%s\n' "$ch_verify_body" | grep -v '^[[:space:]]*#' | grep -cF -- '--memory ')" "0"

# The firecracker arm has no vhost-user device (its workspace is a plain disk
# image, not virtio-fs) and must not acquire a shared-memory requirement it
# does not need -- configured instead via PUT /machine-config's mem_size_mib,
# a wholly different mechanism with no shared/private memory concept at all.
fc_build_start=$(grep -n "^boot_quiesce_snapshot_firecracker() {" "$SCRIPT" | head -n1 | cut -d: -f1)
fc_build_end=""
fc_build_body=""
if [ -n "$fc_build_start" ]; then
  fc_build_end=$(awk -v s="$fc_build_start" 'NR>s && /^}$/{print NR; exit}' "$SCRIPT")
  if [ -n "$fc_build_end" ]; then
    fc_build_body="$(sed -n "${fc_build_start},${fc_build_end}p" "$SCRIPT")"
  fi
fi
check "boot_quiesce_snapshot_firecracker never passes a --memory flag or shared=on (no vhost-user device, no shared-memory requirement)" \
  "$(printf '%s\n' "$fc_build_body" | grep -v '^[[:space:]]*#' | grep -cE -- '--memory |shared=on')" "0"
check "boot_quiesce_snapshot_firecracker configures guest RAM via /machine-config's mem_size_mib instead" \
  "$([ "$(printf '%s\n' "$fc_build_body" | grep -v '^[[:space:]]*#' | grep -cF -- 'mem_size_mib')" -ge 1 ] && echo yes || echo no)" "yes"

echo "== fix-round-12: start_workspace_virtiofsd / teardown_virtiofsd -- one implementation, shared by build and verify"
check "start_workspace_virtiofsd helper exists" \
  "$([ "$(grep -c '^start_workspace_virtiofsd() {' "$SCRIPT")" -eq 1 ] && echo yes || echo no)" "yes"
check "teardown_virtiofsd helper exists" \
  "$([ "$(grep -c '^teardown_virtiofsd() {' "$SCRIPT")" -eq 1 ] && echo yes || echo no)" "yes"

swf_start=$(grep -n "^start_workspace_virtiofsd() {" "$SCRIPT" | head -n1 | cut -d: -f1)
swf_body=""
if [ -n "$swf_start" ]; then
  swf_end=$(awk -v s="$swf_start" 'NR>s && /^}$/{print NR; exit}' "$SCRIPT")
  if [ -n "$swf_end" ]; then
    swf_body="$(sed -n "${swf_start},${swf_end}p" "$SCRIPT")"
  fi
fi

check "start_workspace_virtiofsd guards on virtiofsd being present on PATH (command -v)" \
  "$([ "$(printf '%s\n' "$swf_body" | grep -cF 'command -v virtiofsd')" -ge 1 ] && echo yes || echo no)" "yes"
check "start_workspace_virtiofsd passes --cache=never" \
  "$([ "$(printf '%s\n' "$swf_body" | grep -cF -- '--cache=never')" -ge 1 ] && echo yes || echo no)" "yes"
check "start_workspace_virtiofsd never passes --cache=auto (disconnects the session almost immediately on this host)" \
  "$(printf '%s\n' "$swf_body" | grep -cF -- '--cache=auto')" "0"
check "start_workspace_virtiofsd passes --sandbox=namespace" \
  "$([ "$(printf '%s\n' "$swf_body" | grep -cF -- '--sandbox=namespace')" -ge 1 ] && echo yes || echo no)" "yes"
check "start_workspace_virtiofsd never passes --sandbox=none" \
  "$(printf '%s\n' "$swf_body" | grep -cF -- '--sandbox=none')" "0"

# Source-order guard within start_workspace_virtiofsd itself: virtiofsd must be
# backgrounded (CLEANUP_FS_PID=\$!) before wait_for_socket is asked to block on
# its socket, and the wait call must use the "raw" proto -- virtiofsd's
# vhost-user socket does not speak HTTP the way the API sockets do.
ok=no
if [ -n "$swf_body" ]; then
  bg_line=$(printf '%s\n' "$swf_body" | grep -nF 'CLEANUP_FS_PID=$!' | head -n1 | cut -d: -f1)
  wait_line=$(printf '%s\n' "$swf_body" | grep -nF 'wait_for_socket "$sock" "$console_log" 5 raw' | head -n1 | cut -d: -f1)
  if [ -n "$bg_line" ] && [ -n "$wait_line" ] && [ "$bg_line" -lt "$wait_line" ]; then
    ok=yes
  fi
fi
check "start_workspace_virtiofsd backgrounds virtiofsd, then waits for its socket in raw mode" "$ok" "yes"

twf_start=$(grep -n "^teardown_virtiofsd() {" "$SCRIPT" | head -n1 | cut -d: -f1)
twf_body=""
if [ -n "$twf_start" ]; then
  twf_end=$(awk -v s="$twf_start" 'NR>s && /^}$/{print NR; exit}' "$SCRIPT")
  if [ -n "$twf_end" ]; then
    twf_body="$(sed -n "${twf_start},${twf_end}p" "$SCRIPT")"
  fi
fi
check "teardown_virtiofsd kills and waits on \$CLEANUP_FS_PID" \
  "$([ "$(printf '%s\n' "$twf_body" | grep -cF 'CLEANUP_FS_PID')" -ge 2 ] && echo yes || echo no)" "yes"
check "teardown_virtiofsd clears CLEANUP_FS_PID afterwards" \
  "$([ "$(printf '%s\n' "$twf_body" | grep -cF 'CLEANUP_FS_PID=""')" -eq 1 ] && echo yes || echo no)" "yes"

echo "== fix-round-12: ordering -- virtiofsd up before the VMM starts, VMM torn down before virtiofsd"
# Both cloud-hypervisor functions must start virtiofsd before backgrounding
# cloud-hypervisor (CLEANUP_PID=\$!), and must call teardown_jail (which reaps
# the VMM) before teardown_virtiofsd -- the exact reverse of start order, and
# the order launcher_chv.go's own Destroy already uses.
for fn in boot_quiesce_snapshot_cloud_hypervisor verify_restore_cloud_hypervisor; do
  fn_start=$(grep -n "^${fn}() {" "$SCRIPT" | head -n1 | cut -d: -f1)
  ok_start_order=no
  ok_teardown_order=no
  if [ -n "$fn_start" ]; then
    fn_end=$(awk -v s="$fn_start" 'NR>s && /^}$/{print NR; exit}' "$SCRIPT")
    if [ -n "$fn_end" ]; then
      swf_call_line=$(awk -v s="$fn_start" -v e="$fn_end" \
        'NR>=s && NR<=e && /start_workspace_virtiofsd "\$jail" "\$console_log"/{print NR; exit}' "$SCRIPT")
      cleanup_pid_line=$(awk -v s="$fn_start" -v e="$fn_end" \
        'NR>=s && NR<=e && /CLEANUP_PID=\$!/{print NR; exit}' "$SCRIPT")
      if [ -n "$swf_call_line" ] && [ -n "$cleanup_pid_line" ] && [ "$swf_call_line" -lt "$cleanup_pid_line" ]; then
        ok_start_order=yes
      fi
      teardown_jail_line=$(awk -v s="$fn_start" -v e="$fn_end" \
        'NR>=s && NR<=e && /^  teardown_jail "\$jail"$/{print NR; exit}' "$SCRIPT")
      teardown_fs_line=$(awk -v s="$fn_start" -v e="$fn_end" \
        'NR>=s && NR<=e && /^  teardown_virtiofsd$/{print NR; exit}' "$SCRIPT")
      if [ -n "$teardown_jail_line" ] && [ -n "$teardown_fs_line" ] && [ "$teardown_jail_line" -lt "$teardown_fs_line" ]; then
        ok_teardown_order=yes
      fi
    fi
  fi
  check "$fn starts virtiofsd before backgrounding the VMM" "$ok_start_order" "yes"
  check "$fn tears down the VMM (teardown_jail) before virtiofsd (teardown_virtiofsd)" "$ok_teardown_order" "yes"
done

echo "== fix-round-12: cleanup_on_exit also reaps the build-time virtiofsd on an abnormal exit"
coe_start=$(grep -n "^cleanup_on_exit() {" "$SCRIPT" | head -n1 | cut -d: -f1)
coe_body=""
if [ -n "$coe_start" ]; then
  coe_end=$(awk -v s="$coe_start" 'NR>s && /^}$/{print NR; exit}' "$SCRIPT")
  if [ -n "$coe_end" ]; then
    coe_body="$(sed -n "${coe_start},${coe_end}p" "$SCRIPT")"
  fi
fi
ok=no
if [ -n "$coe_body" ]; then
  vmm_kill_line=$(printf '%s\n' "$coe_body" | grep -nF 'kill "${CLEANUP_PID:-}"' | head -n1 | cut -d: -f1)
  fs_kill_line=$(printf '%s\n' "$coe_body" | grep -nF 'kill "${CLEANUP_FS_PID:-}"' | head -n1 | cut -d: -f1)
  if [ -n "$vmm_kill_line" ] && [ -n "$fs_kill_line" ] && [ "$vmm_kill_line" -lt "$fs_kill_line" ]; then
    ok=yes
  fi
fi
check "cleanup_on_exit's trap reaps CLEANUP_FS_PID too, VMM first" "$ok" "yes"

echo "== fix-round-12: --vmm cloud-hypervisor preflight requires a --kernel with virtio-fs support"
# Coordinator's own rig-validated detection: strings | grep -c virtio_fs
# discriminated cleanly (0 on a Firecracker CI kernel, 68 on cloud-hypervisor's
# own recommended kernel) with no build tooling and no guest boot required.
# Gated on --vmm cloud-hypervisor only -- Firecracker has no virtio-fs support
# at all, so there is deliberately no inverse/informational check on that arm.
pf_start=$(grep -n "^preflight() {" "$SCRIPT" | head -n1 | cut -d: -f1)
check "preflight helper still exists" "$([ -n "$pf_start" ] && echo yes || echo no)" "yes"

pf_end=""
pf_body=""
if [ -n "$pf_start" ]; then
  pf_end=$(awk -v s="$pf_start" 'NR>s && /^}$/{print NR; exit}' "$SCRIPT")
  if [ -n "$pf_end" ]; then
    pf_body="$(sed -n "${pf_start},${pf_end}p" "$SCRIPT")"
  fi
fi

# Scoped to preflight()'s own body, not the whole script: lock_down() has its
# own, unrelated "if [ \"\$VMM\" = \"cloud-hypervisor\" ]; then" (it decides
# whether to ship ch-config.json), which is a false-positive match for a
# whole-script grep and would make this check fail even when preflight's own
# gating is exactly right.
check "preflight's virtio-fs check is gated on cloud-hypervisor, and appears exactly once" \
  "$([ "$(printf '%s\n' "$pf_body" | grep -cE '^  if \[ "\$VMM" = "cloud-hypervisor" \]; then$')" -eq 1 ] && echo yes || echo no)" "yes"

check "no unconditional or firecracker-gated virtio-fs kernel check exists within preflight (no inverse check on that arm)" \
  "$([ "$(printf '%s\n' "$pf_body" | grep -cE '^  if \[ "\$VMM" = "firecracker" \]; then$')" -eq 0 ] && echo yes || echo no)" "yes"

check "preflight's kernel-version check runs before the virtio-fs check (both apply regardless of order, but keep the general gate first)" \
  "$([ "$(printf '%s\n' "$pf_body" | grep -nF 'kernel_at_least' | head -n1 | cut -d: -f1)" -lt "$(printf '%s\n' "$pf_body" | grep -nE '\[ "\$VMM" = "cloud-hypervisor" \]; then' | head -n1 | cut -d: -f1)" ] && echo yes || echo no)" "yes"

check "the virtio-fs preflight message names CONFIG_VIRTIO_FS, the --kernel path, and the strings/grep command it ran" \
  "$([ "$(printf '%s\n' "$pf_body" | grep -cF 'CONFIG_VIRTIO_FS')" -ge 1 ] && [ "$(printf '%s\n' "$pf_body" | grep -cF 'strings $KERNEL | grep -c virtio_fs')" -ge 1 ] && echo yes || echo no)" "yes"
check "the virtio-fs preflight message tells the operator Firecracker CI kernels do not carry the driver" \
  "$([ "$(printf '%s\n' "$pf_body" | grep -cF "Firecracker's CI kernels")" -ge 1 ] && echo yes || echo no)" "yes"
check "the virtio-fs preflight message directs the operator to cloud-hypervisor's own recommended kernel" \
  "$([ "$(printf '%s\n' "$pf_body" | grep -cF 'recommended kernel')" -ge 1 ] && echo yes || echo no)" "yes"

# Two kernel checks live in preflight -- the guest-version floor and the
# virtio-fs arm -- and each says 'is missing or unreadable' for its own
# refusal: exactly two. Only the virtio-fs arm still requires 'strings'
# (binutils): the guest-version read is a plain grep with no prerequisite,
# so exactly one of each of those -- one more is a copy nobody owns, one
# fewer is a check that lost its guard.
check "the two kernel checks in preflight each distinguish a missing/unreadable --kernel" \
  "$([ "$(printf '%s\n' "$pf_body" | grep -cF 'is missing or unreadable')" -eq 2 ] && echo yes || echo no)" "yes"
check "only the virtio-fs kernel check requires the 'strings' tool and names the binutils package if absent (the guest-version read is a plain grep)" \
  "$([ "$(printf '%s\n' "$pf_body" | grep -cF "'strings' is required")" -eq 1 ] && [ "$(printf '%s\n' "$pf_body" | grep -cF 'binutils')" -eq 1 ] && echo yes || echo no)" "yes"

# Behavioral assertion, not just source inspection: extract the virtio-fs
# if-block's own source (same extraction-and-sourcing pattern already used for
# hardlink_or_copy_bin) and actually RUN it, inside a stub function, against
# three synthetic --kernel files and one PATH-stripped environment, asserting
# real exit codes and real stderr content -- not merely that the right grep
# strings appear somewhere in the script.
# Anchored on the unique fix-round-12 comment that immediately precedes the
# block, then takes the first "if [" line after it -- NOT a grep for the
# literal `if [ "$VMM" = "cloud-hypervisor" ]; then` text itself. A literal-
# text match is fragile in exactly the way this behavioral extraction is
# meant to guard against: if a future edit renamed/restructured that one
# arm's gate condition, a bare-text grep would find zero matches at this
# (now-changed) block and silently fall through to whatever OTHER line in
# the script happens to read `if [ "$VMM" = "cloud-hypervisor" ]; then`
# verbatim (there is at least one, unrelated, elsewhere in the manifest-file
# list logic) -- extracting and running the WRONG block while still
# reporting "ok" on assertions that merely check "did $vfs_rc come back 0",
# because the wrong block also happens to no-op harmlessly for a firecracker
# scenario. Confirmed via mutation testing: inverting the real gate's
# condition text reproduced exactly this silent wrong-block fallthrough
# before this anchor fix.
vfs_anchor_line=$(grep -n '^  # Fix-round-12: cloud-hypervisor only, no inverse check on the firecracker arm\.$' "$SCRIPT" | head -n1 | cut -d: -f1)
vfs_block_start=""
if [ -n "$vfs_anchor_line" ]; then
  vfs_block_start=$(awk -v s="$vfs_anchor_line" 'NR>s && /^  if \[/{print NR; exit}' "$SCRIPT")
fi
vfs_block_body=""
if [ -n "$vfs_block_start" ]; then
  vfs_block_end=$(awk -v s="$vfs_block_start" 'NR>s && /^  fi$/{print NR; exit}' "$SCRIPT")
  if [ -n "$vfs_block_end" ]; then
    vfs_block_body="$(sed -n "${vfs_block_start},${vfs_block_end}p" "$SCRIPT")"
  fi
fi

vfs_ok_no_driver=no
vfs_ok_no_driver_stderr_1=no
vfs_ok_no_driver_stderr_2=no
vfs_ok_has_driver=no
vfs_ok_missing_kernel=no
vfs_ok_no_strings=no
vfs_ok_firecracker_skips=no
# Scenarios 3 and 4 below exercise the virtio_fs *content* check, which needs
# a real `strings` binary on THIS test-runner's own PATH (not the deliberately
# PATH-stripped subshell scenario 5 uses) -- a plain minimal container image
# (e.g. ubuntu:22.04 with no binutils installed) commonly lacks it. Skip those
# two scenarios' assertions rather than reporting a false FAIL that is really
# "this harness has no strings/binutils", same treatment this file already
# gives shellcheck above when it is not installed.
vfs_host_has_strings=no
command -v strings >/dev/null 2>&1 && vfs_host_has_strings=yes
if [ "$vfs_host_has_strings" = "no" ]; then
  echo "  (skipping the two virtio_fs-content scenarios: 'strings' is not on this test runner's own PATH; install binutils to exercise them)"
fi
if [ -n "$vfs_block_body" ]; then
  vfs_tmpdir="$(mktemp -d)"
  vfs_no_driver_kernel="$vfs_tmpdir/fc-kernel.bin"
  printf 'not a real kernel, no matching strings here\n' >"$vfs_no_driver_kernel"
  vfs_has_driver_kernel="$vfs_tmpdir/ch-kernel.bin"
  { for _ in $(seq 1 68); do printf 'virtio_fs\n'; done; } >"$vfs_has_driver_kernel"
  vfs_missing_kernel="$vfs_tmpdir/does-not-exist.bin"

  vfs_snippet="$vfs_tmpdir/vfs_check.sh"
  {
    echo 'log() { :; }'
    echo 'run_vfs_check() {'
    printf '%s\n' "$vfs_block_body"
    echo '}'
  } >"$vfs_snippet"

  # 1) firecracker arm: the block must not even engage.
  (
    VMM="firecracker"; KERNEL="$vfs_missing_kernel"
    # VMM/KERNEL are read by the dynamically sourced snippet below, invisible
    # to shellcheck's static analysis -- : "marks" them read so SC2034
    # ("appears unused") does not fire; a plain disable comment is not
    # reliable here (it only suppresses the FIRST same-line/-code warning,
    # and its effect on a later statement can depend on what else is in the
    # subshell -- see scenario 5, which needed this same fix).
    : "$VMM" "$KERNEL"
    # shellcheck disable=SC1090
    . "$vfs_snippet"
    run_vfs_check
  ) >/dev/null 2>&1
  vfs_rc=$?
  [ "$vfs_rc" -eq 0 ] && vfs_ok_firecracker_skips=yes

  # 2) cloud-hypervisor arm, kernel path does not exist: distinct "missing or
  #    unreadable" message, not "no virtio-fs support".
  vfs_out="$(
    (
      VMM="cloud-hypervisor"; KERNEL="$vfs_missing_kernel"
      : "$VMM" "$KERNEL"  # see the comment on scenario 1 above
      # shellcheck disable=SC1090
      . "$vfs_snippet"
      run_vfs_check
    ) 2>&1
  )"
  vfs_rc=$?
  if [ "$vfs_rc" -ne 0 ] && printf '%s' "$vfs_out" | grep -qF 'missing or unreadable'; then
    vfs_ok_missing_kernel=yes
  fi

  # 3) cloud-hypervisor arm, kernel with no virtio_fs strings: fails, names
  #    CONFIG_VIRTIO_FS and Firecracker's CI kernels. Needs a real `strings`
  #    on this test runner's PATH -- see vfs_host_has_strings above.
  if [ "$vfs_host_has_strings" = "yes" ]; then
    vfs_out="$(
      (
        VMM="cloud-hypervisor"; KERNEL="$vfs_no_driver_kernel"
        : "$VMM" "$KERNEL"  # see the comment on scenario 1 above
        # shellcheck disable=SC1090
        . "$vfs_snippet"
        run_vfs_check
      ) 2>&1
    )"
    vfs_rc=$?
    if [ "$vfs_rc" -ne 0 ]; then
      vfs_ok_no_driver=yes
    fi
    printf '%s' "$vfs_out" | grep -qF 'CONFIG_VIRTIO_FS' && vfs_ok_no_driver_stderr_1=yes
    printf '%s' "$vfs_out" | grep -qF 'Firecracker' && vfs_ok_no_driver_stderr_2=yes

    # 4) cloud-hypervisor arm, kernel WITH virtio_fs strings: passes (exit 0).
    (
      VMM="cloud-hypervisor"; KERNEL="$vfs_has_driver_kernel"
      : "$VMM" "$KERNEL"  # see the comment on scenario 1 above
      # shellcheck disable=SC1090
      . "$vfs_snippet"
      run_vfs_check
    ) >/dev/null 2>&1
    vfs_rc=$?
    [ "$vfs_rc" -eq 0 ] && vfs_ok_has_driver=yes
  fi

  # 5) cloud-hypervisor arm, 'strings' unavailable on PATH: distinct failure
  #    naming the binutils package, not misreported as "no virtio-fs support".
  vfs_out="$(
    (
      # PATH is deliberately overridden here (not appended to) so
      # command -v strings fails inside the sourced snippet, exercising the
      # guard in preflight that says strings is required.
      # shellcheck disable=SC2123
      PATH="/nonexistent-vfs-test-path"
      VMM="cloud-hypervisor"; KERNEL="$vfs_has_driver_kernel"
      : "$VMM" "$KERNEL"  # see the comment on scenario 1 above
      # shellcheck disable=SC1090
      . "$vfs_snippet"
      run_vfs_check
    ) 2>&1
  )"
  vfs_rc=$?
  if [ "$vfs_rc" -ne 0 ] && printf '%s' "$vfs_out" | grep -qF 'binutils'; then
    vfs_ok_no_strings=yes
  fi

  rm -rf "$vfs_tmpdir"
fi
check "virtio-fs preflight check, actually run: firecracker arm never engages it (exits 0 even with a bogus --kernel)" "$vfs_ok_firecracker_skips" "yes"
check "virtio-fs preflight check, actually run: a missing --kernel file fails with 'missing or unreadable'" "$vfs_ok_missing_kernel" "yes"
if [ "$vfs_host_has_strings" = "yes" ]; then
  check "virtio-fs preflight check, actually run: a kernel with no virtio_fs strings fails (exit != 0)" "$vfs_ok_no_driver" "yes"
  check "...and that failure names CONFIG_VIRTIO_FS" "$vfs_ok_no_driver_stderr_1" "yes"
  check "...and that failure names Firecracker's CI kernels as the likely cause" "$vfs_ok_no_driver_stderr_2" "yes"
  check "virtio-fs preflight check, actually run: a kernel with virtio_fs strings passes (exit 0)" "$vfs_ok_has_driver" "yes"
fi
check "virtio-fs preflight check, actually run: 'strings' missing from PATH fails naming binutils" "$vfs_ok_no_strings" "yes"

echo "== the 5.18 kernel floor reads the GUEST kernel's version banner, not the host's uname"
# The fixed check (preflight, before the virtio-fs block): the --kernel file must
# carry a 'Linux version' banner -- an uncompressed vmlinux has one, a compressed
# bzImage does not -- of at least 5.18. Behavioral, the same extraction-and-
# sourcing pattern the virtio-fs scenarios above use, so the suite's synthetic
# kernels (no banner) no longer silently bypass the check: each outcome gets its
# own case, bannerless refusal included.
# Comment mentions do not count (the block's header describes the old bug this
# fixed); what must be gone is any EXECUTED uname, in command position.
check "preflight consults the guest kernel's banner, never the host's uname -r" \
  "$([ "$(printf '%s\n' "$pf_body" | grep 'uname -r' | grep -cv '^[[:space:]]*#')" -eq 0 ] && echo yes || echo no)" "yes"

gk_anchor_line=$(grep -n '^  # The 5.18 floor is the GUEST kernel' "$SCRIPT" | head -n1 | cut -d: -f1)
gk_block_body=""
if [ -n "$gk_anchor_line" ]; then
  gk_block_start=$(awk -v s="$gk_anchor_line" 'NR>s && /^  if \[/{print NR; exit}' "$SCRIPT")
  gk_block_end=$(awk -v s="$gk_block_start" 'NR>=s && /guest kernel >= 5.18/{print NR; exit}' "$SCRIPT")
  if [ -n "$gk_block_start" ] && [ -n "$gk_block_end" ]; then
    gk_block_body="$(sed -n "${gk_block_start},${gk_block_end}p" "$SCRIPT")"
  fi
fi
gk_ok_block=yes
[ -n "$gk_block_body" ] || gk_ok_block=no
check "the guest-version check's block is extractable by its anchor comment" "$gk_ok_block" "yes"

gk_ok_new=no; gk_ok_new_log=no
gk_rc_old=9; gk_ok_old_msg=no
gk_rc_bannerless=9; gk_ok_bannerless_msg=no
gk_rc_missing=9; gk_ok_missing_msg=no
gk_ok_big=no  # set yes only by the vmlinux-sized scenario below
if [ -n "$gk_block_body" ]; then
  # kernel_at_least, the helper the block calls, comes along (same
  # extraction-and-sourcing precedent as hardlink_or_copy_bin above).
  ka_start=$(grep -n '^kernel_at_least()' "$SCRIPT" | head -n1 | cut -d: -f1)
  ka_end=$(awk -v s="$ka_start" 'NR>s && /^}$/{print NR; exit}' "$SCRIPT")
  gk_tmpdir="$(mktemp -d)"
  gk_snippet="$gk_tmpdir/gk_check.sh"
  {
    echo 'log() { echo "log: $*"; }'
    sed -n "${ka_start},${ka_end}p" "$SCRIPT"
    echo 'run_gk_check() {'
    printf '%s\n' "$gk_block_body"
    echo '}'
  } >"$gk_snippet"

  # 1) a 5.18+ banner passes, and the log line names the release it read.
  (
    KERNEL="$gk_tmpdir/new-kernel.bin"
    printf 'Linux version 6.8.0-31-generic\n' >"$KERNEL"
    : "$KERNEL"  # read by the sourced snippet; see the vfs scenarios' comment
    # shellcheck disable=SC1090
    . "$gk_snippet"
    run_gk_check
  ) >"$gk_tmpdir/new.out" 2>&1 && gk_ok_new=yes
  grep -qF 'guest kernel >= 5.18' "$gk_tmpdir/new.out" && grep -qF '6.8.0-31-generic' "$gk_tmpdir/new.out" && gk_ok_new_log=yes

  # 1b) a mid-string mention of the banner text BEFORE the real banner must
  #     not win: the match is anchored to the start of a printable run
  #     (a preceding non-printable byte), the semantics strings' line
  #     anchoring had, so an image that merely mentions the words in some
  #     driver string cannot shadow the real banner.
  gk_ok_midstring=no
  (
    KERNEL="$gk_tmpdir/midstring-kernel.bin"
    {
      printf 'some driver string mentions Linux version 9.9.0-fake mid-string\n'
      printf 'Linux version 6.8.0-31-generic\n'
    } >"$KERNEL"
    : "$KERNEL"
    # shellcheck disable=SC1090
    . "$gk_snippet"
    run_gk_check
  ) >"$gk_tmpdir/midstring.out" 2>&1
  # " (guest kernel" pins the token's END: a [^ ]* token that swallowed the
  # strings after the banner's NUL would read "6.8.0-31-genericmorebytes"
  # and still match a bare 'is 6.8.0-31-generic' grep
  grep -qF 'is 6.8.0-31-generic (guest kernel' "$gk_tmpdir/midstring.out" && gk_ok_midstring=yes

  # 1c) the real-vmlinux shape: the banner is a C string in the image, a NUL
  #     before and after, other strings around it. The token must end at the
  #     NUL (a [^ ]* token would swallow the following strings whole; bash
  #     drops NULs in the substitution and glues the pieces), and the NUL
  #     anchor must let the match happen at all.
  gk_ok_nul=no
  (
    KERNEL="$gk_tmpdir/nul-kernel.bin"
    printf 'ELF-junk\000Linux version 6.8.0-31-generic\000more\000bytes\n' >"$KERNEL"
    : "$KERNEL"
    # shellcheck disable=SC1090
    . "$gk_snippet"
    run_gk_check
  ) >"$gk_tmpdir/nul.out" 2>&1
  grep -qF 'is 6.8.0-31-generic (guest kernel' "$gk_tmpdir/nul.out" && gk_ok_nul=yes

  # 2) an older banner is refused naming the floor and the release it read.
  gk_rc_old=$(
    (
      KERNEL="$gk_tmpdir/old-kernel.bin"
      printf 'Linux version 5.15.0-91-generic\n' >"$KERNEL"
      : "$KERNEL"
      # shellcheck disable=SC1090
      . "$gk_snippet"
      run_gk_check
    ) >"$gk_tmpdir/old.out" 2>"$gk_tmpdir/old.err"
    echo $?
  )
  grep -qF 'older than the' "$gk_tmpdir/old.err" && grep -qF '5.15.0-91-generic' "$gk_tmpdir/old.err" && gk_ok_old_msg=yes

  # 3) a bannerless file is refused as not a vmlinux (the compressed-bzImage
  #    case), not as an old kernel.
  gk_rc_bannerless=$(
    (
      KERNEL="$gk_tmpdir/bannerless-kernel.bin"
      printf 'not a vmlinux, no banner here\n' >"$KERNEL"
      : "$KERNEL"
      # shellcheck disable=SC1090
      . "$gk_snippet"
      run_gk_check
    ) >"$gk_tmpdir/bannerless.out" 2>"$gk_tmpdir/bannerless.err"
    echo $?
  )
  grep -qF 'carries no version banner' "$gk_tmpdir/bannerless.err" && gk_ok_bannerless_msg=yes

  # 4b) a vmlinux-SIZED kernel passes under set -euo pipefail. This is the
  #     regression guard for the round-3 bug (awk's exit SIGPIPEd strings
  #     mid-write on a real vmlinux; pipefail turned it into a silent abort
  #     on exactly the kernels the check admits) and stays even though the
  #     read is now a single grep with no pipeline to SIGPIPE: any future
  #     reintroduction of an early-exiting reader shows up here first. The
  #     tiny fixtures above cannot trip that class: their writers finish
  #     before any reader could exit.
  # Captured the way the vfs scenarios capture theirs (out="$( ( ... ) 2>&1 )";
  # rc=$?): a `(...) || handler` would put the subshell in a tested context,
  # and set -e is then disabled INSIDE it entirely -- the 141 the scenario
  # exists to catch would never abort anything, and the check would pass
  # vacuously (found the hard way: the first version of this scenario did
  # exactly that).
  gk_big_out="$(
    (
      set -euo pipefail
      KERNEL="$gk_tmpdir/big-kernel.bin"
      {
        printf 'Linux version 6.8.0-31-generic\n'
        # ~13 MB past the banner: the SIGPIPE must actually reach strings,
        # and with less the race can let strings finish before awk exits (the
        # reviewer reproduced the 141 at ~11 MB; a small pad is not reliable)
        for _ in $(seq 1 1200000); do printf 'padding_string_line_%s\n' "$_"; done
        printf 'Linux version 5.4.0-not-the-first-banner\n'
      } >"$KERNEL"
      : "$KERNEL"
      # shellcheck disable=SC1090
      . "$gk_snippet"
      run_gk_check
    ) 2>&1
  )"
  gk_big_rc=$?
  # <<<: the output is data, not a filename (the first version passed it as
  # grep's FILE argument and grep failed with "No such file or directory",
  # failing the check for the wrong reason).
  if grep -qF '6.8.0-31-generic' <<<"$gk_big_out" && [ "$gk_big_rc" -eq 0 ]; then
    gk_ok_big=yes
  fi

  # 4) a missing file is refused as missing/unreadable, before any version read.
  gk_rc_missing=$(
    (
      KERNEL="$gk_tmpdir/does-not-exist.bin"
      : "$KERNEL"
      # shellcheck disable=SC1090
      . "$gk_snippet"
      run_gk_check
    ) >"$gk_tmpdir/missing.out" 2>"$gk_tmpdir/missing.err"
    echo $?
  )
  grep -qF 'missing or unreadable' "$gk_tmpdir/missing.err" && gk_ok_missing_msg=yes

  rm -rf "$gk_tmpdir"
fi
check "guest-version check, actually run: a kernel with a 5.18+ banner passes and the log names its release" "$gk_ok_new" "yes"
check "...and the log line says which kernel the release came from" "$gk_ok_new_log" "yes"
check "guest-version check, actually run: an older banner fails (exit != 0) naming the release and the floor" \
  "$([ "$gk_rc_old" -ne 0 ] && [ "$gk_ok_old_msg" = yes ] && echo yes || echo no)" "yes"
check "guest-version check, actually run: a bannerless file fails as 'carries no version banner' (the bzImage case)" \
  "$([ "$gk_rc_bannerless" -ne 0 ] && [ "$gk_ok_bannerless_msg" = yes ] && echo yes || echo no)" "yes"
check "guest-version check, actually run: a missing --kernel fails as 'missing or unreadable'" \
  "$([ "$gk_rc_missing" -ne 0 ] && [ "$gk_ok_missing_msg" = yes ] && echo yes || echo no)" "yes"
check "guest-version check, actually run: a vmlinux-sized kernel passes under set -euo pipefail (the SIGPIPE trap)" "$gk_ok_big" "yes"
check "guest-version check, actually run: a mid-string banner mention does not shadow the real banner" "$gk_ok_midstring" "yes"
check "guest-version check, actually run: a NUL-delimited banner (the real-vmlinux shape) reads exactly its release" "$gk_ok_nul" "yes"

echo "== fix-round-12/13: the A/B is not a clean VMM swap -- three differences, none chosen, recorded together for the Task 20/21 write-up"
check "the manifest or a header comment records that the two VMM arms use different kernels (caveat for any A/B comparison)" \
  "$([ "$(grep -ciF 'VMM-plus-kernel' "$SCRIPT")" -ge 1 ] && echo yes || echo no)" "yes"
# Fix-round-13 added two more differences chasing the shared=on defect down --
# both must land in the SAME comment block as the round-12 kernel caveat, not
# scattered, so a reader of the write-up finds all three together.
check "...and records that cloud-hypervisor v53.0 has no copy-on-write restore mode (second caveat item, same place)" \
  "$([ "$(grep -ciF 'No copy-on-write restore mode' "$SCRIPT")" -ge 1 ] && echo yes || echo no)" "yes"
check "...and records that the two arms now use different guest memory backing -- shared vs. private (third caveat item, same place)" \
  "$([ "$(grep -ciF 'Different guest memory backing' "$SCRIPT")" -ge 1 ] && echo yes || echo no)" "yes"
check "...and ties that third item explicitly to spec section 7.3's memory arithmetic / standby-density basis" \
  "$([ "$(grep -cF 'section 7.3' "$SCRIPT")" -ge 1 ] && echo yes || echo no)" "yes"

echo "== fix-round-14: the snapshot is VERIFIED before it is published, and a failed verify leaves the previous one intact"
# The defect this section pins: main() used to be write_manifest -> lock_down ->
# verify_restore, so the artifact was sealed into $OUT before anything proved it could
# restore, and nothing rolled it back. A failed verification therefore left $OUT holding
# a complete, root-owned, 0444/0555 snapshot whose manifest hash matches its own bytes --
# so every worker's startup verification PASSES and the tier boots on an artifact known
# not to restore. Compounding: a rebuild overwrote $OUT in place, so a failed rebuild
# destroyed a previously-good snapshot and replaced it with a broken one.
#
# Three checks, in increasing strength: the order in main(), that only publish_snapshot
# names $OUT at all, and then the behaviour itself -- main() actually run, with the real
# publish_snapshot and the real cleanup_on_exit, against real directories.
main_start=$(grep -n "^main() {" "$SCRIPT" | head -n1 | cut -d: -f1)
main_body=""
if [ -n "$main_start" ]; then
  main_end=$(awk -v s="$main_start" 'NR>s && /^}$/{print NR; exit}' "$SCRIPT")
  if [ -n "$main_end" ]; then
    main_body="$(sed -n "${main_start},${main_end}p" "$SCRIPT")"
  fi
fi
check "main() was found" "$([ -n "$main_body" ] && echo yes || echo no)" "yes"
lock_line=$(printf '%s\n' "$main_body" | grep -nE '^  lock_down$' | head -n1 | cut -d: -f1)
verify_line=$(printf '%s\n' "$main_body" | grep -nE '^  verify_restore$' | head -n1 | cut -d: -f1)
publish_line=$(printf '%s\n' "$main_body" | grep -nE '^  publish_snapshot$' | head -n1 | cut -d: -f1)
check "main() calls publish_snapshot at all" "$([ -n "$publish_line" ] && echo yes || echo no)" "yes"
check "main() seals (lock_down) before it verifies" \
  "$([ -n "$lock_line" ] && [ -n "$verify_line" ] && [ "$lock_line" -lt "$verify_line" ] && echo yes || echo no)" "yes"
check "main() verifies BEFORE it publishes (the whole point: an unverified snapshot never reaches \$OUT)" \
  "$([ -n "$verify_line" ] && [ -n "$publish_line" ] && [ "$verify_line" -lt "$publish_line" ] && echo yes || echo no)" "yes"

# Only publish_snapshot may name $OUT as a destination. Scoped to each function's own
# body rather than grepped whole-script, because $OUT appears in a dozen comments.
fn_body() {
  local start end
  start=$(grep -n "^$1() {" "$SCRIPT" | head -n1 | cut -d: -f1)
  [ -n "$start" ] || return 0
  end=$(awk -v s="$start" 'NR>s && /^}$/{print NR; exit}' "$SCRIPT")
  [ -n "$end" ] || return 0
  sed -n "${start},${end}p" "$SCRIPT" | grep -v '^\s*#'
}
check "lock_down installs into \$PENDING" \
  "$([ "$(fn_body lock_down | grep -cF 'install -m 0644 "$STAGE/$f" "$PENDING/$f"')" -ge 1 ] && echo yes || echo no)" "yes"
check "lock_down writes nothing under \$OUT" \
  "$(fn_body lock_down | grep -cF '"$OUT/')" "0"
check "lock_down registers the unpublished snapshot for cleanup" \
  "$([ "$(fn_body lock_down | grep -cF 'CLEANUP_PENDING_DIR="$PENDING"')" -ge 1 ] && echo yes || echo no)" "yes"
check "verify_restore_firecracker links out of \$PENDING, not \$OUT" \
  "$([ "$(fn_body verify_restore_firecracker | grep -cF 'link_snapshot_file "$PENDING/')" -ge 3 ] && [ "$(fn_body verify_restore_firecracker | grep -cF 'link_snapshot_file "$OUT/')" -eq 0 ] && echo yes || echo no)" "yes"
check "verify_restore_cloud_hypervisor links out of \$PENDING, not \$OUT" \
  "$([ "$(fn_body verify_restore_cloud_hypervisor | grep -cF 'link_snapshot_file "$PENDING/')" -ge 4 ] && [ "$(fn_body verify_restore_cloud_hypervisor | grep -cF 'link_snapshot_file "$OUT/')" -eq 0 ] && echo yes || echo no)" "yes"
check "cleanup_on_exit removes the unpublished snapshot on any exit path" \
  "$([ "$(fn_body cleanup_on_exit | grep -cF 'CLEANUP_PENDING_DIR')" -ge 1 ] && echo yes || echo no)" "yes"
# macOS 15 refuses a non-root rename of a directory without write permission on it; Linux and
# root do not, so no CI job would see these lines go missing. Pin where they sit.
pub_line() { fn_body publish_snapshot | grep -nF "$1" | head -n1 | cut -d: -f1; }
in_order() {
  local a b c
  a="$(pub_line "$1")" b="$(pub_line "$2")" c="$(pub_line "$3")"
  [ -n "$a" ] && [ -n "$b" ] && [ -n "$c" ] && [ "$a" -lt "$b" ] && [ "$b" -lt "$c" ] && echo yes || echo no
}
check "publish_snapshot unlocks \$PENDING just for its rename into \$OUT, then reseals \$OUT 0555" \
  "$(in_order 'chmod u+w "$PENDING"' 'mv "$PENDING" "$OUT"' 'chmod 0555 "$OUT" || sealed=no')" "yes"
check "publish_snapshot unlocks the previous \$OUT just for its rename aside" \
  "$(in_order 'rm_rf_jail "$retired"' 'chmod u+w "$OUT"' 'mv "$OUT" "$retired"')" "yes"
# Unlocked before the previous $OUT is moved aside: then only the rename itself can fail
# between the two renames.
check "publish_snapshot unlocks \$PENDING before moving the previous \$OUT aside" \
  "$(in_order 'chmod u+w "$PENDING"' 'chmod u+w "$OUT"' 'mv "$OUT" "$retired"')" "yes"
check "cleanup_on_exit seals a published \$OUT an exit left unsealed" \
  "$([ "$(fn_body cleanup_on_exit | grep -cF 'chmod 0555 "$CLEANUP_UNSEALED_OUT"')" -ge 1 ] && echo yes || echo no)" "yes"

# Behavioural: run the REAL main(), publish_snapshot and cleanup_on_exit against real
# directories, with the phases that need KVM and root stubbed out.
#
# The extracted snippet is written INSIDE this tests/ directory, not under /tmp: every
# path this suite reasons about is computed from $DIR, and a snippet living somewhere
# else has produced confidently wrong answers on this branch before.
#
# lock_down is the REAL function, extracted and run, with only `install` and `chown`
# shadowed by shell functions (a non-root CI runner cannot chown root:root, and
# install(1)'s -m/-o flags are not the property under test). That matters: it is
# lock_down's choice of DESTINATION that the pre-fix code got wrong, so a stubbed
# lock_down would have hidden the defect behind the harness. publish_snapshot,
# cleanup_on_exit and main are real too.
pub_tmproot="$(mktemp -d "$DIR/tests/.publish-scenario.XXXXXX")"
trap 'chmod -R u+rwX "$pub_tmproot" 2>/dev/null; rm -rf "$pub_tmproot"' EXIT
pub_snippet="$pub_tmproot/publish_snippet.sh"
pub_log="$pub_tmproot/publish.log"
{
  fn_body cleanup_on_exit
  fn_body build_vm_cgroup_release
  fn_body lock_down
  fn_body refuse_unreplaceable_out
  fn_body publish_snapshot
  fn_body seed_verify_cache
  printf '%s\n' "$main_body"
} >"$pub_snippet"

# Two snapshots in $1, as in a snapshots root that --out names by mistake.
pub_seed_tree() {
  mkdir -p "$1/a" "$1/b"
  printf 'SNAP-A\n' >"$1/a/manifest.json"
  printf 'SNAP-B\n' >"$1/b/manifest.json"
}

# $1 = verify outcome (0 or 1), $2 = what $OUT holds before the build: "pre" (a previously-good
# snapshot), "tree" (a directory of two snapshots), "files" (a directory of other files),
# "hidden" (a directory holding only a dotfile), "file" (a regular file), "link-tree" (a symlink
# to a directory of two snapshots), "dangling" (a symlink to nothing), "unreadable" (a
# directory of other files, mode 000), "nested" (a snapshot with two snapshots under it),
# "empty" (an empty directory), "late-tree" (nothing, until the build writes a directory of two
# snapshots there), or anything else for no $OUT. The path of $OUT is written to
# $pub_tmproot/last_out. $3 = the mock
# microvm-worker's exit code for the verify-cache seed ("none": no binary at all), $4 = the
# faults publish_snapshot meets, space-separated: "mv-out" (renaming the previous $OUT aside
# fails), "mv-pending" (renaming $PENDING onto $OUT fails), "mv-back" (renaming the previous
# snapshot back fails), "seal-once" (the first chmod 0555 of $OUT fails, as an exit before the
# seal would leave it), "seal" (every one fails), or none. The script's log goes to $pub_log.
# Echoes "<exit code>|<manifest contents or MISSING>|<mode>|<leftover pending/retired dirs>|<seed>",
# <mode> being ro or rw for $OUT's owner write bit, or - when there is no $OUT,
# <seed> being the mock's argv and what $OUT held when it ran (manifest), or NONE.
run_publish_scenario() {
  local verify_rc="$1" seed="$2" worker_rc="${3:-0}" fault="${4:-}"
  : >"$pub_log"
  local root out rc manifest mode leftovers seeded
  root="$(mktemp -d "$pub_tmproot/scenario.XXXXXX")"
  out="$root/snapshots/default"
  printf '%s\n' "$out" >"$pub_tmproot/last_out"
  case "$seed" in
    tree) pub_seed_tree "$out" ;;
    files) mkdir -p "$out" && printf 'keep\n' >"$out/notes.txt" ;;
    hidden) mkdir -p "$out" && printf 'keep\n' >"$out/.keep" ;;
    file) mkdir -p "${out%/*}" && printf 'keep\n' >"$out" ;;
    link-tree) pub_seed_tree "$root/elsewhere" && mkdir -p "${out%/*}" && ln -s "$root/elsewhere" "$out" ;;
    dangling) mkdir -p "${out%/*}" && ln -s "$root/nowhere" "$out" ;;
    unreadable) mkdir -p "$out" && printf 'keep\n' >"$out/notes.txt" && chmod 000 "$out" ;;
    nested) mkdir -p "$out" && printf 'PREVIOUS-GOOD\n' >"$out/manifest.json" && pub_seed_tree "$out" ;;
    empty) mkdir -p "$out" ;;
  esac
  if [ "$worker_rc" != none ]; then
    # The mock records its argv, its environment's SH_SNAPSHOT_DIR (env -i must clear it),
    # and the published manifest it was pointed at, then exits as told. Literal: the mock's
    # own shell expands these, not this one.
    # shellcheck disable=SC2016
    printf '#!/bin/sh\nprintf "%%s %%s %%s snapdir=%%s|" "$0" "$1" "$(cat "$2/manifest.json")" "${SH_SNAPSHOT_DIR:-unset}" >>"%s"\nexit %s\n' \
      "$root/seed.log" "$worker_rc" >"$root/microvm-worker"
    chmod 0755 "$root/microvm-worker"
  fi
  if [ "$seed" = "pre" ]; then
    mkdir -p "$out"
    printf 'PREVIOUS-GOOD\n' >"$out/manifest.json"
    # Sealed, as lock_down and publish_snapshot leave a published one.
    chmod 0444 "$out/manifest.json"
    chmod 0555 "$out"
  fi
  rc=0
  (
    # set -e is what the real script runs under, and it is what makes a failing
    # verify_restore abort main() instead of falling through to publish_snapshot.
    set -euo pipefail
    OUT="$out"
    STAGE="$root/stage"
    mkdir -p "$STAGE"
    # What boot_quiesce_snapshot/write_manifest would have left in $STAGE for the real
    # lock_down to seal. manifest.json's contents are the marker the assertions read.
    for f in vmstate memfile kernel rootfs agent; do printf 'stub-%s\n' "$f" >"$STAGE/$f"; done
    printf 'FRESHLY-BUILT\n' >"$STAGE/manifest.json"
    VMM="firecracker"
    WORKER_BIN="$root/microvm-worker"
    export SH_SNAPSHOT_DIR="/must-not-reach-the-seed"
    PENDING=""
    CLEANUP_PID=""
    CLEANUP_JAIL=""
    CLEANUP_EXTRA_DIR=""
    CLEANUP_FS_PID=""
    CLEANUP_PENDING_DIR=""
    CLEANUP_BUILD_VM_CG=""
    CLEANUP_UNSEALED_OUT=""
    log() { echo "$*" >>"$pub_log"; }
    # The faults publish_snapshot must survive, injected at the one call each names. A
    # global, not run_publish_scenario's local: bash 3.2 has popped the locals by the time
    # the EXIT trap's chmod runs. The real tools are called by path, not through `command`:
    # GNU bash 3.2 exits under set -e when a `command` builtin fails, even on the left of ||.
    PUB_FAULT=" $fault "
    PUB_MV="$(command -v mv)"
    PUB_CHMOD="$(command -v chmod)"
    has_fault() { case "$PUB_FAULT" in *" $1 "*) return 0 ;; esac; return 1; }
    mv() {
      if has_fault mv-out && [ "$1" = "$OUT" ]; then return 1; fi
      if has_fault mv-pending && [ "$1" = "$PENDING" ]; then return 1; fi
      if has_fault mv-back && [ "$2" = "$OUT" ] && [ "$1" != "$PENDING" ]; then return 1; fi
      "$PUB_MV" "$@"
    }
    chmod() {
      if [ "$1" = 0555 ] && [ "$2" = "$OUT" ]; then
        if has_fault seal; then return 1; fi
        if has_fault seal-once; then
          PUB_FAULT="${PUB_FAULT/ seal-once / }"
          return 1
        fi
      fi
      "$PUB_CHMOD" "$@"
    }
    # rm_rf_jail's mount-table guard reads /proc/mounts, which does not exist on a
    # macOS dev machine; the property under test is what gets removed and when, not
    # that guard (which build-snapshot.test.sh covers elsewhere).
    rm_rf_jail() {
      # The real script runs as root, which ignores the 0555 lock_down applies. This
      # harness does not, so make the tree writable before removing it -- otherwise
      # the scenario's own cleanup, not the code under test, is what fails.
      chmod -R u+rwX "$@" 2>/dev/null || true
      rm -rf "$@"
    }
    jail_unmount_dev() { :; }
    require_root() { :; }
    preflight() { :; }
    # This harness's $OUT is far deeper than a real one; the length check has its own tests.
    refuse_long_out_parent() { :; }
    build_agent() { log "BUILD-STARTED"; }
    assemble_rootfs() { :; }
    boot_quiesce_snapshot() { :; }
    # late-tree: $OUT changes while the build runs, after main()'s first look at it.
    write_manifest() { if [ "$seed" = late-tree ]; then pub_seed_tree "$OUT"; fi; }
    # Shadow only what a non-root runner cannot do. The real lock_down (sourced from
    # the snippet below) is what decides WHERE the snapshot is sealed, which is the
    # whole question here.
    install() { cp "${@:$#-1:1}" "${@:$#:1}"; }
    chown() { :; }
    verify_restore() { return "$verify_rc"; }
    : "$OUT" "$STAGE" "$PENDING" "$VMM" "$WORKER_BIN" "$CLEANUP_PID" "$CLEANUP_JAIL" \
      "$CLEANUP_EXTRA_DIR" "$CLEANUP_FS_PID" "$CLEANUP_PENDING_DIR" "$CLEANUP_UNSEALED_OUT"
    # shellcheck disable=SC1090
    . "$pub_snippet"
    trap cleanup_on_exit EXIT
    main
  ) >/dev/null 2>&1
  rc=$?
  # Deliberately NOT `( ... ) || rc=$?`: errexit is suppressed inside a compound command
  # that is the left operand of `||`, so the subshell's own `set -e` would not abort
  # main() on a failing verify_restore and both failure scenarios would report success --
  # observed while writing this test.
  if [ -f "$out/manifest.json" ]; then
    manifest="$(cat "$out/manifest.json")"
  else
    manifest="MISSING"
  fi
  # Published, $OUT must be as lock_down sealed it: not writable even by its owner.
  mode="-"
  if [ -d "$out" ]; then
    # The owner's write bit, not `[ -w ]`, which is always true for root.
    case "$(ls -ld "$out")" in d?w*) mode="rw" ;; *) mode="ro" ;; esac
  fi
  leftovers="$(find "$root/snapshots" -maxdepth 1 -name '.build-snapshot-*' 2>/dev/null | wc -l | tr -d ' ')"
  seeded="NONE"
  if [ -f "$root/seed.log" ]; then
    seeded="$(sed -e "s#$root/microvm-worker#BIN#" -e "s#$out#OUT#" "$root/seed.log")"
  fi
  printf '%s|%s|%s|%s|%s\n' "$rc" "$manifest" "$mode" "$leftovers" "$seeded"
}

got="$(run_publish_scenario 0 pre)"
check "verify passes, previous snapshot present: main succeeds, \$OUT holds the NEW snapshot, nothing left behind, the verify cache is seeded from the published \$OUT with a cleared environment" \
  "$got" "0|FRESHLY-BUILT|ro|0|BIN -verify-snapshot FRESHLY-BUILT snapdir=unset|"
got="$(run_publish_scenario 0 nopre)"
check "verify passes, no previous snapshot: main succeeds, \$OUT is created, nothing left behind, seeded" \
  "$got" "0|FRESHLY-BUILT|ro|0|BIN -verify-snapshot FRESHLY-BUILT snapdir=unset|"
# The verify-cache seed is best-effort: a failing (e.g. older) or missing worker binary never fails a
# build that would otherwise succeed.
got="$(run_publish_scenario 0 pre 1)"
check "the seed fails (an older microvm-worker): the build still succeeds and \$OUT is published" \
  "$got" "0|FRESHLY-BUILT|ro|0|BIN -verify-snapshot FRESHLY-BUILT snapdir=unset|"
got="$(run_publish_scenario 0 pre none)"
check "no microvm-worker binary: the build still succeeds, no seed" "$got" "0|FRESHLY-BUILT|ro|0|NONE"
# The two that would have gone green on the pre-fix order, with $OUT holding a sealed,
# self-consistent snapshot that does not restore:
got="$(run_publish_scenario 1 pre)"
check "verify FAILS: main fails, the PREVIOUS good snapshot is untouched, the unverified one is removed, nothing seeded" \
  "$got" "1|PREVIOUS-GOOD|ro|0|NONE"
got="$(run_publish_scenario 1 nopre)"
check "verify FAILS with no previous snapshot: main fails and \$OUT is never created" \
  "$got" "1|MISSING|-|0|NONE"
got="$(run_publish_scenario 0 pre 0 mv-out)"
check "the rename aside fails: main fails, and the PREVIOUS snapshot stays at \$OUT, sealed" \
  "$got" "1|PREVIOUS-GOOD|ro|0|NONE"
got="$(run_publish_scenario 0 pre 0 mv-pending)"
check "the rename onto \$OUT fails: main fails, the PREVIOUS snapshot is moved back and sealed, nothing left behind" \
  "$got" "1|PREVIOUS-GOOD|ro|0|NONE"
check "  ... and says so" \
  "$(grep -c '^the previous snapshot is back in .*/snapshots/default$' "$pub_log")" "1"
got="$(run_publish_scenario 0 pre 0 'mv-pending mv-back')"
check "the rename back fails too: main fails, and the PREVIOUS snapshot is left aside" \
  "$got" "1|MISSING|-|1|NONE"
check "  ... and the log sends the operator to it" \
  "$(grep -c '^the previous snapshot is in .*/snapshots/\.build-snapshot-retired\.[0-9]*: move it back to .*/snapshots/default and chmod 0555 it$' "$pub_log")" "1"
got="$(run_publish_scenario 0 pre 0 'mv-pending seal')"
check "the reseal after the rename back fails: main fails, the PREVIOUS snapshot is at \$OUT, writable" \
  "$got" "1|PREVIOUS-GOOD|rw|0|NONE"
check "  ... and the log says it is back in \$OUT, not in the retired path" \
  "$(grep -c '^the previous snapshot is back in .*/snapshots/default, but still writable by its owner: chmod 0555 it$' "$pub_log")" "1"
got="$(run_publish_scenario 0 nopre 0 mv-pending)"
check "the rename onto \$OUT fails with no previous snapshot: main fails, nothing left behind" \
  "$got" "1|MISSING|-|0|NONE"
got="$(run_publish_scenario 0 pre 0 seal-once)"
check "the seal fails once: main fails, and cleanup_on_exit seals the published \$OUT" \
  "$got" "1|FRESHLY-BUILT|ro|0|NONE"
got="$(run_publish_scenario 0 pre 0 seal)"
check "the seal keeps failing: main fails rather than report a writable \$OUT published" \
  "$got" "1|FRESHLY-BUILT|rw|0|NONE"

# --out names a directory that is not one snapshot (e.g. the snapshots root): it is never
# replaced, so nothing under it is moved or deleted.
pub_out() { cat "$pub_tmproot/last_out"; }
pub_tree() {
  local o
  o="$(pub_out)"
  printf '%s %s' "$(cat "$o/a/manifest.json" 2>/dev/null || echo GONE)" \
    "$(cat "$o/b/manifest.json" 2>/dev/null || echo GONE)"
}
got="$(run_publish_scenario 0 tree)"
check "\$OUT is a directory of snapshots: main fails and publishes nothing" "$got" "1|MISSING|rw|0|NONE"
check "  ... both snapshots under it are untouched" "$(pub_tree)" "SNAP-A SNAP-B"
check "  ... it stops before building" "$(grep -c '^BUILD-STARTED$' "$pub_log")" "0"
check "  ... and the log names what it found" \
  "$(grep -c '^--out .*/snapshots/default holds 2 snapshot(s), so it is not one snapshot: pass the snapshot'"'"'s own directory, e.g. .*/snapshots/default/a$' "$pub_log")" "1"
got="$(run_publish_scenario 0 files)"
check "\$OUT is a directory of other files: main fails, the files are untouched" \
  "$got|$(cat "$(pub_out)/notes.txt" 2>/dev/null)" "1|MISSING|rw|0|NONE|keep"
check "  ... and the log says what it holds and what to do" \
  "$(grep -c '^--out .*/snapshots/default is not empty and has no manifest.json, so it is not a snapshot: remove it, or pass a new or empty directory$' "$pub_log")" "1"
got="$(run_publish_scenario 0 hidden)"
check "\$OUT holds only a dotfile: main fails, the dotfile is untouched" \
  "$got|$(cat "$(pub_out)/.keep" 2>/dev/null)" "1|MISSING|rw|0|NONE|keep"
got="$(run_publish_scenario 0 file)"
check "\$OUT is a regular file: main fails, the file is untouched" \
  "$got|$(cat "$(pub_out)" 2>/dev/null)" "1|MISSING|-|0|NONE|keep"
got="$(run_publish_scenario 0 link-tree)"
check "\$OUT is a symlink to a directory of snapshots: main fails, the link and both snapshots are untouched" \
  "$got|$([ -L "$(pub_out)" ] && echo link)|$(pub_tree)" "1|MISSING|ro|0|NONE|link|SNAP-A SNAP-B"
got="$(run_publish_scenario 0 dangling)"
check "\$OUT is a symlink to nothing: main fails, the link is untouched" \
  "$got|$([ -L "$(pub_out)" ] && echo link)" "1|MISSING|-|0|NONE|link"
check "  ... and the log says so" "$(grep -c '^--out .*/snapshots/default is a symlink to nothing: nothing was changed$' "$pub_log")" "1"
got="$(run_publish_scenario 0 unreadable)"
chmod 0755 "$(pub_out)"
# Root can list a mode-000 directory, so there it is refused for holding a file instead.
check "\$OUT is a directory it cannot list: main fails, its files are untouched" \
  "$got|$(cat "$(pub_out)/notes.txt" 2>/dev/null)" "1|MISSING|ro|0|NONE|keep"
if [ "$(id -u)" != 0 ]; then
  check "  ... and the log says it cannot be checked" \
    "$(grep -c '^--out .*/snapshots/default cannot be listed, so it cannot be checked for snapshots: nothing was changed$' "$pub_log")" "1"
fi
got="$(run_publish_scenario 0 nested)"
check "\$OUT is a snapshot with snapshots under it: main fails, all three are untouched" \
  "$got|$(pub_tree)" "1|PREVIOUS-GOOD|rw|0|NONE|SNAP-A SNAP-B"
got="$(run_publish_scenario 0 empty)"
check "\$OUT is an empty directory: the snapshot is published there" \
  "$got" "0|FRESHLY-BUILT|ro|0|BIN -verify-snapshot FRESHLY-BUILT snapdir=unset|"
got="$(run_publish_scenario 0 late-tree)"
check "\$OUT becomes a directory of snapshots during the build: publishing refuses, nothing left behind" \
  "$got" "1|MISSING|rw|0|NONE"
check "  ... both snapshots under it are untouched" "$(pub_tree)" "SNAP-A SNAP-B"
check "  ... the build ran, and the log says its snapshot is discarded" \
  "$(grep -c '^BUILD-STARTED$' "$pub_log")|$(grep -c '^--out .* holds 2 snapshot(s), .*; the snapshot this build made is discarded$' "$pub_log")" "1|1"
check "the usage text says --out is the snapshot's own directory and what an existing one gets" \
  "$(grep -c -E '^--out DIR +the snapshot.s own directory, not a parent of snapshots' "$SCRIPT")|$(grep -c 'A snapshot already there is replaced;' "$SCRIPT")" "1|1"
chmod -R u+rwX "$pub_tmproot" 2>/dev/null
rm -rf "$pub_tmproot"
trap - EXIT

echo "== --out's parent is short enough for the verify step's sockets"
lp_snippet="$(fn_body max_pid_digits; fn_body refuse_long_out_parent)"
# $1 = VMM, $2 = the parent's length in bytes, $3 = pid digits, or "host" for this host's own,
# $4 = "default" when --out was not given. Echoes "<exit code>|<last line printed>".
lp_run() {
  local out rc=0
  out="$(
    set -euo pipefail
    VMM="$1"
    OUT_GIVEN=yes
    if [ "${4:-}" = default ]; then OUT_GIVEN=""; fi
    : "$OUT_GIVEN" # read by refuse_long_out_parent, defined through eval below
    OUT="/$(printf 'p%.0s' $(seq 2 "$2"))/img"
    log() { echo "$*"; }
    eval "$lp_snippet"
    if [ "$3" != host ]; then eval "max_pid_digits() { echo $3; }"; fi
    refuse_long_out_parent
    echo ok
  )" || rc=$?
  printf '%s|%s\n' "$rc" "$(printf '%s\n' "$out" | tail -n1)"
}
check "firecracker, 7-digit pids: a 37-byte parent is accepted" "$(lp_run firecracker 37 7)" "0|ok"
check "firecracker, 7-digit pids: a 38-byte parent is refused, naming both lengths" \
  "$(lp_run firecracker 38 7 | grep -c '^1|--out /p*/img is too deep: its parent (/p*) is 38 bytes, and the verify step.s sockets under it allow at most 37 for firecracker: use a shorter --out$')" "1"
check "a defaulted --out that is too deep is refused as the default, with a path to pass instead" \
  "$(lp_run firecracker 38 7 default | grep -c '^1|the default --out /p*/img is too deep for this checkout: .*: pass a shorter --out, e.g. /srv/sbx/snapshots/<image>$')" "1"
check "cloud-hypervisor, 7-digit pids: 34 bytes accepted, 35 refused" \
  "$(lp_run cloud-hypervisor 34 7)|$(lp_run cloud-hypervisor 35 7 | cut -d'|' -f1)" "0|ok|1"
check "firecracker, 5-digit pids: 39 bytes accepted, 40 refused" \
  "$(lp_run firecracker 39 5)|$(lp_run firecracker 40 5 | cut -d'|' -f1)" "0|ok|1"
lp_main_check="$(printf '%s\n' "$main_body" | grep -nE '^  refuse_long_out_parent$' | head -n1 | cut -d: -f1)"
lp_main_build="$(printf '%s\n' "$main_body" | grep -nE '^  build_agent$' | head -n1 | cut -d: -f1)"
check "main() checks the length before the build starts" \
  "$([ -n "$lp_main_check" ] && [ -n "$lp_main_build" ] && [ "$lp_main_check" -lt "$lp_main_build" ] && echo yes || echo no)" "yes"
lp_host_max="$(cat /proc/sys/kernel/pid_max 2>/dev/null || true)"
# Computed outside $(): bash 3.2 misparses a case statement inside a command substitution.
if [ -n "$lp_host_max" ] && [ -z "${lp_host_max//[0-9]/}" ]; then
  lp_want_digits="${#lp_host_max}"
else
  lp_want_digits=7
fi
check "max_pid_digits reads this host's pid_max, or assumes 7 digits without one" \
  "$(eval "$lp_snippet"; max_pid_digits)" "$lp_want_digits"
# The check mirrors names the verify step builds its socket paths from; pin them so a rename
# there cannot leave the check measuring the wrong path.
check "the verify root and jail are named as the length check assumes" \
  "$(fn_body new_verify_dir | grep -cF 'mktemp -d "$base/.build-snapshot-verify.$$.XXXXXX"')|$(grep -cF 'local jail="$verify_root/verify-jail"' "$SCRIPT")" "1|2"
# The longest "$jail/...sock" path in the functions named, less its quotes and "$jail" (7 bytes).
# It sees only socket paths written that way: a new socket named otherwise needs adding here.
lp_longest() {
  local f
  for f in "$@"; do fn_body "$f"; done |
    grep -oE '"\$jail/[^"]*\.sock"' | awk '{ if (length($0) > m) m = length($0) } END { print m - 7 }'
}
lp_fc_sock="/run/verify-api.sock"
lp_ch_sock="/run/verify-ch-api.sock"
check "no firecracker verify socket is longer than the one the check measures ($lp_fc_sock)" \
  "$(lp_longest verify_restore_firecracker)" "${#lp_fc_sock}"
check "no cloud-hypervisor verify socket is longer than the one the check measures ($lp_ch_sock)" \
  "$(lp_longest verify_restore_cloud_hypervisor start_workspace_virtiofsd)" "${#lp_ch_sock}"

echo "== the guest probe asks for every capability the container tier advertises"
# Parity is pinned against the container worker's OWN list, read from source, so a tool added
# there without being added here fails this test instead of drifting silently (#369 scope 2).
probe_line="$(grep -E 'for c in .*; do command -v' "$SCRIPT")"
# `"bash", "rg", ...` -> `bash rg ...`
container_caps="$(sed -nE 's/^var probed = \[\]string\{(.*)\}$/\1/p' \
  "$DIR/../../remote-worker/cmd/worker/main.go" | tr -d '"' | tr ',' ' ')"
check "container tier's probed list was found" "$([ -n "$container_caps" ] && echo yes || echo no)" "yes"
for cap in $container_caps; do
  check "guest probe includes '$cap'" \
    "$(printf '%s' "$probe_line" | grep -qE "(^| )$cap( |;)" && echo yes || echo no)" "yes"
done

echo "== #415: a snapshot is refused if the guest git has no identity"
# An agent's first `git commit` in a sandbox whose git has no user.name/user.email fails
# with exit 128 -- observed live on the VM demo's P4 tier, where every agent burned a tool
# call configuring one by hand. The sandbox image bakes a system /etc/gitconfig
# (remote-worker/Dockerfile, guarded by research_tooling_test.go) and the rootfs inherits
# it (build-rootfs.sh); check_git_identity is the gate that turns "image lost its gitconfig"
# into a build failure here instead of a demo failure later. These checks pin the gate's
# contract: it exists, both VMM arms call it before quiescing (a check that runs after
# quiesce would hang on a paused guest), and its git invocation actually fails on an
# unconfigured git rather than falling back to git's auto-guessed identity.
check "check_git_identity helper exists" \
  "$(grep -cE '^check_git_identity\(\) \{' "$SCRIPT")" "1"
check "check_git_identity is called by both VMM arms (after probe, before quiesce)" \
  "$(grep -cF 'check_git_identity "$vsock_uds"' "$SCRIPT")" "2"
# The call must sit between probe_capabilities and quiesce_guest in each arm's body. A
# count-based "2" alone would pass with both calls in one arm and none in the other.
gitid_order_ok=yes
for fn in boot_quiesce_snapshot_firecracker boot_quiesce_snapshot_cloud_hypervisor; do
  start=$(grep -n "^${fn}() {" "$SCRIPT" | head -n1 | cut -d: -f1)
  [ -n "$start" ] || { gitid_order_ok=no; continue; }
  end=$(awk -v s="$start" 'NR>s && /^}$/{print NR; exit}' "$SCRIPT")
  probe_ln=$(awk -v s="$start" -v e="$end" \
    'NR>=s && NR<=e && /probe_capabilities "\$vsock_uds"/{print NR; exit}' "$SCRIPT")
  id_ln=$(awk -v s="$start" -v e="$end" \
    'NR>=s && NR<=e && /check_git_identity "\$vsock_uds"/{print NR; exit}' "$SCRIPT")
  quiesce_ln=$(awk -v s="$start" -v e="$end" \
    'NR>=s && NR<=e && /quiesce_guest "\$vsock_uds"/{print NR; exit}' "$SCRIPT")
  [ -n "$probe_ln" ] && [ -n "$id_ln" ] && [ -n "$quiesce_ln" ] \
    && [ "$probe_ln" -lt "$id_ln" ] && [ "$id_ln" -lt "$quiesce_ln" ] || gitid_order_ok=no
done
check "in both arms, check_git_identity runs between probe and quiesce" "$gitid_order_ok" "yes"
# useConfigOnly is what makes an unconfigured git fail this check instead of silently
# passing with an auto-guessed identity -- without it the gate checks nothing.
check "the identity check pins user.useConfigOnly (fails closed on an unconfigured git)" \
  "$([ "$(grep -c 'user.useConfigOnly=true' "$SCRIPT")" -ge 1 ] && echo yes || echo no)" "yes"
check "the identity check runs a real empty commit, not just a config lookup" \
  "$([ "$(grep -c 'commit --allow-empty' "$SCRIPT")" -ge 1 ] && echo yes || echo no)" "yes"
# The throwaway repo MUST be removed inside the same guest command that created it:
# check_git_identity runs before quiesce_guest, and the snapshot captures guest RAM --
# /tmp's tmpfs included -- so a repo left behind ships in every sandbox restored from the
# artifact. And the cleanup must not swallow the commit's exit code: `rc=$?; ...; exit $rc`
# carries it across the rm, so a failed identity check still fails the build.
gitid_body="$(awk '/^check_git_identity\(\) \{/{f=1} f{print} f && /^}$/{exit}' "$SCRIPT")"
check "the identity check removes its throwaway repo inside the guest command" \
  "$(printf '%s' "$gitid_body" | grep -cF 'rm -rf /tmp/id-check')" "1"
check "the guest command carries the commit's exit code across the cleanup" \
  "$(printf '%s' "$gitid_body" | grep -cF 'rc=$?; cd / && rm -rf /tmp/id-check; exit $rc')" "1"
check "host-side guest_client stderr is captured, not discarded" \
  "$(printf '%s' "$gitid_body" | grep -cF '2>/dev/null')" "0"
check "the identity check names #415 for the reader who hits the failure" \
  "$([ "$(printf '%s' "$gitid_body" | grep -c '#415')" -ge 1 ] && echo yes || echo no)" "yes"
# A guest with no git passes (no commit to fail): the guest command tests for git first and
# prints no-git, and the host takes exactly that as a pass; anything else still goes through the
# real commit.
check "the identity check passes a guest with no git" \
  "$(printf '%s' "$gitid_body" | grep -cF 'command -v git >/dev/null 2>&1 || { echo no-git; exit 0; }')" "1"
check "only the exact no-git answer, with exit 0, skips the commit" \
  "$(printf '%s' "$gitid_body" | grep -cF '[ "$rc" -eq 0 ] && [ "$(printf '"'"'%s'"'"' "$out" | tr -d '"'"'[:space:]'"'"')" = "no-git" ]')" "1"

echo "== egress (P4.1): proxy env + inert placeholder baked into init, build-time listener probe, no NIC"
# The parked bash inherits the agent's env, which is init's env, so every Exec sees these.
# Each must be exported INSIDE the init heredoc and BEFORE the agent exec.
for v in 'HTTPS_PROXY=http://127.0.0.1:3128' 'https_proxy=http://127.0.0.1:3128' \
  'HTTP_PROXY=http://127.0.0.1:3128' 'http_proxy=http://127.0.0.1:3128' \
  'NO_PROXY=localhost,127.0.0.1,::1' 'no_proxy=localhost,127.0.0.1,::1' 'GH_TOKEN=moca-placeholder' 'GITHUB_TOKEN=moca-placeholder'; do
  ln=""
  if [ -n "$init_start" ] && [ -n "$init_end" ]; then
    ln=$(awk -v s="$init_start" -v e="$init_end" -v want="export $v" \
      'NR>=s && NR<=e && $0==want{print NR; exit}' "$SCRIPT")
  fi
  ok=no
  if [ -n "$ln" ] && [ -n "$exec_line" ] && [ "$ln" -lt "$exec_line" ]; then ok=yes; fi
  check "init exports $v before the agent exec" "$ok" "yes"
done
exec_text=""
[ -n "$exec_line" ] && exec_text=$(sed -n "${exec_line}p" "$SCRIPT")
check "the agent exec carries --egress-listen 127.0.0.1:3128" \
  "$(printf '%s' "$exec_text" | grep -cF -- '--egress-listen 127.0.0.1:3128')" "1"
check "the agent exec carries --egress-vsock-port 1025" \
  "$(printf '%s' "$exec_text" | grep -cF -- '--egress-vsock-port 1025')" "1"
init_body=""
[ -n "$init_start" ] && [ -n "$init_end" ] && init_body=$(sed -n "${init_start},${init_end}p" "$SCRIPT")
check "the init heredoc holds the placeholder" \
  "$([ "$(printf '%s' "$init_body" | grep -cF moca-placeholder)" -ge 1 ] && echo yes || echo no)" "yes"
check "the init heredoc matches no credential pattern" \
  "$(printf '%s' "$init_body" | grep -cE 'AKIA|ghp_|-----BEGIN')" "0"
check "assemble_rootfs appends a credential helper to the STAGED /etc/gitconfig" \
  "$([ "$(fn_body assemble_rootfs | grep -cF '>>"$STAGE/rootfs-tree/etc/gitconfig"')" -ge 1 ] && echo yes || echo no)" "yes"
check "the credential helper prints the placeholder password" \
  "$([ "$(fn_body assemble_rootfs | grep -cF 'password=moca-placeholder')" -ge 1 ] && echo yes || echo no)" "yes"
check "check_egress_listener dials the guest listener over /dev/tcp" \
  "$([ "$(fn_body check_egress_listener | grep -cF '/dev/tcp/127.0.0.1/3128')" -ge 1 ] && echo yes || echo no)" "yes"
check "check_egress_listener fails the build unless the output is 'listening'" \
  "$([ "$(fn_body check_egress_listener | grep -cF 'exit 1')" -ge 1 ] && echo yes || echo no)" "yes"
check "check_egress_listener is called as often as check_git_identity" \
  "$(grep -c '^  check_egress_listener "' "$SCRIPT")" "$(grep -c '^  check_git_identity "' "$SCRIPT")"
check "at least one VMM arm calls check_egress_listener" \
  "$([ "$(grep -c '^  check_egress_listener "' "$SCRIPT")" -ge 2 ] && echo yes || echo no)" "yes"

echo "== the guest has /dev/fd and /dev/std* (bash process substitution), checked at build time"
init_text="$(sed -n "/^  cat >\"\$STAGE\/rootfs-tree\/sbin\/init\" <<'INIT'\$/,/^INIT\$/p" "$SCRIPT")"
for l in '/proc/self/fd /dev/fd' '/proc/self/fd/0 /dev/stdin' '/proc/self/fd/1 /dev/stdout' '/proc/self/fd/2 /dev/stderr'; do
  check "init links ${l#* } -> ${l%% *}, never fatally" \
    "$(printf '%s\n' "$init_text" | grep -cF "ln -s $l || true")" "1"
done
check "the links come after /proc is mounted" \
  "$(printf '%s\n' "$init_text" | awk '/^mount -t proc/{p=NR} /ln -s \/proc\/self\/fd \/dev\/fd/{l=NR} END{print (p && l > p) ? "yes" : "no"}')" "yes"
check "check_dev_fd runs <(...) and reads /dev/stdin in the guest" \
  "$([ "$(fn_body check_dev_fd | grep -cF 'cat <(echo fd-ok) && echo stdin-ok | cat /dev/stdin')" -ge 1 ] && echo yes || echo no)" "yes"
check "check_dev_fd fails the build" \
  "$([ "$(fn_body check_dev_fd | grep -cF 'exit 1')" -ge 1 ] && echo yes || echo no)" "yes"
check "check_dev_fd is called as often as check_git_identity" \
  "$(grep -c '^  check_dev_fd "' "$SCRIPT")" "$(grep -c '^  check_git_identity "' "$SCRIPT")"

echo "== the guest's /var keeps the image's files and is writable (overlay, then copy, then tmpfs)"
check "init mounts an overlay on /var with the image's /var as its lower dir" \
  "$(printf '%s\n' "$init_text" | grep -cF 'mount -t overlay overlay -o lowerdir=/var,upperdir=/.moca-var/upper,workdir=/.moca-var/work /var')" "1"
check "its upper and work dirs are on a tmpfs outside /var" \
  "$(printf '%s\n' "$init_text" | grep -cF 'mount -t tmpfs -o mode=0700 tmpfs /.moca-var')" "1"
check "without overlayfs it copies the image's /var and binds it" \
  "$(printf '%s\n' "$init_text" | grep -cF 'cp -a /var/. /.moca-var/copy/ && mount --bind /.moca-var/copy /var')" "1"
check "the last resort is the old empty tmpfs" \
  "$(printf '%s\n' "$init_text" | grep -cxF '  mount -t tmpfs tmpfs /var')" "1"
check "no unconditional tmpfs over /var is left" \
  "$(printf '%s\n' "$init_text" | grep -cxF 'mount -t tmpfs tmpfs /var')" "0"
check "the build makes the /.moca-var mount point and refuses one outside the tree" \
  "$(sed -n '/^assemble_rootfs() {/,/^}/p' "$SCRIPT" | grep -cxF '  for d in usr/local/bin sbin tmp var workspace .moca-var; do')" "1"
check "check_var reads the probe file and writes /var, removing what it wrote" \
  "$([ "$(fn_body check_var | grep -cF 'echo x >/var/.moca-var-check && rm -f /var/.moca-var-check')" -ge 1 ] && echo yes || echo no)" "yes"
check "check_var fails the build" "$([ "$(fn_body check_var | grep -cF 'exit 1')" -ge 1 ] && echo yes || echo no)" "yes"
check "check_var is called as often as check_git_identity" \
  "$(grep -c '^  check_var "' "$SCRIPT")" "$(grep -c '^  check_git_identity "' "$SCRIPT")"
TMPDIR_PICK="$(mktemp)"
# The probe pick, on a scratch tree: a plain-named regular file, smallest path; none for an empty /var.
printf '%s\n' 'STAGE="$1"' "$(sed -n '/^  VAR_PROBE="\$(cd/,/head -1 || true)"$/p' "$SCRIPT")" 'printf "%s" "$VAR_PROBE"' >"$TMPDIR_PICK"
w="$(mktemp -d)"; mkdir -p "$w/rootfs-tree/var/lib/texmf" "$w/rootfs-tree/var/cache"
: >"$w/rootfs-tree/var/lib/texmf/pdflatex.fmt"; : >"$w/rootfs-tree/var/cache/a b"
check "VAR_PROBE picks a plain-named file" "$(bash "$TMPDIR_PICK" "$w")" "lib/texmf/pdflatex.fmt"
rm -rf "$w/rootfs-tree/var"/*
check "VAR_PROBE is empty for an empty /var" "$(bash "$TMPDIR_PICK" "$w")" ""
rm -rf "$w" "$TMPDIR_PICK"
# T7 regression fence: a NIC arriving quietly would void the no-network property.
check "no network-interfaces config anywhere in the build" \
  "$(grep -c 'network-interfaces' "$SCRIPT")" "0"

echo "== SBX0.2b: --egress-ca bakes the host's interception CA (public cert only) into the rootfs"
EGT="$(mktemp -d "${TMPDIR:-/tmp}/bs-egress-test.XXXXXX")"
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/CN=moca test ca" \
  -keyout "$EGT/ca.key" -out "$EGT/ca.crt" >/dev/null 2>&1
cat "$EGT/ca.key" "$EGT/ca.crt" >"$EGT/both.pem"
want_sha="sha256:$(openssl x509 -in "$EGT/ca.crt" -outform DER | sha256sum | cut -d' ' -f1)"

# Run the script's own functions (extracted, comments stripped) against a fake staged tree.
# chroot is stubbed to run the tool inside the tree path without needing root.
eg_harness() { # $1 = tree kind (debian|rhel|none), $2 = work dir
  local kind="$1" w="$2"
  mkdir -p "$w/stage/rootfs-tree/sbin" "$w/stage/rootfs-tree/usr/sbin" "$w/stage/rootfs-tree/usr/bin"
  cat >"$w/stage/rootfs-tree/sbin/init" <<'EOI'
#!/bin/sh
export GH_TOKEN=moca-placeholder
export GITHUB_TOKEN=moca-placeholder

exec /usr/local/bin/agent
EOI
  chmod 0555 "$w/stage/rootfs-tree/sbin/init"
  local tool=""
  [ "$kind" = debian ] && tool="$w/stage/rootfs-tree/usr/sbin/update-ca-certificates"
  [ "$kind" = rhel ] && tool="$w/stage/rootfs-tree/usr/bin/update-ca-trust"
  if [ -n "$tool" ]; then
    printf '#!/bin/sh\necho "$0 $*" >> "%s/calls"\n' "$w" >"$tool"
    chmod 0755 "$tool"
  fi
  {
    echo 'log() { echo "$*" >&2; }'
    echo 'chroot() { local t="$1"; shift; local c="$1"; shift; "$t$c" "$@"; }'
    echo "STAGE='$w/stage'"
    echo "EGRESS_CA='$EGT/ca.crt'"
    fn_body validate_egress_ca
    fn_body tree_dir_target
    fn_body tree_write_target
    fn_body install_egress_ca
    echo 'install_egress_ca'
  } >"$w/run.sh"
  bash "$w/run.sh" >"$w/out" 2>&1
  echo $?
}

w="$EGT/deb"; mkdir -p "$w"
check "debian tree: install_egress_ca succeeds" "$(eg_harness debian "$w")" "0"
check "debian: CA lands in usr/local/share/ca-certificates" \
  "$(cmp -s "$EGT/ca.crt" "$w/stage/rootfs-tree/usr/local/share/ca-certificates/moca-egress.crt" && echo yes || echo no)" "yes"
check "debian: update-ca-certificates ran once" "$(grep -c update-ca-certificates "$w/calls")" "1"
init="$w/stage/rootfs-tree/sbin/init"
check "debian: init exports NODE_EXTRA_CA_CERTS" \
  "$(grep -cFx 'export NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/moca-egress.crt' "$init")" "1"
check "debian: init exports SSL_CERT_FILE" \
  "$(grep -cFx 'export SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt' "$init")" "1"
check "debian: init exports REQUESTS_CA_BUNDLE" \
  "$(grep -cFx 'export REQUESTS_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt' "$init")" "1"
check "debian: the exports sit after GITHUB_TOKEN and before the exec" \
  "$(awk '/GITHUB_TOKEN=/{g=NR} /NODE_EXTRA_CA_CERTS/{n=NR} /^exec /{e=NR} END{print (g<n && n<e) ? "yes":"no"}' "$init")" "yes"
check "debian: init stays 0555" "$(stat -c %a "$init" 2>/dev/null || stat -f %Lp "$init")" "555"

w="$EGT/rhel"; mkdir -p "$w"
check "rhel tree: install_egress_ca succeeds" "$(eg_harness rhel "$w")" "0"
check "rhel: CA lands in etc/pki/ca-trust/source/anchors" \
  "$(cmp -s "$EGT/ca.crt" "$w/stage/rootfs-tree/etc/pki/ca-trust/source/anchors/moca-egress.crt" && echo yes || echo no)" "yes"
check "rhel: update-ca-trust extract ran" "$(grep -c 'update-ca-trust extract' "$w/calls")" "1"
init="$w/stage/rootfs-tree/sbin/init"
check "rhel: NODE_EXTRA_CA_CERTS names the anchor" \
  "$(grep -cFx 'export NODE_EXTRA_CA_CERTS=/etc/pki/ca-trust/source/anchors/moca-egress.crt' "$init")" "1"
check "rhel: SSL_CERT_FILE is the RHEL bundle" \
  "$(grep -cFx 'export SSL_CERT_FILE=/etc/pki/tls/certs/ca-bundle.crt' "$init")" "1"
check "rhel: REQUESTS_CA_BUNDLE is the RHEL bundle" \
  "$(grep -cFx 'export REQUESTS_CA_BUNDLE=/etc/pki/tls/certs/ca-bundle.crt' "$init")" "1"

w="$EGT/none"; mkdir -p "$w"
check "tree with neither tool: install_egress_ca fails" "$([ "$(eg_harness none "$w")" != 0 ] && echo yes || echo no)" "yes"
check "neither tool: the message is the documented one" \
  "$(grep -cF -- '--egress-ca: the rootfs has neither update-ca-certificates nor update-ca-trust' "$w/out")" "1"

# The CA directory, or a directory above it, as an absolute symlink out of the tree: the build
# refuses, and the directory outside gains nothing.
for kind in debian rhel; do
  w="$EGT/link-$kind"; mkdir -p "$w/outside"
  if [ "$kind" = debian ]; then link=usr/local/share; else link=etc/pki/ca-trust/source/anchors; fi
  mkdir -p "$w/stage/rootfs-tree/$(dirname "$link")"
  ln -s "$w/outside" "$w/stage/rootfs-tree/$link"
  check "$kind: a CA directory linked out of the tree is refused" "$([ "$(eg_harness "$kind" "$w")" != 0 ] && echo yes || echo no)" "yes"
  check "$kind: the refusal says so" "$(grep -c 'resolves outside the tree' "$w/out")" "1"
  check "$kind: nothing is written outside the tree" "$(find "$w/outside" -mindepth 1 | wc -l | tr -d ' ')" "0"
done
w="$EGT/link-file"; mkdir -p "$w/stage/rootfs-tree/usr/local/share/ca-certificates"
printf 'OUTSIDE\n' >"$w/outside.crt"
ln -s "$w/outside.crt" "$w/stage/rootfs-tree/usr/local/share/ca-certificates/moca-egress.crt"
check "debian: a CA file that is a symlink is refused" "$([ "$(eg_harness debian "$w")" != 0 ] && echo yes || echo no)" "yes"
check "debian: the file outside is untouched" "$(cat "$w/outside.crt")" "OUTSIDE"

echo "== SBX0.2b: the CA file is validated before anything is staged"
mkdir -p "$EGT/tmp1"
out=$(TMPDIR="$EGT/tmp1" bash "$SCRIPT" --kernel /k --rootfs /r --agent /a --image t --egress-ca "$EGT/ca.key" 2>&1); rc=$?
check "a private key as --egress-ca is refused" "$([ "$rc" != 0 ] && echo yes || echo no)" "yes"
check "the refusal names the private key" "$(printf '%s' "$out" | grep -c 'PRIVATE KEY')" "1"
check "nothing was staged for the key" "$(find "$EGT/tmp1" -mindepth 1 | wc -l | tr -d ' ')" "0"
out=$(TMPDIR="$EGT/tmp1" bash "$SCRIPT" --kernel /k --rootfs /r --agent /a --image t --egress-ca "$EGT/both.pem" 2>&1); rc=$?
check "a cert+key bundle is refused" "$(printf '%s' "$out" | grep -c 'PRIVATE KEY')" "1"
echo "not a cert" >"$EGT/junk.pem"
out=$(TMPDIR="$EGT/tmp1" bash "$SCRIPT" --kernel /k --rootfs /r --agent /a --image t --egress-ca "$EGT/junk.pem" 2>&1); rc=$?
check "an unparseable file is refused" "$([ "$rc" != 0 ] && echo yes || echo no)" "yes"
check "nothing was staged for the junk" "$(find "$EGT/tmp1" -mindepth 1 | wc -l | tr -d ' ')" "0"
# Without openssl on PATH a good certificate cannot be parsed either; the refusal must say the
# tool is missing, not call the operator's certificate unparseable.
mkdir -p "$EGT/no-openssl"
ln -sf "$(command -v grep)" "$EGT/no-openssl/grep"
out=$(PATH="$EGT/no-openssl" "$BASH" -c "$(fn_body validate_egress_ca); EGRESS_CA='$EGT/ca.crt'; validate_egress_ca" 2>&1); rc=$?
check "no openssl: --egress-ca is refused" "$([ "$rc" != 0 ] && echo yes || echo no)" "yes"
check "no openssl: the refusal names the missing tool" "$(printf '%s' "$out" | grep -c 'requires openssl')" "1"
check "no openssl: the good certificate is not called unparseable" "$(printf '%s' "$out" | grep -c 'not a parseable')" "0"
out=$(TMPDIR="$EGT/tmp1" bash "$SCRIPT" --kernel /k --rootfs /r --agent /a --image t --egress-ca "$EGT/ca.crt" 2>&1)
case "$out" in *"must run as root"* | *"/dev/kvm is not present"*) ok=yes ;; *) ok=no ;; esac
check "a good cert passes arg validation" "$ok" "yes"

echo "== SBX0.2b: more than one certificate is refused before staging"
cat "$EGT/ca.crt" "$EGT/ca.crt" >"$EGT/two.pem"
mkdir -p "$EGT/tmp2"
out=$(TMPDIR="$EGT/tmp2" bash "$SCRIPT" --kernel /k --rootfs /r --agent /a --image t --egress-ca "$EGT/two.pem" 2>&1); rc=$?
check "a two-certificate file is refused" "$([ "$rc" != 0 ] && echo yes || echo no)" "yes"
check "the refusal says more than one certificate" "$(printf '%s' "$out" | grep -c 'more than one certificate')" "1"
check "nothing was staged for the bundle" "$(find "$EGT/tmp2" -mindepth 1 | wc -l | tr -d ' ')" "0"

echo "== SBX0.2b: the rewrite works on the REAL init heredoc, and anchor drift fails loudly"
for drift in real drifted; do
  w="$EGT/real-$drift"; mkdir -p "$w/stage/rootfs-tree/sbin" "$w/stage/rootfs-tree/usr/sbin"
  printf '#!/bin/sh\necho "$0" >> "%s/calls"\n' "$w" >"$w/stage/rootfs-tree/usr/sbin/update-ca-certificates"
  chmod 0755 "$w/stage/rootfs-tree/usr/sbin/update-ca-certificates"
  # The init heredoc body, verbatim from build-snapshot.sh.
  sed -n "/^  cat >\"\$STAGE\/rootfs-tree\/sbin\/init\" <<'INIT'\$/,/^INIT\$/p" "$SCRIPT" | sed '1d;$d' >"$w/stage/rootfs-tree/sbin/init"
  [ "$drift" = drifted ] && sed -i.bak 's/^export GITHUB_TOKEN=moca-placeholder$/export GITHUB_TOKEN=changed/' "$w/stage/rootfs-tree/sbin/init"
  {
    echo 'chroot() { local t="$1"; shift; local c="$1"; shift; "$t$c" "$@"; }'
    echo "STAGE='$w/stage'; EGRESS_CA='$EGT/ca.crt'"
    fn_body tree_dir_target
    fn_body tree_write_target
    fn_body install_egress_ca
    echo 'install_egress_ca'
  } >"$w/run.sh"
  bash "$w/run.sh" >"$w/out" 2>&1; rc=$?
  if [ "$drift" = real ]; then
    check "real init: rewrite succeeds" "$rc" "0"
    check "real init: all three exports present" \
      "$(grep -cE '^export (NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|REQUESTS_CA_BUNDLE)=' "$w/stage/rootfs-tree/sbin/init")" "3"
  else
    check "drifted anchor: install_egress_ca fails" "$([ "$rc" != 0 ] && echo yes || echo no)" "yes"
    check "drifted anchor: the message names the anchor" "$(grep -cF 'export GITHUB_TOKEN=moca-placeholder' "$w/out")" "1"
  fi
done

echo "== SBX0.2b: the manifest fingerprint is the DER sha256, inside hash (version 2)"
mw="$EGT/mf"; mkdir -p "$mw/stage"
for mode in with without chv; do
  : >"$mw/stage/kernel"; : >"$mw/stage/rootfs"; : >"$mw/stage/agent"; : >"$mw/stage/vmstate"; : >"$mw/stage/memfile"
  vmm=firecracker
  [ "$mode" = chv ] && vmm=cloud-hypervisor
  {
    echo 'log() { :; }'
    echo "STAGE='$mw/stage'; IMAGE=i; VMM=$vmm; INSTANCE_TYPE=t; GUEST_RAM_MB=256; VCPUS=1; WORKSPACE_MB=2048; MANIFEST_CAPABILITIES=''; MANIFEST_GUEST_KERNEL=6.1.155-guest"
    if [ "$mode" = with ]; then
      echo "EGRESS_CA='$EGT/ca.crt'"
      fn_body validate_egress_ca
      echo 'validate_egress_ca'
    else
      echo "EGRESS_CA=''"
    fi
    # fn_body stops at the first bare `}`, which is inside write_manifest's JSON heredoc.
    sed -n '/^write_manifest() {/,/^MANIFEST$/p' "$SCRIPT"
    echo '}'
    echo 'write_manifest'
  } >"$mw/run.sh"
  bash "$mw/run.sh" >/dev/null 2>&1
  cp "$mw/stage/manifest.json" "$mw/$mode.json"
done
check "manifest carries egress_ca_sha256 with the flag" \
  "$(grep -cF "\"egress_ca_sha256\": \"$want_sha\"" "$mw/with.json")" "1"
check "manifest has no egress_ca_sha256 without the flag" "$(grep -c egress_ca "$mw/without.json")" "0"
check "the hash changes with the field (version 2 covers it)" \
  "$([ "$(grep '"hash"' "$mw/with.json")" != "$(grep '"hash"' "$mw/without.json")" ] && echo yes || echo no)" "yes"
check "the without-flag manifest is valid JSON" \
  "$(python3 -c 'import json,sys; json.load(open(sys.argv[1]))' "$mw/without.json" && echo yes || echo no)" "yes"
check "the manifest's kernel_release is the probed guest kernel" \
  "$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["kernel_release"])' "$mw/without.json")" "6.1.155-guest"
check "the Firecracker manifest's features are [lease-v1, lease-processes-v1, balloon-fpr-v1]" \
  "$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["features"])' "$mw/without.json")" "['lease-v1', 'lease-processes-v1', 'balloon-fpr-v1']"
# CHV cannot serve a lease (chvWrapCommand mounts the workspace inside every Run), so it
# advertises neither lease-v1 nor lease-processes-v1.
check "the Cloud Hypervisor manifest's features are []" \
  "$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["features"])' "$mw/chv.json")" "[]"
check "the Firecracker manifest records its workspace drive (workspace_mb 2048, the default)" \
  "$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("workspace_mb"))' "$mw/without.json")" "2048"
# Cloud Hypervisor serves /workspace over virtio-fs from a host directory: there is no drive to record.
check "the Cloud Hypervisor manifest has no workspace_mb" \
  "$(python3 -c 'import json,sys; print("workspace_mb" in json.load(open(sys.argv[1])))' "$mw/chv.json")" "False"
check "the with-flag manifest is valid JSON" \
  "$(python3 -c 'import json,sys; json.load(open(sys.argv[1]))' "$mw/with.json" && echo yes || echo no)" "yes"
check "assemble_rootfs calls install_egress_ca only when the flag is set" \
  "$(fn_body assemble_rootfs | grep -cF '[ -n "$EGRESS_CA" ] && install_egress_ca')" "1"
echo "== manifest hash version 2 matches vmpool.Manifest.ComputeHash"
mv2="$EGT/mv2"; mkdir -p "$mv2/stage"
for f in kernel rootfs agent vmstate memfile; do printf '%s-bytes' "$f" >"$mv2/stage/$f"; done
mkdir -p "$mv2/rootfs/etc"
printf 'image=i@sha256:%s\ndigest=sha256:%s\n' "$(printf 'a%.0s' {1..64})" "$(printf 'a%.0s' {1..64})" >"$mv2/rootfs/etc/moca-rootfs-source"
{
  echo 'log() { :; }'
  echo "STAGE='$mv2/stage'; ROOTFS='$mv2/rootfs'; IMAGE=i; VMM=firecracker; INSTANCE_TYPE=t; GUEST_RAM_MB=256; VCPUS=1; WORKSPACE_MB=2048; EGRESS_CA=''; MANIFEST_GUEST_KERNEL=6.1.155-guest"
  printf '%s\n' "MANIFEST_CAPABILITIES='git"$'\n'"bash'"
  sed -n '/^write_manifest() {/,/^MANIFEST$/p' "$SCRIPT"
  echo '}'
  echo 'write_manifest'
} >"$mv2/run.sh"
bash "$mv2/run.sh" >/dev/null 2>&1
check "the version-2 manifest is valid JSON with hash_version 2" \
  "$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["hash_version"])' "$mv2/stage/manifest.json" 2>/dev/null)" "2"
# Recompute the hash from the manifest's own fields, in the line format the Go side pins
# (TestManifestV2HashMatchesBuildSnapshot): a drift on either side fails one of the two.
check "the manifest records the rootfs's source image digest" \
  "$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("source_image_digest",""))' "$mv2/stage/manifest.json")" "sha256:$(printf 'a%.0s' {1..64})"
check "the hash is the version-2 lines' sha256, computed from the manifest's fields" \
  "$(python3 - "$mv2/stage/manifest.json" <<'PY'
import hashlib, json, sys
m = json.load(open(sys.argv[1]))
lines = ["moca-snapshot-manifest/2"] + [f"{k}:{v}" for k, v in [
    ("image", m["image"]), ("vmm", m["vmm"]), ("instance_type", m["instance_type"]),
    ("kernel_release", m["kernel_release"]), ("guest_ram_mb", m["guest_ram_mb"]), ("vcpus", m["vcpus"]),
    ("capabilities", ",".join(sorted(m["capabilities"]))), ("built_at", m["built_at"]),
    ("kernel", m["kernel_sha256"]), ("rootfs", m["rootfs_sha256"]), ("agent", m["agent_sha256"]),
    ("vmstate", m["vmstate_sha256"]), ("memfile", m["memfile_sha256"]),
    ("ch_config", m.get("ch_config_sha256", "")), ("egress_ca", m.get("egress_ca_sha256", "")),
    ("source_image_digest", m.get("source_image_digest", ""))]]
print("ok" if m["hash"] == "sha256:" + hashlib.sha256(("\n".join(lines) + "\n").encode()).hexdigest() else "mismatch")
PY
)" "ok"
# The capabilities are sorted by byte, as Go's sort.Strings is, whatever the build host's locale:
# en_US collates "a" before "B", byte order puts "B" first. (A host without that locale sorts by byte
# anyway, and the check still holds.)
{
  echo 'log() { :; }'
  echo "STAGE='$mv2/stage'; ROOTFS='$mv2/rootfs'; IMAGE=i; VMM=firecracker; INSTANCE_TYPE=t; GUEST_RAM_MB=256; VCPUS=1; WORKSPACE_MB=2048; EGRESS_CA=''; MANIFEST_GUEST_KERNEL=6.1.155-guest"
  printf '%s\n' "MANIFEST_CAPABILITIES='a"$'\n'"B'"
  sed -n '/^write_manifest() {/,/^MANIFEST$/p' "$SCRIPT"
  echo '}'
  echo 'write_manifest'
} >"$mv2/run-locale.sh"
LC_ALL=en_US.UTF-8 bash "$mv2/run-locale.sh" >/dev/null 2>&1
check "the manifest's capabilities are in byte order under an en_US locale" \
  "$(python3 -c 'import json,sys; print(",".join(json.load(open(sys.argv[1]))["capabilities"]))' "$mv2/stage/manifest.json" 2>/dev/null)" "B,a"
check "the Go golden lines hash to the digest snapshot_test.go pins" \
  "$(printf 'moca-snapshot-manifest/2\nimage:i\nvmm:firecracker\ninstance_type:t\nkernel_release:k\nguest_ram_mb:256\nvcpus:1\ncapabilities:bash,git\nbuilt_at:2026-11-03T00:00:00Z\nkernel:sha256:k\nrootfs:sha256:r\nagent:sha256:a\nvmstate:sha256:v\nmemfile:sha256:m\nch_config:\negress_ca:\nsource_image_digest:sha256:s\n' | sha256sum | cut -d' ' -f1)" \
  "$(sed -n 's/^const manifestV2Golden = "\([0-9a-f]*\)"$/\1/p' "$(dirname "$SCRIPT")/../../remote-worker/internal/vmpool/snapshot_test.go")"
rm -rf "$EGT"

echo "== balloon-fpr-v1: the Firecracker golden snapshot carries a reporting-only balloon"
# Spec §6 "Free-page reporting" and §16 item 5: one golden snapshot, for every mode, with a
# virtio-balloon that only reports freed pages (nothing ever inflates it). The device must be
# configured pre-boot, so the PUT sits between /machine-config and InstanceStart; a restored
# VM gets it back from the snapshot, so verify_restore_firecracker never sends it.
#
# A recorder, not a grep: boot_quiesce_snapshot_firecracker's own api_put/api_patch
# statements (comments stripped, continuation lines joined) run against stubs that log
# each call's method, path and EXPANDED body, so the order and the exact JSON are what
# Firecracker would receive.
BT="$(mktemp -d "${TMPDIR:-/tmp}/bs-balloon-test.XXXXXX")"
# shellcheck disable=SC2016 # the stubs and the grep pattern are literal, not expanded here
{
  printf '%s\n' 'api_put() { printf "PUT %s %s\n" "$2" "$3" >>"$REC"; }' \
    'api_patch() { printf "PATCH %s %s\n" "$2" "$3" >>"$REC"; }' \
    "REC='$BT/calls'; api_sock=/run/api.sock; GUEST_RAM_MB=256"
  printf '%s\n' "$fc_build_body" | grep -v '^[[:space:]]*#' | sed -e ':a' -e '/\\$/{N;s/\\\n//;ba' -e '}' |
    grep -E '^[[:space:]]*api_(put|patch) "\$api_sock"'
} >"$BT/run.sh"
bash "$BT/run.sh" >"$BT/out" 2>&1
balloon_call='PUT /balloon {"amount_mib":0,"deflate_on_oom":false,"free_page_reporting":true}'
mc_n=$(grep -n '^PUT /machine-config ' "$BT/calls" 2>/dev/null | head -n1 | cut -d: -f1)
bl_n=$(grep -nxF "$balloon_call" "$BT/calls" 2>/dev/null | head -n1 | cut -d: -f1)
start_n=$(grep -nxF 'PUT /actions {"action_type":"InstanceStart"}' "$BT/calls" 2>/dev/null | head -n1 | cut -d: -f1)
check "the Firecracker build sends PUT /balloon exactly once, with the reporting-only body" \
  "$(grep -c '^PUT /balloon ' "$BT/calls" 2>/dev/null)|$(grep -cxF "$balloon_call" "$BT/calls" 2>/dev/null)" "1|1"
check "PUT /balloon comes right after /machine-config and right before InstanceStart" \
  "$([ -n "$mc_n" ] && [ -n "$bl_n" ] && [ -n "$start_n" ] &&
    [ "$bl_n" -eq $((mc_n + 1)) ] && [ "$start_n" -eq $((bl_n + 1)) ] && echo yes || echo no)" "yes"
check "the restore path never configures the balloon (it comes back from the snapshot)" \
  "$(fn_body verify_restore_firecracker | grep -c '/balloon')" "0"
check "the Cloud Hypervisor arm is unchanged (no balloon)" \
  "$(fn_body boot_quiesce_snapshot_cloud_hypervisor | grep -ci 'balloon')" "0"
rm -rf "$BT"

echo "== lease-v1 image"
# Lease mode (one VM, many Execs, each as uid 7000 in its own cgroup) needs cgroup2
# mounted, a user-namespace sysctl the agent can turn off, the sbx identity in the
# rootfs and no setuid binaries.
# The build proves each in the booted guest with ONE per-Exec request (never lease:
# true, whose latch the snapshot would bake into every restored VM).
in_init() { # $1 = fixed string; prints its first line number inside the init heredoc
  awk -v s="$init_start" -v e="$init_end" -v want="$1" \
    'NR>=s && NR<=e && index($0, want){print NR; exit}' "$SCRIPT"
}
sysfs_ln=$(in_init 'mount -t sysfs sysfs /sys')
cg_ln=$(in_init 'mount -t cgroup2 cgroup2 /sys/fs/cgroup')
check "init mounts cgroup2 after sysfs" \
  "$([ -n "$cg_ln" ] && [ -n "$sysfs_ln" ] && [ "$sysfs_ln" -lt "$cg_ln" ] && echo yes || echo no)" "yes"
check "init names the reason when the cgroup2 mount fails" \
  "$(sed -n "${cg_ln:-1}p" "$SCRIPT" | grep -cF '|| { echo "init: cgroup2 mount failed (guest kernel lacks cgroup v2?)" >&2; exit 1; }')" "1"
# User namespaces are lease-only: the agent disables them at the first lease request,
# so a per-Exec VM restored from the same snapshot keeps them.
check "init leaves user namespaces enabled (the agent disables them for a lease)" \
  "$(awk -v s="$init_start" -v e="$init_end" 'NR>=s && NR<=e' "$SCRIPT" | grep -c 'max_user_namespaces')" "0"
check "the agent exec carries --lease-cgroup-root /sys/fs/cgroup/moca-execs" \
  "$(printf '%s' "$exec_text" | grep -cF -- '--lease-cgroup-root /sys/fs/cgroup/moca-execs')" "1"
# Level 2 (tracked processes): the agent's tracked uid range must be the one the image's
# sbxp<n> passwd lines name.
check "the agent exec carries --lease-tracked-uid-base 20000 --lease-tracked-uids 4" \
  "$(printf '%s' "$exec_text" | grep -cF -- '--lease-tracked-uid-base 20000 --lease-tracked-uids 4')" "1"
tracked_pw="$(eval "$(fn_body sbx_tracked_passwd)"; sbx_tracked_passwd 2>/dev/null)"
check "sbx_tracked_passwd prints the four tracked identities, HOME /tmp/sbx-proc/<uid>" "$tracked_pw" \
  "sbxp0:x:20000:7000::/tmp/sbx-proc/20000:/bin/bash
sbxp1:x:20001:7000::/tmp/sbx-proc/20001:/bin/bash
sbxp2:x:20002:7000::/tmp/sbx-proc/20002:/bin/bash
sbxp3:x:20003:7000::/tmp/sbx-proc/20003:/bin/bash"
check "the agent's tracked uid base and count match the passwd lines" \
  "$(printf '%s\n' "$tracked_pw" | awk -F: 'NR==1{b=$3} END{print "--lease-tracked-uid-base " b " --lease-tracked-uids " NR}')" \
  "--lease-tracked-uid-base 20000 --lease-tracked-uids 4"
check "assemble_rootfs adds the sbx identity" \
  "$(fn_body assemble_rootfs | grep -c '^  add_sbx_identity$')" "1"
check "the passwd entry is sbx:x:7000:7000::/tmp/sbx-home:/bin/bash" \
  "$(fn_body add_sbx_identity | grep -cF 'sbx:x:7000:7000::/tmp/sbx-home:/bin/bash')" "1"
check "the group entry is sbx-ws:x:7000:" \
  "$(fn_body add_sbx_identity | grep -cF 'sbx-ws:x:7000:')" "1"
check "nothing runs useradd/groupadd (comments aside)" \
  "$(grep -vE '^\s*#' "$SCRIPT" | grep -cE 'useradd|groupadd')" "0"
check "assemble_rootfs strips setuid and setgid bits" \
  "$(fn_body assemble_rootfs | grep -cF 'find "$STAGE/rootfs-tree" -xdev -type f -perm /6000 -exec chmod ug-s {} +')" "1"
# Last: after install_egress_ca (chroot hooks) and the gitconfig append, before mkfs.
check "the setuid strip is the last tree change, just before mkfs" \
  "$(fn_body assemble_rootfs | awk '/install_egress_ca/{c=NR} /etc\/gitconfig/{g=NR} /-perm \/6000/{f=NR} /mkfs.ext4/{m=NR} END{print (c<f && g<f && f<m) ? "yes":"no"}')" "yes"
for fn in probe_guest_kernel check_lease_support; do
  check "both boot paths call $fn" "$(grep -cF -- "$fn \"\$vsock_uds\"" "$SCRIPT")" "2"
done
check "the guest kernel is probed into MANIFEST_GUEST_KERNEL on both boot paths" \
  "$(grep -cF 'MANIFEST_GUEST_KERNEL="$(probe_guest_kernel "$vsock_uds")"' "$SCRIPT")" "2"
check "check_lease_support never sends a lease request" \
  "$(fn_body check_lease_support | grep -ciE 'lease"?: *true|-lease')" "0"
check "check_lease_support logs once on success, with its duration (#721)" \
  "$(fn_body check_lease_support | grep -cF 'log "$checks check ok in $((SECONDS - t0)) s')" "1"
check "write_manifest records the guest kernel" \
  "$(grep -cF '"kernel_release": "$MANIFEST_GUEST_KERNEL"' "$SCRIPT")" "1"
check "write_manifest no longer records the build host's kernel" \
  "$(grep -cF '"kernel_release": "$(uname -r)"' "$SCRIPT")" "0"
check "write_manifest advertises lease-v1 on the Firecracker arm only" \
  "$(fn_body write_manifest | grep -cF 'if [ "$VMM" = firecracker ]; then')" "1"

# add_sbx_identity, run for real against fake trees.
LT="$(mktemp -d "${TMPDIR:-/tmp}/bs-lease-test.XXXXXX")"
id_harness() { # $1 = work dir (its tree's etc/passwd and etc/group already there), $2 = VMM
  {
    echo "STAGE='$1/stage'; VMM='${2:-firecracker}'"
    fn_body tree_dir_target
    fn_body tree_write_target
    fn_body sbx_tracked_passwd
    fn_body add_sbx_identity
    echo 'add_sbx_identity'
  } >"$1/run.sh"
  bash "$1/run.sh" >"$1/out" 2>&1
  echo $?
}
id_tree() { # $1 = work dir, $2 = passwd body, $3 = group body
  mkdir -p "$1/stage/rootfs-tree/etc"
  printf '%s' "$2" >"$1/stage/rootfs-tree/etc/passwd"
  printf '%s' "$3" >"$1/stage/rootfs-tree/etc/group"
}
w="$LT/clean"; id_tree "$w" 'root:x:0:0:root:/root:/bin/bash' 'root:x:0:'
check "clean tree: add_sbx_identity succeeds" "$(id_harness "$w")" "0"
check "clean tree: passwd gains the sbx line (missing trailing newline guarded)" \
  "$(grep -cFx 'sbx:x:7000:7000::/tmp/sbx-home:/bin/bash' "$w/stage/rootfs-tree/etc/passwd")" "1"
check "clean tree: root's line is intact" \
  "$(grep -cFx 'root:x:0:0:root:/root:/bin/bash' "$w/stage/rootfs-tree/etc/passwd")" "1"
check "clean tree: group gains the sbx-ws line" \
  "$(grep -cFx 'sbx-ws:x:7000:' "$w/stage/rootfs-tree/etc/group")" "1"
check "rerun is idempotent (exit 0)" "$(id_harness "$w")" "0"
check "rerun is idempotent (one sbx line)" "$(grep -c '^sbx:' "$w/stage/rootfs-tree/etc/passwd")" "1"
check "rerun is idempotent (one sbx-ws line)" "$(grep -c '^sbx-ws:' "$w/stage/rootfs-tree/etc/group")" "1"
check "clean tree: passwd gains the four tracked lines" \
  "$(grep -E '^sbxp' "$w/stage/rootfs-tree/etc/passwd")" "$tracked_pw"
check "rerun is idempotent (four sbxp lines)" "$(grep -c '^sbxp' "$w/stage/rootfs-tree/etc/passwd")" "4"
w="$LT/tuid"; id_tree "$w" $'root:x:0:0:root:/root:/bin/bash\nbuilder:x:20002:100::/home/b:/bin/sh\n' $'root:x:0:\n'
check "tracked uid 20002 under another name: refused" "$([ "$(id_harness "$w")" != 0 ] && echo yes || echo no)" "yes"
check "tracked uid 20002 under another name: the message names it" "$(grep -cF 'builder:x:20002:100' "$w/out")" "1"
check "tracked uid 20002 under another name: passwd untouched" \
  "$(grep -cE '^(sbx|sbxp[0-9]):' "$w/stage/rootfs-tree/etc/passwd")" "0"
w="$LT/tname"; id_tree "$w" $'root:x:0:0:root:/root:/bin/bash\nsbxp1:x:3000:3000::/home/p:/bin/sh\n' $'root:x:0:\n'
check "the name sbxp1 under another uid: refused" "$([ "$(id_harness "$w")" != 0 ] && echo yes || echo no)" "yes"
check "the name sbxp1 under another uid: the message names it" "$(grep -cF 'sbxp1:x:3000:3000' "$w/out")" "1"
w="$LT/tnum"; id_tree "$w" $'root:x:0:0:root:/root:/bin/bash\nzero:x:020001:100::/home/z:/bin/sh\n' $'root:x:0:\n'
check "tracked uid written as 020001: refused (uids compare as numbers)" \
  "$([ "$(id_harness "$w")" != 0 ] && echo yes || echo no)" "yes"
w="$LT/tnear"; id_tree "$w" $'root:x:0:0:root:/root:/bin/bash\nnear:x:20004:100::/home/n:/bin/sh\n' $'root:x:0:\n'
check "uid 20004, just past the range: accepted" "$(id_harness "$w")" "0"
w="$LT/tgid0"; id_tree "$w" $'root:x:0:0:root:/root:/bin/bash\n' $'root:x:0:\nstaff7:x:07000:\n'
check "gid 7000 written as 07000 under another name: refused (gids compare as numbers)" \
  "$([ "$(id_harness "$w")" != 0 ] && echo yes || echo no)" "yes"
# Level 2 is Firecracker-only (ruling P5-R15): a Cloud Hypervisor build adds no tracked
# identity and refuses nothing over the tracked range, exactly as before.
w="$LT/chv-tuid"; id_tree "$w" $'root:x:0:0:root:/root:/bin/bash\nbuilder:x:20000:100::/home/b:/bin/sh\n' $'root:x:0:\n'
check "cloud-hypervisor: an image holding uid 20000 builds" "$(id_harness "$w" cloud-hypervisor)" "0"
check "cloud-hypervisor: no sbxp lines are added" "$(grep -c '^sbxp' "$w/stage/rootfs-tree/etc/passwd")" "0"
check "cloud-hypervisor: the sbx line is still added" \
  "$(grep -cFx 'sbx:x:7000:7000::/tmp/sbx-home:/bin/bash' "$w/stage/rootfs-tree/etc/passwd")" "1"
check "cloud-hypervisor: the image's uid-20000 account is untouched" \
  "$(grep -cFx 'builder:x:20000:100::/home/b:/bin/sh' "$w/stage/rootfs-tree/etc/passwd")" "1"
w="$LT/fc-tuid"; id_tree "$w" $'root:x:0:0:root:/root:/bin/bash\nbuilder:x:20000:100::/home/b:/bin/sh\n' $'root:x:0:\n'
check "firecracker: the same image is refused" "$([ "$(id_harness "$w" firecracker)" != 0 ] && echo yes || echo no)" "yes"
w="$LT/uid"; id_tree "$w" $'root:x:0:0:root:/root:/bin/bash\nother:x:7000:100::/home/o:/bin/sh\n' $'root:x:0:\n'
check "uid 7000 under another name: refused" "$([ "$(id_harness "$w")" != 0 ] && echo yes || echo no)" "yes"
check "uid 7000 under another name: the message names it" "$(grep -cF 'other:x:7000:100' "$w/out")" "1"
w="$LT/gid"; id_tree "$w" $'root:x:0:0:root:/root:/bin/bash\n' $'root:x:0:\nstaff7:x:7000:\n'
check "gid 7000 under another name: refused" "$([ "$(id_harness "$w")" != 0 ] && echo yes || echo no)" "yes"
check "gid 7000 under another name: the message names it" "$(grep -cF 'staff7:x:7000:' "$w/out")" "1"
check "gid 7000 under another name: passwd untouched" "$(grep -c '^sbx:' "$w/stage/rootfs-tree/etc/passwd")" "0"
w="$LT/name"; id_tree "$w" $'sbx:x:1234:1234::/home/sbx:/bin/sh\n' $'root:x:0:\n'
check "the name sbx under another uid: refused" "$([ "$(id_harness "$w")" != 0 ] && echo yes || echo no)" "yes"
# The image's etc/passwd, etc/group or etc itself as an absolute symlink out of the tree: refused,
# and the file outside untouched.
for f in passwd group; do
  w="$LT/link-$f"; id_tree "$w" $'root:x:0:0:root:/root:/bin/bash\n' $'root:x:0:\n'
  printf 'OUTSIDE\n' >"$w/outside"
  rm -f "$w/stage/rootfs-tree/etc/$f"; ln -s "$w/outside" "$w/stage/rootfs-tree/etc/$f"
  check "etc/$f linked out of the tree: refused" "$([ "$(id_harness "$w")" != 0 ] && echo yes || echo no)" "yes"
  check "etc/$f linked out of the tree: the refusal says so" "$(grep -c "/etc/$f is a symlink" "$w/out")" "1"
  check "etc/$f linked out of the tree: the file outside is untouched" "$(cat "$w/outside")" "OUTSIDE"
done
w="$LT/link-etc"; mkdir -p "$w/outside" "$w/stage/rootfs-tree"
printf 'OUTSIDE\n' >"$w/outside/passwd"
ln -s "$w/outside" "$w/stage/rootfs-tree/etc"
check "etc linked out of the tree: refused" "$([ "$(id_harness "$w")" != 0 ] && echo yes || echo no)" "yes"
check "etc linked out of the tree: the refusal says so" "$(grep -c 'resolves outside the tree' "$w/out")" "1"
check "etc linked out of the tree: the file outside is untouched" "$(cat "$w/outside/passwd")" "OUTSIDE"
check "etc linked out of the tree: nothing new outside" "$(find "$w/outside" -mindepth 1 | wc -l | tr -d ' ')" "1"
# The etc/gitconfig append, run from assemble_rootfs's own lines.
gc_harness() { # $1 = work dir
  {
    echo "STAGE='$1/stage'"
    fn_body tree_dir_target
    fn_body tree_write_target
    sed -n '/^  tree_write_target etc\/gitconfig$/,/^GITCONFIG$/p' "$SCRIPT"
  } >"$1/run.sh"
  bash "$1/run.sh" >"$1/out" 2>&1
  echo $?
}
# shellcheck disable=SC2016 # the pattern is literal
check "assemble_rootfs checks etc/gitconfig right before appending to it" \
  "$(sed -n '/^  tree_write_target etc\/gitconfig$/{n;p;}' "$SCRIPT" | grep -cF 'cat >>"$STAGE/rootfs-tree/etc/gitconfig"')" "1"
w="$LT/gc-plain"; mkdir -p "$w/stage/rootfs-tree"
check "a plain tree: the gitconfig append succeeds" "$(gc_harness "$w")" "0"
check "a plain tree: the credential helper is there" "$(grep -c 'password=moca-placeholder' "$w/stage/rootfs-tree/etc/gitconfig")" "1"
w="$LT/gc-link"; mkdir -p "$w/stage/rootfs-tree/etc"; printf 'OUTSIDE\n' >"$w/outside"
ln -s "$w/outside" "$w/stage/rootfs-tree/etc/gitconfig"
check "etc/gitconfig linked out of the tree: refused" "$([ "$(gc_harness "$w")" != 0 ] && echo yes || echo no)" "yes"
check "etc/gitconfig linked out of the tree: the file outside is untouched" "$(cat "$w/outside")" "OUTSIDE"

# check_lease_support, run against a stub guest_client printing each possible answer.
ls_harness() { # $1 = work dir, $2 = what the guest prints, $3 = VMM (default firecracker)
  mkdir -p "$1/stage"
  printf '#!/bin/sh\nprintf "%%s" "%s"\n' "$2" >"$1/stage/guest_client"
  chmod 0755 "$1/stage/guest_client"
  {
    echo "STAGE='$1/stage'; VMM='${3:-firecracker}'"
    grep '^log() ' "$SCRIPT"
    fn_body sbx_tracked_passwd
    fn_body check_lease_support
    echo 'check_lease_support /uds'
  } >"$1/run.sh"
  bash "$1/run.sh" >"$1/out" 2>&1
  echo $?
}
sbx_pw='sbx:x:7000:7000::/tmp/sbx-home:/bin/bash'
# The guest prints, one line each: cgroup2, the userns sysctl, the sbx line, the cgroup.kill
# probe, the tracked-range passwd entries (space-joined), the gid-7000 groups (space-joined),
# then the first setuid file, if any.
tracked_line="$(printf '%s\n' "$tracked_pw" | tr '\n' ' ')"
grp_line='sbx-ws:x:7000: '
check "lease support: cg2, userns-ok, sbx, kill-ok, tracked, sbx-ws, empty passes" "$(ls_harness "$LT/ok" "cg2
userns-ok
$sbx_pw
kill-ok
$tracked_line
$grp_line
")" "0"
check "lease support: a pass logs the checks and their duration (#721)" \
  "$(grep -cE '^build-snapshot.sh: lease-v1 and lease-processes-v1 check ok in [0-9]+ s ' "$LT/ok/out")" "1"
check "lease support: no cgroup2 fails" "$([ "$(ls_harness "$LT/nocg" "no-cg2
userns-ok
$sbx_pw
kill-ok
$tracked_line
$grp_line
")" != 0 ] && echo yes || echo no)" "yes"
check "lease support: no cgroup2 is named" "$(grep -c 'cgroup2' "$LT/nocg/out")" "1"
check "lease support: an unwritable userns sysctl fails" "$([ "$(ls_harness "$LT/userns" "cg2
no-userns
$sbx_pw
kill-ok
$tracked_line
$grp_line
")" != 0 ] && echo yes || echo no)" "yes"
check "lease support: an unwritable userns sysctl is named" "$(grep -c 'max_user_namespaces' "$LT/userns/out")" "1"
check "lease support: no sbx account fails" "$([ "$(ls_harness "$LT/nosbx" $'cg2\nuserns-ok\nno-sbx\n')" != 0 ] && echo yes || echo no)" "yes"
check "lease support: no sbx account is named" "$(grep -c "no '$sbx_pw' line" "$LT/nosbx/out")" "1"
check "lease support: a wrong sbx line fails" "$([ "$(ls_harness "$LT/badsbx" $'cg2\nuserns-ok\nsbx:x:1000:1000::/home/sbx:/bin/sh\n')" != 0 ] && echo yes || echo no)" "yes"
check "lease support: the guest command greps passwd for sbx (no getent)" \
  "$(fn_body check_lease_support | grep -cF 'grep "^sbx:" /etc/passwd')" "1"
check "lease support: the guest command checks the userns sysctl is writable" \
  "$(fn_body check_lease_support | grep -cF 'test -w /proc/sys/user/max_user_namespaces && echo userns-ok')" "1"
# cgroup.kill (process_stop, every lease teardown) is never in the cgroup2 root, only in a child:
# the probe makes one, looks, and removes it, so nothing reaches the snapshot.
for k in no-kill no-mkdir probe-left; do
  check "lease support: a cgroup.kill probe answering $k fails" "$([ "$(ls_harness "$LT/$k" "cg2
userns-ok
$sbx_pw
$k
$tracked_line
$grp_line
")" != 0 ] && echo yes || echo no)" "yes"
  check "lease support: a cgroup.kill probe answering $k is named" "$(grep -c "cgroup.kill.*got '$k'" "$LT/$k/out")" "1"
done
# shellcheck disable=SC2016 # the guest command is literal
check "lease support: the guest command probes cgroup.kill in a child cgroup it then removes" \
  "$(fn_body check_lease_support | grep -cF 'd=/sys/fs/cgroup/moca-kill-probe; if mkdir "$d" 2>/dev/null; then k=no-kill; test -e "$d/cgroup.kill" && k=kill-ok; rmdir "$d" 2>/dev/null || k=probe-left; echo "$k"; else echo no-mkdir; fi')" "1"
check "lease support: the guest command lists the tracked names and uids from sbx_tracked_passwd" \
  "$(fn_body check_lease_support | grep -cF 'sbx_tracked_passwd | cut -d: -f3')" "1"
check "lease support: a tracked uid held by another account fails" "$([ "$(ls_harness "$LT/tclash" "cg2
userns-ok
$sbx_pw
kill-ok
builder:x:20001:100::/home/b:/bin/sh $tracked_line
$grp_line
")" != 0 ] && echo yes || echo no)" "yes"
check "lease support: the tracked clash is named" "$(grep -c 'builder:x:20001:100' "$LT/tclash/out")" "1"
check "lease support: missing tracked lines fail" "$([ "$(ls_harness "$LT/tnone" "cg2
userns-ok
$sbx_pw
kill-ok

$grp_line
")" != 0 ] && echo yes || echo no)" "yes"
check "lease support: missing tracked lines are named" "$(grep -c 'lease-processes-v1: the guest /etc/passwd' "$LT/tnone/out")" "1"
check "lease support: another gid-7000 group fails" "$([ "$(ls_harness "$LT/gclash" "cg2
userns-ok
$sbx_pw
kill-ok
$tracked_line
staff7:x:7000: $grp_line
")" != 0 ] && echo yes || echo no)" "yes"
check "lease support: the group clash is named" "$(grep -c 'staff7:x:7000:' "$LT/gclash/out")" "1"
check "lease support: a setuid binary fails" "$([ "$(ls_harness "$LT/suid" "cg2
userns-ok
$sbx_pw
kill-ok
$tracked_line
$grp_line
/usr/bin/su
")" != 0 ] && echo yes || echo no)" "yes"
check "lease support: the setuid binary is named" "$(grep -c '/usr/bin/su' "$LT/suid/out")" "1"
# Cloud Hypervisor (ruling P5-R15): the four answers of before, no cgroup.kill or tracked probe.
check "lease support, cloud-hypervisor: cg2, userns-ok, sbx, empty passes (no cgroup.kill asked)" \
  "$(ls_harness "$LT/chv-ok" "cg2
userns-ok
$sbx_pw
" cloud-hypervisor)" "0"
check "lease support, cloud-hypervisor: a setuid binary on line 4 still fails" "$([ "$(ls_harness "$LT/chv-suid" "cg2
userns-ok
$sbx_pw
/usr/bin/su
" cloud-hypervisor)" != 0 ] && echo yes || echo no)" "yes"
check "lease support, cloud-hypervisor: the setuid binary is named" "$(grep -c '/usr/bin/su' "$LT/chv-suid/out")" "1"

# The REAL guest command, run by /bin/sh against a fake guest tree: the stub rewrites the
# guest's absolute paths into it, and emulates cgroupfs (a new child cgroup has cgroup.kill).
rc_harness() { # $1 = work dir (its root/etc/passwd and root/etc/group already there), $2 = VMM
  mkdir -p "$1/stage" "$1/cg"
  : >"$1/cg/cgroup.controllers"
  {
    echo '#!/usr/bin/env bash'
    echo "T='$1'"
    cat <<'STUB'
while [ $# -gt 0 ]; do [ "$1" = -command ] && c="$2"; shift; done
printf '%s\n' "$c" >"$T/cmd"
c="$(printf '%s' "$c" | sed -e "s|/etc/|$T/root/etc/|g" -e "s|/sys/fs/cgroup|$T/cg|g" \
  -e "s|find / |find $T/root |" -e 's|test -w /proc/sys/user/max_user_namespaces|true|' \
  -e 's|test -e "$d/cgroup.kill"|test -d "$d"|')"
exec /bin/sh -c "$c"
STUB
  } >"$1/stage/guest_client"
  chmod 0755 "$1/stage/guest_client"
  {
    echo "STAGE='$1/stage'; VMM='${2:-firecracker}'"
    grep '^log() ' "$SCRIPT"
    fn_body sbx_tracked_passwd
    fn_body check_lease_support
    echo 'check_lease_support /uds'
  } >"$1/run.sh"
  bash "$1/run.sh" >"$1/out" 2>&1
  echo $?
}
rc_tree() { # $1 = work dir, $2 = extra passwd lines, $3 = the tracked lines, $4 = group body
  mkdir -p "$1/root/etc"
  printf 'root:x:0:0:root:/root:/bin/bash\n%s%s\n%s\n' "$2" "$sbx_pw" "$3" >"$1/root/etc/passwd"
  printf '%s' "$4" >"$1/root/etc/group"
}
w="$LT/rc-ok"; rc_tree "$w" '' "$tracked_pw" $'root:x:0:\nsbx-ws:x:7000:\n'
check "real guest command: a correct image passes" "$(rc_harness "$w")" "0"
check "real guest command: the probe cgroup is removed" "$(find "$w/cg" -mindepth 1 -type d | wc -l | tr -d ' ')" "0"
w="$LT/rc-rev"; rc_tree "$w" '' "$(printf '%s\n' "$tracked_pw" | tail -r 2>/dev/null || printf '%s\n' "$tracked_pw" | tac)" \
  $'root:x:0:\nsbx-ws:x:7000:\n'
check "real guest command: the fake tree holds the tracked lines out of order" \
  "$(grep '^sbxp' "$w/root/etc/passwd" | head -1 | cut -d: -f1)" "sbxp3"
check "real guest command: the exact tracked lines out of order pass" "$(rc_harness "$w")" "0"
w="$LT/rc-uid0"; rc_tree "$w" $'zero:x:020001:100::/home/z:/bin/sh\n' "$tracked_pw" $'root:x:0:\nsbx-ws:x:7000:\n'
check "real guest command: uid 020001 held by another account fails" "$([ "$(rc_harness "$w")" != 0 ] && echo yes || echo no)" "yes"
check "real guest command: the uid 020001 account is named" "$(grep -c 'zero:x:020001' "$w/out")" "1"
w="$LT/rc-gid0"; rc_tree "$w" '' "$tracked_pw" $'root:x:0:\nsbx-ws:x:7000:\nstaff7:x:07000:\n'
check "real guest command: gid 07000 held by another group fails" "$([ "$(rc_harness "$w")" != 0 ] && echo yes || echo no)" "yes"
check "real guest command: the gid 07000 group is named" "$(grep -c 'staff7:x:07000:' "$w/out")" "1"
check "real guest command, firecracker: the command probes cgroup.kill and the tracked range" \
  "$(grep -c 'moca-kill-probe' "$LT/rc-ok/cmd")$(grep -c 'sbxp' "$LT/rc-ok/cmd")" "11"
w="$LT/rc-chv"; rc_tree "$w" $'builder:x:20000:100::/home/b:/bin/sh\n' '' $'root:x:0:\nsbx-ws:x:7000:\n'
check "real guest command, cloud-hypervisor: no sbxp lines and uid 20000 taken still pass" \
  "$(rc_harness "$w" cloud-hypervisor)" "0"
check "real guest command, cloud-hypervisor: no cgroup.kill, tracked or group probe is sent" \
  "$(grep -cE 'moca-kill-probe|sbxp|/etc/group' "$w/cmd")" "0"
mkdir -p "$LT/fail/stage"; printf '#!/bin/sh\necho "guest_client: dial: refused" >&2\nexit 1\n' >"$LT/fail/stage/guest_client"
chmod 0755 "$LT/fail/stage/guest_client"
{ echo "STAGE='$LT/fail/stage'"; grep '^log() ' "$SCRIPT"; fn_body sbx_tracked_passwd; fn_body check_lease_support; echo 'check_lease_support /uds'; } >"$LT/fail/run.sh"
bash "$LT/fail/run.sh" >"$LT/fail/out" 2>&1; rc=$?
check "lease support: a transport failure fails" "$([ "$rc" != 0 ] && echo yes || echo no)" "yes"
check "lease support: a transport failure shows guest_client's diagnostics" "$(grep -c 'dial: refused' "$LT/fail/out")" "1"
rm -rf "$LT"
echo "== --skip-git-identity-check and --guest-home are opt-in and off by default"
# Images that refuse agent commits on purpose (benchmark testbeds: the patch must stay a diff
# against an untouched baseline) carry no git identity, and the guest's HOME is otherwise the
# kernel's HOME=/ on a read-only rootfs. Both flags exist for that; neither may change a default
# build.
usage_text="$(bash "$SCRIPT" --help 2>&1)"
check "usage names --skip-git-identity-check" \
  "$(printf '%s' "$usage_text" | grep -c -- '--skip-git-identity-check')" "2"
check "usage names --guest-home" \
  "$(printf '%s' "$usage_text" | grep -c -- '--guest-home')" "3"
check "the identity check is skipped only behind the flag" \
  "$(printf '%s' "$gitid_body" | grep -c 'if \[ "\$SKIP_GIT_IDENTITY_CHECK" = 1 \]; then')" "1"
check "the skip is logged, never silent" \
  "$(printf '%s' "$gitid_body" | grep -c 'log "skipping the git identity check')" "1"
check "by default the identity check is required" \
  "$(grep -c '^SKIP_GIT_IDENTITY_CHECK=0$' "$SCRIPT")" "1"
check "by default no HOME is set for the guest" "$(grep -c '^GUEST_HOME=""$' "$SCRIPT")" "1"
check "the HOME insertion is guarded by --guest-home" \
  "$(grep -c '^  elif \[ -n "\$GUEST_HOME" \]; then$' "$SCRIPT")" "1"
check "root's git config is copied only with --guest-home-gitconfig (off by default)" \
  "$(grep -c '^GUEST_HOME_GITCONFIG=0$' "$SCRIPT") $(grep -c '^  if \[ -n "\$GUEST_HOME" \] && \[ "\$GUEST_HOME_GITCONFIG" = 1 \]; then$' "$SCRIPT")" "1 1"
rc=0
out="$(bash "$SCRIPT" --kernel k --rootfs r --agent a --image i --guest-home /home/x 2>&1)" || rc=$?
check "a --guest-home outside /tmp is refused before any build step (exit 2)" "$rc" "2"
check "the refusal names the rule" \
  "$(printf '%s' "$out" | grep -c 'must be a path under /tmp')" "1"
# The insertion itself, with the same sed the script runs. GNU sed only: the script runs on the
# KVM host (Linux), and BSD sed's `a` syntax differs.
if sed --version >/dev/null 2>&1; then
  t="$(mktemp)"
  printf '#!/bin/sh\nmount -t tmpfs -o mode=1777 tmpfs /tmp\nexport PATH=/usr/bin:/bin\nexec agent\n' >"$t"
  GUEST_HOME=/tmp/home # read by the eval'd block below
  export GUEST_HOME
  STAGE="$(mktemp -d)"; mkdir -p "$STAGE/rootfs-tree/sbin"; cp "$t" "$STAGE/rootfs-tree/sbin/init"
  blk="$(sed -n '/^  if \[ -n "\$GUEST_HOME" \] && \[ "\$GUEST_HOME_GITCONFIG" = 1 \]; then/,/^  fi/p' "$SCRIPT")"
  init0="$(cat "$t")"
  # Default: no copy of root's git config (an image whose root identity must not reach the agent).
  GUEST_HOME_GITCONFIG=0 eval "$blk"
  cp "$STAGE/rootfs-tree/sbin/init" "$t"
  check "by default init gets only mkdir and export HOME right after PATH" \
    "$(sed -n '4,5p' "$t" | tr '\n' '|')" "mkdir -p /tmp/home|export HOME=/tmp/home|"
  check "by default root's git config is never copied" "$(grep -c '/root/.gitconfig' "$t")" "0"
  # --guest-home-gitconfig: the copy of root's git config, between mkdir and export HOME.
  printf '%s\n' "$init0" >"$STAGE/rootfs-tree/sbin/init"
  GUEST_HOME_GITCONFIG=1 eval "$blk"
  cp "$STAGE/rootfs-tree/sbin/init" "$t"; rm -rf "$STAGE"
  check "with --guest-home-gitconfig init also copies root's git config" \
    "$(sed -n '4,7p' "$t" | tr '\n' '|')" \
    "mkdir -p /tmp/home|[ ! -f /root/.gitconfig ] || cp /root/.gitconfig /tmp/home/.gitconfig || true|[ ! -d /root/.config/git ] || { mkdir -p /tmp/home/.config && cp -R /root/.config/git /tmp/home/.config/git; } || true|export HOME=/tmp/home|"
  check "the init stays valid sh" "$(sh -n "$t" && echo yes || echo no)" "yes"
  check "init still execs the agent last" "$(tail -1 "$t")" "exec agent"
  rm -f "$t"
else
  echo "  skip: the init insertion check needs GNU sed (runs on the KVM host)"
fi

echo "== --vcpus is opt-in, default 1, validated, and reaches both VMMs and the manifest"
usage_text="$(bash "$SCRIPT" --help 2>&1)"
check "usage names --vcpus" "$(printf '%s' "$usage_text" | grep -c -- '--vcpus')" "2"
check "by default the guest has 1 vCPU" "$(grep -c '^VCPUS=1$' "$SCRIPT")" "1"
check "firecracker's machine-config takes the count" "$(grep -c 'vcpu_count\\":\$VCPUS' "$SCRIPT")" "1"
check "no hardcoded vcpu_count is left" "$(grep -c 'vcpu_count\\":1' "$SCRIPT")" "0"
check "cloud-hypervisor's --cpus takes the count" "$(grep -c -- '--cpus "boot=\$VCPUS"' "$SCRIPT")" "1"
check "the manifest records it" "$(grep -c '"vcpus": \$VCPUS,' "$SCRIPT")" "1"
for bad in 0 33 two -1; do
  rc=0
  out="$(bash "$SCRIPT" --kernel k --rootfs r --agent a --image i --vcpus "$bad" 2>&1)" || rc=$?
  check "--vcpus $bad is refused before any build step (exit 2)" "$rc" "2"
done
check "the refusal names the rule" "$(printf '%s' "$out" | grep -c 'from 1 to 32')" "1"

echo "== --workspace-mb is opt-in, default 2048, validated, and sizes the drive the manifest records"
# #907: a guest restored from the snapshot keeps the workspace drive its vmstate recorded, so the
# drive's size is a build-time choice; install-host.sh reads it back from workspace_mb.
usage_text="$(bash "$SCRIPT" --help 2>&1)"
check "usage names --workspace-mb" "$(printf '%s' "$usage_text" | grep -c -- '--workspace-mb')" "2"
check "by default the drive is 2048 MiB, as before" "$(grep -c '^WORKSPACE_MB=2048$' "$SCRIPT")" "1"
check "the drive's bytes come from it" "$(grep -c '^WORKSPACE_IMAGE_BYTES=\$((WORKSPACE_MB \* 1024 \* 1024))$' "$SCRIPT")" "1"
check "no hardcoded 2 GiB drive is left" "$(grep -c '^WORKSPACE_IMAGE_BYTES=\$((2 \*' "$SCRIPT")" "0"
for bad in 0 255 65537 4g 4096.5 -1 02048 ' 4096' 99999999; do
  rc=0
  out="$(bash "$SCRIPT" --kernel k --rootfs r --agent a --image i --workspace-mb "$bad" 2>&1)" || rc=$?
  check "--workspace-mb '$bad' is refused before any build step (exit 2)" "$rc" "2"
done
check "the refusal names the rule" "$(printf '%s' "$out" | grep -c 'whole number of MiB from 256 to 65536')" "1"
for good in 256 4096 65536; do
  out="$(bash "$SCRIPT" --kernel /nonexistent --rootfs /nonexistent --agent /nonexistent --image i --workspace-mb "$good" 2>&1)"
  case "$out" in
    *"must run as root"* | *"/dev/kvm is not present"*) ok=yes ;;
    *) ok=no ;;
  esac
  check "--workspace-mb $good passes the option checks" "$ok" "yes"
done
rc=0
out="$(bash "$SCRIPT" --kernel k --rootfs r --agent a --image i --vmm cloud-hypervisor --workspace-mb 4096 2>&1)" || rc=$?
check "--workspace-mb with --vmm cloud-hypervisor is refused (exit 2): it has no workspace drive" "$rc" "2"
check "the cloud-hypervisor refusal says why" "$(printf '%s' "$out" | grep -c 'virtio-fs')" "1"
# The manifest: workspace_mb is the drive's size, outside the version-2 hash (the vmstate the hash
# covers already records the drive), so the hash lines and every worker's check are unchanged.
WS="$(mktemp -d "${TMPDIR:-/tmp}/bs-ws-test.XXXXXX")"; mkdir -p "$WS/stage"
for f in kernel rootfs agent vmstate memfile; do printf '%s-bytes' "$f" >"$WS/stage/$f"; done
{
  echo 'log() { :; }'
  echo "STAGE='$WS/stage'; ROOTFS=''; IMAGE=i; VMM=firecracker; INSTANCE_TYPE=t; GUEST_RAM_MB=256; VCPUS=1; WORKSPACE_MB=4096; EGRESS_CA=''; MANIFEST_CAPABILITIES=''; MANIFEST_GUEST_KERNEL=k"
  sed -n '/^write_manifest() {/,/^MANIFEST$/p' "$SCRIPT"
  echo '}'
  echo 'write_manifest'
} >"$WS/run.sh"
bash "$WS/run.sh" >/dev/null 2>&1
check "a --workspace-mb 4096 manifest records workspace_mb 4096" \
  "$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("workspace_mb"))' "$WS/stage/manifest.json" 2>/dev/null)" "4096"
check "its hash is still the version-2 lines' sha256 (workspace_mb is not one of them)" \
  "$(python3 - "$WS/stage/manifest.json" <<'PY2'
import hashlib, json, sys
m = json.load(open(sys.argv[1]))
lines = ["moca-snapshot-manifest/2"] + [f"{k}:{v}" for k, v in [
    ("image", m["image"]), ("vmm", m["vmm"]), ("instance_type", m["instance_type"]),
    ("kernel_release", m["kernel_release"]), ("guest_ram_mb", m["guest_ram_mb"]), ("vcpus", m["vcpus"]),
    ("capabilities", ",".join(sorted(m["capabilities"]))), ("built_at", m["built_at"]),
    ("kernel", m["kernel_sha256"]), ("rootfs", m["rootfs_sha256"]), ("agent", m["agent_sha256"]),
    ("vmstate", m["vmstate_sha256"]), ("memfile", m["memfile_sha256"]),
    ("ch_config", m.get("ch_config_sha256", "")), ("egress_ca", m.get("egress_ca_sha256", "")),
    ("source_image_digest", m.get("source_image_digest", ""))]]
print("ok" if m["hash"] == "sha256:" + hashlib.sha256(("\n".join(lines) + "\n").encode()).hexdigest() else "mismatch")
PY2
)" "ok"
rm -rf "$WS"

echo "== the option checks match the whole value: an embedded newline is refused"
# grep matches line by line, so a check written as printf | grep -Eq passed a value whose first line
# was valid. Each of these values reaches init, a sed script, the VMM's config or the manifest.
nl=$'\n'
for case_ in "--guest-home|/tmp/home${nl}x" "--guest-home|/tmp/home${nl}touch /x" \
  "--vcpus|4${nl},\"x\":1" "--vcpus|4${nl}" "--verify-timeout-s|60${nl}x" "--workspace-mb|4096${nl}x"; do
  opt="${case_%%|*}" val="${case_#*|}"
  rc=0
  bash "$SCRIPT" --kernel k --rootfs r --agent a --image i --verify-command true "$opt" "$val" >/dev/null 2>&1 || rc=$?
  check "$opt with an embedded newline is refused before any build step (exit 2)" "$rc" "2"
done
check "no option is checked with grep any more" \
  "$(sed -n '/^# The option checks/,/^OUT=/p' "$SCRIPT" | grep -c 'grep -E')" "0"
# shellcheck disable=SC2016 # the patterns are literal
check "the HOME insertion is checked with or without --guest-home-gitconfig" \
  "$(grep -B1 'grep -qx "export HOME=$GUEST_HOME"' "$SCRIPT" | head -1 | grep -c '^  if \[ -n "\$GUEST_HOME" \]; then$')" "1"

echo "== assemble_rootfs never writes through the image's symlinks"
# An image's /sbin/init is commonly an ABSOLUTE symlink (/lib/systemd/systemd); writing through it
# hits the build host's file. The fix unlinks the targets first and refuses out-of-tree directories.
asm_body="$(sed -n '/^assemble_rootfs() {/,/^}/p' "$SCRIPT")"
check "init and agent are unlinked before they are written" \
  "$(printf '%s' "$asm_body" | grep -c 'rm -f "$STAGE/rootfs-tree/sbin/init" "$STAGE/rootfs-tree/usr/local/bin/agent"')" "1"
unlink_line=$(printf '%s\n' "$asm_body" | grep -n 'rm -f "$STAGE/rootfs-tree/sbin/init"' | cut -d: -f1)
write_line=$(printf '%s\n' "$asm_body" | grep -n 'cat >"$STAGE/rootfs-tree/sbin/init"' | cut -d: -f1)
check "the unlink comes before the write" "$([ "$unlink_line" -lt "$write_line" ] && echo yes || echo no)" "yes"
check "every directory assemble_rootfs makes is checked by tree_dir_target" \
  "$(printf '%s' "$asm_body" | grep -cxF '  for d in usr/local/bin sbin tmp var workspace .moca-var; do')" "1"
check "assemble_rootfs runs no mkdir of its own (only tree_dir_target makes directories)" \
  "$(printf '%s\n' "$asm_body" | grep -v '^\s*#' | grep -c 'mkdir -p "$STAGE/rootfs-tree/')" "0"
# The loop itself, run from assemble_rootfs's own lines on scratch trees: a directory the build
# makes, or one above it, as an absolute symlink out of the tree is refused BEFORE anything is
# created through it.
ad_harness() { # $1 = work dir
  {
    echo "STAGE='$1/stage'"
    fn_body tree_dir_target
    printf '%s\n' "$asm_body" | sed -n '/^  for d in usr\/local\/bin sbin tmp var workspace .moca-var; do$/,/^  done$/p'
  } >"$1/run.sh"
  bash "$1/run.sh" >"$1/out" 2>&1
  echo $?
}
AD="$(mktemp -d "${TMPDIR:-/tmp}/bs-asmdir-test.XXXXXX")"
w="$AD/plain"; mkdir -p "$w/stage/rootfs-tree/usr"
check "a plain tree: the directories are made" "$(ad_harness "$w")" "0"
check "a plain tree: all six exist" \
  "$(cd "$w/stage/rootfs-tree" && for d in usr/local/bin sbin tmp var workspace .moca-var; do [ -d "$d" ] && echo y; done | wc -l | tr -d ' ')" "6"
w="$AD/inside"; mkdir -p "$w/stage/rootfs-tree/usr/sbin"; ln -s usr/sbin "$w/stage/rootfs-tree/sbin"
check "a symlink that stays inside the tree (sbin -> usr/sbin) is accepted" "$(ad_harness "$w")" "0"
for link in usr/local sbin tmp var workspace .moca-var; do
  w="$AD/link-$(printf '%s' "$link" | tr '/.' '__')"; mkdir -p "$w/outside" "$w/stage/rootfs-tree/$(dirname "$link")"
  ln -s "$w/outside" "$w/stage/rootfs-tree/$link"
  check "/$link linked out of the tree: refused" "$([ "$(ad_harness "$w")" != 0 ] && echo yes || echo no)" "yes"
  check "/$link linked out of the tree: the refusal says so" "$(grep -c 'resolves outside the tree' "$w/out")" "1"
  check "/$link linked out of the tree: nothing is created outside" "$(find "$w/outside" -mindepth 1 | wc -l | tr -d ' ')" "0"
done
w="$AD/dangling"; mkdir -p "$w/stage/rootfs-tree/usr"; ln -s "$AD/nowhere" "$w/stage/rootfs-tree/usr/local"
check "a dangling absolute symlink is refused" "$([ "$(ad_harness "$w")" != 0 ] && echo yes || echo no)" "yes"
check "a dangling absolute symlink: nothing is created at its target" "$([ -e "$AD/nowhere" ] && echo yes || echo no)" "no"
rm -rf "$AD"
# The mechanism itself, on a scratch tree: an absolute symlink is replaced, its target untouched.
t="$(mktemp -d)"; mkdir -p "$t/host" "$t/tree/sbin"; printf 'HOST\n' >"$t/host/init"
ln -s "$t/host/init" "$t/tree/sbin/init"
rm -f "$t/tree/sbin/init"; printf 'GUEST\n' >"$t/tree/sbin/init"
check "the host file behind the symlink is untouched" "$(cat "$t/host/init")" "HOST"
check "the tree gets a regular file" "$([ -f "$t/tree/sbin/init" ] && [ ! -L "$t/tree/sbin/init" ] && echo yes || echo no)" "yes"
rm -rf "$t"

echo "== --verify-command is opt-in: by default the verify step still runs \`true\`"
usage_text="$(bash "$SCRIPT" --help 2>&1)"
check "usage names --verify-command" "$(printf '%s' "$usage_text" | grep -c -- '--verify-command')" "3"
check "usage names --verify-timeout-s" "$(printf '%s' "$usage_text" | grep -c -- '--verify-timeout-s')" "2"
check "by default no verify command is set" "$(grep -c '^VERIFY_COMMAND=""$' "$SCRIPT")" "1"
check "both verify arms run the one helper" "$(grep -c '^  run_verify_command "$vsock_uds" || exit_code=$?$' "$SCRIPT")" "2"
check "no verify arm runs a hardcoded \`true\` any more" \
  "$(grep -c -- '-timeout-s 30 -command true' "$SCRIPT")" "0"
for bad in 0 86401 ten -5; do
  rc=0
  out="$(bash "$SCRIPT" --kernel k --rootfs r --agent a --image i --verify-command true --verify-timeout-s "$bad" 2>&1)" || rc=$?
  check "--verify-timeout-s $bad is refused before any build step (exit 2)" "$rc" "2"
done
check "the refusal names the rule" "$(printf '%s' "$out" | grep -c 'from 1 to 86400')" "1"
rc=0
bash "$SCRIPT" --kernel k --rootfs r --agent a --image i --verify-command '' >/dev/null 2>&1 || rc=$?
check "an empty --verify-command is a usage error (exit 2)" "$rc" "2"

# The guest command itself, from the script's own functions, run here under bash with the mount
# lines stubbed (no guest): the command's exit code comes back, and only its log's tail.
# shellcheck disable=SC2034 # VERIFY_COMMAND is read by the eval'd verify_guest_command
{
eval "$(fn_body verify_guest_command)"
VERIFY_COMMAND=""
check "without --verify-command the guest runs exactly \`true\`" "$(verify_guest_command firecracker)" "true"
VERIFY_COMMAND='echo seeded; printf "x%.0s" $(seq 1 20000); echo; echo "42 passed"; exit 3'
for vmm in firecracker cloud-hypervisor; do
  g="$(verify_guest_command "$vmm")"
  case "$vmm" in
    firecracker) want_mount='mount -o rw,noatime /dev/vdb /workspace' ;;
    cloud-hypervisor) want_mount='mount -t virtiofs workspace /workspace' ;;
  esac
  check "$vmm: the workspace is mounted as the worker mounts it, before the command" \
    "$(printf '%s\n' "$g" | head -n1 | grep -cF "$want_mount")" "1"
  t="$(mktemp -d)"
  g_local="$(printf '%s\n' "$g" | sed -e '1d' -e "s|cd /workspace|cd $t|" -e "s|/tmp/.verify-command.log|$t/log|g")"
  rc=0; out="$(bash -c "$g_local")" || rc=$?
  check "$vmm: the command's exit code comes back" "$rc" "3"
  check "$vmm: the output's tail comes back" "$(printf '%s\n' "$out" | tail -n1)" "42 passed"
  check "$vmm: at most 16 KiB of it" "$([ "${#out}" -le 16384 ] && echo yes || echo no)" "yes"
  rm -rf "$t"
done
}

echo "== #1124: each build VM runs in its own memory-bounded cgroup (the build-side counterpart of #1054)"
# Static: all four launches (quiesce and verify, both arms) go through build_vm_exec, each right after
# its own build_vm_cgroup_create, and both teardown paths release the cgroup.
live_lines="$(grep -v '^[[:space:]]*#' "$SCRIPT")"
check "the four VMM launches all go through build_vm_exec" \
  "$(printf '%s\n' "$live_lines" | grep -cE '^  build_vm_exec chroot "\$jail" /(firecracker|cloud-hypervisor)')" "4"
check "no VMM is launched bare (chroot ... & without build_vm_exec)" \
  "$(printf '%s\n' "$live_lines" | grep -cE '^  chroot "\$jail" /(firecracker|cloud-hypervisor)')" "0"
for fn_role in boot_quiesce_snapshot_firecracker:quiesce boot_quiesce_snapshot_cloud_hypervisor:quiesce \
  verify_restore_firecracker:verify verify_restore_cloud_hypervisor:verify; do
  fn="${fn_role%%:*}" role="${fn_role##*:}"
  check "$fn creates its $role cgroup on the line before its launch" \
    "$(fn_body "$fn" | grep -A1 -E "^  build_vm_cgroup_create $role\$" | grep -cE '^  build_vm_exec chroot ')" "1"
done
check "teardown_jail releases the build VM's cgroup, failing the build on an OOM kill" \
  "$(fn_body teardown_jail | grep -cF 'build_vm_cgroup_release || exit 1')" "1"
check "cleanup_on_exit releases it too (an exit mid-phase)" \
  "$(fn_body cleanup_on_exit | grep -cF 'build_vm_cgroup_release || oom=1')" "1"

# Behavioral: the real helpers, teardown_jail and cleanup_on_exit against a fake cgroup v2 tree. The
# fake `chroot` on PATH stands in for the VMM: it records its own pid, its argv, and every build
# cgroup's cgroup.procs and memory.max as it runs, then exits. rmdir is shadowed, since a fake cgroup
# directory holds real files where cgroupfs holds kernel ones.
bvm_root="$(mktemp -d "$DIR/tests/.build-vm-cgroup.XXXXXX")"
trap 'chmod -R u+rwX "$pub_tmproot" 2>/dev/null; rm -rf "$pub_tmproot" "$bvm_root"' EXIT
bvm_snippet="$bvm_root/snippet.sh"
{
  fn_body build_vm_cgroup_create
  fn_body build_vm_parent_ready
  fn_body build_vm_memory_controller
  fn_body build_vm_sweep_stale
  fn_body build_vm_sweep_stale_scopes
  fn_body build_vm_scope_enter
  fn_body build_vm_join_probe
  fn_body build_vm_exec
  fn_body build_vm_cgroup_release
  fn_body teardown_jail
  fn_body cleanup_on_exit
} >"$bvm_snippet"
mkdir -p "$bvm_root/bin" "$bvm_root/sysd"
# shellcheck disable=SC2016
printf '%s\n' '#!/bin/sh' \
  'printf "vmm pid=%s argv=%s\n" "$$" "$*" >>"$BVM_LOG"' \
  'for d in "$BVM_CG"/sbx.slice/build-* "$BVM_CG"/sbx.slice/*.scope/build-*-quiesce "$BVM_CG"/sbx.slice/*.scope/build-*-verify; do' \
  '  [ -d "$d" ] || continue' \
  '  printf "vmm cg=%s procs=%s max=%s\n" "${d##*/}" "$(cat "$d/cgroup.procs" 2>/dev/null)" "$(cat "$d/memory.max")" >>"$BVM_LOG"' \
  '  printf "vmm path=%s\n" "${d#"$BVM_CG"/}" >>"$BVM_LOG"; done' \
  'exit 0' >"$bvm_root/bin/chroot"
# A systemctl that starts sbx.slice the way systemd does: by creating its cgroup. Used only when asked
# (bvm_run's SYSTEMCTL), through BUILD_VM_SYSTEMCTL, never PATH: a Linux test host has a real one.
# shellcheck disable=SC2016
printf '%s\n' '#!/bin/sh' 'echo "systemctl $*" >>"$BVM_LOG"' \
  'if [ -n "${BVM_SYSTEMCTL_FAIL:-}" ]; then exit 1; fi' \
  'if [ "$1 $2" = "start sbx.slice" ]; then mkdir -p "$BVM_CG/sbx.slice"; echo "memory pids" >"$BVM_CG/sbx.slice/cgroup.subtree_control"; fi' \
  >"$bvm_root/sysd/systemctl"
chmod 0755 "$bvm_root/bin/chroot" "$bvm_root/sysd/systemctl"
# bvm_tree KIND: a fresh fake tree. full: cgroup v2, sbx.slice with the memory controller on for its
# children and one worker slice holding a pool-0 (what must stay untouched); memoff: the controller
# off, in a writable file (which the build must leave alone); nomem: off, unreadable; noslice: no
# sbx.slice; nov2: not a cgroup v2 mount at all.
bvm_tree() {
  rm -rf "$bvm_root/cg"
  mkdir -p "$bvm_root/cg"
  [ "$1" = nov2 ] || echo "cpu io memory pids" >"$bvm_root/cg/cgroup.controllers"
  case "$1" in
    full | memoff | nomem)
      mkdir -p "$bvm_root/cg/sbx.slice/sbx-w1.slice/pool-0"
      echo max >"$bvm_root/cg/sbx.slice/memory.max"
      echo 304087040 >"$bvm_root/cg/sbx.slice/sbx-w1.slice/pool-0/memory.max"
      echo 4242 >"$bvm_root/cg/sbx.slice/sbx-w1.slice/pool-0/cgroup.procs"
      ;;
  esac
  case "$1" in
    full) echo "cpu memory pids" >"$bvm_root/cg/sbx.slice/cgroup.subtree_control" ;;
    memoff) echo "pids" >"$bvm_root/cg/sbx.slice/cgroup.subtree_control" ;;
    nomem) mkdir -p "$bvm_root/cg/sbx.slice/cgroup.subtree_control" ;; # a directory: neither read nor written
  esac
}
# Everything in the tree but our own build-* cgroups: what must not change.
bvm_others() {
  (cd "$bvm_root/cg" && find . -path '*/build-*' -prune -o -type f -print | sort |
    while read -r f; do printf '%s=%s\n' "$f" "$(cat "$f")"; done)
}
bvm_left() { find "$bvm_root/cg" -name 'build-*' | wc -l | tr -d ' '; }
# bvm_run MODE ROLE EVENTS FAIL [SYSTEMCTL]: one build VM's life, in a subshell under set -e as the
# script runs. ROLE quiesce|verify. EVENTS: what memory.events reads once the VMM has exited (ok, oom:
# killed at its bound, hostoom: killed by the host's OOM killer). FAIL 1: a step fails after the VMM
# exits, so the EXIT trap releases the cgroup, not teardown_jail. Echoes the exit code; the run's log
# is $bvm_root/log and its stderr $bvm_root/err. SYSTEMCTL: the systemctl the script runs (default: one
# that does not exist, so no run reaches a real systemd on a Linux test host).
bvm_run() {
  local mode="$1" role="$2" events="$3" fail="$4" rc
  : >"$bvm_root/log"
  (
    set -euo pipefail
    export BVM_LOG="$bvm_root/log" BVM_CG="$bvm_root/cg"
    PATH="$bvm_root/bin:/usr/bin:/bin"
    BUILD_VM_SYSTEMCTL="${5:-$bvm_root/no-such-systemctl}" BUILD_VM_SYSTEMD_RUN="$bvm_root/no-such-systemd-run"
    BUILD_VM_SYSTEMD_DIR="$bvm_root/no-such-systemd"
    log() { echo "build-snapshot.sh: $*" >&2; }
    rmdir() {
      if [ -n "${BVM_RMDIR_LOG:-}" ]; then printf '%s\n' "$1" >>"$BVM_RMDIR_LOG"; fi
      if [ -n "${BVM_KEEP_KILL:-}" ] && [ -f "$1/cgroup.kill" ]; then cat "$1/cgroup.kill" >>"$BVM_KEEP_KILL"; fi
      rm -f "$1"/memory.* "$1"/cgroup.* 2>/dev/null
      command rmdir "$1"
    }
    jail_unmount_dev() { :; }
    rm_rf_jail() { rm -rf "$@"; }
    BUILD_VM_MEMORY_BOUND="$mode" BUILD_VM_PARENT_CGROUP=sbx.slice BUILD_VM_CGROUP_ROOT="$bvm_root/cg"
    QUIESCE_VM_MEMORY_MAX_MB=4160 VERIFY_VM_MEMORY_MAX_MB=2080
    STAGE="$bvm_root/stage" CLEANUP_PID="" CLEANUP_JAIL="" CLEANUP_EXTRA_DIR="" CLEANUP_FS_PID=""
    CLEANUP_PENDING_DIR="" CLEANUP_UNSEALED_OUT="" CLEANUP_BUILD_VM_CG="" BUILD_VM_ROLE=""
    BUILD_VM_SCOPE_DIR="" BUILD_VM_PROC_CGROUP="$bvm_root/proc-cgroup"
    mkdir -p "$STAGE/run"
    : "$BUILD_VM_MEMORY_BOUND" "$BUILD_VM_PARENT_CGROUP" "$BUILD_VM_CGROUP_ROOT" "$QUIESCE_VM_MEMORY_MAX_MB" \
      "$VERIFY_VM_MEMORY_MAX_MB" "$BUILD_VM_ROLE" "$BUILD_VM_PROC_CGROUP" "$BUILD_VM_SCOPE_DIR" \
      "$BUILD_VM_SYSTEMCTL" "$BUILD_VM_SYSTEMD_RUN" "$BUILD_VM_SYSTEMD_DIR"
    # shellcheck disable=SC1090
    . "$bvm_snippet"
    # BVM_SCOPE=1: the run inside the build's own scope, as build_vm_scope_reexec leaves it (#1124).
    if [ -n "${BVM_SCOPE:-}" ]; then
      export SBX_BUILD_IN_SCOPE=1
      build_vm_scope_enter
    fi
    trap cleanup_on_exit EXIT
    jail="$STAGE"
    build_vm_cgroup_create "$role"
    build_vm_exec chroot "$jail" /firecracker --api-sock /run/firecracker.socket \
      </dev/null >"$bvm_root/console.log" 2>&1 &
    CLEANUP_PID=$!
    wait "$CLEANUP_PID" || true
    echo "created ${CLEANUP_BUILD_VM_CG:-NONE}" >>"$BVM_LOG"
    if [ -n "$CLEANUP_BUILD_VM_CG" ]; then
      echo 3221225472 >"$CLEANUP_BUILD_VM_CG/memory.peak"
      case "$events" in
        oom) printf 'low 0\nhigh 0\nmax 912\noom 1\noom_kill 1\n' ;;
        hostoom) printf 'low 0\nhigh 0\nmax 0\noom 0\noom_kill 1\n' ;;
        *) printf 'low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\n' ;;
      esac >"$CLEANUP_BUILD_VM_CG/memory.events"
    fi
    # A failing step: set -e's exit, as the real script takes it.
    [ "$fail" = 0 ] || exit 1
    teardown_jail "$jail"
    echo "after-teardown" >>"$BVM_LOG"
  ) 2>"$bvm_root/err"
  # Not `( ... ) || rc=$?`: that would suspend the subshell's set -e (see run_publish_scenario).
  rc=$?
  echo "$rc"
}
# 2 x (2048 + 32) MiB and 2048 + 32 MiB in bytes, the defaults for a 2048 MiB guest.
q_bytes=$((4160 * 1048576)) v_bytes=$((2080 * 1048576))

for role in quiesce verify; do
  case "$role" in
    quiesce) want_max="$q_bytes" want_var=QUIESCE_VM_MEMORY_MAX_MB=4160 ;;
    verify) want_max="$v_bytes" want_var=VERIFY_VM_MEMORY_MAX_MB=2080 ;;
  esac
  bvm_tree full
  before="$(bvm_others)"
  rc="$(bvm_run auto "$role" ok 0)"
  vmm_pid="$(sed -n 's/^vmm pid=\([0-9]*\) .*/\1/p' "$bvm_root/log")"
  check "$role, a normal run: exit 0, carried on past teardown_jail" \
    "$rc $(grep -c '^after-teardown$' "$bvm_root/log")" "0 1"
  check "$role: the VMM ran in build-<pid>-$role, memory.max = its setting in bytes ($want_max)" \
    "$(grep -cE "^vmm cg=build-[0-9]+-$role procs=[0-9]+ max=$want_max\$" "$bvm_root/log")" "1"
  check "$role: that cgroup.procs held the VMM's own pid (it moved in before the exec)" \
    "$([ -n "$vmm_pid" ] && grep -c "^vmm cg=build-[0-9]*-$role procs=$vmm_pid " "$bvm_root/log")" "1"
  check "$role: no other build cgroup existed" "$(grep -c '^vmm cg=' "$bvm_root/log")" "1"
  check "$role: the VMM's argv is unchanged" \
    "$(grep -cF "argv=$bvm_root/stage /firecracker --api-sock /run/firecracker.socket" "$bvm_root/log")" "1"
  check "$role: memory.peak and memory.max are logged, no OOM kill" \
    "$(grep -cF "the $role VM's cgroup: memory.peak 3221225472 of memory.max $want_max bytes, no OOM kill" "$bvm_root/err")" "1"
  check "$role: the cgroup is removed on success" "$(bvm_left)" "0"
  check "$role: nothing else in the tree changed" "$(bvm_others)" "$before"

  for fail in 0 1; do
    path=teardown_jail
    [ "$fail" = 0 ] || path="the EXIT trap"
    bvm_tree full
    before="$(bvm_others)"
    rc="$(bvm_run auto "$role" oom "$fail")"
    check "$role OOM-killed at its bound ($path): the build fails, exit 1, and stops there" \
      "$rc $(grep -c '^after-teardown$' "$bvm_root/log")" "1 0"
    check "$role OOM ($path): the message names the VM, memory.max and the setting" \
      "$(grep -cF "the $role VM was OOM-killed at its memory bound, memory.max $want_max bytes ($want_var), inside its own cgroup" "$bvm_root/err")" "1"
    check "$role OOM ($path): the cgroup is removed" "$(bvm_left)" "0"
    check "$role OOM ($path): nothing else in the tree changed" "$(bvm_others)" "$before"
  done
done

bvm_tree full
rc="$(bvm_run auto quiesce hostoom 0)"
check "an OOM kill with no oom event of its own (the host's OOM killer): the build fails, saying so" \
  "$rc $(grep -cF "the quiesce VM was OOM-killed by the host's OOM killer, below its memory bound (memory.max $q_bytes bytes" "$bvm_root/err")" "1 1"

# A failure for any other reason still removes the cgroup, and adds no OOM message.
bvm_tree full
rc="$(bvm_run auto verify ok 1)"
check "a failed step without an OOM kill: exit 1, the cgroup removed, no OOM message" \
  "$rc $(bvm_left) $(grep -c 'OOM-killed' "$bvm_root/err")" "1 0 0"

# The fallbacks: auto warns and runs the VMM unbounded (no worse than before); required fails the
# build before the VMM starts; off never bounds, and says so.
for kind in nov2 noslice nomem; do
  case "$kind" in
    nov2) why="is not a cgroup v2 mount" ;;
    noslice) why="its parent cgroup $bvm_root/cg/sbx.slice does not exist" ;;
    nomem) why="the memory controller is not enabled" ;;
  esac
  bvm_tree "$kind"
  before="$(bvm_others)"
  rc="$(bvm_run auto quiesce ok 0)"
  check "$kind, auto: the build carries on (exit 0), the VMM unbounded" \
    "$rc $(grep -c '^vmm cg=' "$bvm_root/log") $(grep -c '^created NONE$' "$bvm_root/log")" "0 0 1"
  check "$kind, auto: a warning names the VM and why" \
    "$(grep -cF "warning: the quiesce VM runs with NO memory bound: " "$bvm_root/err") $(grep -cF "$why" "$bvm_root/err")" "1 1"
  check "$kind, auto: nothing in the tree changed" "$(bvm_others) $(bvm_left)" "$before 0"
  bvm_tree "$kind"
  rc="$(bvm_run required quiesce ok 0)"
  check "$kind, required: the build fails (exit 1) before the VMM starts, naming why" \
    "$rc $(grep -c '^vmm pid=' "$bvm_root/log") $(grep -cF "BUILD_VM_MEMORY_BOUND=required, but the quiesce VM cannot be bounded: " "$bvm_root/err")" "1 0 1"
done
bvm_tree full
rc="$(bvm_run off verify ok 0)"
check "off: no cgroup, the VMM runs as before, with a warning" \
  "$rc $(grep -c '^vmm cg=' "$bvm_root/log") $(grep -cF 'warning: the verify VM runs with NO memory bound (BUILD_VM_MEMORY_BOUND=off)' "$bvm_root/err")" "0 0 1"

# The memory controller off for sbx.slice's children, in a writable cgroup.subtree_control: it is
# systemd's slice, not delegated, so the build never turns the controller on itself. auto runs
# unbounded with a warning, and the file is left as it was.
bvm_tree memoff
before="$(bvm_others)"
rc="$(bvm_run auto quiesce ok 0)"
check "memory controller off: auto warns and runs unbounded, writing nothing to sbx.slice's cgroup.subtree_control" \
  "$rc $(grep -c '^vmm cg=' "$bvm_root/log") $(grep -cF 'the memory controller is not enabled' "$bvm_root/err") $(cat "$bvm_root/cg/sbx.slice/cgroup.subtree_control")" "0 0 1 pids"
check "memory controller off: nothing in the tree changed" "$(bvm_others)" "$before"
bvm_tree memoff
rc="$(bvm_run required quiesce ok 0)"
check "memory controller off: required fails the build before the VMM starts" \
  "$rc $(grep -c '^vmm pid=' "$bvm_root/log")" "1 0"

# A fresh host: sbx.slice is not started yet (no worker since boot). A single slice name is started
# with systemctl, then used.
bvm_tree noslice
rc="$(bvm_run auto quiesce ok 0 "$bvm_root/sysd/systemctl")"
check "no sbx.slice yet, systemctl present: it is started, then the VMM is bounded in it" \
  "$rc $(grep -c '^systemctl start sbx.slice$' "$bvm_root/log") $(grep -cE "^vmm cg=build-[0-9]+-quiesce procs=[0-9]+ max=$q_bytes\$" "$bvm_root/log")" "0 1 1"

# A build killed with no EXIT trap (SIGKILL) leaves its VMM running in its build cgroup, outside the
# host agent's service: the next build sweeps it, and leaves a live build's cgroup alone.
bvm_tree full
sleep 0 &
dead_pid=$!
wait "$dead_pid"
sleep 30 &
orphan=$!
sleep 30 &
live=$! # stands in for another build running beside this one
mkdir -p "$bvm_root/cg/sbx.slice/build-$dead_pid-verify" "$bvm_root/cg/sbx.slice/build-$live-quiesce"
echo "$orphan" >"$bvm_root/cg/sbx.slice/build-$dead_pid-verify/cgroup.procs"
echo 1 >"$bvm_root/cg/sbx.slice/build-$live-quiesce/memory.max"
rc="$(bvm_run auto quiesce ok 0)"
sleep 0.2
check "a stale build cgroup (its build gone): its VMM is killed and the cgroup removed" \
  "$rc $(ps -p "$orphan" >/dev/null 2>&1 && echo alive || echo killed) $([ -d "$bvm_root/cg/sbx.slice/build-$dead_pid-verify" ] && echo kept || echo removed) $(grep -cF "removed $bvm_root/cg/sbx.slice/build-$dead_pid-verify, left by build $dead_pid, which is gone" "$bvm_root/err")" \
  "0 killed removed 1"
check "a live build's cgroup is left alone" \
  "$([ -d "$bvm_root/cg/sbx.slice/build-$live-quiesce" ] && cat "$bvm_root/cg/sbx.slice/build-$live-quiesce/memory.max")" "1"
kill "$orphan" "$live" 2>/dev/null || true
wait "$orphan" "$live" 2>/dev/null || true

# With cgroup.kill (kernel 5.14 and later) the sweep kills through it, atomically, and does not kill
# the listed pids one by one. The fake cgroup.kill is a plain file: the sweep's write is recorded in
# it, while a pid listed in cgroup.procs stays alive, which only the procs fallback would kill.
bvm_tree full
sleep 0 &
dead_pid=$!
wait "$dead_pid"
sleep 30 &
bystander=$!
d="$bvm_root/cg/sbx.slice/build-$dead_pid-quiesce"
mkdir -p "$d"
: >"$d/cgroup.kill"
echo "$bystander" >"$d/cgroup.procs"
# The shadowed rmdir would remove the record: keep a copy of what was written first.
cp_rmdir_keep="$bvm_root/kill-written"
: >"$cp_rmdir_keep"
rc="$(BVM_KEEP_KILL="$cp_rmdir_keep" bvm_run auto verify ok 0)"
check "a stale cgroup with cgroup.kill: 1 is written to it, the procs loop is not used, the cgroup removed" \
  "$rc $(cat "$cp_rmdir_keep") $(ps -p "$bystander" >/dev/null 2>&1 && echo procs-untouched || echo procs-killed) $([ -d "$d" ] && echo kept || echo removed)" \
  "0 1 procs-untouched removed"
kill "$bystander" 2>/dev/null || true
wait "$bystander" 2>/dev/null || true

# The settings are checked before anything runs (exit 2, with the usage-style message).
bvm_args=(--kernel /nonexistent --rootfs /nonexistent --agent /nonexistent --image test --guest-ram-mb 2048)
for bad in "BUILD_VM_MEMORY_BOUND=maybe:must be auto, required or off" \
  "BUILD_VM_PARENT_CGROUP=/sys/fs/cgroup/sbx.slice:must be a slice-relative cgroup path" \
  "BUILD_VM_PARENT_CGROUP=sbx.slice/../x:must be a slice-relative cgroup path" \
  "QUIESCE_VM_MEMORY_MAX_MB=2048:QUIESCE_VM_MEMORY_MAX_MB must be a whole number of MiB above --guest-ram-mb (2048)" \
  "VERIFY_VM_MEMORY_MAX_MB=2g:VERIFY_VM_MEMORY_MAX_MB must be a whole number of MiB above --guest-ram-mb (2048)"; do
  setting="${bad%%:*}" want="${bad#*:}"
  rc=0
  out="$(env "$setting" bash "$SCRIPT" "${bvm_args[@]}" 2>&1)" || rc=$?
  check "$setting is refused (exit 2)" "$rc $(printf '%s\n' "$out" | grep -cF "$want")" "2 1"
done
rc=0
out="$(bash "$SCRIPT" --kernel /nonexistent --rootfs /nonexistent --agent /nonexistent --image test --guest-ram-mb 2x 2>&1)" || rc=$?
check "--guest-ram-mb that is not a whole number is refused (exit 2)" \
  "$rc $(printf '%s\n' "$out" | grep -cF -- '--guest-ram-mb must be a whole number of MiB')" "2 1"
check "the usage documents the four settings" \
  "$(bash "$SCRIPT" --help 2>&1 | grep -cE '^(BUILD_VM_MEMORY_BOUND|BUILD_VM_PARENT_CGROUP|QUIESCE_VM_MEMORY_MAX_MB|VERIFY_VM_MEMORY_MAX_MB) ')" "4"
check "the defaults: 2 x (guest + 32) for the quiesce VM, guest + 32 for the verify VM" \
  "$(grep -cF 'QUIESCE_VM_MEMORY_MAX_MB="${QUIESCE_VM_MEMORY_MAX_MB:-$((2 * (GUEST_RAM_MB + BUILD_VM_OVERHEAD_MB)))}"' "$SCRIPT") $(grep -cF 'VERIFY_VM_MEMORY_MAX_MB="${VERIFY_VM_MEMORY_MAX_MB:-$((GUEST_RAM_MB + BUILD_VM_OVERHEAD_MB))}"' "$SCRIPT")" "1 1"

echo "== #1124: under systemd the build runs in its own delegated scope, and its VMs' cgroups in that scope"
# Measured on a KVM host with no worker installed (fresh, or after the last worker's uninstall):
# sbx.slice has no unit file, the build gets a bare transient slice, and its cgroup.subtree_control
# is empty, so a cgroup made directly in it has no memory.max. A scope with MemoryAccounting=yes is
# a unit systemd enables memory for, and Delegate=yes lets the script enable it for its own children.
#
# Static: the script moves itself into its leaf before it enables memory for the scope's children
# (cgroup v2's no-internal-processes rule), and the re-exec comes before $STAGE and the EXIT trap.
enter_body="$(fn_body build_vm_scope_enter)"
procs_line="$(printf '%s\n' "$enter_body" | grep -nF '"$leaf/cgroup.procs"' | head -n1 | cut -d: -f1)"
memory_line="$(printf '%s\n' "$enter_body" | grep -nF "'+memory\n' >\"\$dir/cgroup.subtree_control\"" | head -n1 | cut -d: -f1)"
check "build_vm_scope_enter moves the script into its leaf before it writes +memory" \
  "$([ -n "$procs_line" ] && [ -n "$memory_line" ] && [ "$procs_line" -lt "$memory_line" ] && echo yes || echo no)" "yes"
reexec_line="$(grep -n '^build_vm_scope_reexec ' "$SCRIPT" | head -n1 | cut -d: -f1)"
stage_line="$(grep -n '^STAGE=' "$SCRIPT" | head -n1 | cut -d: -f1)"
trap_line="$(grep -n '^trap cleanup_on_exit EXIT' "$SCRIPT" | head -n1 | cut -d: -f1)"
check "the re-exec and the scope's set-up run before \$STAGE and the EXIT trap exist" \
  "$([ -n "$reexec_line" ] && [ -n "$stage_line" ] && [ "$reexec_line" -lt "$stage_line" ] && [ "$stage_line" -lt "$trap_line" ] && sed -n "$((reexec_line + 1))p" "$SCRIPT")" "build_vm_scope_enter"

# build_vm_scope_slice: the scope is used only for a parent at systemd's own path for its slice.
slice_snippet="$(fn_body build_vm_scope_slice)"
for case_want in "sbx.slice:sbx.slice" "sbx.slice/sbx-x.slice:sbx-x.slice" "a.slice/a-b.slice/a-b-c.slice:a-b-c.slice" \
  "a.slice/b.slice:NONE" "sbx-x.slice:NONE" "sbx.slice/pool:NONE" "machine:NONE"; do
  p="${case_want%%:*}" want="${case_want#*:}"
  got="$(eval "$slice_snippet"; build_vm_scope_slice "$p" || echo NONE)"
  check "build_vm_scope_slice $p -> $want" "$got" "$want"
done

# Behavioral, in the harness above: the run inside the scope (BVM_SCOPE=1). scope_tree KIND: the tree
# as systemd leaves it once the scope is started. fresh: a host with no worker installed, sbx.slice a
# bare transient slice with an empty cgroup.subtree_control; uninstalled: after the last worker's
# uninstall, no worker slice and memory dropped from sbx.slice's cgroup.subtree_control by a reload;
# nomem: the scope's own cgroup.subtree_control cannot be written; elsewhere: the build is not in its
# scope at all.
scope_rel="sbx.slice/sbx-build-$$.scope"
scope_dir="$bvm_root/cg/$scope_rel"
scope_tree() {
  rm -rf "$bvm_root/cg"
  mkdir -p "$scope_dir"
  echo "cpu io memory pids" >"$bvm_root/cg/cgroup.controllers"
  echo "memory pids" >"$bvm_root/cg/sbx.slice/cgroup.controllers"
  case "$1" in
    uninstalled) echo "pids" >"$bvm_root/cg/sbx.slice/cgroup.subtree_control" ;;
    *) : >"$bvm_root/cg/sbx.slice/cgroup.subtree_control" ;;
  esac
  echo "memory pids" >"$scope_dir/cgroup.controllers"
  echo "$$" >"$scope_dir/cgroup.procs"
  case "$1" in
    nomem) mkdir -p "$scope_dir/cgroup.subtree_control" ;; # a directory: neither read nor written
    *) : >"$scope_dir/cgroup.subtree_control" ;;
  esac
  case "$1" in
    elsewhere) echo "0::/user.slice/session-1.scope" ;;
    *) echo "0::/$scope_rel" ;;
  esac >"$bvm_root/proc-cgroup"
}
bvm_vms_left() { find "$bvm_root/cg" \( -name 'build-*-quiesce' -o -name 'build-*-verify' \) | wc -l | tr -d ' '; }

for kind in fresh uninstalled; do
  for role in quiesce verify; do
    case "$role" in
      quiesce) want_max="$q_bytes" ;;
      verify) want_max="$v_bytes" ;;
    esac
    for mode in auto required; do
      scope_tree "$kind"
      slice_sc="$(cat "$bvm_root/cg/sbx.slice/cgroup.subtree_control")"
      rc="$(BVM_SCOPE=1 bvm_run "$mode" "$role" ok 0)"
      vmm_pid="$(sed -n 's/^vmm pid=\([0-9]*\) .*/\1/p' "$bvm_root/log")"
      check "scope, $kind host, $mode, $role: exit 0, the VMM bounded in the scope's build-<pid>-$role at its setting" \
        "$rc $(grep -cx "vmm path=$scope_rel/build-$$-$role" "$bvm_root/log") $(grep -cE "^vmm cg=build-$$-$role procs=$vmm_pid max=$want_max\$" "$bvm_root/log")" "0 1 1"
      check "scope, $kind host, $mode, $role: no build cgroup made directly in sbx.slice" \
        "$(find "$bvm_root/cg/sbx.slice" -maxdepth 1 -name 'build-*' | wc -l | tr -d ' ')" "0"
      check "scope, $kind host, $mode, $role: the script moved into its leaf, +memory written to the scope's own cgroup.subtree_control" \
        "$(cat "$scope_dir/build-$$-main/cgroup.procs") $(cat "$scope_dir/cgroup.subtree_control")" "$$ +memory"
      check "scope, $kind host, $mode, $role: sbx.slice's cgroup.subtree_control untouched, the VM's cgroup removed, no warning" \
        "$(cat "$bvm_root/cg/sbx.slice/cgroup.subtree_control")|$(bvm_vms_left)|$(grep -c 'warning' "$bvm_root/err")" "$slice_sc|0|0"
    done
  done
done
scope_tree fresh
rc="$(BVM_SCOPE=1 bvm_run auto quiesce ok 0)"
check "scope: the log names the scope and the leaf" \
  "$(grep -cF "the build runs in its delegated scope $scope_dir (in $scope_dir/build-$$-main)" "$bvm_root/err")" "1"
scope_tree fresh
rc="$(BVM_SCOPE=1 bvm_run auto quiesce oom 0)"
check "scope: an OOM kill at the bound fails the build, naming the VM's cgroup in the scope" \
  "$rc $(grep -cF "the quiesce VM was OOM-killed at its memory bound, memory.max $q_bytes bytes (QUIESCE_VM_MEMORY_MAX_MB=4160), inside its own cgroup $scope_dir/build-$$-quiesce" "$bvm_root/err") $(bvm_vms_left)" "1 1 0"
# The same fresh host on the direct path (no scope), the measured gap: auto runs unbounded, required refuses.
scope_tree fresh
rc="$(bvm_run auto quiesce ok 0)"
check "the direct path on a fresh host (sbx.slice's subtree_control empty): auto warns and runs unbounded" \
  "$rc $(grep -c '^vmm cg=' "$bvm_root/log") $(grep -cF "the memory controller is not enabled for $bvm_root/cg/sbx.slice's children" "$bvm_root/err")" "0 0 1"
scope_tree fresh
rc="$(bvm_run required quiesce ok 0)"
check "the direct path on a fresh host: required refuses before the VMM starts" \
  "$rc $(grep -c '^vmm pid=' "$bvm_root/log") $(grep -cF "BUILD_VM_MEMORY_BOUND=required, but the quiesce VM cannot be bounded: the memory controller is not enabled for $bvm_root/cg/sbx.slice's children (its cgroup.subtree_control)" "$bvm_root/err")" "1 0 1"

# Where the scope cannot be made ready: auto warns and takes the direct path (here, on a fresh host,
# unbounded with its own warning); required refuses before the VMM starts, naming the reason.
for kind_why in "nomem:cannot enable the memory controller for $scope_dir's children" \
  "elsewhere:the build is not in its scope sbx-build-$$.scope"; do
  kind="${kind_why%%:*}" why="${kind_why#*:}"
  scope_tree "$kind"
  rc="$(BVM_SCOPE=1 bvm_run auto quiesce ok 0)"
  check "scope, $kind: auto warns, naming why, and takes the direct path" \
    "$rc $(grep -cF "warning: $why" "$bvm_root/err") $(grep -cF "the build VMs' cgroups are made directly in $bvm_root/cg/sbx.slice instead" "$bvm_root/err") $(grep -c '^vmm path=' "$bvm_root/log")" "0 1 1 0"
  scope_tree "$kind"
  rc="$(BVM_SCOPE=1 bvm_run required quiesce ok 0)"
  check "scope, $kind: required refuses before the VMM starts, naming why" \
    "$rc $(grep -c '^vmm pid=' "$bvm_root/log") $(grep -cF "BUILD_VM_MEMORY_BOUND=required, but the build VMs cannot be bounded in the build's scope: $why" "$bvm_root/err")" "1 0 1"
done

# A SIGKILLed build's scope is held by its VMMs: the next build sweeps their cgroups and the gone
# build's leaf, so the scope empties, and stops the scope through systemd; the scope's own cgroup is
# systemd's (Delegate=yes hands over its subtree only), so the script never removes it. The fake
# systemctl records its argv and, unlike systemd, leaves the scope's directory in place, so a script
# rmdir of it shows as the directory gone, and in the rmdir shadow's record. A live build's scope is
# left alone.
for sysctl_mode in ok fail; do
  scope_tree fresh
  sleep 0 &
  dead_pid=$!
  wait "$dead_pid"
  sleep 30 &
  orphan=$!
  sleep 30 &
  live=$!
  stale="$bvm_root/cg/sbx.slice/sbx-build-$dead_pid.scope"
  mkdir -p "$stale/build-$dead_pid-verify" "$stale/build-$dead_pid-main" "$bvm_root/cg/sbx.slice/sbx-build-$live.scope/build-$live-quiesce"
  echo "$orphan" >"$stale/build-$dead_pid-verify/cgroup.procs"
  echo 1 >"$bvm_root/cg/sbx.slice/sbx-build-$live.scope/build-$live-quiesce/memory.max"
  : >"$bvm_root/rmdirs"
  if [ "$sysctl_mode" = fail ]; then
    rc="$(BVM_SYSTEMCTL_FAIL=1 BVM_RMDIR_LOG="$bvm_root/rmdirs" BVM_SCOPE=1 bvm_run auto quiesce ok 0 "$bvm_root/sysd/systemctl")"
  else
    rc="$(BVM_RMDIR_LOG="$bvm_root/rmdirs" BVM_SCOPE=1 bvm_run auto quiesce ok 0 "$bvm_root/sysd/systemctl")"
  fi
  sleep 0.2
  check "a stale scope, systemctl $sysctl_mode: its VMM is killed, its VM cgroup and its leaf removed" \
    "$rc $(ps -p "$orphan" >/dev/null 2>&1 && echo alive || echo killed) $(find "$stale" -mindepth 1 -maxdepth 1 -name 'build-*' 2>/dev/null | wc -l | tr -d ' ')" "0 killed 0"
  check "a stale scope, systemctl $sysctl_mode: the script never rmdirs the scope's own cgroup" \
    "$([ -d "$stale" ] && echo kept || echo removed) $(grep -cxF "$stale" "$bvm_root/rmdirs")" "kept 0"
  check "a stale scope, systemctl $sysctl_mode: systemctl stop sbx-build-<pid>.scope is called, once, for it alone" \
    "$(grep -c '^systemctl stop ' "$bvm_root/log") $(grep -cxF "systemctl stop sbx-build-$dead_pid.scope" "$bvm_root/log")" "1 1"
  case "$sysctl_mode" in
    ok) want_msg="stopped sbx-build-$dead_pid.scope, left by build $dead_pid, which is gone" ;;
    fail) want_msg="could not stop sbx-build-$dead_pid.scope, left by build $dead_pid, which is gone; systemd collects it once empty" ;;
  esac
  check "a stale scope, systemctl $sysctl_mode: the stop is logged, the build not failed" \
    "$rc $(grep -cF "$want_msg" "$bvm_root/err")" "0 1"
  check "a stale scope, systemctl $sysctl_mode: a live build's scope is left alone" \
    "$(cat "$bvm_root/cg/sbx.slice/sbx-build-$live.scope/build-$live-quiesce/memory.max" 2>/dev/null)" "1"
  kill "$orphan" "$live" 2>/dev/null || true
  wait "$orphan" "$live" 2>/dev/null || true
done

# The re-exec, run for real: the whole script, with a fake systemd-run that records its argv, starts
# the scope the way systemd does (its cgroup, and /proc/self/cgroup naming it) and execs the command,
# as systemd-run --scope does, so the pid stays the same. BUILD_VM_EUID says root. TMPDIR names a
# directory that does not exist, so the run stops at $STAGE's mktemp, after the scope's set-up and
# before anything is built.
mkdir -p "$bvm_root/sdrun" "$bvm_root/nosdrun" "$bvm_root/run-systemd"
# shellcheck disable=SC2016
printf '%s\n' '#!/bin/sh' \
  'echo "systemd-run $* SBX_BUILD_IN_SCOPE=${SBX_BUILD_IN_SCOPE:-unset}" >>"$BVM_LOG"' \
  'if [ -n "${BVM_SDRUN_FAIL:-}" ]; then echo "Failed to start transient scope unit: Access denied" >&2; exit 1; fi' \
  'unit=run-u1 slice=' \
  'while [ $# -gt 0 ]; do case "$1" in --unit=*) unit="${1#--unit=}" ;; --slice=*) slice="${1#--slice=}" ;; --) shift; break ;; esac; shift; done' \
  'd="$BVM_CG/$slice/$unit.scope"' \
  'mkdir -p "$d"; echo "memory pids" >"$d/cgroup.controllers"; : >"$d/cgroup.subtree_control"; echo "$$" >"$d/cgroup.procs"' \
  'if [ "$*" = true ]; then rm -rf "$d"; exit 0; fi' \
  'printf "0::/%s/%s.scope\n" "$slice" "$unit" >"$BVM_PROC"' \
  'exec "$@"' >"$bvm_root/sdrun/systemd-run"
chmod 0755 "$bvm_root/sdrun/systemd-run"
bvx_args=(--kernel /nonexistent --rootfs /nonexistent --agent /nonexistent --image test --instance-type test)
# bvx_run BINDIR [VAR=VALUE...]: the whole script; echoes its exit code; log in $bvm_root/log, stderr in $bvm_root/err.
# The systemd tools are named explicitly, never found on PATH, since a Linux test host has real ones:
# systemd-run is BINDIR's (none in nosdrun), systemctl one that does not exist; the run's uid is
# pinned too (root unless a case says otherwise), so a test host's own uid never decides.
bvx_run() {
  local bindir="$1" rc=0
  shift
  : >"$bvm_root/log"
  rm -rf "$bvm_root/cg"
  mkdir -p "$bvm_root/cg"
  echo "cpu io memory pids" >"$bvm_root/cg/cgroup.controllers"
  # bvx_cgroup: the caller's /proc/self/cgroup before the re-exec (default: none, as before).
  printf '%s' "${bvx_cgroup:-}" >"$bvm_root/proc-cgroup"
  env -u SBX_BUILD_IN_SCOPE PATH="$bindir:/usr/bin:/bin" TMPDIR="$bvm_root/no-such-tmp" \
    BVM_LOG="$bvm_root/log" BVM_CG="$bvm_root/cg" BVM_PROC="$bvm_root/proc-cgroup" \
    BUILD_VM_CGROUP_ROOT="$bvm_root/cg" BUILD_VM_PROC_CGROUP="$bvm_root/proc-cgroup" \
    BUILD_VM_SYSTEMD_DIR="$bvm_root/run-systemd" BUILD_VM_SYSTEMD_RUN="$bindir/systemd-run" \
    BUILD_VM_SYSTEMCTL="$bvm_root/no-such-systemctl" BUILD_VM_EUID=0 "$@" \
    "$BASH" "$SCRIPT" "${bvx_args[@]}" >/dev/null 2>"$bvm_root/err" || rc=$?
  echo "$rc"
}
rc="$(bvx_run "$bvm_root/sdrun")"
unit_line="$(grep -- '--unit=' "$bvm_root/log")"
outer_pid="$(printf '%s\n' "$unit_line" | sed -n 's/.*--unit=sbx-build-\([0-9]*\) .*/\1/p')"
check "systemd present: one trial scope, then one re-exec, and none from inside the scope" \
  "$(grep -c '^systemd-run ' "$bvm_root/log") $(grep -c '^systemd-run .* -- true SBX_BUILD_IN_SCOPE=unset$' "$bvm_root/log") $(printf '%s\n' "$unit_line" | grep -c .)" "2 1 1"
check "the re-exec's argv: a delegated scope with memory accounting in sbx.slice, named for the pid, the script and its arguments" \
  "$(printf '%s\n' "$unit_line" | grep -cxF "systemd-run --scope --slice=sbx.slice -p Delegate=yes -p MemoryAccounting=yes -p TimeoutStopSec=60s --unit=sbx-build-$outer_pid --quiet -- $BASH $SCRIPT ${bvx_args[*]} SBX_BUILD_IN_SCOPE=1")" "1"
check "inside the scope: the same pid, moved into its leaf, +memory in the scope's cgroup.subtree_control, logged once" \
  "$(cat "$bvm_root/cg/sbx.slice/sbx-build-$outer_pid.scope/build-$outer_pid-main/cgroup.procs" 2>/dev/null) $(cat "$bvm_root/cg/sbx.slice/sbx-build-$outer_pid.scope/cgroup.subtree_control" 2>/dev/null) $(grep -c 'the build runs in its delegated scope' "$bvm_root/err")" "$outer_pid +memory 1"
check "the run inside went on to \$STAGE (stopped there by the test's TMPDIR), with no warning" \
  "$rc $(grep -c 'mktemp' "$bvm_root/err") $(grep -c 'warning' "$bvm_root/err")" "1 1 0"

rc="$(bvx_run "$bvm_root/sdrun" BUILD_VM_PARENT_CGROUP=sbx.slice/sbx-x.slice)"
check "a parent at a slice's systemd path: the scope goes in that slice" \
  "$(grep -c -- '--slice=sbx-x.slice -p Delegate=yes -p MemoryAccounting=yes -p TimeoutStopSec=60s --unit=sbx-build-' "$bvm_root/log")" "1"

# The scope is bound to the caller's service (BindsTo=), so the build stops with the host agent; a
# build started by hand is bound to nothing. Both systemd-run calls, the trial and the re-exec, carry
# the same binding, and never After=: a oneshot agent's start job runs until its build ends, and a
# scope ordered after it would wait for that job (see build_vm_scope_reexec).
bind_agent="-p BindsTo=sbx-host-agent.service"
# Each case: what|the caller's /proc/self/cgroup|bound or none.
for case_cg in "agent service|0::/system.slice/sbx-host-agent.service|bound" \
  "agent service in a nested slice|0::/system.slice/sbx.slice/sbx-host-agent.service|bound" \
  "a v1 line before the v2 one|1:name=systemd:/x"$'\n'"0::/system.slice/sbx-host-agent.service|bound" \
  "login session|0::/user.slice/user-0.slice/session-1.scope|none" \
  "a service under a user manager|0::/user.slice/user-0.slice/user@0.service/app.slice/sbx-host-agent.service|none" \
  "the user manager itself|0::/user.slice/user-0.slice/user@0.service|none" \
  "init.scope|0::/init.scope|none" "the root|0::/|none" "no cgroup v2 line||none" \
  "a service's sub-cgroup|0::/system.slice/sbx-host-agent.service/payload|none" \
  "a malformed unit name (space)|0::/system.slice/sbx host-agent.service|none" \
  "a malformed unit name (option-like)|0::/system.slice/-p.service|none" \
  "a malformed unit name (backslash escape)|0::/system.slice/sbx\\x2dagent.service|none" \
  "a malformed unit name (no name)|0::/system.slice/.service|none"; do
  what="${case_cg%%|*}" rest="${case_cg#*|}"
  want="${rest##*|}" bvx_cgroup="${rest%|*}"
  rc="$(bvx_run "$bvm_root/sdrun")"
  bvx_cgroup=""
  trial_line="$(grep -- ' -- true SBX_BUILD_IN_SCOPE=unset$' "$bvm_root/log")"
  unit_line="$(grep -- '--unit=' "$bvm_root/log")"
  if [ "$want" = bound ]; then
    check "bound ($what): the trial and the re-exec both carry $bind_agent, once each" \
      "$(printf '%s\n' "$trial_line" | grep -cxF "systemd-run --scope --slice=sbx.slice -p Delegate=yes -p MemoryAccounting=yes -p TimeoutStopSec=60s $bind_agent --quiet -- true SBX_BUILD_IN_SCOPE=unset") $(printf '%s\n' "$unit_line" | grep -cF -- "-p MemoryAccounting=yes -p TimeoutStopSec=60s $bind_agent --unit=sbx-build-") $(grep -o 'BindsTo=' "$bvm_root/log" | wc -l | tr -d ' ')" "1 1 2"
  else
    check "not bound ($what): neither systemd-run call carries a binding" \
      "$(printf '%s\n' "$trial_line" | grep -c .) $(printf '%s\n' "$unit_line" | grep -c .) $(grep -c 'BindsTo=' "$bvm_root/log")" "1 1 0"
  fi
  check "$what: no After= on either call, and the build goes on to \$STAGE with no warning" \
    "$(grep -c 'After=' "$bvm_root/log") $rc $(grep -c 'mktemp' "$bvm_root/err") $(grep -c 'warning' "$bvm_root/err")" "0 1 1 0"
done

# No scope, and the direct path unchanged, where it does not apply: no systemd-run, systemd not PID 1,
# not root, BUILD_VM_MEMORY_BOUND=off, a parent that is not a slice.
for case_args in "no systemd-run:nosdrun:" "systemd not PID 1:sdrun:BUILD_VM_SYSTEMD_DIR=$bvm_root/no-such-systemd" \
  "not root:sdrun:BUILD_VM_EUID=1000" "BUILD_VM_MEMORY_BOUND=off:sdrun:BUILD_VM_MEMORY_BOUND=off" \
  "a parent that is not a slice:sdrun:BUILD_VM_PARENT_CGROUP=sbx.slice/builds"; do
  what="${case_args%%:*}" rest="${case_args#*:}"
  bindir="$bvm_root/${rest%%:*}" extra="${rest#*:}"
  if [ -n "$extra" ]; then rc="$(bvx_run "$bindir" "$extra")"; else rc="$(bvx_run "$bindir")"; fi
  check "no scope ($what): systemd-run never runs, the direct path follows, silently" \
    "$rc $(grep -c '^systemd-run ' "$bvm_root/log") $(grep -c 'scope' "$bvm_root/err") $(grep -c 'mktemp' "$bvm_root/err")" "1 0 0 1"
done

# A systemd-run that cannot start a scope: required refuses before anything else runs, naming why;
# auto warns and takes the direct path.
rc="$(bvx_run "$bvm_root/sdrun" BUILD_VM_MEMORY_BOUND=required BVM_SDRUN_FAIL=1)"
check "systemd-run fails, required: exit 1, before \$STAGE (so before any VMM), naming systemd-run's reason" \
  "$rc $(grep -c 'mktemp' "$bvm_root/err") $(grep -cF 'BUILD_VM_MEMORY_BOUND=required, but the build VMs cannot be bounded: systemd-run cannot start a delegated scope in sbx.slice: Failed to start transient scope unit: Access denied' "$bvm_root/err") $(grep -c -- '--unit=' "$bvm_root/log")" "1 0 1 0"
rc="$(bvx_run "$bvm_root/sdrun" BVM_SDRUN_FAIL=1)"
check "systemd-run fails, auto: a warning naming why, then the direct path" \
  "$rc $(grep -c 'mktemp' "$bvm_root/err") $(grep -cF "warning: systemd-run cannot start a delegated scope in sbx.slice: Failed to start transient scope unit: Access denied; the build VMs' cgroups are made directly in $bvm_root/cg/sbx.slice instead" "$bvm_root/err") $(grep -c -- '--unit=' "$bvm_root/log")" "1 1 1 0"

echo "== #1124: a stop of the build's scope (SIGTERM) runs the teardown once; a SIGKILL's leftovers are swept"
# Measured on a KVM host: a build stopped through its bound service (SIGTERM) left its jail's two
# /dev bind mounts. The script now traps TERM, INT and HUP: the teardown runs once, unmounts the jail
# before it releases the VM's cgroup, and a second signal during it does not cut it short.
# All hermetic: the fake umount, mountinfo and systemd-run below are named through the script's
# seams (BUILD_VM_UMOUNT, BUILD_VM_MOUNTINFO, BUILD_VM_SYSTEMD_RUN) and also shadow umount on PATH,
# so nothing reaches the host's real mount table, umount or systemd, and nothing needs root.
sig_root="$(mktemp -d "$DIR/tests/.build-vm-signal.XXXXXX")"
sig_root="$(cd -P "$sig_root" && pwd -P)"
trap 'chmod -R u+rwX "$pub_tmproot" 2>/dev/null; rm -rf "$pub_tmproot" "$bvm_root" "$sig_root"' EXIT
mkdir -p "$sig_root/bin"
# The fake umount: records its argv, and "unmounts" by dropping the path's line from the fake
# mountinfo (written escaped, as the kernel writes it). SIG_UMOUNT_STUCK names a path it cannot
# unmount; SIG_UMOUNT_PAUSE makes its first call stop for a while (the teardown in progress).
# shellcheck disable=SC2016
printf '%s\n' '#!/bin/sh' \
  'echo "umount $*" >>"$SIG_LOG"' \
  'if [ "$1" = -l ]; then shift; fi' \
  'if [ -n "${SIG_UMOUNT_PAUSE:-}" ] && [ ! -e "$SIG_UMOUNT_PAUSE" ]; then : >"$SIG_UMOUNT_PAUSE"; sleep 2; fi' \
  'if [ -n "${SIG_UMOUNT_STUCK:-}" ] && [ "$1" = "$SIG_UMOUNT_STUCK" ]; then exit 32; fi' \
  'enc="$(printf "%s" "$1" | sed "s/ /\\\\040/g")"' \
  'if [ -f "$SIG_MOUNTINFO" ]; then grep -vF " $enc " "$SIG_MOUNTINFO" >"$SIG_MOUNTINFO.new" || true; mv "$SIG_MOUNTINFO.new" "$SIG_MOUNTINFO"; fi' \
  'exit 0' >"$sig_root/bin/umount"
chmod 0755 "$sig_root/bin/umount"
# sig_mountinfo PATH...: a fake mountinfo with one bind mount at each PATH (spaces written \040).
sig_mountinfo() {
  local p n=30
  : >"$sig_root/mountinfo"
  printf '22 1 259:1 / / rw,relatime shared:1 - ext4 /dev/root rw\n' >>"$sig_root/mountinfo"
  for p in "$@"; do
    n=$((n + 1))
    printf '%s 22 0:5 /kvm %s rw,nosuid shared:2 - devtmpfs udev rw\n' "$n" "${p// /\\040}" >>"$sig_root/mountinfo"
  done
}
sig_mounted() { grep -c ' 0:5 /kvm ' "$sig_root/mountinfo"; }
sig_snippet="$sig_root/snippet.sh"
{
  fn_body cleanup_on_exit
  fn_body on_signal
  fn_body jail_unmount_dev
  fn_body rm_rf_jail
  fn_body build_vm_mount_decode
  fn_body build_vm_mounts_under
  fn_body build_vm_unmount_under
  fn_body build_vm_sweep_stale_jails
  fn_body build_vm_cgroup_release
} >"$sig_snippet"
# The script's own top-level traps, exactly as it arms them.
grep -E '^trap ' "$SCRIPT" >"$sig_root/traps.sh"
# The fake build, mid-VM: a jail with its two /dev bind mounts, a VM cgroup, and a "VMM" (sleep) it
# waits on, as the script waits on its real one. It records its VMM's pid, then says it is ready.
# shellcheck disable=SC2016
printf '%s\n' 'set -euo pipefail' \
  'PATH="$SIG_BIN:/usr/bin:/bin"' \
  'log() { echo "build-snapshot.sh: $*" >&2; }' \
  'rmdir() { echo "rmdir $1" >>"$SIG_LOG"; rm -f "$1"/memory.* 2>/dev/null; command rmdir "$1"; }' \
  'BUILD_VM_UMOUNT="$SIG_BIN/umount" BUILD_VM_MOUNTINFO="$SIG_MOUNTINFO"' \
  'QUIESCE_VM_MEMORY_MAX_MB=4160 VERIFY_VM_MEMORY_MAX_MB=2080' \
  'STAGE="$SIG_STAGE" CLEANUP_PID="" CLEANUP_JAIL="" CLEANUP_EXTRA_DIR="" CLEANUP_FS_PID=""' \
  'CLEANUP_PENDING_DIR="" CLEANUP_UNSEALED_OUT="" CLEANUP_BUILD_VM_CG="" BUILD_VM_ROLE="" CLEANUP_STARTED=""' \
  ': "$BUILD_VM_UMOUNT" "$BUILD_VM_MOUNTINFO" "$QUIESCE_VM_MEMORY_MAX_MB" "$VERIFY_VM_MEMORY_MAX_MB" "$CLEANUP_STARTED"' \
  '. "$SIG_SNIPPET"' \
  '. "$SIG_TRAPS"' \
  'mkdir -p "$STAGE/dev" "$SIG_CG"' \
  ': >"$STAGE/dev/kvm"; : >"$STAGE/dev/urandom"' \
  'echo 4362076160 >"$SIG_CG/memory.max"; echo 1048576 >"$SIG_CG/memory.peak"' \
  'printf "low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\n" >"$SIG_CG/memory.events"' \
  'CLEANUP_JAIL="$STAGE" CLEANUP_BUILD_VM_CG="$SIG_CG" BUILD_VM_ROLE=quiesce' \
  'sleep 30 </dev/null >/dev/null 2>&1 &' \
  'CLEANUP_PID=$!' \
  'echo "$CLEANUP_PID" >"$SIG_ROOT/vmm.pid"' \
  ': >"$SIG_ROOT/ready"' \
  'wait "$CLEANUP_PID"' \
  'echo "after-wait" >>"$SIG_LOG"' >"$sig_root/fake-build.sh"
# sig_build [SECOND]: start the fake build, TERM it once it is ready, and with SECOND, TERM it again
# while its teardown is in its first umount. Echoes the exit code; the log is $sig_root/log.
sig_build() {
  local second="${1:-}" pid rc i=0
  rm -rf "$sig_root/stage" "$sig_root/cg" "$sig_root/ready" "$sig_root/paused" "$sig_root/vmm.pid"
  : >"$sig_root/log"
  sig_mountinfo "$sig_root/stage/dev/kvm" "$sig_root/stage/dev/urandom"
  env SIG_BIN="$sig_root/bin" SIG_LOG="$sig_root/log" SIG_MOUNTINFO="$sig_root/mountinfo" \
    SIG_STAGE="$sig_root/stage" SIG_CG="$sig_root/cg/build-1-quiesce" SIG_ROOT="$sig_root" \
    SIG_SNIPPET="$sig_snippet" SIG_TRAPS="$sig_root/traps.sh" \
    SIG_UMOUNT_PAUSE="${second:+$sig_root/paused}" \
    "$BASH" "$sig_root/fake-build.sh" 2>"$sig_root/err" &
  pid=$!
  while [ ! -e "$sig_root/ready" ] && [ "$i" -lt 100 ]; do sleep 0.05; i=$((i + 1)); done
  kill -TERM "$pid" 2>/dev/null || true
  if [ -n "$second" ]; then
    i=0
    while [ ! -e "$sig_root/paused" ] && [ "$i" -lt 100 ]; do sleep 0.05; i=$((i + 1)); done
    kill -TERM "$pid" 2>/dev/null || true
  fi
  rc=0
  wait "$pid" || rc=$?
  if [ -s "$sig_root/vmm.pid" ]; then
    kill "$(cat "$sig_root/vmm.pid")" 2>/dev/null && echo "vmm-left-running" >>"$sig_root/log"
  fi
  echo "$rc"
}
# sig_order: the log's teardown steps, one word each, in order.
sig_order() {
  sed -n -e "s|^umount $sig_root/stage/dev/kvm\$|kvm|p" -e "s|^umount $sig_root/stage/dev/urandom\$|urandom|p" \
    -e "s|^umount .*|umount-other|p" -e "s|^rmdir $sig_root/cg/build-1-quiesce\$|release|p" \
    -e 's|^after-wait$|after-wait|p' -e 's|^vmm-left-running$|vmm-left-running|p' "$sig_root/log" | tr '\n' ' '
}
for second in "" 1; do
  what="TERM mid-VM"
  [ -z "$second" ] || what="a second TERM during the teardown"
  rc="$(sig_build "$second")"
  check "$what: exit 143, both jail mounts unmounted then the cgroup released, once each, the VMM reaped" \
    "$rc $(sig_order)" "143 urandom kvm release "
  check "$what: nothing left mounted under the stage, and the stage removed" \
    "$(sig_mounted) $([ -e "$sig_root/stage" ] && echo kept || echo removed)" "0 removed"
done

# The mount-aware removal: rm_rf_jail unmounts what is left under a stage (deepest first) before its
# rm, refuses when a mount will not go, and never touches a sibling that only shares a string
# prefix (/a/stage vs /a/stage2). Mount points are decoded (\040 is a space) before they are compared.
sig_rm() {
  (
    set -euo pipefail
    export SIG_LOG="$sig_root/log" SIG_MOUNTINFO="$sig_root/mountinfo"
    PATH="$sig_root/bin:/usr/bin:/bin"
    BUILD_VM_UMOUNT="$sig_root/bin/umount" BUILD_VM_MOUNTINFO="$sig_root/mountinfo"
    : "$BUILD_VM_UMOUNT" "$BUILD_VM_MOUNTINFO"
    log() { echo "build-snapshot.sh: $*" >&2; }
    # shellcheck disable=SC1090
    . "$sig_snippet"
    "$@"
  ) 2>"$sig_root/err"
}
rmw="$sig_root/rm"
rm -rf "$rmw"
mkdir -p "$rmw/stage/dev/sub" "$rmw/stage2/dev" "$rmw/st age/dev"
: >"$rmw/stage2/dev/keep"
: >"$sig_root/log"
sig_mountinfo "$rmw/stage/dev" "$rmw/stage/dev/sub/kvm" "$rmw/stage2/dev/kvm" "$rmw/st age/dev/kvm"
rc=0
sig_rm rm_rf_jail "$rmw/stage" || rc=$?
check "rm_rf_jail: the stage's mounts are unmounted deepest first, then it is removed" \
  "$rc $(tr '\n' ' ' <"$sig_root/log")$([ -e "$rmw/stage" ] && echo kept || echo removed)" \
  "0 umount $rmw/stage/dev/sub/kvm umount $rmw/stage/dev removed"
check "rm_rf_jail: a sibling with a shared string prefix (stage2) keeps its mount and its files" \
  "$(grep -cF " $rmw/stage2/dev/kvm " "$sig_root/mountinfo") $([ -e "$rmw/stage2/dev/keep" ] && echo kept || echo removed)" "1 kept"
: >"$sig_root/log"
rc=0
sig_rm rm_rf_jail "$rmw/st age" || rc=$?
check "rm_rf_jail: an escaped mount point (\\040) is decoded and unmounted, then the directory removed" \
  "$rc $(tr '\n' ' ' <"$sig_root/log")$([ -e "$rmw/st age" ] && echo kept || echo removed)" \
  "0 umount $rmw/st age/dev/kvm removed"
mkdir -p "$rmw/stuck/dev"
: >"$sig_root/log"
sig_mountinfo "$rmw/stuck/dev/kvm"
rc=0
SIG_UMOUNT_STUCK="$rmw/stuck/dev/kvm" sig_rm rm_rf_jail "$rmw/stuck" || rc=$?
check "rm_rf_jail: a mount that will not go (umount, then umount -l): refused with a clear error, nothing removed" \
  "$rc $(grep -c "^umount $rmw/stuck/dev/kvm\$" "$sig_root/log") $(grep -c "^umount -l $rmw/stuck/dev/kvm\$" "$sig_root/log") $(grep -cF "refusing to rm -rf $rmw/stuck: still mounted under it:" "$sig_root/err") $([ -d "$rmw/stuck" ] && echo kept || echo removed)" \
  "1 3 3 1 kept"

# The sweep: a gone build's leftover jail mounts, in its stage and its verify root, are unmounted; a
# live build's, and a directory named without a pid, are left alone.
sleep 0 &
dead_pid=$!
wait "$dead_pid"
sleep 30 &
live=$!
sww="$sig_root/sweep"
rm -rf "$sww"
mkdir -p "$sww/build-snapshot.$dead_pid.aB3dE9/dev" "$sww/.build-snapshot-verify.$dead_pid.Zx81Qq/verify-jail/dev" \
  "$sww/build-snapshot.$live.kL2mN4/dev" "$sww/build-snapshot.Qw3Er5/dev" "$sww/build-snapshot.${dead_pid}x.Ab12Cd/dev"
sig_mountinfo "$sww/build-snapshot.$dead_pid.aB3dE9/dev/kvm" "$sww/build-snapshot.$dead_pid.aB3dE9/dev/urandom" \
  "$sww/.build-snapshot-verify.$dead_pid.Zx81Qq/verify-jail/dev/kvm" "$sww/build-snapshot.$live.kL2mN4/dev/kvm" \
  "$sww/build-snapshot.Qw3Er5/dev/kvm" "$sww/build-snapshot.${dead_pid}x.Ab12Cd/dev/kvm"
: >"$sig_root/log"
rc=0
sig_rm build_vm_sweep_stale_jails "$sww" || rc=$?
check "the sweep: a gone build's stage and verify-root mounts are unmounted, and the sweep says so" \
  "$rc $(grep -c "^umount $sww/build-snapshot.$dead_pid.aB3dE9/dev/" "$sig_root/log") $(grep -c "^umount $sww/.build-snapshot-verify.$dead_pid.Zx81Qq/verify-jail/dev/kvm\$" "$sig_root/log") $(grep -c "unmounted the jail mounts under $sww/.*, left by build $dead_pid, which is gone" "$sig_root/err")" \
  "0 2 1 2"
check "the sweep: a live build's mounts, and those of directories with no pid in their name, are left alone" \
  "$(grep -c '^umount ' "$sig_root/log") $(grep -cF " $sww/build-snapshot.$live.kL2mN4/dev/kvm " "$sig_root/mountinfo") $(grep -cF " $sww/build-snapshot.Qw3Er5/dev/kvm " "$sig_root/mountinfo") $(grep -cF " $sww/build-snapshot.${dead_pid}x.Ab12Cd/dev/kvm " "$sig_root/mountinfo")" \
  "3 1 1 1"
check "the sweep removes no directory, only mounts" \
  "$(find "$sww" -mindepth 1 -maxdepth 1 | wc -l | tr -d ' ')" "5"
kill "$live" 2>/dev/null || true
wait "$live" 2>/dev/null || true

# TimeoutStopSec=: both systemd-run calls, the trial and the re-exec, give the teardown 60 s before
# systemd's SIGKILL; KillMode stays at its default (control-group), so no KillMode= is passed.
rc="$(bvx_run "$bvm_root/sdrun")"
check "both systemd-run calls (the trial and the re-exec) carry -p TimeoutStopSec=60s, and no KillMode=" \
  "$(grep -c -- ' -p TimeoutStopSec=60s .*-- true SBX_BUILD_IN_SCOPE=unset$' "$bvm_root/log") $(grep -c -- ' -p TimeoutStopSec=60s .*--unit=sbx-build-' "$bvm_root/log") $(grep -c 'KillMode' "$bvm_root/log")" "1 1 0"

recorded="$(wc -l <"$FAILED_LOG" | tr -d ' ')"
rm -f "$FAILED_LOG"
[ "$recorded" -le "$fails" ] || fails="$recorded"
if [ "$fails" -eq 0 ]; then echo "PASS"; else echo "FAIL ($fails)"; fi
exit "$fails"
