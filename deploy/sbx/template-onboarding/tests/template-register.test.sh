#!/usr/bin/env bash
# shellcheck disable=SC2015 # `check && check || fail`: fail is the only fallback, by design
# Tests for deploy/sbx/template-onboarding/template-register.sh with setup.sh mocked: an add, a versioned update (the old
# worker stays), a retire (refused while it serves a template), a remove, the no-op re-run, the
# refusals, and that only SBX_WORKERS's line and the templates file change.
set -euo pipefail
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
fail() { echo "FAIL: $*" >&2; [[ -f "$TMP/out" ]] && sed 's/^/  | /' "$TMP/out" >&2; exit 1; }
pass() { echo "ok - $*"; }
REG="$SRC/deploy/sbx/template-onboarding/template-register.sh"
cat >"$TMP/setup.sh" <<'MOCK'
#!/usr/bin/env bash
printf 'setup.sh %s\n' "$*" >>"$TMP_LOG"
MOCK
chmod +x "$TMP/setup.sh"
export SBX_SETUP="$TMP/setup.sh" TMP_LOG="$TMP/setup.log"

reset() {
  cat >"$TMP/sbx.env" <<EOF
# the operator's settings
SBX_NAMESPACE=moca-sbx-example
SBX_WORKERS="sbx_default"
SBX_TEMPLATES_FILE=$TMP/templates.json
SBX_ALLOWED_SUBJECTS=github:1
EOF
  chmod 600 "$TMP/sbx.env"
  printf '%s\n' '[{"id":"default","worker":"sbx_default","description":"bash, git, Python 3","tools":["bash","git","python3"]}]' \
    >"$TMP/templates.json"
  : >"$TMP_LOG"
}
# A record as template-build.sh writes it.
record() {
  jq -n --arg w "$2" --arg s "$3" '{schema: "moca-sbx-template/1", id: "acme-widget-1234", worker: $w,
    snapshot: $s, image: "r@sha256:x", egress: false, seed: "cp -a /opt/testbed-src/. /workspace/",
    description: "a benchmark instance at its baseline", tools: ["bash", "git", "python3"], min_budget_mb: 13408}' |
    jq "${4:-.}" >"$1"
}
run() { bash "$REG" --env-file "$TMP/sbx.env" "$@" >"$TMP/out" 2>&1; }
# shellcheck source=/dev/null # the test's own env file
workers() { (. "$TMP/sbx.env"; printf '%s' "$SBX_WORKERS"); }
W1=sbx_acme_widget_1234_aaaaaaaaaaaa W2=sbx_acme_widget_1234_cccccccccccc
record "$TMP/r1.json" "$W1" acme-widget-1234-aaaaaaaaaaaa
record "$TMP/r2.json" "$W2" acme-widget-1234-cccccccccccc

# 1. Add: the worker joins SBX_WORKERS, the entry the templates file; nothing else in the env file
# changes, its mode is kept, setup.sh is not run without --apply.
reset
cp "$TMP/sbx.env" "$TMP/env.before"
run "$TMP/r1.json" || fail 'an add failed'
[[ "$(workers)" == "sbx_default $W1" ]] || fail "SBX_WORKERS is '$(workers)'"
jq -e --arg w "$W1" 'length == 2 and .[1] == {id: "acme-widget-1234", worker: $w,
  description: "a benchmark instance at its baseline", tools: ["bash", "git", "python3"]}' "$TMP/templates.json" >/dev/null ||
  fail "the templates file is wrong: $(cat "$TMP/templates.json")"
[[ "$(diff "$TMP/env.before" "$TMP/sbx.env" | grep -c '^[<>]')" == 2 ]] || fail 'more than the SBX_WORKERS line changed'
[[ "$(stat -c '%a' "$TMP/sbx.env" 2>/dev/null || stat -f '%Lp' "$TMP/sbx.env")" == 600 ]] || fail 'the env file lost its mode'
[[ ! -s "$TMP_LOG" ]] || fail 'setup.sh ran without --apply'
grep -q 'next: .*setup.sh --env-file' "$TMP/out" && grep -q -- "--snapshot acme-widget-1234-aaaaaaaaaaaa --budget-mb <at least 13408> --no-egress" "$TMP/out" ||
  fail 'the add does not say what to run next'
pass 'an add puts the worker in SBX_WORKERS and the entry in the templates file, and changes nothing else'

# 2. A re-run is a no-op, and --apply then runs nothing either.
cp "$TMP/sbx.env" "$TMP/env.1"; cp "$TMP/templates.json" "$TMP/tpl.1"
run "$TMP/r1.json" --apply || fail 'the re-run failed'
cmp -s "$TMP/sbx.env" "$TMP/env.1" && cmp -s "$TMP/templates.json" "$TMP/tpl.1" || fail 'the re-run changed a file'
grep -q 'nothing to change' "$TMP/out" && [[ ! -s "$TMP_LOG" ]] || fail 'the no-op re-run ran setup.sh or did not say so'
pass 'a re-run with nothing new changes nothing and runs no setup.sh'

# 3. A versioned update: the entry moves, the old worker stays; --apply runs setup.sh once.
run "$TMP/r2.json" --apply || fail 'the update failed'
[[ "$(workers)" == "sbx_default $W1 $W2" ]] || fail "after the update SBX_WORKERS is '$(workers)'"
jq -e --arg w "$W2" 'length == 2 and .[1].worker == $w' "$TMP/templates.json" >/dev/null || fail 'the entry did not move'
grep -q "moves from $W1 to $W2: $W1 stays in SBX_WORKERS" "$TMP/out" || fail 'the update does not say the old worker stays'
[[ "$(cat "$TMP_LOG")" == "setup.sh --env-file $TMP/sbx.env" ]] || fail "--apply did not run setup.sh once: $(cat "$TMP_LOG")"
pass 'an update moves the template to the new worker, keeps the old one, and --apply runs setup.sh'

# 4. Retire: refused while the worker serves a template; then it leaves SBX_WORKERS only.
rc=0; run --retire "$W2" || rc=$?
[[ "$rc" == 1 ]] && grep -q "still serves template acme-widget-1234" "$TMP/out" || fail 'retiring a serving worker was not refused'
run --retire "$W1" || fail 'the retire failed'
[[ "$(workers)" == "sbx_default $W2" ]] || fail "after the retire SBX_WORKERS is '$(workers)'"
grep -q "install-host.sh --uninstall $W1" "$TMP/out" || fail 'the retire does not name the uninstall'
run --retire "$W1" || fail 'a second retire failed'
grep -q 'nothing to change' "$TMP/out" || fail 'a second retire was not a no-op'
pass 'retire refuses a worker that serves a template, drops a superseded one, and is a no-op twice'

# 5. Remove: the entry and its worker go; the last template cannot.
run --remove acme-widget-1234 || fail 'the remove failed'
[[ "$(workers)" == sbx_default ]] && jq -e 'length == 1' "$TMP/templates.json" >/dev/null || fail 'the remove left something'
grep -q "install-host.sh --uninstall $W2" "$TMP/out" || fail 'the remove does not name the uninstall'
rc=0; run --remove default || rc=$?
[[ "$rc" == 1 ]] && grep -q 'the only one' "$TMP/out" || fail 'removing the last template was not refused'
pass 'remove drops the template and its worker, and refuses the last template'

# 6. Refusals that change nothing.
reset
cp "$TMP/sbx.env" "$TMP/env.before"; cp "$TMP/templates.json" "$TMP/tpl.before"
record "$TMP/bad.json" "$W1" s '.schema = "moca-sbx-template-spec/1"'
rc=0; run "$TMP/bad.json" || rc=$?
[[ "$rc" == 1 ]] && grep -q 'is not a template record' "$TMP/out" || fail 'a spec passed as a record was not refused'
record "$TMP/clash.json" sbx_default s
rc=0; run "$TMP/clash.json" || rc=$?
[[ "$rc" == 1 ]] && grep -q 'already serves template default' "$TMP/out" || fail 'a worker serving another template was not refused'
# shellcheck disable=SC2016 # a literal line for the env file
printf 'export SBX_WORKERS="$A $B"\n' >>"$TMP/sbx.env"
rc=0; run "$TMP/r1.json" || rc=$?
[[ "$rc" == 1 ]] && grep -q 'exactly one line' "$TMP/out" || fail 'a second SBX_WORKERS assignment was not refused'
cp "$TMP/env.before" "$TMP/sbx.env"; printf 'SBX_EGRESS_HOSTS="kvm=sbx_default"\n' >>"$TMP/sbx.env"
rc=0; run "$TMP/r1.json" || rc=$?
[[ "$rc" == 1 ]] && grep -q 'SBX_EGRESS_HOSTS' "$TMP/out" || fail 'SBX_EGRESS_HOSTS was not refused'
cp "$TMP/env.before" "$TMP/sbx.env"
cmp -s "$TMP/templates.json" "$TMP/tpl.before" || fail 'a refusal changed the templates file'
rc=0; bash "$REG" --env-file "$TMP/sbx.env" "$TMP/r1.json" --retire x >"$TMP/out" 2>&1 || rc=$?
[[ "$rc" == 2 ]] || fail 'a record and --retire together were not a usage error'
pass 'refuses a non-record, a worker clash, an SBX_WORKERS it cannot rewrite, SBX_EGRESS_HOSTS, two actions'

# 7. Symlinked files: the env and templates files are links (as a config checkout often links them);
# the write goes through to each target with the target's mode, and the links stay links.
reset
mkdir -p "$TMP/real"
mv "$TMP/sbx.env" "$TMP/real/sbx.env" && ln -s real/sbx.env "$TMP/sbx.env"
mv "$TMP/templates.json" "$TMP/real/templates.json" && chmod 640 "$TMP/real/templates.json"
ln -s "$TMP/real/templates.json" "$TMP/templates.json"
run "$TMP/r1.json" || fail 'an add through symlinks failed'
[[ -L "$TMP/sbx.env" && -L "$TMP/templates.json" ]] || fail 'a symlinked file was replaced by a regular file'
mode_of() { stat -c '%a' "$1" 2>/dev/null || stat -f '%Lp' "$1"; }
[[ "$(mode_of "$TMP/real/sbx.env")" == 600 && "$(mode_of "$TMP/real/templates.json")" == 640 ]] ||
  fail "a target lost its mode: env $(mode_of "$TMP/real/sbx.env"), templates $(mode_of "$TMP/real/templates.json")"
[[ "$(workers)" == "sbx_default $W1" ]] || fail "SBX_WORKERS through the link is '$(workers)'"
jq -e 'length == 2' "$TMP/real/templates.json" >/dev/null || fail 'the templates target was not written'
[[ -z "$(find "$TMP" "$TMP/real" -maxdepth 1 \( -name 'sbx.env.??????' -o -name 'templates.json.??????' \) -print)" ]] || fail 'a temporary file was left behind'
pass 'a symlinked env or templates file is written through to its target, keeping the target'"'"'s mode; the links stay'
rm -f "$TMP/sbx.env" "$TMP/templates.json"

# 8. --retire-migrated W (host failover plan 5 Task 12, D9 step 7): after W's migration to a store
# build and its build's retirement in the control plane, the entry is marked "retired": true, W
# leaves SBX_WORKERS (the next setup.sh revokes its attach token) and SBX_EGRESS_HOSTS. Read from the
# cluster first, by kubectl (a mock here): the migration in the control plane's migrations.json must
# be done and acknowledged, the catalog must hold W's build retired, and no live sandbox in Redis may
# name W. Offline it says what to check, and refuses --apply.
cat >"$TMP/kubectl" <<'MOCK'
#!/usr/bin/env bash
printf 'kubectl %s\n' "$*" >>"$TMP_LOG.kubectl"
[[ -z "${MOCK_OFFLINE:-}" ]] || { echo 'Unable to connect to the server: dial tcp: i/o timeout' >&2; exit 1; }
case "$*" in
*redis-cli*)
  # redis-cli --raw EVAL LUA 1 KEY NOW WORKER, evaluated over the fake store: KEY must be sbx:live
  # (the ids in $MOCK_CP/live), and each id's record is read at the key the Lua names
  # ($MOCK_CP/redis/<that key>, holding its worker), as the control plane writes it.
  lua="${*: -5:1}" key="${*: -3:1}" w="${*: -1}"
  [[ "$key" == sbx:live ]] || { echo "mock redis: KEYS[1] is $key, not sbx:live" >&2; exit 1; }
  prefix="$(printf '%s\n' "$lua" | sed -n 's/.*"HGET", "\([^"]*\)" \.\. id.*/\1/p')"
  [[ -n "$prefix" ]] || { echo 'mock redis: the Lua reads no record key' >&2; exit 1; }
  for id in $(cat "$MOCK_CP/live" 2>/dev/null); do
    f="$MOCK_CP/redis/$prefix$id"
    [[ -f "$f" && "$(cat "$f")" == "$w" ]] && echo "$id"
  done
  exit 0 ;;
*deploy/moca-control-plane*) f="$MOCK_CP/${*: -1}"; [[ ! -f "$f" ]] || cat "$f" ;;
*) echo "mock kubectl: unhandled: $*" >&2; exit 1 ;;
esac
MOCK
chmod +x "$TMP/kubectl"
mkdir -p "$TMP/cp/catalog" "$TMP/cp/redis"
export PATH="$TMP:$PATH" MOCK_CP="$TMP/cp"
OLD2=sbx_default_w2
reset_w2() {
  reset
  cat >"$TMP/sbx.env" <<EOF
SBX_NAMESPACE=moca-sbx-example
SBX_WORKERS="sbx_default $OLD2"
SBX_TEMPLATES_FILE=$TMP/templates.json
SBX_TEMPLATE_STORE=1
SBX_EGRESS_CREDENTIALS=1
SBX_EGRESS_HOSTS="kvm-a=sbx_default;kvm-b=$OLD2,sbx_py"
EOF
  jq -c --arg w "$OLD2" '. + [{id: "default-w2", worker: $w, description: "on host 2", tools: ["bash"]}]' \
    "$TMP/templates.json" >"$TMP/t" && mv "$TMP/t" "$TMP/templates.json"
  # Migrated, acknowledged; its imported build retired; no live sandbox names it.
  jq -n --arg w "$OLD2" '{migrations: {($w): {worker: $w, state: "done", attempt: 1, acked: 1}}}' >"$MOCK_CP/migrations.json"
  jq -n --arg w "$OLD2" '{id: "default-w2", builds: [{buildId: "imported:0123456789ab", worker: $w, status: "retired"}]}' \
    >"$MOCK_CP/catalog/default-w2.json"
  # One live sandbox, on another worker: what the Lua reads must filter it out.
  printf '%s\n' sbx-9 >"$MOCK_CP/live"
  rm -f "$MOCK_CP/redis/"*
  printf 'sbx_default' >"$MOCK_CP/redis/sbx:sandbox:sbx-9"
  : >"$TMP_LOG.kubectl"
  unset MOCK_OFFLINE
}
egress_line() { grep '^SBX_EGRESS_HOSTS=' "$TMP/sbx.env"; }

reset_w2
cp "$TMP/sbx.env" "$TMP/env.before"
run --retire-migrated "$OLD2" || fail 'a retire-migrated failed'
[[ "$(workers)" == sbx_default ]] || fail "SBX_WORKERS is '$(workers)'"
jq -e --arg w "$OLD2" 'length == 2 and .[1] == {id: "default-w2", worker: $w, description: "on host 2", tools: ["bash"], retired: true}
  and (.[0] | has("retired") | not)' "$TMP/templates.json" >/dev/null || fail "the entry is not marked retired: $(cat "$TMP/templates.json")"
[[ "$(egress_line)" == 'SBX_EGRESS_HOSTS="kvm-a=sbx_default;kvm-b=sbx_py"' ]] || fail "SBX_EGRESS_HOSTS is $(egress_line)"
[[ "$(diff "$TMP/env.before" "$TMP/sbx.env" | grep -c '^[<>]')" == 4 ]] || fail 'more than SBX_WORKERS and SBX_EGRESS_HOSTS changed'
grep -q "the next setup.sh revokes its attach token" "$TMP/out" && grep -q "install-host.sh --uninstall $OLD2" "$TMP/out" ||
  fail 'the retire-migrated does not say what follows'
grep -q -- "-n moca-sbx-example deploy/moca-control-plane -c control-plane" "$TMP_LOG.kubectl" &&
  grep -q -- "-n moca-sbx-example statefulset/redis -c redis -- redis-cli" "$TMP_LOG.kubectl" ||
  fail "the reads did not go to the namespace's control plane and Redis: $(cat "$TMP_LOG.kubectl")"
run --retire-migrated "$OLD2" || fail 'a second retire-migrated failed'
grep -q 'nothing to change' "$TMP/out" || fail 'a second retire-migrated was not a no-op'
pass 'retire-migrated marks the entry retired, drops the worker from SBX_WORKERS and SBX_EGRESS_HOSTS, and is a no-op twice'

# A host left with no worker in SBX_EGRESS_HOSTS (review N4): kept as kvm-b=, with the hint that
# setup.sh accepts that only for a template host.
reset_w2
grep -v '^SBX_EGRESS_HOSTS=' "$TMP/sbx.env" >"$TMP/e" && cat "$TMP/e" >"$TMP/sbx.env"
printf 'SBX_EGRESS_HOSTS="kvm-a=sbx_default;kvm-b=%s"\n' "$OLD2" >>"$TMP/sbx.env"
run --retire-migrated "$OLD2" || fail 'a retire-migrated leaving a host with no worker failed'
[[ "$(egress_line)" == 'SBX_EGRESS_HOSTS="kvm-a=sbx_default;kvm-b="' ]] || fail "SBX_EGRESS_HOSTS is $(egress_line)"
grep -q "host kvm-b is left with no worker in SBX_EGRESS_HOSTS: setup.sh accepts that only for a host in SBX_TEMPLATE_HOSTS" "$TMP/out" ||
  fail 'no SBX_TEMPLATE_HOSTS hint for a host left with no worker'
grep -q 'kvm-a is left' "$TMP/out" && fail 'a host keeping its workers got the hint'
pass 'a host left with no worker is kept empty, with the SBX_TEMPLATE_HOSTS hint'

# Each refusal changes nothing and names why.
refused_w2() { # refused_w2 WANT: after reset_w2 and a change, refused naming WANT
  local want="$1" rc=0
  cp "$TMP/sbx.env" "$TMP/env.before"; cp "$TMP/templates.json" "$TMP/tpl.before"
  run --retire-migrated "${RM_WORKER:-$OLD2}" ${RM_APPLY:+--apply} || rc=$?
  [[ "$rc" == 1 ]] && grep -q -- "$want" "$TMP/out" || fail "not refused with '$want' (rc $rc)"
  cmp -s "$TMP/sbx.env" "$TMP/env.before" && cmp -s "$TMP/templates.json" "$TMP/tpl.before" || fail "a refusal ($want) changed a file"
  [[ ! -s "$TMP_LOG" ]] || fail "a refusal ($want) ran setup.sh"
}
migration() { jq "$1" "$MOCK_CP/migrations.json" >"$TMP/m" && mv "$TMP/m" "$MOCK_CP/migrations.json"; }
reset_w2; migration '.migrations[].state = "moved"'
refused_w2 "$OLD2's migration is moved, not done"
reset_w2; migration '.migrations[].acked = 0'
refused_w2 "its host has not acknowledged it"
reset_w2; migration '.migrations[].state = "undone"'
refused_w2 "$OLD2's migration is undone, not done"
reset_w2; rm "$MOCK_CP/migrations.json"
refused_w2 "$OLD2 was never migrated"
reset_w2; jq '.builds[0].status = "registered"' "$MOCK_CP/catalog/default-w2.json" >"$TMP/c" && mv "$TMP/c" "$MOCK_CP/catalog/default-w2.json"
refused_w2 "retire it in the control plane first: mocactl sbx templates retire default-w2 --build imported:0123456789ab"
reset_w2; printf '%s\n' sbx-1 sbx-2 >>"$MOCK_CP/live"
printf '%s' "$OLD2" >"$MOCK_CP/redis/sbx:sandbox:sbx-1"; printf '%s' "$OLD2" >"$MOCK_CP/redis/sbx:sandbox:sbx-2"
refused_w2 "2 live sandboxes still name $OLD2 (sbx-1 sbx-2)"
reset_w2; grep -v '^SBX_TEMPLATE_STORE=' "$TMP/sbx.env" >"$TMP/e" && cat "$TMP/e" >"$TMP/sbx.env"
refused_w2 'needs the template store (SBX_TEMPLATE_STORE=1'
reset_w2; RM_WORKER=sbx_nobody refused_w2 'no template in'
reset_w2; printf 'SBX_EGRESS_HOSTS=other\n' >>"$TMP/sbx.env"
refused_w2 'must assign SBX_EGRESS_HOSTS on exactly one line'
reset_w2; MOCK_OFFLINE=1 RM_APPLY=1 refused_w2 'could not read the cluster'
pass 'retire-migrated refuses a migration not done or not acknowledged, never migrated, a build not retired, live sandboxes, no store, an unknown worker, an SBX_EGRESS_HOSTS it cannot rewrite, and --apply offline'

# Offline without --apply: the files are written, with what to check before setup.sh.
reset_w2
MOCK_OFFLINE=1 run --retire-migrated "$OLD2" || fail 'an offline retire-migrated without --apply failed'
[[ "$(workers)" == sbx_default ]] || fail 'the offline retire-migrated did not drop the worker'
grep -q "WARNING: could not read the cluster.*check before running setup.sh" "$TMP/out" || fail 'offline, it does not say to check'
# --apply online runs setup.sh once; the other actions leave a retired entry alone.
reset_w2
run --retire-migrated "$OLD2" --apply || fail 'retire-migrated --apply failed'
[[ "$(cat "$TMP_LOG")" == "setup.sh --env-file $TMP/sbx.env" ]] || fail "--apply did not run setup.sh once: $(cat "$TMP_LOG")"
grep -v '^SBX_EGRESS' "$TMP/sbx.env" >"$TMP/e" && cat "$TMP/e" >"$TMP/sbx.env"
run --retire "$OLD2" || fail "--retire of a retired entry's worker was refused"
grep -q 'nothing to change' "$TMP/out" || fail "--retire of a retired entry's worker changed something"
record "$TMP/w2.json" sbx_default_w2_new s '.id = "default-w2"'
rc=0; run "$TMP/w2.json" || rc=$?
[[ "$rc" == 1 ]] && grep -q "template default-w2 is retired" "$TMP/out" || fail 'a record for a retired template was not refused'
pass 'offline it writes and says what to check; --apply runs setup.sh; --retire and a record leave a retired entry alone'
