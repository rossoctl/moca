#!/usr/bin/env bash
# Tests for the template build host's installer, `install-host.sh --host-agent` and
# `--uninstall-host-agent`, and the agent's readiness check, `host-agent.sh --check`
# (#1143), with systemctl and curl mocked. What must hold: every prerequisite is checked before
# anything is written, and all the missing ones are named at once; the bundle setup.sh wrote is
# installed with its modes, merged into host-agent.env so an operator's own lines survive a re-run;
# the agent's script and four units are installed and its two timers enabled, and the shared root's
# recovery script and its path and service units (host failover §6.7), the path unit enabled; every file is in the
# manifest, and the uninstall removes exactly those; and the check reports each item, exits 1 on any
# failure, never prints the token, and calls only the read-only blob route. BUILD_VM_MEMORY_BOUND
# (#1320) is a bundle key: installed, and replaced by a re-install's; the check reports it, and
# whether the host can bound its builds (systemd-run and the cgroup v2 root mocked: SBX_SYS_ROOT).
set -euo pipefail
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
TMP="$(mktemp -d /tmp/iha.XXXX)"
trap 'rm -rf "$TMP"' EXIT
fail() { echo "FAIL: $*" >&2; [[ -f "$TMP/out" ]] && sed 's/^/  | /' "$TMP/out" >&2; exit 1; }
pass() { echo "ok - $*"; }
INSTALL="$SRC/deploy/sbx/install-host.sh"
AGENT="$SRC/deploy/sbx/host-agent.sh"
TOKEN="$(printf 'b%.0s' {1..64})"

export MOCK_LOG="$TMP/mock.log" MOCK_STATE="$TMP/state" MOCK_TOKEN="$TOKEN"
mkdir -p "$TMP/bin" "$MOCK_STATE"
cat >"$TMP/bin/systemctl" <<'MOCK'
#!/usr/bin/env bash
printf 'systemctl %s\n' "$*" >>"$MOCK_LOG"
# MOCK_TIMERS_INACTIVE: is-active answers no for every unit. A restart of the watch writes its first
# heartbeat into $MOCK_WATCH_STATE (as the watch's first pass does), unless MOCK_WATCH_NO_BEAT.
[[ "$1" == is-active ]] && { [[ -z "${MOCK_TIMERS_INACTIVE:-}" ]]; exit; }
if [[ "$*" == 'restart sbx-shared-watch.service' && -n "${MOCK_WATCH_STATE:-}" && -z "${MOCK_WATCH_NO_BEAT:-}" ]]; then
  printf '{"at":%s,"stopWatchS":20}\n' "$MOCK_NOW" >"$MOCK_WATCH_STATE/watch.beat"
fi
exit 0
MOCK
# sleep: logged, and at once (the install's bounded wait for the watch's first heartbeat).
cat >"$TMP/bin/sleep" <<'MOCK'
#!/usr/bin/env bash
printf 'sleep %s\n' "$*" >>"$MOCK_LOG"
MOCK
# curl: the control plane's blob route, the only one --check may call. 404 for the all-zero digest
# when the bearer is MOCK_TOKEN, 401 otherwise; MOCK_CP_DOWN: no answer at all.
cat >"$TMP/bin/curl" <<'MOCK'
#!/usr/bin/env bash
printf 'curl %s\n' "$*" >>"$MOCK_LOG"
args=("$@") hdr='' url='' outf='' method=GET
for ((i = 0; i < ${#args[@]}; i++)); do
  [[ "${args[$i]}" == -H && "${args[$((i + 1))]:-}" == @* ]] && hdr="${args[$((i + 1))]#@}"
  [[ "${args[$i]}" == -X ]] && method="${args[$((i + 1))]}"
  [[ "${args[$i]}" == https://* ]] && url="${args[$i]}"
  [[ "${args[$i]}" == -o ]] && outf="${args[$((i + 1))]}"
done
[[ -z "${MOCK_CP_DOWN:-}" ]] || { echo 'curl: (7) Failed to connect' >&2; exit 7; }
printf '%s %s\n' "$method" "${url#https://cp.example.invalid}" >>"$MOCK_STATE/calls"
if [[ -n "$hdr" && "$(cat "$hdr")" == "Authorization: Bearer $MOCK_TOKEN" ]]; then code=404; else code=401; fi
[[ -z "$outf" ]] || echo '{"error":"x"}' >"$outf"
printf '%s' "$code"
MOCK
# systemd-run: the check's trial scope (#1320). Logs its argv; MOCK_SCOPE_REFUSED: refuses it.
cat >"$TMP/bin/systemd-run" <<'MOCK'
#!/usr/bin/env bash
printf 'systemd-run %s\n' "$*" >>"$MOCK_LOG"
[[ -z "${MOCK_SCOPE_REFUSED:-}" ]] || { echo 'Failed to start transient scope unit: Unit sbx.slice not found.' >&2; exit 1; }
exit 0
MOCK
# date +%s: MOCK_NOW (the agent's clock, against which it reads the watch's heartbeat); anything
# else the real date.
cat >"$TMP/bin/date" <<'MOCK'
#!/usr/bin/env bash
if [[ "$*" == +%s ]]; then echo "$MOCK_NOW"; else exec /bin/date "$@"; fi
MOCK
export MOCK_NOW=1000000
# The build's tools, on the unit's PATH (SBX_UNIT_PATH below): fakes, so a test can remove one.
for t in podman go firecracker jailer curl flock; do
  [[ -f "$TMP/bin/$t" ]] || { printf '#!/usr/bin/env bash\nexit 0\n' >"$TMP/bin/$t"; }
done
# chmod the files written here, before any link below: a chmod through a link would reach the real
# binary, which a CI runner's root owns.
chmod +x "$TMP/bin"/*
# The unit's PATH below is $TMP/bin:/usr/bin:/bin, so a test can remove a tool: what the agent needs
# beyond that comes from here. sha256sum: macOS has only shasum. jq must really work: host-agent.sh
# parses with it.
if command -v sha256sum >/dev/null; then ln -s "$(command -v sha256sum)" "$TMP/bin/sha256sum"
else printf '#!/usr/bin/env bash\nexec shasum -a 256 "$@"\n' >"$TMP/bin/sha256sum"; chmod +x "$TMP/bin/sha256sum"; fi
command -v jq >/dev/null || fail 'these tests need jq on PATH'; ln -s "$(command -v jq)" "$TMP/bin/jq"

export PATH="$TMP/bin:$PATH" SBX_UNIT_DIR="$TMP/units" SBX_ENV_DIR="$TMP/etc" SBX_SRV="$TMP/srv"
export SBX_LIBEXEC_DIR="$TMP/libexec" SBX_SKIP_ROOT_CHECK=1 SBX_BIN_DIR="$TMP/usrbin"
export SBX_UNIT_PATH="$TMP/bin:/usr/bin:/bin" SBX_KVM_DEV="$TMP/dev-kvm"
export SBX_WORKER_BIN="$TMP/usrbin/microvm-worker"
# The cgroup v2 root the check reads (a test seam): with the memory controller. The check runs as
# root (SBX_CHECK_EUID, a test seam) unless a test says otherwise.
export SBX_SYS_ROOT="$TMP/sys-root" SBX_CHECK_EUID=0
mkdir -p "$SBX_SYS_ROOT/sys/fs/cgroup"
echo 'cpuset cpu io memory pids' >"$SBX_SYS_ROOT/sys/fs/cgroup/cgroup.controllers"
mkdir -p "$SBX_BIN_DIR" "$SBX_SRV"
: >"$SBX_KVM_DEV"
: >"$SBX_WORKER_BIN"; : >"$SBX_BIN_DIR/moca-egress"; chmod +x "$SBX_WORKER_BIN" "$SBX_BIN_DIR/moca-egress"
KERNEL="$TMP/vmlinux"; : >"$KERNEL"
# The checkout the agent runs template-build.sh and install-host.sh from: this repository.
CHECKOUT="$SRC"

bundle() { # bundle [AGENT_INSTALL] [EXTRA_ENV_LINE] [BOUND]: a host-agent bundle as setup.sh writes it
  local d="$TMP/bundle" ai="${1:-1}"
  rm -rf "$d"; mkdir -p "$d"
  printf 'SBX_API_URL=https://cp.example.invalid\nSBX_HOST_ID=host-1\nSBX_ACTIVE_LIMIT=8\nSBX_AGENT_INSTALL=%s\nBUILD_VM_MEMORY_BOUND=%s\n%s' "$ai" "${3:-required}" "${2:-}" >"$d/host-agent.env"
  printf '%s' "$TOKEN" >"$d/host-agent.token"
  if [[ "$ai" == 1 ]]; then
    printf 'RELAY_ADDR=sbx-attach.example.invalid:443\nRELAY_TLS=true\nSH_WORKSPACE_IDLE=216h\nSH_WORKSPACE_IMAGE_MB=2048\nSH_LEASE_IDLE_CEILING_S=1800\nSH_LEASE_CACHE_DROP_S=30\nSH_LEASE_CACHE_DROP_CEILING_S=1800\n' >"$d/worker-defaults.env"
    printf -- '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n' >"$d/relay-ca.crt"
  fi
  chmod 600 "$d"/*
  echo "$d"
}
mode() { stat -c '%a' "$1" 2>/dev/null || stat -f '%Lp' "$1"; }
install_agent() { bash "$INSTALL" --host-agent "$@" >"$TMP/out" 2>&1; }

# --- refusals, before anything is written ---------------------------------------------------------
: >"$MOCK_LOG"
! install_agent "$TMP/nothing" --kernel "$KERNEL" --src "$CHECKOUT" || fail 'installed from a directory with no bundle'
grep -q 'host-agent.env and host-agent.token' "$TMP/out" || fail 'the missing-bundle refusal does not name the files'
b="$(bundle 1 'SH_SECRET=hunter2')"
! install_agent "$b" --kernel "$KERNEL" --src "$CHECKOUT" || fail 'installed a bundle with a line setup.sh never writes'
grep -q 'SH_SECRET' "$TMP/out" && ! grep -q hunter2 "$TMP/out" || fail 'the bad-line refusal must name the key and never the value'
b="$(bundle)"; printf 'short' >"$b/host-agent.token"
! install_agent "$b" --kernel "$KERNEL" --src "$CHECKOUT" || fail 'installed a malformed token'
! grep -q short "$TMP/out" || fail 'the token refusal printed the token'
b="$(bundle)"
! install_agent "$b" --src "$CHECKOUT" || fail 'a first install went ahead with no --kernel'
grep -q -- '--kernel' "$TMP/out" || fail 'the no-kernel refusal does not name --kernel'
! install_agent "$b" --kernel "$TMP/no-such-kernel" --src "$CHECKOUT" || fail 'installed with a missing kernel file'
! install_agent "$b" --kernel "$KERNEL" --src "$TMP/no-checkout" || fail 'installed with no checkout'
grep -q 'template-build.sh' "$TMP/out" || fail 'the checkout refusal does not name template-build.sh'
[[ ! -e "$SBX_ENV_DIR/host-agent.env" && ! -d "$SBX_UNIT_DIR" ]] || fail 'a refused install wrote files'
! grep -q '^systemctl' "$MOCK_LOG" || fail 'a refused install touched systemd'
pass 'a bad bundle, token, kernel or checkout is refused before anything is written, naming it'

# Every missing prerequisite at once: KVM, the build's tools on the unit's PATH, the worker binaries.
# firecracker and jailer: tools no CI runner has in /usr/bin (podman and go may be there, and the
# unit's PATH here includes it).
mv "$SBX_KVM_DEV" "$TMP/kvm.away"; mv "$TMP/bin/firecracker" "$TMP/bin/jailer" "$TMP/"; rm -f "$SBX_BIN_DIR/moca-egress"
! install_agent "$b" --kernel "$KERNEL" --src "$CHECKOUT" || fail 'installed with prerequisites missing'
for want in "$SBX_KVM_DEV" firecracker jailer moca-egress; do
  grep -q -- "$want" "$TMP/out" || fail "the prerequisite refusal does not name $want: $(cat "$TMP/out")"
done
grep -q 'SBX_UNIT_PATH\|the unit.s PATH' "$TMP/out" || fail 'a missing tool is not said to be missing from the unit PATH'
[[ ! -e "$SBX_ENV_DIR/host-agent.env" ]] || fail 'the prerequisite refusal wrote files'
mv "$TMP/kvm.away" "$SBX_KVM_DEV"; mv "$TMP/firecracker" "$TMP/jailer" "$TMP/bin/"; : >"$SBX_BIN_DIR/moca-egress"; chmod +x "$SBX_BIN_DIR/moca-egress"
pass 'every missing prerequisite is named in one refusal, the unit PATH named for tools'

# With auto-install off, no worker binary or worker-defaults is needed.
rm -f "$SBX_WORKER_BIN"
b0="$(bundle 0)"
install_agent "$b0" --kernel "$KERNEL" --src "$CHECKOUT" || fail "an auto-install-off bundle needed the worker binary: $(cat "$TMP/out")"
: >"$SBX_WORKER_BIN"; chmod +x "$SBX_WORKER_BIN"
bash "$INSTALL" --uninstall-host-agent >"$TMP/out" 2>&1 || fail 'uninstall failed'
pass 'with SBX_AGENT_INSTALL=0 the worker binary is not a prerequisite'

# --- the install ----------------------------------------------------------------------------------
b="$(bundle 1)"; printf -- '-----BEGIN CERTIFICATE-----\nAPI\n-----END CERTIFICATE-----\n' >"$b/api-ca.crt"
: >"$MOCK_LOG"; rm -f "$MOCK_STATE/calls"
install_agent "$b" --kernel "$KERNEL" --src "$CHECKOUT" || fail "the install failed: $(cat "$TMP/out")"
E="$SBX_ENV_DIR/host-agent.env"
[[ "$(mode "$E")" == 600 && "$(mode "$SBX_ENV_DIR/host-agent.token")" == 600 ]] || fail 'env or token not 0600'
[[ "$(<"$SBX_ENV_DIR/host-agent.token")" == "$TOKEN" ]] || fail 'the token was not copied byte for byte'
for line in SBX_API_URL=https://cp.example.invalid SBX_HOST_ID=host-1 SBX_ACTIVE_LIMIT=8 SBX_AGENT_INSTALL=1 BUILD_VM_MEMORY_BOUND=required \
  "SBX_KERNEL=$KERNEL" "SBX_API_CA_FILE=$SBX_ENV_DIR/host-agent-api-ca.crt" \
  "SBX_TEMPLATE_BUILD=$CHECKOUT/deploy/sbx/template-onboarding/template-build.sh" \
  "SBX_INSTALL_HOST=$CHECKOUT/deploy/sbx/install-host.sh"; do
  grep -qxF "$line" "$E" || fail "host-agent.env lacks $line"
done
! grep -q "$TOKEN" "$E" || fail 'the token is in host-agent.env'
cmp -s "$b/api-ca.crt" "$SBX_ENV_DIR/host-agent-api-ca.crt" || fail 'the API CA was not installed'
[[ "$(mode "$SBX_ENV_DIR/host-agent")" == 700 ]] || fail 'the agent bundle directory is not 0700'
cmp -s "$b/worker-defaults.env" "$SBX_ENV_DIR/host-agent/worker-defaults.env" || fail 'worker-defaults.env was not installed'
cmp -s "$b/relay-ca.crt" "$SBX_ENV_DIR/host-agent/relay-ca.crt" || fail 'relay-ca.crt was not installed'
[[ "$(mode "$SBX_ENV_DIR/host-agent/worker-defaults.env")" == 600 ]] || fail 'worker-defaults.env is not 0600'
cmp -s "$AGENT" "$SBX_LIBEXEC_DIR/sbx-host-agent.sh" && [[ "$(mode "$SBX_LIBEXEC_DIR/sbx-host-agent.sh")" == 755 ]] ||
  fail 'the agent script was not installed 0755'
for u in sbx-host-agent.service sbx-host-agent.timer sbx-host-agent-wanted.service sbx-host-agent-wanted.timer; do
  [[ -f "$SBX_UNIT_DIR/$u" ]] || fail "$u not installed"
done
grep -qxF "EnvironmentFile=$SBX_ENV_DIR/host-agent.env" "$SBX_UNIT_DIR/sbx-host-agent.service" ||
  fail "the service does not read this host's env file: $(grep EnvironmentFile "$SBX_UNIT_DIR/sbx-host-agent.service")"
grep -qxF "ExecStart=$SBX_LIBEXEC_DIR/sbx-host-agent.sh --once" "$SBX_UNIT_DIR/sbx-host-agent.service" &&
  grep -qxF "ExecStart=$SBX_LIBEXEC_DIR/sbx-host-agent.sh --wanted-only" "$SBX_UNIT_DIR/sbx-host-agent-wanted.service" ||
  fail 'the units do not run the installed script'
grep -qxF "Environment=GOPATH=$SBX_SRV/go" "$SBX_UNIT_DIR/sbx-host-agent.service" || fail 'the service does not use this host SBX_SRV'
[[ "$(mode "$SBX_SRV/go")" == 700 && "$(mode "$SBX_SRV/home")" == 700 ]] || fail 'the Go and home directories are not 0700'
grep -qxF 'systemctl enable --now sbx-host-agent.timer sbx-host-agent-wanted.timer' "$MOCK_LOG" || fail 'the timers were not enabled'
for f in "$E" "$SBX_ENV_DIR/host-agent.token" "$SBX_ENV_DIR/host-agent-api-ca.crt" \
  "$SBX_ENV_DIR/host-agent/worker-defaults.env" "$SBX_ENV_DIR/host-agent/relay-ca.crt" \
  "$SBX_LIBEXEC_DIR/sbx-host-agent.sh" "$SBX_UNIT_DIR/sbx-host-agent.timer"; do
  grep -qxF "host-agent $f" "$SBX_ENV_DIR/manifest" || fail "the manifest does not list $f"
done
# The install ends with the check, which calls only the read-only blob route.
grep -q '^ok .*control plane' "$TMP/out" || fail "the install did not end with a passing check: $(cat "$TMP/out")"
grep -q '^ok .*build memory bound: BUILD_VM_MEMORY_BOUND=required' "$TMP/out" && grep -q '^ok .*build memory bound: this host can bound its builds' "$TMP/out" ||
  fail "the install's check does not report the build memory bound: $(cat "$TMP/out")"
grep -qxF 'systemd-run --scope --slice=sbx.slice -p Delegate=yes -p MemoryAccounting=yes --quiet -- true' "$MOCK_LOG" ||
  fail "the check's trial scope is not a delegated scope in sbx.slice: $(grep systemd-run "$MOCK_LOG")"
! grep -q '^warn .*auto-install:.*SBX_AGENT_INSTALL=0' "$TMP/out" || fail "an auto-install-on host was warned that it is at SBX_AGENT_INSTALL=0: $(cat "$TMP/out")"
[[ "$(sort -u "$MOCK_STATE/calls")" == "GET /v1/hosts/host-1/blobs/sha256:$(printf '0%.0s' {1..64})" ]] ||
  fail "the check called more than the blob route: $(cat "$MOCK_STATE/calls")"
! grep -q "$TOKEN" "$TMP/out" "$MOCK_LOG" || fail 'the token appeared in the output or on a command line'
# The shared root's recovery (host failover §6.7, plan 4b Task 3): its script and two units, the path
# unit enabled, the service in the host's mount namespace (no namespace option) and run from the
# installed script, each in the manifest.
cmp -s "$SRC/deploy/sbx/shared-root.sh" "$SBX_LIBEXEC_DIR/sbx-shared-root.sh" && [[ "$(mode "$SBX_LIBEXEC_DIR/sbx-shared-root.sh")" == 755 ]] ||
  fail 'the shared-root script was not installed 0755'
grep -qxF 'PathExistsGlob=/run/sbx/shared/recover-*' "$SBX_UNIT_DIR/sbx-shared-recover.path" &&
  grep -qxF 'Unit=sbx-shared-recover.service' "$SBX_UNIT_DIR/sbx-shared-recover.path" || fail 'the path unit does not watch the requests'
grep -qxF "ExecStart=$SBX_LIBEXEC_DIR/sbx-shared-root.sh recover" "$SBX_UNIT_DIR/sbx-shared-recover.service" &&
  grep -qxF "EnvironmentFile=$SBX_ENV_DIR/host-agent.env" "$SBX_UNIT_DIR/sbx-shared-recover.service" &&
  grep -qxF 'Type=oneshot' "$SBX_UNIT_DIR/sbx-shared-recover.service" || fail "the recovery service does not run the installed script from this host's env file"
! grep -qE '^(PrivateTmp|PrivateDevices|PrivateNetwork|PrivateUsers|PrivateMounts|ProtectHome|ProtectSystem|ProtectKernel[A-Za-z]*|ProtectControlGroups|ProtectProc|ProtectHostname|ProtectClock|MountFlags|RootDirectory|RootImage|ReadOnlyPaths|ReadWritePaths|InaccessiblePaths|TemporaryFileSystem|BindPaths|BindReadOnlyPaths)=' \
  "$SBX_UNIT_DIR/sbx-shared-recover.service" || fail 'the recovery service has a mount namespace option: its mounts would not reach the host'
grep -qxF 'systemctl enable --now sbx-shared-recover.path' "$MOCK_LOG" || fail 'the path unit was not enabled'
for f in "$SBX_LIBEXEC_DIR/sbx-shared-root.sh" "$SBX_UNIT_DIR/sbx-shared-recover.path" "$SBX_UNIT_DIR/sbx-shared-recover.service"; do
  grep -qxF "host-agent $f" "$SBX_ENV_DIR/manifest" || fail "the manifest does not list $f"
done
# The migration's move script (host failover plan 5, D12), beside the agent that runs it.
cmp -s "$SRC/deploy/sbx/migrate-workspaces.sh" "$SBX_LIBEXEC_DIR/sbx-migrate-workspaces.sh" && [[ "$(mode "$SBX_LIBEXEC_DIR/sbx-migrate-workspaces.sh")" == 755 ]] &&
  grep -qxF "host-agent $SBX_LIBEXEC_DIR/sbx-migrate-workspaces.sh" "$SBX_ENV_DIR/manifest" || fail 'the move script was not installed 0755 and listed'
# The stopped-worker watch (plan 4c D11): its unit, in the host's mount namespace, run from the
# installed script with this host's env file, restarted always, in the manifest; not enabled while
# host-agent.env sets no SBX_SHARED (this bundle's).
grep -qxF "ExecStart=$SBX_LIBEXEC_DIR/sbx-shared-root.sh watch" "$SBX_UNIT_DIR/sbx-shared-watch.service" &&
  grep -qxF "EnvironmentFile=$SBX_ENV_DIR/host-agent.env" "$SBX_UNIT_DIR/sbx-shared-watch.service" &&
  grep -qxF 'Type=simple' "$SBX_UNIT_DIR/sbx-shared-watch.service" && grep -qxF 'Restart=always' "$SBX_UNIT_DIR/sbx-shared-watch.service" &&
  grep -qxF 'RestartSec=5' "$SBX_UNIT_DIR/sbx-shared-watch.service" &&
  [[ "$(awk '/^\[/ { sec = $0 } $0 == "StartLimitIntervalSec=0" { print sec }' "$SBX_UNIT_DIR/sbx-shared-watch.service")" == '[Unit]' ]] ||
  fail "the watch's unit does not run the installed script from this host's env file, restarted always after 5 s with no start limit: $(cat "$SBX_UNIT_DIR/sbx-shared-watch.service")"
! grep -qE '^(PrivateTmp|PrivateDevices|PrivateNetwork|PrivateUsers|PrivateMounts|ProtectHome|ProtectSystem|ProtectKernel[A-Za-z]*|ProtectControlGroups|ProtectProc|ProtectHostname|ProtectClock|MountFlags|RootDirectory|RootImage|ReadOnlyPaths|ReadWritePaths|InaccessiblePaths|TemporaryFileSystem|BindPaths|BindReadOnlyPaths)=' \
  "$SBX_UNIT_DIR/sbx-shared-watch.service" || fail "the watch's unit has a mount namespace option: its cut would not reach the host"
grep -qxF "host-agent $SBX_UNIT_DIR/sbx-shared-watch.service" "$SBX_ENV_DIR/manifest" || fail "the manifest does not list the watch's unit"
! grep -q 'systemctl enable sbx-shared-watch\|systemctl restart sbx-shared-watch' "$MOCK_LOG" || fail 'the watch was enabled on a host without SBX_SHARED'
grep -qxF 'systemctl disable --now sbx-shared-watch.service' "$MOCK_LOG" || fail 'the watch was not disabled on a host without SBX_SHARED'
pass 'the install writes the bundle with its modes, the scripts, seven units and the manifest, enables both timers and the recovery path unit, and checks'

# --- a re-run --------------------------------------------------------------------------------------
printf 'SBX_DISK_FLOOR_GB=100\nGOFLAGS=-buildvcs=false\nSBX_AGENT_REPORT_REGISTRY=0\n' >>"$E"
b="$(bundle 0 '' auto)"
install_agent "$b" --src "$CHECKOUT" || fail "a re-run without --kernel failed: $(cat "$TMP/out")"
grep -qxF SBX_DISK_FLOOR_GB=100 "$E" && grep -qxF GOFLAGS=-buildvcs=false "$E" || fail "a re-run dropped the operator's lines"
# SBX_AGENT_REPORT_REGISTRY is host-local, not a bundle key: the re-run keeps it.
grep -qxF SBX_AGENT_REPORT_REGISTRY=0 "$E" || fail 'a re-run dropped SBX_AGENT_REPORT_REGISTRY'
grep -qxF "SBX_KERNEL=$KERNEL" "$E" || fail 'a re-run without --kernel dropped SBX_KERNEL'
grep -qxF SBX_AGENT_INSTALL=0 "$E" && [[ "$(grep -c '^SBX_AGENT_INSTALL=' "$E")" == 1 ]] || fail "the bundle's value did not replace the old one, once"
grep -qxF BUILD_VM_MEMORY_BOUND=auto "$E" && [[ "$(grep -c '^BUILD_VM_MEMORY_BOUND=' "$E")" == 1 ]] ||
  fail "the bundle's BUILD_VM_MEMORY_BOUND did not replace the old one, once: $(grep BUILD_VM "$E")"
! grep -q '^SBX_API_CA_FILE=' "$E" && [[ ! -e "$SBX_ENV_DIR/host-agent-api-ca.crt" ]] || fail 'a bundle without api-ca.crt kept the old CA'
[[ ! -e "$SBX_ENV_DIR/host-agent/worker-defaults.env" ]] || fail 'a bundle without worker-defaults.env kept the old copy'
! grep -q "host-agent $SBX_ENV_DIR/host-agent/worker-defaults.env" "$SBX_ENV_DIR/manifest" || fail 'the manifest still lists a removed file'
pass "a re-run keeps the operator's own lines and SBX_KERNEL, takes the bundle's values, and drops files the bundle no longer has"

# With an SBX_SHARED line in host-agent.env, the watch is enabled and restarted (its script may be
# new); the line gone, a re-run disables it.
cp "$E" "$TMP/env.saved"
mkdir -p "$TMP/shared" "$TMP/shared-state"
printf 'SBX_SHARED=%s\nSBX_SHARED_STATE=%s\nSBX_MOUNT_SCRIPT=%s\n' "$TMP/shared" "$TMP/shared-state" "$TMP/no-mount-script" >>"$E"
rm -f "$TMP/shared-state/watch.beat"
: >"$MOCK_LOG"
MOCK_WATCH_STATE="$TMP/shared-state" install_agent "$b" --src "$CHECKOUT" || fail "a re-run with SBX_SHARED failed: $(cat "$TMP/out")"
en="$({ grep -n '^systemctl enable sbx-shared-watch.service$' "$MOCK_LOG" || true; } | cut -d: -f1)"
re="$({ grep -n '^systemctl restart sbx-shared-watch.service$' "$MOCK_LOG" || true; } | cut -d: -f1)"
[[ -n "$en" && -n "$re" && "$en" -lt "$re" ]] || fail "the watch was not enabled, then restarted: $(grep shared-watch "$MOCK_LOG")"
grep -q '^ok    stopped-worker watch: sbx-shared-watch.service is active and its heartbeat fresh' "$TMP/out" || fail "the install's check does not report the watch: $(cat "$TMP/out")"
# The restarted watch's first beat is waited for, boundedly: one that never comes is 50 polls, then
# the check's FAIL naming it, and the install's exit 1.
rm -f "$TMP/shared-state/watch.beat"
: >"$MOCK_LOG"
rc=0; MOCK_WATCH_STATE="$TMP/shared-state" MOCK_WATCH_NO_BEAT=1 install_agent "$b" --src "$CHECKOUT" || rc=$?
[[ "$rc" == 1 && "$(grep -c '^sleep 0.2$' "$MOCK_LOG")" == 50 ]] && grep -q '^FAIL  stopped-worker watch: .*no heartbeat at' "$TMP/out" ||
  fail "a watch whose first beat never comes: rc $rc, $(grep -c '^sleep 0.2$' "$MOCK_LOG") polls: $(cat "$TMP/out")"
cp "$TMP/env.saved" "$E"
: >"$MOCK_LOG"
install_agent "$b" --src "$CHECKOUT" || fail "a re-run without SBX_SHARED failed: $(cat "$TMP/out")"
grep -qxF 'systemctl disable --now sbx-shared-watch.service' "$MOCK_LOG" && ! grep -q 'systemctl restart sbx-shared-watch' "$MOCK_LOG" ||
  fail "a re-run without SBX_SHARED did not disable the watch: $(grep shared-watch "$MOCK_LOG")"
grep -q '^sleep' "$MOCK_LOG" && fail 'the install waited for a beat with no watch to start' || true
pass 'the watch is enabled and restarted with SBX_SHARED in host-agent.env (its first heartbeat waited for, boundedly, before the check), and disabled without it'

# --- --check ---------------------------------------------------------------------------------------
# As the install runs it: with the unit's PATH, so a tool only on this shell's PATH does not count.
check() { (unset SBX_API_URL SBX_HOST_ID; PATH="$SBX_UNIT_PATH" bash "$AGENT" --check) >"$TMP/out" 2>&1; }
check || fail "the check failed on a ready host: $(cat "$TMP/out")"
# This host is at SBX_AGENT_INSTALL=0 with an auto-install-off bundle (the re-run above): nothing
# to say. With an auto-install bundle's worker-defaults.env beside SBX_AGENT_INSTALL=0 (a bundle
# copied without its env line), a warning, never a failure.
! grep -q '^warn .*auto-install' "$TMP/out" || fail "a host at 0 with an auto-install-off bundle was warned: $(cat "$TMP/out")"
: >"$SBX_ENV_DIR/host-agent/worker-defaults.env"
check || fail "worker-defaults.env at SBX_AGENT_INSTALL=0 failed the check (it is a warning): $(cat "$TMP/out")"
grep -q '^warn .*auto-install: the bundle is for auto-install on .*, but SBX_AGENT_INSTALL=0.*W.id' "$TMP/out" ||
  fail "worker-defaults.env at SBX_AGENT_INSTALL=0 is not warned: $(cat "$TMP/out")"
rm -f "$SBX_ENV_DIR/host-agent/worker-defaults.env"
grep -q '^ok .*settings' "$TMP/out" && grep -q '^ok .*kvm' "$TMP/out" && grep -q '^ok .*tools' "$TMP/out" || fail "the check does not report each item: $(cat "$TMP/out")"
MOCK_TOKEN=other check && fail 'the check passed with a token the control plane refuses'
grep -q '^FAIL .*token' "$TMP/out" || fail "a refused token is not named: $(cat "$TMP/out")"
MOCK_CP_DOWN=1 check && fail 'the check passed with the control plane down'
grep -q '^FAIL .*reach' "$TMP/out" || fail "an unreachable control plane is not named: $(cat "$TMP/out")"
mv "$TMP/bin/jailer" "$TMP/jailer.away"
check && fail 'the check passed without jailer'
grep -q '^FAIL .*jailer' "$TMP/out" || fail "a missing tool is not named: $(cat "$TMP/out")"
mv "$TMP/jailer.away" "$TMP/bin/jailer"
# Run by hand from a shell whose PATH has a tool the unit's PATH lacks (a go only in
# /usr/local/go/bin, say): the check probes the unit's PATH, so it still fails.
mkdir -p "$TMP/shell-only"; mv "$TMP/bin/jailer" "$TMP/shell-only/jailer"
(unset SBX_API_URL SBX_HOST_ID; PATH="$TMP/shell-only:$SBX_UNIT_PATH" bash "$AGENT" --check) >"$TMP/out" 2>&1 &&
  fail 'the check passed with jailer only on the caller PATH, not the unit PATH'
grep -q "^FAIL .*jailer.*$SBX_UNIT_PATH" "$TMP/out" || fail "the FAIL line does not name the unit PATH: $(cat "$TMP/out")"
mv "$TMP/shell-only/jailer" "$TMP/bin/jailer"
MOCK_TIMERS_INACTIVE=1 check || fail 'stopped timers failed the check (they are a warning: an install may not have enabled them yet)'
grep -q '^warn .*timer' "$TMP/out" || fail "stopped timers are not reported: $(cat "$TMP/out")"
# The registry hash's state, with SBX_REGISTRY set (no login here: a warning, not a failure):
# reported by default, not reported at SBX_AGENT_REPORT_REGISTRY=0; any other value is a FAIL settings
# line, as every bad setting is in the check (not ready, exit 1; the agent's runs refuse it, exit 2).
cp "$E" "$TMP/env.saved"
grep -v '^SBX_AGENT_REPORT_REGISTRY=' "$TMP/env.saved" >"$E"; printf 'SBX_REGISTRY=reg.example.invalid\n' >>"$E"
check || fail "SBX_REGISTRY without a login failed the check: $(cat "$TMP/out")"
grep -q '^ok .*registry hash: reported in the inventory' "$TMP/out" || fail "the default registry hash state is not reported: $(cat "$TMP/out")"
printf 'SBX_AGENT_REPORT_REGISTRY=0\n' >>"$E"
check || fail "SBX_AGENT_REPORT_REGISTRY=0 failed the check: $(cat "$TMP/out")"
grep -q '^ok .*registry hash: not reported (SBX_AGENT_REPORT_REGISTRY=0)' "$TMP/out" || fail "SBX_AGENT_REPORT_REGISTRY=0 is not reported: $(cat "$TMP/out")"
grep -v '^SBX_AGENT_REPORT_REGISTRY=' "$TMP/env.saved" >"$E"; printf 'SBX_REGISTRY=reg.example.invalid\nSBX_AGENT_REPORT_REGISTRY=yes\n' >>"$E"
rc=0; check || rc=$?
[[ "$rc" == 1 ]] || fail "the check accepted SBX_AGENT_REPORT_REGISTRY=yes (rc $rc): $(cat "$TMP/out")"
grep -q '^FAIL  settings: SBX_AGENT_REPORT_REGISTRY must be 0' "$TMP/out" || fail "the refusal does not name SBX_AGENT_REPORT_REGISTRY: $(cat "$TMP/out")"
mv "$TMP/env.saved" "$E"
! grep -q "$TOKEN" "$TMP/out" || fail 'the check printed the token'
pass 'the check reports the registry hash state (reported, or not at SBX_AGENT_REPORT_REGISTRY=0) and refuses another value'
# The preemption state (#1211): on by default, off at SBX_AGENT_PREEMPT=0; another value is a FAIL
# settings line.
cp "$E" "$TMP/env.saved"
check || fail "the default preemption state failed the check: $(cat "$TMP/out")"
grep -q '^ok .*preemption: on (limits.preempt true)' "$TMP/out" || fail "the default preemption state is not reported: $(cat "$TMP/out")"
printf 'SBX_AGENT_PREEMPT=0\n' >>"$E"
check || fail "SBX_AGENT_PREEMPT=0 failed the check: $(cat "$TMP/out")"
grep -q '^ok .*preemption: off (SBX_AGENT_PREEMPT=0, limits.preempt false)' "$TMP/out" || fail "SBX_AGENT_PREEMPT=0 is not reported: $(cat "$TMP/out")"
cp "$TMP/env.saved" "$E"; printf 'SBX_AGENT_PREEMPT=yes\n' >>"$E"
rc=0; check || rc=$?
[[ "$rc" == 1 ]] || fail "the check accepted SBX_AGENT_PREEMPT=yes (rc $rc): $(cat "$TMP/out")"
grep -q '^FAIL  settings: SBX_AGENT_PREEMPT must be 0' "$TMP/out" || fail "the refusal does not name SBX_AGENT_PREEMPT: $(cat "$TMP/out")"
mv "$TMP/env.saved" "$E"
pass 'the check reports the preemption state (on, or off at SBX_AGENT_PREEMPT=0) and refuses another value'
# The token renewal state (#1212): on by default, off at SBX_AGENT_RENEW=0; another value is a FAIL
# settings line.
cp "$E" "$TMP/env.saved"
check || fail "the default renewal state failed the check: $(cat "$TMP/out")"
grep -q '^ok .*token renewal: on' "$TMP/out" || fail "the default renewal state is not reported: $(cat "$TMP/out")"
printf 'SBX_AGENT_RENEW=0\n' >>"$E"
check || fail "SBX_AGENT_RENEW=0 failed the check: $(cat "$TMP/out")"
grep -q '^ok .*token renewal: off (SBX_AGENT_RENEW=0)' "$TMP/out" || fail "SBX_AGENT_RENEW=0 is not reported: $(cat "$TMP/out")"
cp "$TMP/env.saved" "$E"; printf 'SBX_AGENT_RENEW=yes\n' >>"$E"
rc=0; check || rc=$?
[[ "$rc" == 1 ]] || fail "the check accepted SBX_AGENT_RENEW=yes (rc $rc): $(cat "$TMP/out")"
grep -q '^FAIL  settings: SBX_AGENT_RENEW must be 0' "$TMP/out" || fail "the refusal does not name SBX_AGENT_RENEW: $(cat "$TMP/out")"
mv "$TMP/env.saved" "$E"
pass 'the check reports the token renewal state (on, or off at SBX_AGENT_RENEW=0) and refuses another value'
# The shared root (host failover §6.7, plan 4b D11), with SBX_SHARED: a line for its state, read from
# sbx-shared-root.sh status (the real script beside the agent; its state directory a test seam), and
# one for how a recovery remounts it (the provisioner's script, SBX_SHARED_FSTAB's mode, owner and
# mount point, or neither). Its settings are the agent's: a bad one is a FAIL settings line. The
# installed agent finds the installed script beside it.
cp "$E" "$TMP/env.saved"
mkdir -p "$TMP/shared" "$TMP/shared-state"
printf '{"at":%s,"stopWatchS":20}\n' "$MOCK_NOW" >"$TMP/shared-state/watch.beat" # the watch's heartbeat, fresh
printf 'SBX_SHARED=%s\nSBX_SHARED_STATE=%s\nSBX_MOUNT_SCRIPT=%s\n' "$TMP/shared" "$TMP/shared-state" "$TMP/no-mount-script" >>"$E"
check || fail "a shared root with no state yet failed the check (a warning): $(cat "$TMP/out")"
grep -q '^warn  shared root: no state yet: the first wanted run.s check opens the gate' "$TMP/out" || fail "no state yet is not a warning: $(cat "$TMP/out")"
grep -q "^warn  shared root mount: no mount script ($TMP/no-mount-script) and no SBX_SHARED_FSTAB: a recovery cuts and waits, then reports unreachable (no_mount_config)" "$TMP/out" ||
  fail "no mount config is not a warning: $(cat "$TMP/out")"
printf '{"since":5,"reason":""}\n' >"$TMP/shared-state/ok"
check || fail "an ok shared root failed the check: $(cat "$TMP/out")"
grep -q '^ok    shared root: ok since 5: the gate is open' "$TMP/out" || fail "ok is not reported: $(cat "$TMP/out")"
(cd "$TMP" && bash -c "PATH='$SBX_UNIT_PATH' SBX_ENV_DIR='$SBX_ENV_DIR' SBX_SRV='$SBX_SRV' '$SBX_LIBEXEC_DIR/sbx-host-agent.sh' --check") >"$TMP/out" 2>&1 ||
  fail "the installed agent's check failed: $(cat "$TMP/out")"
grep -q '^ok    shared root: ok since 5' "$TMP/out" || fail "the installed agent did not read the installed script: $(cat "$TMP/out")"
# The stopped-worker watch: its unit active with a heartbeat 0-5 s old, ok; active with a stale one
# (a watch wedged in its loop) or none, and not active, a FAIL naming why (no stopWatchS: failover off).
check || fail "an active watch failed the check: $(cat "$TMP/out")"
grep -q '^ok    stopped-worker watch: sbx-shared-watch.service is active and its heartbeat fresh' "$TMP/out" || fail "an active watch is not reported: $(cat "$TMP/out")"
for c in "$((MOCK_NOW - 6)):is 6 s old" 'none:no heartbeat at'; do
  if [[ "${c%%:*}" == none ]]; then rm -f "$TMP/shared-state/watch.beat"; else printf '{"at":%s,"stopWatchS":20}\n' "${c%%:*}" >"$TMP/shared-state/watch.beat"; fi
  rc=0; check || rc=$?
  [[ "$rc" == 1 ]] && grep -q "^FAIL  stopped-worker watch: sbx-shared-watch.service is active but .*${c#*:}.*stopWatchS out" "$TMP/out" ||
    fail "an active watch with the beat ${c%%:*} is not a FAIL naming it (rc $rc): $(cat "$TMP/out")"
done
printf '{"at":%s,"stopWatchS":20}\n' "$MOCK_NOW" >"$TMP/shared-state/watch.beat"
rc=0; MOCK_TIMERS_INACTIVE=1 check || rc=$?
[[ "$rc" == 1 ]] && grep -q '^FAIL  stopped-worker watch: sbx-shared-watch.service is not active: .*stopWatchS' "$TMP/out" ||
  fail "a watch not active is not a FAIL (rc $rc): $(cat "$TMP/out")"
rm -f "$TMP/shared-state/ok"; printf '{"since":6,"reason":"not_mounted: no network mount holds /srv/cx"}\n' >"$TMP/shared-state/unreachable"
check || fail "an unreachable shared root failed the check (a warning): $(cat "$TMP/out")"
grep -q '^warn  shared root: unreachable since 6 (not_mounted: no network mount holds /srv/cx): shared workers stay stopped' "$TMP/out" || fail "unreachable is not a warning: $(cat "$TMP/out")"
printf '{"since":7,"reason":"processes_left: sbx-worker@w.service"}\n' >"$TMP/shared-state/stale"
rc=0; check || rc=$?
[[ "$rc" == 1 ]] && grep -q '^FAIL  shared root: stale since 7 (processes_left: sbx-worker@w.service): .*a reboot' "$TMP/out" || fail "stale is not a FAIL (rc $rc): $(cat "$TMP/out")"
rm -f "$TMP/shared-state/"*
printf '{"at":%s,"stopWatchS":20}\n' "$MOCK_NOW" >"$TMP/shared-state/watch.beat"
printf 'mon1:6789:/volumes/cx %s ceph name=sbx,secret=KEYMARKER,noauto 0 0\n' "$TMP/shared" >"$TMP/shared.fstab"; chmod 600 "$TMP/shared.fstab"
printf 'SBX_SHARED_FSTAB=%s\n' "$TMP/shared.fstab" >>"$E"
check || fail "a good SBX_SHARED_FSTAB failed the check: $(cat "$TMP/out")"
grep -q "^ok    shared root mount: SBX_SHARED_FSTAB $TMP/shared.fstab (mode 0600, owner uid $(id -u), mount point $TMP/shared, ceph): a recovery mounts it with noshare" "$TMP/out" ||
  fail "the fstab line does not give its mode, owner and mount point: $(cat "$TMP/out")"
! grep -q KEYMARKER "$TMP/out" || fail 'the check printed the shared root key'
printf '#!/bin/sh\nexit 0\n' >"$TMP/mount-script"; chmod 0755 "$TMP/mount-script"
printf 'SBX_MOUNT_SCRIPT=%s\n' "$TMP/mount-script" >>"$E"
check || fail "a mount script failed the check: $(cat "$TMP/out")"
grep -q "^ok    shared root mount: the provisioner.s script $TMP/mount-script (mode 755, owner uid $(id -u)), run first by a recovery" "$TMP/out" ||
  fail "the mount script line: $(cat "$TMP/out")"
# The provisioner's script by recovery's rule (shared-root.sh): a file owned by the running user (root
# in the units), writable by no one else, not a symlink; else a FAIL, as recovery would not run it.
chmod 0775 "$TMP/mount-script"
rc=0; check || rc=$?
[[ "$rc" == 1 ]] && grep -q "^FAIL  shared root mount: the provisioner.s script $TMP/mount-script (mode 775, owner uid $(id -u)) is not run by a recovery: it must be an executable file owned by the running user, writable by no one else and not a symlink" "$TMP/out" ||
  fail "a group-writable mount script is not a FAIL (rc $rc): $(cat "$TMP/out")"
chmod 0755 "$TMP/mount-script"; ln -s "$TMP/mount-script" "$TMP/mount-link"
printf 'SBX_MOUNT_SCRIPT=%s\n' "$TMP/mount-link" >>"$E"
rc=0; check || rc=$?
[[ "$rc" == 1 ]] && grep -q "^FAIL  shared root mount: the provisioner.s script $TMP/mount-link .*not a symlink" "$TMP/out" || fail "a symlinked mount script is not a FAIL (rc $rc): $(cat "$TMP/out")"
printf 'SBX_MOUNT_SCRIPT=%s\n' "$TMP/mount-script" >>"$E"; rm "$TMP/mount-link"
# A shared worker (SH_WORKSPACE_SHARED neither empty nor 0) with no start gate drop-in: a FAIL naming
# it and the fix; with the drop-in, an ok line. An unshared one needs none.
mkdir -p "$SBX_ENV_DIR/workers"
printf 'SH_WORKSPACE_SHARED=1\n' >"$SBX_ENV_DIR/workers/sbx_sw.env"; printf 'SH_WORKSPACE_SHARED=0\n' >"$SBX_ENV_DIR/workers/sbx_uw.env"
rc=0; check || rc=$?
[[ "$rc" == 1 ]] && grep -q '^FAIL  shared root gate: shared worker(s) sbx_sw have no start gate drop-in (sbx-worker@<id>.service.d/shared.conf): .*install-host.sh --host-agent' "$TMP/out" ||
  fail "a shared worker with no gate is not a FAIL (rc $rc): $(cat "$TMP/out")"
mkdir -p "$SBX_UNIT_DIR/sbx-worker@sbx_sw.service.d"
printf '[Service]\nExecCondition=/usr/bin/test -e /run/sbx/shared/ok\nRestartPreventExitStatus=76\n' >"$SBX_UNIT_DIR/sbx-worker@sbx_sw.service.d/shared.conf"
check || fail "a gated shared worker failed the check: $(cat "$TMP/out")"
grep -q '^ok    shared root gate: every shared worker (sbx_sw) has its start gate drop-in' "$TMP/out" || fail "the gate line: $(cat "$TMP/out")"
rm -rf "$SBX_ENV_DIR/workers/sbx_sw.env" "$SBX_ENV_DIR/workers/sbx_uw.env" "$SBX_UNIT_DIR/sbx-worker@sbx_sw.service.d"
chmod 644 "$TMP/shared.fstab"
rc=0; check || rc=$?
[[ "$rc" == 1 ]] && grep -q '^FAIL  settings: SBX_SHARED_FSTAB .* must be mode 0600' "$TMP/out" || fail "a 0644 fstab is not a FAIL settings line (rc $rc): $(cat "$TMP/out")"
cp "$TMP/env.saved" "$E"; printf 'SBX_SHARED=%s\nSBX_SHARED_PROBE_S=0\n' "$TMP/shared" >>"$E"
rc=0; check || rc=$?
[[ "$rc" == 1 ]] && grep -q '^FAIL  settings: SBX_SHARED_PROBE_S must be whole seconds, 1 to 30' "$TMP/out" || fail "a 0 probe bound is not a FAIL settings line (rc $rc): $(cat "$TMP/out")"
cp "$TMP/env.saved" "$E"; printf 'SBX_SHARED=%s\nSBX_SHARED_ROOT_SCRIPT=%s\n' "$TMP/shared" "$TMP/no-such-script" >>"$E"
rc=0; check || rc=$?
[[ "$rc" == 1 ]] && grep -q "^FAIL  shared root: no sbx-shared-root.sh at $TMP/no-such-script" "$TMP/out" || fail "a missing script is not a FAIL (rc $rc): $(cat "$TMP/out")"
mv "$TMP/env.saved" "$E"
check || fail "the check failed without SBX_SHARED: $(cat "$TMP/out")"
! grep -q 'shared root' "$TMP/out" || fail "the check says something of a shared root without SBX_SHARED: $(cat "$TMP/out")"
rm -rf "$TMP/shared" "$TMP/shared-state" "$TMP/shared.fstab" "$TMP/mount-script"
# --host-agent adds the start gate to the shared workers installed before it (an older install wrote
# none), recorded once in the manifest and said; never to an unshared worker or one the manifest does
# not list. Shared is the agent's rule: SH_WORKSPACE_SHARED neither empty nor 0 (sbx_yw's yes too).
mkdir -p "$SBX_ENV_DIR/workers"
printf 'SH_WORKSPACE_ROOT=/srv/cx/workspaces/sbx_sw\nSH_WORKSPACE_SHARED=1\n' >"$SBX_ENV_DIR/workers/sbx_sw.env"
printf 'SH_WORKSPACE_ROOT=/srv/sbx/workspaces/sbx_uw\n' >"$SBX_ENV_DIR/workers/sbx_uw.env"
printf 'SH_WORKSPACE_SHARED=yes\n' >"$SBX_ENV_DIR/workers/sbx_yw.env"
printf 'SH_WORKSPACE_SHARED=0\n' >"$SBX_ENV_DIR/workers/sbx_zw.env"
printf 'SH_WORKSPACE_SHARED=1\n' >"$SBX_ENV_DIR/workers/sbx_stray.env"
# 1bad is listed and shared but no valid worker id (valid_id: a leading digit): never gated.
printf 'SH_WORKSPACE_SHARED=1\n' >"$SBX_ENV_DIR/workers/1bad.env"
for w in sbx_sw sbx_uw sbx_yw sbx_zw 1bad; do printf 'worker sbx-worker@%s %s %s\n' "$w" "$SBX_ENV_DIR/workers/$w.env" "$SBX_UNIT_DIR/sbx-$w.slice" >>"$SBX_ENV_DIR/manifest"; done
install_agent "$b" --kernel "$KERNEL" --src "$CHECKOUT" || fail "the host agent install with workers failed: $(cat "$TMP/out")"
grep -q '==> start gate added to the shared worker sbx-worker@sbx_sw: it takes effect at its next start' "$TMP/out" || fail "the added gate is not said: $(cat "$TMP/out")"
grep -q '==> start gate added to the shared worker sbx-worker@sbx_yw: it takes effect at its next start' "$TMP/out" || fail "SH_WORKSPACE_SHARED=yes did not get the gate (the agent's rule holds it as shared): $(cat "$TMP/out")"
! grep -q 'start gate added to the shared worker sbx-worker@sbx_\(uw\|zw\|stray\)' "$TMP/out" || fail 'an unshared or unlisted worker was said gated'
install_agent "$b" --kernel "$KERNEL" --src "$CHECKOUT" || fail "the second host agent install with workers failed: $(cat "$TMP/out")"
G="$SBX_UNIT_DIR/sbx-worker@sbx_sw.service.d/shared.conf"
[[ "$(cat "$G" 2>/dev/null)" == $'[Service]\nExecCondition=/usr/bin/test -e /run/sbx/shared/ok\nRestartPreventExitStatus=76' ]] || fail "the shared worker did not get the start gate: $(cat "$G" 2>/dev/null)"
[[ "$(grep -cxF "file $G" "$SBX_ENV_DIR/manifest")" == 1 ]] || fail 'the added start gate is not in the manifest once'
[[ ! -e "$SBX_UNIT_DIR/sbx-worker@sbx_uw.service.d/shared.conf" && ! -e "$SBX_UNIT_DIR/sbx-worker@sbx_stray.service.d/shared.conf" ]] || fail 'an unshared or unlisted worker got the start gate'
[[ ! -e "$SBX_UNIT_DIR/sbx-worker@1bad.service.d/shared.conf" ]] || fail 'a worker id valid_id refuses got the start gate'
rm -rf "$SBX_UNIT_DIR/sbx-worker@sbx_"{sw,yw}.service.d "$SBX_ENV_DIR/workers/sbx_"{sw,uw,yw,zw,stray}.env "$SBX_ENV_DIR/workers/1bad.env"
{ grep -v -e 'sbx-worker@sbx_sw' -e 'sbx-worker@sbx_uw' -e 'sbx-worker@sbx_yw' -e 'sbx-worker@sbx_zw' -e 'sbx-worker@1bad' "$SBX_ENV_DIR/manifest" || true; } >"$TMP/m" && mv "$TMP/m" "$SBX_ENV_DIR/manifest"
pass "with SBX_SHARED the check reports the shared root's state (ok; no state, recovering or unreachable a warning; stale a FAIL) and how a recovery remounts it (script, fstab, or neither: a warning), never the key; a bad shared setting, no script, a mount script recovery would not run or a shared worker with no gate is a FAIL; --host-agent adds the gate to shared workers already installed"
# The build VMs' memory bound (#1320): ok at required, a warning at auto (this host's, from the re-run
# above), unset or off; whether the host can bound its builds: a FAIL at required where the trial
# scope or the cgroup v2 memory controller is missing, a warning otherwise; another value is a FAIL
# settings line.
cp "$E" "$TMP/env.saved"
check || fail "BUILD_VM_MEMORY_BOUND=auto failed the check: $(cat "$TMP/out")"
grep -q "^warn  build memory bound: BUILD_VM_MEMORY_BOUND=auto ($E)" "$TMP/out" || fail "BUILD_VM_MEMORY_BOUND=auto is not a warning naming the bundle setting: $(cat "$TMP/out")"
MOCK_SCOPE_REFUSED=1 check || fail "a refused trial scope failed the check at auto (it is a warning there): $(cat "$TMP/out")"
grep -q '^warn  build memory bound: this host cannot bound its builds: systemd-run cannot start a delegated scope in sbx.slice: Failed to start transient scope' "$TMP/out" ||
  fail "a refused trial scope at auto is not a warning: $(cat "$TMP/out")"
for v in '' off; do
  grep -v '^BUILD_VM_MEMORY_BOUND=' "$TMP/env.saved" >"$E"; [[ -z "$v" ]] || printf 'BUILD_VM_MEMORY_BOUND=%s\n' "$v" >>"$E"
  check || fail "BUILD_VM_MEMORY_BOUND='$v' failed the check: $(cat "$TMP/out")"
  grep -q "^warn  build memory bound: BUILD_VM_MEMORY_BOUND=${v:-unset (auto)} " "$TMP/out" || fail "BUILD_VM_MEMORY_BOUND='$v' is not a warning: $(cat "$TMP/out")"
done
grep -v '^BUILD_VM_MEMORY_BOUND=' "$TMP/env.saved" >"$E"; printf 'BUILD_VM_MEMORY_BOUND=required\n' >>"$E"
check || fail "BUILD_VM_MEMORY_BOUND=required on a host that can bound its builds failed the check: $(cat "$TMP/out")"
grep -q '^ok    build memory bound: BUILD_VM_MEMORY_BOUND=required' "$TMP/out" && grep -q '^ok    build memory bound: this host can bound its builds' "$TMP/out" ||
  fail "BUILD_VM_MEMORY_BOUND=required is not ok: $(cat "$TMP/out")"
rc=0; MOCK_SCOPE_REFUSED=1 check || rc=$?
[[ "$rc" == 1 ]] || fail "a refused trial scope at required passed the check (rc $rc): $(cat "$TMP/out")"
grep -q '^FAIL  build memory bound: this host cannot bound its builds: systemd-run cannot start a delegated scope in sbx.slice: .*every build fails (bound_refused)' "$TMP/out" ||
  fail "a refused trial scope at required is not a FAIL: $(cat "$TMP/out")"
echo 'cpuset cpu io pids' >"$SBX_SYS_ROOT/sys/fs/cgroup/cgroup.controllers"
rc=0; check || rc=$?
[[ "$rc" == 1 ]] && grep -q "^FAIL  build memory bound: this host cannot bound its builds: no cgroup v2 with the memory controller ($SBX_SYS_ROOT/sys/fs/cgroup/cgroup.controllers)" "$TMP/out" ||
  fail "no memory controller at required is not a FAIL (rc $rc): $(cat "$TMP/out")"
rm -f "$SBX_SYS_ROOT/sys/fs/cgroup/cgroup.controllers"
rc=0; check || rc=$?
[[ "$rc" == 1 ]] && grep -q '^FAIL  build memory bound: this host cannot bound its builds: no cgroup v2' "$TMP/out" ||
  fail "no cgroup v2 mount at required is not a FAIL (rc $rc): $(cat "$TMP/out")"
echo 'cpuset cpu io memory pids' >"$SBX_SYS_ROOT/sys/fs/cgroup/cgroup.controllers"
# Not root: the probe is skipped with a warning, never a FAIL, even at required; the setting line stays.
: >"$MOCK_LOG"
SBX_CHECK_EUID=1000 check || fail "a check not run as root failed at required (the skipped probe is a warning): $(cat "$TMP/out")"
grep -q '^ok    build memory bound: BUILD_VM_MEMORY_BOUND=required' "$TMP/out" &&
  grep -q '^warn  build memory bound: run --check as root to test the delegated scope' "$TMP/out" ||
  fail "a check not run as root does not warn that it skipped the probe: $(cat "$TMP/out")"
! grep -q '^systemd-run' "$MOCK_LOG" || fail 'a check not run as root started the trial scope'
# A probe that does not end within its bound (timeout, faked: exit 124 with no wait): a FAIL at
# required, a warning at auto.
cat >"$TMP/bin/timeout" <<'MOCK'
#!/usr/bin/env bash
printf 'timeout %s\n' "$*" >>"$MOCK_LOG"
[[ -z "${MOCK_TIMEOUT_EXPIRES:-}" ]] || exit 124
while [[ "$1" == -* ]]; do [[ "$1" == -k ]] && shift; shift; done
shift
exec "$@"
MOCK
chmod +x "$TMP/bin/timeout"
: >"$MOCK_LOG"
check || fail "a probe within its bound failed the check: $(cat "$TMP/out")"
grep -qxF 'timeout -k 5 10 systemd-run --scope --slice=sbx.slice -p Delegate=yes -p MemoryAccounting=yes --quiet -- true' "$MOCK_LOG" ||
  fail "the trial scope is not bounded at 10 s: $(grep -E '^(timeout|systemd-run)' "$MOCK_LOG")"
rc=0; MOCK_TIMEOUT_EXPIRES=1 check || rc=$?
[[ "$rc" == 1 ]] && grep -q '^FAIL  build memory bound: this host cannot bound its builds: the trial scope did not start within 10 s' "$TMP/out" ||
  fail "a probe past its bound at required is not a FAIL (rc $rc): $(cat "$TMP/out")"
grep -v '^BUILD_VM_MEMORY_BOUND=' "$TMP/env.saved" >"$E"; printf 'BUILD_VM_MEMORY_BOUND=auto\n' >>"$E"
MOCK_TIMEOUT_EXPIRES=1 check || fail "a probe past its bound failed the check at auto (it is a warning there): $(cat "$TMP/out")"
grep -q '^warn  build memory bound: this host cannot bound its builds: the trial scope did not start within 10 s' "$TMP/out" ||
  fail "a probe past its bound at auto is not a warning: $(cat "$TMP/out")"
rm -f "$TMP/bin/timeout"
grep -v '^BUILD_VM_MEMORY_BOUND=' "$TMP/env.saved" >"$E"; printf 'BUILD_VM_MEMORY_BOUND=yes\n' >>"$E"
rc=0; check || rc=$?
[[ "$rc" == 1 ]] || fail "the check accepted BUILD_VM_MEMORY_BOUND=yes (rc $rc): $(cat "$TMP/out")"
grep -q '^FAIL  settings: BUILD_VM_MEMORY_BOUND must be empty, auto, required or off' "$TMP/out" || fail "the refusal does not name BUILD_VM_MEMORY_BOUND: $(cat "$TMP/out")"
mv "$TMP/env.saved" "$E"
pass 'the check reports BUILD_VM_MEMORY_BOUND (ok at required, a warning otherwise) and whether the host can bound its builds (a FAIL at required without the trial scope, within its 10 s bound, or the memory controller; not root, a warning), and refuses another value'
pass 'the check reports each item, fails on a refused token, an unreachable control plane or a missing tool, warns on stopped timers and on an auto-install bundle at SBX_AGENT_INSTALL=0'

# --- the uninstall --------------------------------------------------------------------------------
: >"$MOCK_LOG"
bash "$INSTALL" --uninstall-host-agent >"$TMP/out" 2>&1 || fail "the uninstall failed: $(cat "$TMP/out")"
grep -q 'systemctl disable --now sbx-host-agent.timer sbx-host-agent-wanted.timer' "$MOCK_LOG" || fail 'the timers were not disabled'
grep -qxF 'systemctl disable --now sbx-shared-recover.path' "$MOCK_LOG" || fail 'the recovery path unit was not disabled'
grep -qxF 'systemctl disable --now sbx-shared-watch.service' "$MOCK_LOG" || fail 'the watch was not disabled'
for f in "$SBX_UNIT_DIR/sbx-shared-watch.service" "$E" "$SBX_ENV_DIR/host-agent.token" "$SBX_LIBEXEC_DIR/sbx-host-agent.sh" "$SBX_UNIT_DIR/sbx-host-agent.service" \
  "$SBX_UNIT_DIR/sbx-host-agent-wanted.timer" "$SBX_LIBEXEC_DIR/sbx-shared-root.sh" "$SBX_UNIT_DIR/sbx-shared-recover.path" \
  "$SBX_UNIT_DIR/sbx-shared-recover.service" "$SBX_LIBEXEC_DIR/sbx-migrate-workspaces.sh"; do
  [[ ! -e "$f" ]] || fail "the uninstall left $f"
done
! grep -q '^host-agent ' "$SBX_ENV_DIR/manifest" || fail 'the manifest still lists host-agent files'
[[ -d "$SBX_SRV/go" ]] || fail "the uninstall removed the agent's Go cache (state, kept like workspace data)"
pass 'the uninstall disables the timers, the recovery path unit and the watch, and removes exactly the files the manifest lists'
