#!/usr/bin/env bash
# shellcheck disable=SC2015 # `check && check || fail`: fail is the only fallback, by design
# Tests for deploy/sbx/template-onboarding/template-build.sh with podman, df and the two builders mocked: the spec checks
# (each refused before anything is pulled), the names, the flags build-snapshot.sh gets, the guest
# verify command (run here under bash), the record, the free-space check, the digest check, and the
# "already built" short cut.
set -euo pipefail
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
export MOCK_LOG="$TMP/mock.log"
mkdir -p "$TMP/bin"
fail() { echo "FAIL: $*" >&2; [[ -f "$TMP/out" ]] && sed 's/^/  | /' "$TMP/out" >&2; exit 1; }
pass() { echo "ok - $*"; }
DIGEST="sha256:$(printf 'a%.0s' {1..12})$(printf 'b%.0s' {1..52})"

# podman: MOCK_DIGEST is what inspect reports (default the pinned one); exists answers no, so it pulls.
cat >"$TMP/bin/podman" <<'MOCK'
#!/usr/bin/env bash
printf 'podman %s\n' "$*" >>"$MOCK_LOG"
case "$1 $2" in
'image exists') exit 1 ;;
'image inspect') echo "${MOCK_DIGEST:?}" ;;
'pull '*) [[ -z "${MOCK_PULL_FAIL:-}" ]] || { echo 'mock: unauthorized' >&2; exit 125; } ;;
esac
exit 0
MOCK
# df -Pk: MOCK_FREE_KB available.
cat >"$TMP/bin/df" <<'MOCK'
#!/usr/bin/env bash
printf 'Filesystem 1024-blocks Used Available Capacity Mounted\n/dev/x 1 1 %s 1%% /srv\n' "${MOCK_FREE_KB:?}"
MOCK
# The builders: record their argv (one arg per line); build-snapshot writes a manifest at --out
# unless MOCK_SNAPSHOT_FAIL, and saves its --verify-command for the tests to run.
cat >"$TMP/bin/build-rootfs" <<'MOCK'
#!/usr/bin/env bash
printf 'build-rootfs %s\n' "$*" >>"$MOCK_LOG"
# MOCK_HOSTS: the image's /etc/hosts (default one IPv4 localhost line); `absent` for none, `symlink`
# for a link to the build host's own file, `dir` for a directory, `etc-abs` for an /etc that is an
# absolute symlink (to the build host's /usr/etc).
if [[ "${MOCK_HOSTS-}" == etc-abs ]]; then mkdir -p "$2"; ln -s /usr/etc "$2/etc"; exit 0; fi
mkdir -p "$2/etc"
case "${MOCK_HOSTS-}" in
dir) mkdir "$2/etc/hosts" ;;
'') printf '127.0.0.1 localhost\n' >"$2/etc/hosts" ;;
absent) ;;
symlink) ln -s /etc/hosts "$2/etc/hosts" ;;
*) printf '%b' "$MOCK_HOSTS" >"$2/etc/hosts" ;;
esac
MOCK
cat >"$TMP/bin/build-snapshot" <<'MOCK'
#!/usr/bin/env bash
printf 'build-snapshot\n' >>"$MOCK_LOG"
printf '%s\n' "$@" >"$MOCK_STATE/snapshot-args"
printf '%s\n' "${SH_VERIFY_CACHE_DIR:-}" >"$MOCK_STATE/snapshot-cache-dir"
out='' ca='' vmm='' ksha='' ws=2048
while (($#)); do
  case "$1" in
  --out) out="$2"; shift 2 ;;
  --workspace-mb) ws="$2"; shift 2 ;;
  --vmm) vmm="$2"; shift 2 ;;
  --kernel) ksha="sha256:$({ sha256sum "$2" 2>/dev/null || shasum -a 256 "$2"; } | cut -d' ' -f1)"; shift 2 ;;
  --verify-command) printf '%s' "$2" >"$MOCK_STATE/verify-command"; shift 2 ;;
  --egress-ca) ca="sha256:$(openssl x509 -in "$2" -outform DER | { sha256sum 2>/dev/null || shasum -a 256; } | cut -d' ' -f1)"; shift 2 ;;
  *) shift ;;
  esac
done
[[ -z "${MOCK_SNAPSHOT_FAIL:-}" ]] || { echo 'build-snapshot.sh: the fresh snapshot restored but the --verify-command exited 91' >&2; exit 1; }
mkdir -p "$out"
jq -n --arg h "${MOCK_HASH:-h1}" --arg ca "$ca" --arg vmm "$vmm" --arg k "$ksha" --argjson ws "$ws" \
  '{hash: $h, built_at: "2026-10-30T00:00:00Z", guest_ram_mb: 4096, vmm: $vmm, kernel_sha256: $k}
  + (if $ca == "" then {} else {egress_ca_sha256: $ca} end)
  + (if $vmm == "firecracker" and (env.MOCK_NO_WS // "") == "" then {workspace_mb: $ws} else {} end)' >"$out/manifest.json"
MOCK
chmod +x "$TMP/bin/"*
export PATH="$TMP/bin:$PATH" SBX_SRV="$TMP/srv" SBX_SKIP_ROOT_CHECK=1
export SBX_BUILD_ROOTFS="$TMP/bin/build-rootfs" SBX_BUILD_SNAPSHOT="$TMP/bin/build-snapshot"
export MOCK_STATE="$TMP/state" MOCK_DIGEST="$DIGEST" MOCK_FREE_KB=$((200 * 1024 * 1024))
mkdir -p "$MOCK_STATE" "$TMP/agent"
: >"$TMP/vmlinux"
BUILD="$SRC/deploy/sbx/template-onboarding/template-build.sh"

# The spec of a benchmark instance, as an image builder's records give it.
spec() {
  jq -n --arg image "registry.example.invalid/moca-microvm@$DIGEST" '{
    schema: "moca-sbx-template-spec/1", id: "acme-widget-1234", image: $image,
    guest_ram_mb: 4096, vcpus: 2, guest_home: "/tmp/home", skip_git_identity_check: true,
    egress: false, seed: "cp -a /opt/testbed-src/. /workspace/",
    probe: {cmd: "cd /testbed && pytest -rA tests/test_public.py", timeout_s: 900, expect_rc: 0, expect: ["\\b42 passed\\b"]},
    description: "a benchmark instance at its baseline", tools: ["bash", "git", "python3"]}' |
    jq "${1:-.}" "${@:2}" >"$TMP/spec.json"
}
run() { : >"$MOCK_LOG"; bash "$BUILD" "$TMP/spec.json" --kernel "$TMP/vmlinux" --agent "$TMP/agent" "$@" >"$TMP/out" 2>&1; }
NAME=acme-widget-1234-aaaaaaaaaaaa
WORKER=sbx_acme_widget_1234_aaaaaaaaaaaa

# 1. Spec errors: exit 2, naming the field, before podman or a builder runs.
bad=(
  '.id = "Acme__widget-1234" => id'
  '.id = "acme-widget-acme-widget-12345678" => id'
  '.image = "registry.example.invalid/moca-microvm:latest" => image must be pinned'
  '.guest_ram_mb = 64 => guest_ram_mb'
  '.vcpus = 0 => vcpus'
  '.guest_home = "/root" => guest_home'
  '.egress = "no" => egress must be true or false'
  'del(.seed) => seed must be a string'
  '.probe.expect_rc = 1.5 => probe must be'
  '.probe.timeout_s = 0 => probe must be'
  '.probe.cmd = "" => probe must be'
  '.probe.expect = ["("] => invalid extended regex'
  '.tools = ["git", "git"] => tools'
  '.etc_hosts_sha256 = "abc" => etc_hosts_sha256'
  '.probe_status = "unmeasured" => has not been measured'
  '.probe_status = "none" => has not been measured'
)
for case_ in "${bad[@]}"; do
  filter="${case_% => *}" want="${case_#* => }"
  spec "$filter"
  rc=0; run || rc=$?
  [[ "$rc" == 2 ]] || fail "spec '$filter' exited $rc, want 2"
  grep -q -- "$want" "$TMP/out" || fail "spec '$filter' does not say '$want'"
  [[ ! -s "$MOCK_LOG" ]] || fail "spec '$filter' ran something first: $(cat "$MOCK_LOG")"
done
pass 'refuses a bad id, an unpinned image, bad sizes, egress, seed, probe or tools, before anything runs (exit 2)'

# 2. A build: the names, the pull by digest, the builders' flags, the record.
spec
run || fail 'a good spec did not build'
grep -qx "podman pull registry.example.invalid/moca-microvm@$DIGEST" "$MOCK_LOG" || fail 'the image was not pulled by digest'
grep -q "^build-rootfs --out $SBX_SRV/build/$NAME/rootfs --image registry.example.invalid/moca-microvm@$DIGEST --source-name registry.example.invalid/moca-microvm@$DIGEST --require base64 bash cat file git ls python3$" "$MOCK_LOG" ||
  fail "build-rootfs did not get the build dir and the image: $(grep build-rootfs "$MOCK_LOG")"
A="$MOCK_STATE/snapshot-args"
want_args="$(printf '%s\n' --kernel "$TMP/vmlinux" --rootfs "$SBX_SRV/build/$NAME/rootfs" --agent "$TMP/agent" \
  --image "$NAME" --vmm firecracker --guest-ram-mb 4096 --vcpus 2 --out "$SBX_SRV/snapshots/$NAME")"
[[ "$(head -n 16 "$A")" == "$want_args" ]] || fail "build-snapshot's first flags differ: $(head -n 16 "$A")"
grep -qx -- --skip-git-identity-check "$A" && grep -qx -- --guest-home "$A" && grep -qx /tmp/home "$A" ||
  fail 'build-snapshot did not get --skip-git-identity-check and --guest-home /tmp/home'
grep -A1 -x -- --verify-timeout-s "$A" | tail -n1 | grep -qx 900 || fail 'the probe timeout is not --verify-timeout-s'
# The verify cache's seed: SBX0's own worker binary (never Moca's /usr/local/bin one), the cache under SBX_SRV.
grep -A1 -x -- --worker-bin "$A" | tail -n1 | grep -qx /usr/local/libexec/sbx/microvm-worker ||
  fail "build-snapshot's --worker-bin is not SBX0's worker binary"
grep -qx "$SBX_SRV/verify-cache" "$MOCK_STATE/snapshot-cache-dir" ||
  fail "build-snapshot's SH_VERIFY_CACHE_DIR is not under SBX_SRV: $(cat "$MOCK_STATE/snapshot-cache-dir")"
R="$SBX_SRV/templates/$NAME.json"
[[ -f "$R" ]] || fail 'no record written'
jq -e --arg w "$WORKER" --arg n "$NAME" '.schema == "moca-sbx-template/1" and .id == "acme-widget-1234"
  and .worker == $w and .snapshot == $n and .manifest_hash == "h1" and .egress == false
  and .seed == "cp -a /opt/testbed-src/. /workspace/" and .min_budget_mb == 13408' "$R" >/dev/null ||
  fail "the record is wrong: $(cat "$R")"
grep -q -- "--snapshot $NAME --budget-mb <at least 13408> --no-egress" "$TMP/out" || fail 'the install hint lacks the snapshot, budget or --no-egress'
grep -qx "podman rmi registry.example.invalid/moca-microvm@$DIGEST" "$MOCK_LOG" || fail 'the pulled image was not removed'
[[ ! -e "$SBX_SRV/build/$NAME" ]] || fail 'the rootfs tree was left behind'
pass 'builds by digest: snapshot <id>-<digest12>, worker sbx_<id>_<digest12>, the spec flags, a record, and cleans up'

# 3. The guest verify command, run here under bash in a scratch /workspace (testbed faked).
run_verify() {
  local t="$TMP/guest" cmd
  rm -rf "$t"; mkdir -p "$t/workspace" "$t/opt/testbed-src" "$t/tmp"
  echo src >"$t/opt/testbed-src/file"
  cmd="$(sed -e "s|/opt/testbed-src|$t/opt/testbed-src|g" -e "s|/workspace|$t/workspace|g" \
    -e "s|/tmp/.template-probe.log|$t/tmp/probe.log|g" -e "s|/tmp/.template-probe.txt|$t/tmp/probe.txt|g" \
    "$MOCK_STATE/verify-command")"
  (cd "$t/workspace" && bash -c "$cmd") >"$TMP/vout" 2>&1
}
spec '.probe.cmd = "ls /workspace/file && echo \"=== 42 passed in 0.70s ===\""'
run || fail 'the probe spec did not build'
run_verify || fail "the verify command failed on a passing probe: $(cat "$TMP/vout")"
grep -q 'the probe passed' "$TMP/vout" || fail 'a passing probe does not say so'
pass 'the verify command seeds /workspace, runs the probe and passes on the expected result'
# pytest colours its summary when it thinks it has a terminal: ESC[32mESC[1m42 passedESC[0m. A \b before
# the count would never match the raw log (the "m" before the digit is a word character).
spec '.probe.cmd = "printf \"\\033[32m\\033[1m42 passed\\033[0m\\033[32m, 1 skipped in 0.07s\\033[0m\\n\""'
run || fail 'the coloured probe spec did not build'
run_verify || fail "a coloured summary did not match \\b42 passed\\b: $(cat "$TMP/vout")"
! grep -q $'\033' "$TMP/vout" || fail 'the tail shown still has ANSI escapes'
pass 'matches the patterns against the probe output with ANSI colours stripped'
spec '.probe.cmd = "echo \"=== 178 passed, 1 failed in 0.70s ===\"; exit 1"'
run || fail 'the probe spec did not build'
rc=0; run_verify || rc=$?
[[ "$rc" == 91 ]] && grep -q 'want exit 0' "$TMP/vout" || fail "a probe with the wrong exit code gave $rc: $(cat "$TMP/vout")"
spec '.probe.cmd = "echo \"=== 178 passed in 0.70s ===\""'
run || fail 'the probe spec did not build'
rc=0; run_verify || rc=$?
[[ "$rc" == 92 ]] && grep -q 'no match for' "$TMP/vout" || fail "a probe without its pattern gave $rc: $(cat "$TMP/vout")"
spec '.seed = "false"'
run || fail 'the seed spec did not build'
rc=0; run_verify || rc=$?
[[ "$rc" == 90 ]] && grep -q 'the seed failed' "$TMP/vout" || fail "a failing seed gave $rc: $(cat "$TMP/vout")"
# shellcheck disable=SC2016 # $c is jq's variable
spec '.probe.cmd = $c' --arg c "echo \"it's\" \"\\\"quoted\\\"\" \"\$HOME\" '\$HOME'; echo '42 passed in 1s'"
run || fail 'the quoting spec did not build'
run_verify || fail "quotes and \$ in the probe broke the verify command: $(cat "$TMP/vout")"
grep -qF "it's \"quoted\" $HOME \$HOME" "$TMP/vout" || fail "the probe's quoting changed on the way: $(cat "$TMP/vout")"
pass 'the verify command fails on a wrong exit code (91), a missing pattern (92) or a failed seed (90), and quotes safely'

# 4. Already built: the same spec on the same snapshot is not rebuilt; --force rebuilds; a changed
# spec rebuilds.
spec
run || fail 'the first build failed'
run || fail 'the re-run failed'
grep -q 'already built' "$TMP/out" && ! grep -q 'build-snapshot' "$MOCK_LOG" || fail 'the same spec was rebuilt'
run --force || fail '--force failed'
grep -q 'build-snapshot' "$MOCK_LOG" || fail '--force did not rebuild'
spec '.description = "another"'
run || fail 'the changed spec failed'
grep -q 'build-snapshot' "$MOCK_LOG" || fail 'a changed spec was not rebuilt'
pass 'skips a snapshot already built from the same spec; --force or a changed spec rebuilds'

# 4b. The build inputs a snapshot depends on beyond the spec's description: each one changed, with no
# --force, rebuilds rather than reusing the snapshot.
rebuilt() { # rebuilt WHAT [ARGS]: a re-run with ARGS (after spec, if changed) builds the snapshot
  run "${@:2}" || fail "$1: the re-run failed: $(cat "$TMP/out")"
  grep -q build-snapshot "$MOCK_LOG" && ! grep -q 'already built' "$TMP/out" || fail "$1 was taken as already built"
}
spec; run --force || fail 'the base build failed'
rebuilt 'another --vmm' --vmm cloud-hypervisor
run --vmm cloud-hypervisor || fail 'the same --vmm re-run failed'
grep -q 'already built' "$TMP/out" || fail 'the same --vmm was rebuilt'
rebuilt 'back to the default --vmm'
printf 'another kernel\n' >"$TMP/vmlinux2"
rebuilt 'another --kernel' --kernel "$TMP/vmlinux2"
rebuilt 'back to the first --kernel'
spec '.guest_home = "/tmp/other"'; rebuilt 'another guest_home'
spec 'del(.guest_home)'; rebuilt 'no guest_home'
spec '.skip_git_identity_check = false'; rebuilt 'skip_git_identity_check switched off'
jq -e 'has("skip_git_identity_check") | not' "$SBX_SRV/templates/$NAME.json" >/dev/null || fail 'the record still says skip_git_identity_check'
HOSTS_SHA0="$({ sha256sum 2>/dev/null || shasum -a 256; } <<<'127.0.0.1 localhost' | cut -d' ' -f1)"
spec ".etc_hosts_sha256 = \"$HOSTS_SHA0\""; rebuilt 'a new etc_hosts_sha256'
jq -e --arg h "$HOSTS_SHA0" '.etc_hosts_sha256 == $h and .guest_home == "/tmp/home"' "$SBX_SRV/templates/$NAME.json" >/dev/null ||
  fail 'the record lacks etc_hosts_sha256 or guest_home'
spec ".etc_hosts_sha256 = \"$HOSTS_SHA0\""; run || fail 'the same etc_hosts_sha256 re-run failed'
grep -q 'already built' "$TMP/out" || fail 'the same etc_hosts_sha256 was rebuilt'
grep -q 'needed after a guest agent change' "$TMP/out" || fail 'already built does not say --force is needed after an agent change'
pass 'already built only with the same --vmm, --kernel, guest_home, skip_git_identity_check and etc_hosts_sha256; says --force is needed after an agent change'

# 4b2. --workspace-mb (#907): forwarded to build-snapshot.sh only when given, validated before anything
# runs, refused with cloud-hypervisor, and part of "already built" (a snapshot at another size is rebuilt;
# one built before the manifest recorded the size reads as 2048).
spec
for bad in 0 255 65537 4g ''; do
  rc=0; run --force --workspace-mb "$bad" || rc=$?
  [[ "$rc" == 2 && ! -s "$MOCK_LOG" ]] || fail "--workspace-mb '$bad' was not refused before anything ran (exit $rc)"
done
rc=0; run --force --vmm cloud-hypervisor --workspace-mb 4096 || rc=$?
[[ "$rc" == 2 && ! -s "$MOCK_LOG" ]] || fail "--workspace-mb with cloud-hypervisor was not refused (exit $rc)"
run --force || fail 'the default-size build failed'
! grep -qx -- --workspace-mb "$MOCK_STATE/snapshot-args" || fail 'a build without --workspace-mb passed one to build-snapshot.sh'
rebuilt 'a 4096 MiB workspace drive' --workspace-mb 4096
grep -A1 -x -- --workspace-mb "$MOCK_STATE/snapshot-args" | tail -1 | grep -qx 4096 || fail "--workspace-mb 4096 was not forwarded: $(cat "$MOCK_STATE/snapshot-args")"
run --workspace-mb 4096 || fail 'the same --workspace-mb re-run failed'
grep -q 'already built' "$TMP/out" || fail 'the same --workspace-mb was rebuilt'
rebuilt 'back to the default drive'
run --workspace-mb 2048 || fail 'an explicit default --workspace-mb re-run failed'
grep -q 'already built' "$TMP/out" || fail '--workspace-mb 2048 rebuilt a default-size snapshot'
MOCK_NO_WS=1 run --force || fail 'the build of a manifest without workspace_mb failed'
run || fail 'the re-run on a manifest without workspace_mb failed'
grep -q 'already built' "$TMP/out" || fail 'a snapshot without workspace_mb was not read as the 2048 default'
rebuilt 'a 4096 MiB drive over a snapshot without workspace_mb' --workspace-mb 4096
pass '--workspace-mb is validated before anything runs, refused with cloud-hypervisor, forwarded only when given, and a different drive size rebuilds'

# 4b3. The spec's workspace_mb (the field the control plane's policy bounds by maxWorkspaceMb) sizes the
# drive as --workspace-mb does: validated with the spec, Firecracker only, agreeing with the option.
for bad in 0 255 65537 '"4g"'; do
  spec ".workspace_mb = $bad"; rc=0; run --force || rc=$?
  [[ "$rc" == 2 && ! -s "$MOCK_LOG" ]] || fail "spec workspace_mb $bad was not refused before anything ran (exit $rc)"
done
spec '.workspace_mb = 4096'
rc=0; run --force --vmm cloud-hypervisor || rc=$?
[[ "$rc" == 2 && ! -s "$MOCK_LOG" ]] || fail "spec workspace_mb with cloud-hypervisor was not refused (exit $rc)"
rc=0; run --force --workspace-mb 8192 || rc=$?
[[ "$rc" == 2 && ! -s "$MOCK_LOG" ]] || fail "spec workspace_mb 4096 with --workspace-mb 8192 was not refused (exit $rc)"
grep -q 'differ' "$TMP/out" || fail "the workspace_mb/--workspace-mb refusal does not say they differ: $(cat "$TMP/out")"
run --force || fail 'the spec workspace_mb 4096 build failed'
grep -A1 -x -- --workspace-mb "$MOCK_STATE/snapshot-args" | tail -1 | grep -qx 4096 || fail "spec workspace_mb 4096 was not forwarded: $(cat "$MOCK_STATE/snapshot-args")"
[[ "$(jq -r .workspace_mb "$TMP/srv/snapshots/"*/manifest.json | sort -u)" == 4096 ]] || fail 'the manifest does not record the spec workspace_mb 4096'
run || fail 'the same spec workspace_mb re-run failed'
grep -q 'already built' "$TMP/out" || fail 'the same spec workspace_mb was rebuilt'
run --workspace-mb 4096 || fail 'spec workspace_mb 4096 with the same --workspace-mb failed'
grep -q 'already built' "$TMP/out" || fail 'spec workspace_mb with the same --workspace-mb was rebuilt'
spec
rebuilt 'the default drive after the spec drops workspace_mb'
pass "the spec's workspace_mb sizes the drive as --workspace-mb does: validated with the spec, Firecracker only, refused when the option differs, forwarded, recorded, and part of already built"

# 4b'. --build-tag HEX12 (the host agent's, #1139): the names are per build, not per image.
spec
run --build-tag 0123456789ab || fail "--build-tag: $(cat "$TMP/out")"
[[ -d "$SBX_SRV/snapshots/acme-widget-1234-0123456789ab" ]] || fail 'the snapshot is not named by the tag'
R="$SBX_SRV/templates/acme-widget-1234-0123456789ab.json"
jq -e '.worker == "sbx_acme_widget_1234_0123456789ab" and .snapshot == "acme-widget-1234-0123456789ab"' "$R" >/dev/null ||
  fail "the record does not name the tagged worker and snapshot: $(jq -c '{worker,snapshot}' "$R")"
grep -A1 -x -- --image "$MOCK_STATE/snapshot-args" | tail -n1 | grep -qx acme-widget-1234-0123456789ab ||
  fail 'build-snapshot.sh was not given the tagged name'
# two tags of one image are two builds; the same tag again is already built
run --build-tag 0123456789ac || fail "second tag: $(cat "$TMP/out")"
grep -q build-snapshot "$MOCK_LOG" && ! grep -q 'already built' "$TMP/out" || fail 'a second tag was taken as already built'
[[ -d "$SBX_SRV/snapshots/acme-widget-1234-0123456789ab" && -d "$SBX_SRV/snapshots/acme-widget-1234-0123456789ac" ]] || fail 'two tags share a directory'
run --build-tag 0123456789ab || fail "same tag again: $(cat "$TMP/out")"
grep -q 'already built' "$TMP/out" && ! grep -q build-snapshot "$MOCK_LOG" || fail 'the same tag was rebuilt'
# bad tags: exit 2, nothing pulled
for t in 0123456789a 0123456789ABC 0123456789AB g123456789ab ''; do
  rc=0; run --build-tag "$t" || rc=$?
  ((rc == 2)) || fail "--build-tag '$t' exited $rc, not 2"
  grep -q -- '--build-tag must be 12 lowercase hex' "$TMP/out" || fail "--build-tag '$t' does not say why"
  ! grep -q podman "$MOCK_LOG" || fail "pulled for --build-tag '$t'"
done
rc=0; run --build-tag || rc=$?
((rc == 2)) || fail "--build-tag with no value exited $rc, not 2"
pass '--build-tag names the snapshot, record and worker per build; two tags are two builds; the same tag is already built; a bad tag is a usage error'

# 4c. A failed pull stops the build there, naming the image, not later at the digest check.
spec
rc=0; MOCK_PULL_FAIL=1 run --force || rc=$?
[[ "$rc" == 1 ]] && grep -q "could not pull registry.example.invalid/moca-microvm@$DIGEST" "$TMP/out" || fail "a failed pull was not named: rc $rc, $(cat "$TMP/out")"
! grep -q 'podman image inspect' "$MOCK_LOG" && ! grep -q build-rootfs "$MOCK_LOG" || fail 'a failed pull went on to inspect or build'
pass 'a failed pull fails the build at once, naming the image'

# 5. Refusals that must leave nothing behind: low disk, a digest mismatch, a failed probe.
spec
rm -rf "$SBX_SRV"
rc=0; MOCK_FREE_KB=$((10 * 1024 * 1024)) run || rc=$?
[[ "$rc" == 1 ]] && grep -q '10 GiB free; a build needs 50' "$TMP/out" || fail "low disk was not refused: $(cat "$TMP/out")"
! grep -q 'podman' "$MOCK_LOG" || fail 'low disk still pulled'
rc=0; MOCK_DIGEST="sha256:$(printf 'c%.0s' {1..64})" run || rc=$?
[[ "$rc" == 1 ]] && grep -q 'but its digest is sha256:ccc' "$TMP/out" || fail "a digest mismatch was not refused: $(cat "$TMP/out")"
! grep -q build-rootfs "$MOCK_LOG" || fail 'a digest mismatch still built'
rc=0; MOCK_SNAPSHOT_FAIL=1 run || rc=$?
[[ "$rc" == 1 ]] || fail 'a failed snapshot build did not fail the run'
[[ ! -e "$SBX_SRV/templates/$NAME.json" && ! -e "$SBX_SRV/build/$NAME" ]] || fail 'a failed build left a record or a build dir'
pass 'refuses low disk before pulling, a digest mismatch before building, and a failed probe writes no record'

# 6. etc_hosts_sha256: the rootfs's /etc/hosts must have it, checked before the snapshot is built.
HOSTS_SHA="$(printf '127.0.0.1 localhost\n' | { sha256sum 2>/dev/null || shasum -a 256; } | cut -d' ' -f1)"
spec ".etc_hosts_sha256 = \"$HOSTS_SHA\""
run --force || fail "a matching etc_hosts_sha256 did not build: $(cat "$TMP/out")"
grep -q 'etc/hosts as the spec says' "$TMP/out" || fail 'the hosts check did not run'
spec ".etc_hosts_sha256 = \"$(printf 'f%.0s' {1..64})\""
rc=0; run --force || rc=$?
[[ "$rc" == 1 ]] && grep -q "/etc/hosts has sha256 $HOSTS_SHA, not the spec's" "$TMP/out" || fail "a wrong etc_hosts_sha256 was not refused: $(cat "$TMP/out")"
! grep -q build-snapshot "$MOCK_LOG" || fail 'a wrong etc_hosts_sha256 still built the snapshot'
pass 'checks the rootfs /etc/hosts against etc_hosts_sha256 before building the snapshot'

# 7. --registry: an image without a registry host is pulled from HOST; one with a host as it is.
spec '.image = "team/moca-microvm@'"$DIGEST"'"'
run --force --registry registry.example.invalid:5000 || fail "--registry failed: $(cat "$TMP/out")"
grep -qx "podman pull registry.example.invalid:5000/team/moca-microvm@$DIGEST" "$MOCK_LOG" || fail "--registry did not prefix the pull: $(grep pull "$MOCK_LOG")"
grep -q -- "--image registry.example.invalid:5000/team/moca-microvm@$DIGEST" "$MOCK_LOG" || fail 'build-rootfs did not get the pulled reference'
# The guest's /etc/moca-rootfs-source names the spec's host-free image, never the pull reference.
grep -q -- "--source-name team/moca-microvm@$DIGEST --require" "$MOCK_LOG" || fail "build-rootfs did not get the host-free source name: $(grep build-rootfs "$MOCK_LOG")"
jq -e --arg i "team/moca-microvm@$DIGEST" '.image == $i' "$SBX_SRV/templates/$NAME.json" >/dev/null || fail 'the record does not keep the spec image (host-free)'
spec
run --force --registry other.example.invalid || fail '--registry with a hosted image failed'
grep -qx "podman pull registry.example.invalid/moca-microvm@$DIGEST" "$MOCK_LOG" || fail '--registry changed an image that names its registry'
pass '--registry pulls a host-free image from HOST and keeps the record and the guest'"'"'s source file host-free; a hosted image is pulled as is'

# 8. egress true: no --no-egress in the hint; a curated template's spec needs no seed.
spec '.egress = true | .seed = ""'
run || fail 'an egress spec did not build'
! grep -q -- '--no-egress' "$TMP/out" || fail 'egress true still says --no-egress'
! grep -q 'bash -c .*seed' "$MOCK_STATE/verify-command" && ! grep -q 'the seed failed' "$MOCK_STATE/verify-command" ||
  fail 'an empty seed still runs a seed'
pass 'egress true drops --no-egress from the hint; an empty seed runs nothing'

# 9. --egress-ca: passed to build-snapshot, its fingerprint in the record; refused for an offline
# template, for a private key, and a snapshot built with another CA (or none) is rebuilt.
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj /CN=ca1 -days 1 \
  -keyout "$TMP/ca1.key" -out "$TMP/ca1.crt" 2>/dev/null
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj /CN=ca2 -days 1 \
  -keyout "$TMP/ca2.key" -out "$TMP/ca2.crt" 2>/dev/null
CA1="sha256:$(openssl x509 -in "$TMP/ca1.crt" -outform DER | { sha256sum 2>/dev/null || shasum -a 256; } | cut -d' ' -f1)"
spec
rc=0; run --egress-ca "$TMP/ca1.crt" || rc=$?
[[ "$rc" == 2 ]] && grep -q 'egress-ca is for a template with egress true' "$TMP/out" || fail "--egress-ca on an offline spec was not refused: $(cat "$TMP/out")"
spec '.egress = true | .seed = ""'
rc=0; run --egress-ca "$TMP/ca1.key" || rc=$?
[[ "$rc" == 1 ]] && grep -q 'holds a private key' "$TMP/out" || fail 'a private key was not refused'
! grep -q podman "$MOCK_LOG" || fail 'a private key still pulled'
run --force --egress-ca "$TMP/ca1.crt" || fail "--egress-ca failed: $(cat "$TMP/out")"
grep -A1 -x -- --egress-ca "$MOCK_STATE/snapshot-args" | tail -n1 | grep -qx "$TMP/ca1.crt" || fail 'build-snapshot did not get --egress-ca'
jq -e --arg ca "$CA1" '.egress_ca_sha256 == $ca' "$SBX_SRV/templates/$NAME.json" >/dev/null || fail 'the record lacks the CA fingerprint'
run --egress-ca "$TMP/ca1.crt" || fail 'the same CA re-run failed'
grep -q 'already built' "$TMP/out" || fail 'the same CA was rebuilt'
run --egress-ca "$TMP/ca2.crt" || fail 'another CA failed'
grep -q build-snapshot "$MOCK_LOG" || fail 'another CA was not rebuilt'
run || fail 'no CA failed'
grep -q build-snapshot "$MOCK_LOG" || fail 'a CA snapshot was taken as built for no CA'
jq -e 'has("egress_ca_sha256") | not' "$SBX_SRV/templates/$NAME.json" >/dev/null || fail 'a record without a CA names one'
pass '--egress-ca: passed through and recorded; refused offline or as a key; another CA or none rebuilds'

# 10. guest_home_gitconfig: opt-in, passed as --guest-home-gitconfig; refused without guest_home and
# with skip_git_identity_check (an image that refuses commits must not get its root identity).
spec
run --force || fail 'the default spec failed'
! grep -qx -- --guest-home-gitconfig "$MOCK_STATE/snapshot-args" || fail 'the copy of root git config is on by default'
for bad in '.guest_home_gitconfig = true' '.guest_home_gitconfig = true | .skip_git_identity_check = false | del(.guest_home)' '.guest_home_gitconfig = "yes"'; do
  spec "$bad"
  rc=0; run --force || rc=$?
  [[ "$rc" == 2 ]] || fail "spec '$bad' was not refused (rc $rc)"
done
spec '.guest_home_gitconfig = true'
rc=0; run --force || rc=$?; grep -q 'must not get its root identity' "$TMP/out" || fail 'the skip-identity refusal does not say why'
spec '.guest_home_gitconfig = true | .skip_git_identity_check = false'
run --force || fail "a gitconfig spec failed: $(cat "$TMP/out")"
grep -qx -- --guest-home-gitconfig "$MOCK_STATE/snapshot-args" || fail 'build-snapshot did not get --guest-home-gitconfig'
jq -e '.guest_home_gitconfig == true' "$SBX_SRV/templates/$NAME.json" >/dev/null || fail 'the record lacks guest_home_gitconfig'
spec '.skip_git_identity_check = false'
run || fail 'switching it off failed'
grep -q build-snapshot "$MOCK_LOG" || fail 'switching guest_home_gitconfig off was taken as already built'
pass 'guest_home_gitconfig: off by default, passed through, recorded; refused without guest_home or with skip_git_identity_check'

# 11. --gate-record (governance/GATING-RULES.md X1, X5, X10, X12): the gate record is checked against
# the spec before anything is pulled, and its evidence is carried in the template record.
gate() { # gate [jq filter]: a gate record as an image builder writes one, for this test's image
  jq -n --arg d "$DIGEST" '{schema: "example-builder/moca-microvm/1",
    image: {repository: "images/moca-microvm", digest: $d},
    testbed_image: {digest: "sha256:'"$(printf 'e%.0s' {1..64})"'"},
    recipe: {dockerfile_sha256: "d1", platform_layer_sha256: "p1", emitter: "oci-moca-microvm/1"},
    builder: {arch: "x86_64", engine: "podman", network: "host"}, built_at: "2026-10-15T00:00:00Z",
    gate: {passed: true, kind: "guest emulation", network: "none", rootfs: "read-only", user: "root"},
    observed: {testbed: {agent_can_commit: "no", commit_count: "1"}, guest: {git_identity: "none"}}}' |
    jq "${1:-.}" >"$TMP/gate.json"
}
spec ".source_record_digest = \"$DIGEST\" | .probe_status = \"vm\" | .proved_in_vm = true"
gate
run --force --gate-record "$TMP/gate.json" --gate-commit abc1234 || fail "a passing gate record failed: $(cat "$TMP/out")"
R="$SBX_SRV/templates/$NAME.json"
jq -e --arg d "$DIGEST" '.source_record_digest == $d and .probe_status == "vm" and .proved_in_vm == true
  and .skip_git_identity_check == true and .gate_record.passed == true and .gate_record.network == "none"
  and .gate_record.schema == "example-builder/moca-microvm/1" and .gate_record.commit == "abc1234"
  and .gate_record.commits_refused == true and (.gate_record.sha256 | startswith("sha256:"))
  and .gate_record.recipe.dockerfile_sha256 == "d1" and (.gate_record.base_digest | startswith("sha256:eee"))' "$R" >/dev/null ||
  fail "the record lacks the gate evidence: $(jq -c '{source_record_digest, gate_record}' "$R")"
GATE_SHA1="$(jq -r .gate_record.sha256 "$R")"
# The same snapshot cited against a changed gate record: the record is rewritten, the snapshot is not.
gate '.built_at = "2026-10-16T00:00:00Z"'
run --gate-record "$TMP/gate.json" || fail 'a changed gate record failed'
! grep -q build-snapshot "$MOCK_LOG" || fail 'a changed gate record rebuilt the snapshot'
[[ "$(jq -r .gate_record.sha256 "$R")" != "$GATE_SHA1" ]] || fail 'a changed gate record was not written into the record'
pass '--gate-record: the evidence (passed, how, base, recipe, builder, sha256, commit, commits refused) lands in the record; a new gate record rewrites it without a rebuild'

refused() { # refused WHY SPEC_FILTER GATE_FILTER [ARGS]: exit 2, saying WHY, before any pull
  spec "$2"; gate "$3"; local rc=0
  run --force "${@:4}" || rc=$?
  [[ "$rc" == 2 ]] && grep -q -- "$1" "$TMP/out" || fail "not refused ($1): rc $rc, $(cat "$TMP/out")"
  ! grep -q podman "$MOCK_LOG" || fail "pulled before refusing ($1)"
}
OK=".source_record_digest = \"$DIGEST\""
refused 'is not the image' ".source_record_digest = \"sha256:$(printf 'f%.0s' {1..64})\"" . --gate-record "$TMP/gate.json"
refused 'build it with --gate-record' "$OK" .
refused 'did not pass (X1)' "$OK" '.gate.passed = false' --gate-record "$TMP/gate.json"
refused "is for image sha256:000" "$OK" '.image.digest = "sha256:'"$(printf '0%.0s' {1..64})"'"' --gate-record "$TMP/gate.json"
refused 'does not show commits refused' "$OK" '.observed.testbed.agent_can_commit = "yes"' --gate-record "$TMP/gate.json"
refused 'does not show commits refused' "$OK" '.observed.guest.git_identity = "Builder <b@example.invalid>"' --gate-record "$TMP/gate.json"
# Fails closed: a record that never measured the guest's identity is no evidence.
refused 'does not show commits refused' "$OK" 'del(.observed.guest.git_identity)' --gate-record "$TMP/gate.json"
refused 'does not show commits refused' "$OK" 'del(.observed.guest)' --gate-record "$TMP/gate.json"
refused 'needs --gate-record' . . --gate-commit abc1234
pass '--gate-record refuses, before any pull: a source_record_digest that is not the image (X10), a gated spec built without its record, a failed gate (X1), another image, commits not refused under skip_git_identity_check (X5, X12), --gate-commit alone'

# The drive size the gate emulated /workspace at (gate.workspace_mb; 2048 for a record from before
# gate-image.py wrote it) must be the build's, or the build is refused before anything runs.
ws_refused() { # ws_refused WHY SPEC_FILTER GATE_FILTER [ARGS]: exit 2, saying WHY and the fix, MOCK_LOG empty
  spec "$2"; gate "$3"; local rc=0
  run --force --gate-record "$TMP/gate.json" "${@:4}" || rc=$?
  [[ "$rc" == 2 ]] && grep -q -- "$1" "$TMP/out" && grep -q -- 'gate-image.py --workspace-mb' "$TMP/out" ||
    fail "a drive size other than the gated one was not refused ($1): rc $rc"
  [[ ! -s "$MOCK_LOG" ]] || fail "ran something before refusing ($1): $(cat "$MOCK_LOG")"
}
ws_builds() { # ws_builds WHAT SPEC_FILTER GATE_FILTER [ARGS]: builds, at the gated size
  spec "$2"; gate "$3"
  run --force --gate-record "$TMP/gate.json" "${@:4}" || fail "$1 did not build: $(cat "$TMP/out")"
  grep -q build-snapshot "$MOCK_LOG" || fail "$1 did not build the snapshot"
}
ws_builds 'gated at 4096, spec workspace_mb 4096' "$OK | .workspace_mb = 4096" '.gate.workspace_mb = 4096'
ws_builds 'gated at 4096, --workspace-mb 4096' "$OK" '.gate.workspace_mb = 4096' --workspace-mb 4096
ws_builds 'gated at 2048 (explicit), default size' "$OK" '.gate.workspace_mb = 2048'
ws_builds 'a record without gate.workspace_mb, default size' "$OK" .
# cloud-hypervisor's /workspace is a virtio-fs directory, with no drive size to compare.
ws_builds 'gated at 4096, cloud-hypervisor' "$OK" '.gate.workspace_mb = 4096' --vmm cloud-hypervisor
ws_refused 'gated at a 4096 MiB /workspace, but this build makes a 2048 MiB drive' "$OK" '.gate.workspace_mb = 4096'
ws_refused 'gated at a 2048 MiB /workspace, but this build makes a 4096 MiB drive' "$OK | .workspace_mb = 4096" .
ws_refused 'gated at a 2048 MiB /workspace, but this build makes a 4096 MiB drive' "$OK" . --workspace-mb 4096
ws_refused 'gated at a 2048 MiB /workspace, but this build makes a 4096 MiB drive' "$OK" '.gate.workspace_mb = 2048' --workspace-mb 4096
pass "--gate-record: the build's drive size must be the gated one (gate.workspace_mb, 2048 without it), else refused before anything runs, naming both sizes and the re-gate"

# A spec with no source_record_digest and no --gate-record builds as before, with no gate_record.
spec
run --force || fail 'a spec without gate evidence no longer builds'
jq -e 'has("gate_record") | not' "$SBX_SRV/templates/$NAME.json" >/dev/null || fail 'a record without a gate record names one'
pass 'a spec without gate evidence builds as before, and its record names no gate record'

# A worker in use: its unit active, or a VM in its slice. A rebuild would replace the snapshot its next VMs restore
# from by path, so it is refused before anything is pulled; --force does not override, --allow-in-use does.
cat >"$TMP/bin/systemctl" <<'MOCK'
#!/usr/bin/env bash
printf 'systemctl %s\n' "$*" >>"$MOCK_LOG"
# is-active UNIT: MOCK_UNIT_STATE (default active) for the unit named in MOCK_ACTIVE, else inactive; exit 0 only if active.
[[ "$1" == is-active ]] || exit 0
st=inactive
[[ -n "${MOCK_ACTIVE:-}" && "$2" == "$MOCK_ACTIVE" ]] && st="${MOCK_UNIT_STATE:-active}"
echo "$st"
[[ "$st" == active ]]
MOCK
chmod +x "$TMP/bin/systemctl"
export SBX_CGROUP_ROOT="$TMP/cgroup"
SLICE="$SBX_CGROUP_ROOT/sbx.slice/sbx-$WORKER.slice"
spec
in_use() { # in_use WHY [ARGS]: exit 1, saying WHY, before any pull, and no snapshot or record changed
  local rc=0 before after
  before="$(cat "$SBX_SRV/templates/$NAME.json")"
  run --force "${@:2}" || rc=$?
  [[ "$rc" == 1 ]] && grep -q -- "$1" "$TMP/out" && grep -q -- '--allow-in-use overrides' "$TMP/out" ||
    fail "not refused ($1): rc $rc"
  ! grep -qE '^podman|^build-' "$MOCK_LOG" || fail "pulled or built before refusing ($1)"
  after="$(cat "$SBX_SRV/templates/$NAME.json")"
  [[ "$before" == "$after" ]] || fail "the record changed on a refusal ($1)"
}
run --force || fail "the base build failed: $(cat "$TMP/out")"
MOCK_ACTIVE="sbx-worker@$WORKER.service" in_use "its unit sbx-worker@$WORKER.service is active"
for st in activating reloading deactivating; do
  MOCK_ACTIVE="sbx-worker@$WORKER.service" MOCK_UNIT_STATE=$st in_use "its unit sbx-worker@$WORKER.service is $st"
done
MOCK_ACTIVE="sbx-worker@$WORKER.service" MOCK_UNIT_STATE=failed run --force && grep -q build-snapshot "$MOCK_LOG" ||
  fail "a failed unit was taken as in use: $(cat "$TMP/out")"
mkdir -p "$SLICE/pool-0" "$SLICE/pool-1"
printf '4242\n' >"$SLICE/pool-1/cgroup.procs"
: >"$SLICE/pool-0/cgroup.procs"
in_use '1 VM slot(s) in its slice hold a process'
MOCK_ACTIVE="sbx-worker@$WORKER.service" in_use 'is active, and 1 VM slot(s)'
# --allow-in-use builds anyway, and says so.
run --force --allow-in-use || fail "--allow-in-use did not build: $(cat "$TMP/out")"
grep -q build-snapshot "$MOCK_LOG" && grep -q 'WARNING: worker .* is in use' "$TMP/out" ||
  fail '--allow-in-use did not build, or built without the warning'
# Empty slots, and another worker's unit or slice, are not this worker in use.
: >"$SLICE/pool-1/cgroup.procs"
mkdir -p "$SBX_CGROUP_ROOT/sbx.slice/sbx-sbx_other_aaaaaaaaaaaa.slice/pool-0"
printf '4343\n' >"$SBX_CGROUP_ROOT/sbx.slice/sbx-sbx_other_aaaaaaaaaaaa.slice/pool-0/cgroup.procs"
MOCK_ACTIVE='sbx-worker@sbx_other_aaaaaaaaaaaa.service' run --force || fail "an idle worker was refused: $(cat "$TMP/out")"
grep -q build-snapshot "$MOCK_LOG" && ! grep -q 'in use' "$TMP/out" || fail 'an idle worker was taken as in use'
# The same spec on the same snapshot is still "already built" while its worker runs: nothing is replaced.
MOCK_ACTIVE="sbx-worker@$WORKER.service" run || fail "an already-built snapshot was refused while its worker ran: $(cat "$TMP/out")"
grep -q 'already built' "$TMP/out" || fail 'already built was not answered while the worker ran'
pass 'refuses to rebuild the snapshot of a worker in use (its unit active, activating, reloading or deactivating, or a VM in its slice) before any pull, even with --force; --allow-in-use overrides with a warning; an idle worker, another worker, or already built are not refused'

# --build-tag: the in-use check tests the tagged worker, not the digest's.
rc=0; MOCK_ACTIVE='sbx-worker@sbx_acme_widget_1234_0123456789ab.service' run --build-tag 0123456789ab --force || rc=$?
[[ "$rc" == 1 ]] && grep -q 'worker sbx_acme_widget_1234_0123456789ab is in use' "$TMP/out" || fail "rebuilt a tagged worker in use: rc $rc"
! grep -qE '^podman|^build-' "$MOCK_LOG" || fail 'pulled or built before refusing the tagged worker in use'
MOCK_ACTIVE="sbx-worker@$WORKER.service" run --build-tag 0123456789ab --force || fail "the digest's worker in use refused a tagged build: $(cat "$TMP/out")"
grep -q build-snapshot "$MOCK_LOG" || fail 'the tagged build did not build beside the digest worker in use'
pass '--build-tag: the in-use check tests the tagged worker'

# 10. The light image check (#1224), on every build, gate record or none.
# L2: a broken or unsafe /etc is refused on the tree, before the snapshot and before M10.
spec
refused_hosts() { # refused_hosts MOCK_HOSTS WANT
  rc=0; MOCK_HOSTS="$1" run --force || rc=$?
  [[ "$rc" == 1 ]] || fail "/etc/hosts '$1' exited $rc, want 1"
  tail -n 1 "$TMP/out" | grep -qF "the image is refused: $2" || fail "/etc/hosts '$1' does not end with the refusal '$2': $(tail -n 1 "$TMP/out")"
  ! grep -q build-snapshot "$MOCK_LOG" || fail "/etc/hosts '$1' still built the snapshot"
}
refused_hosts symlink 'its /etc/hosts is a symlink'
refused_hosts dir 'its /etc/hosts is not a regular file'
refused_hosts etc-abs 'its /etc is an absolute /etc symlink (to /usr/etc; resolved on the build host, so not checked)'
# M10's hash is never taken through the symlink either: the refusal comes first.
spec ".etc_hosts_sha256 = \"$(printf 'f%.0s' {1..64})\""
refused_hosts symlink 'its /etc/hosts is a symlink'
! grep -q 'has sha256' "$TMP/out" || fail "M10 hashed a symlinked /etc/hosts"
spec
pass 'L2: refuses a symlinked or non-regular /etc/hosts and an absolute /etc symlink, before the snapshot and before M10'
# A missing localhost only warns in this slice: no file, an empty one, or no IPv4 localhost line.
warned_hosts() { # warned_hosts MOCK_HOSTS WANT
  MOCK_HOSTS="$1" run --force || fail "/etc/hosts '$1' was refused: $(tail -n 1 "$TMP/out")"
  grep -q build-snapshot "$MOCK_LOG" || fail "/etc/hosts '$1' did not build the snapshot"
  tail -n 1 "$TMP/out" | grep -qF "WARNING: $2" || fail "/etc/hosts '$1' does not end with the warning '$2': $(tail -n 1 "$TMP/out")"
  [[ "$(grep -cF "WARNING: $2" "$TMP/out")" == 2 ]] || fail "/etc/hosts '$1': the warning is not logged early and again at the end"
}
warned_hosts absent "the image has no /etc/hosts, so localhost may not resolve"
warned_hosts '\n' "the image's /etc/hosts does not map localhost to 127.0.0.1, so localhost may not resolve"
warned_hosts '# 127.0.0.1 localhost\n10.0.0.1 localhost\n127.0.0.1 localhost.localdomain\n' "the image's /etc/hosts does not map localhost to 127.0.0.1"
pass 'L2: a missing, empty or IPv4-less /etc/hosts builds with a warning, logged early and again at the end'
# Extra lines, comments and tabs pass (a functional check, not M10's sha256); ::1 missing only warns.
MOCK_HOSTS='# the image\n127.0.0.1\tlocalhost ip6-localhost # loopback\n::1\tlocalhost ip6-loopback\n10.1.2.3 build-box\n' run --force ||
  fail "a full /etc/hosts was refused: $(cat "$TMP/out")"
grep -q 'etc/hosts maps localhost' "$TMP/out" && ! grep -q 'WARNING' "$TMP/out" || fail 'a full /etc/hosts did not pass cleanly'
MOCK_HOSTS='127.0.0.1 localhost\n' run --force || fail "an IPv4-only /etc/hosts was refused: $(cat "$TMP/out")"
grep -q 'WARNING: .*does not map localhost to ::1' "$TMP/out" || fail 'an IPv4-only /etc/hosts did not warn'
pass 'L2: a functional check: extra lines, comments and tabs pass; a missing ::1 mapping only warns'
# L5: a spec without guest_home warns, and the warnings are printed again as the log's last lines.
spec 'del(.guest_home)'
MOCK_HOSTS='127.0.0.1 localhost\n::1 localhost\n' run --force || fail "a spec without guest_home did not build: $(cat "$TMP/out")"
tail -n 1 "$TMP/out" | grep -q 'WARNING: the spec has no guest_home, so per-exec commands get HOME=/' ||
  fail "the guest_home warning is not the log's last line: $(tail -n 3 "$TMP/out")"
[[ "$(grep -c 'WARNING: the spec has no guest_home' "$TMP/out")" == 2 ]] || fail 'the guest_home warning is not logged early and again at the end'
spec
MOCK_HOSTS='127.0.0.1 localhost\n::1 localhost\n' run --force || fail 'a spec with guest_home did not build'
! grep -q WARNING "$TMP/out" || fail "a spec with guest_home warned: $(grep WARNING "$TMP/out")"
pass 'L5: a spec without guest_home warns, early and again at the end of the log; with guest_home it does not'
